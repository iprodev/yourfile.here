//! yourfile.here from a terminal: the app's core, sending with a link and
//! receiving what a link offers, to and from the web app or another of these.
//!
//! `--json` prints one JSON object per line instead of text, for scripts and
//! the end-to-end checks (web/e2e/native.mjs).

use std::io::{IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use tokio::io::AsyncBufReadExt;
use tokio::sync::mpsc;
use yourfile_core::files::{DiskFiles, FolderSink};
use yourfile_core::link::parse_link;
use yourfile_core::offer::{MAX_TEXT_CHARS, Offer};
use yourfile_core::receive::{ReceiveError, ReceiveEvent, WaitingFor, receive};
use yourfile_core::share::{PeerPhase, ShareError, ShareEvent, share};

#[derive(Parser)]
#[command(
    name = "yourfile-cli",
    version,
    about = "Send files with a yourfile.here link, or receive what a link offers"
)]
struct Cli {
    /// One JSON object per line instead of text.
    #[arg(long, global = true)]
    json: bool,
    /// Connect only through the site's relay, never directly: to check the relay works.
    #[arg(long, global = true)]
    relay_only: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Shares files and folders (and a message) with a link, until stopped.
    Send {
        /// Files, and folders with everything in them.
        paths: Vec<PathBuf>,
        /// A message, with the files or without.
        #[arg(long)]
        text: Option<String>,
        /// The site to make the link on.
        #[arg(long, default_value = "https://yourfile.here")]
        site: String,
        /// Stop once someone has everything.
        #[arg(long)]
        once: bool,
    },
    /// Receives what a link offers.
    Receive {
        /// The link, key and all: https://yourfile.here/abcde#…
        link: String,
        /// The folder to save into.
        #[arg(long, default_value = ".")]
        out: PathBuf,
        /// Accept without asking.
        #[arg(long, short)]
        yes: bool,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    if std::env::var_os("RUST_LOG").is_some() {
        env_logger::init();
    }
    let cli = Cli::parse();
    let out = Out { json: cli.json };
    yourfile_core::net::peer::set_relay_only(cli.relay_only);
    match cli.command {
        Command::Send {
            paths,
            text,
            site,
            once,
        } => send(&out, paths, text, site, once).await,
        Command::Receive { link, out: dir, yes } => receive_link(&out, &link, dir, yes).await,
    }
}

async fn send(out: &Out, paths: Vec<PathBuf>, text: Option<String>, site: String, once: bool) -> ExitCode {
    if paths.is_empty() && text.is_none() {
        out.error(
            "nothing-to-send",
            "Give files or folders to send, or a message with --text.",
        );
        return ExitCode::from(2);
    }
    if text.as_ref().is_some_and(|t| t.encode_utf16().count() > MAX_TEXT_CHARS) {
        out.error(
            "too-long",
            &format!("A message can be {MAX_TEXT_CHARS} characters at most."),
        );
        return ExitCode::from(2);
    }
    let files = match DiskFiles::open(&paths) {
        Ok(files) => files,
        Err(e) => {
            out.error("files", &format!("Couldn't read the files: {e}"));
            return ExitCode::FAILURE;
        }
    };
    let offer = Offer {
        files: files.entries().to_vec(),
        text,
    };
    let total = offer.total_size();
    let (events, mut rx) = mpsc::unbounded_channel();
    let sharing = share(&site, offer, Arc::new(files), events);
    let mut code = ExitCode::FAILURE;
    let mut shown = Instant::now() - Duration::from_secs(10);
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                None => break,
                Some(ShareEvent::Link(url)) => {
                    out.event(json!({"event": "link", "url": url}), &format!("Link: {url}\nShare it; whoever opens it gets {}.", size(total)));
                }
                Some(ShareEvent::Reconnecting(on)) => out.event(
                    json!({"event": "reconnecting", "on": on}),
                    if on { "The connection to the server dropped; the link waits for it." } else { "Connected to the server again." },
                ),
                Some(ShareEvent::Peer(peer)) => {
                    let phase = match peer.phase {
                        PeerPhase::Connecting => "connecting",
                        PeerPhase::Waiting => "waiting",
                        PeerPhase::Sending => "sending",
                        PeerPhase::Delivered => "delivered",
                        PeerPhase::Failed => "failed",
                        PeerPhase::Left => "left",
                    };
                    let text = match peer.phase {
                        PeerPhase::Connecting => "someone opened the link; connecting".to_string(),
                        PeerPhase::Waiting => "connected; waiting for them to accept".to_string(),
                        PeerPhase::Sending => format!("{} of {}", size(peer.confirmed), size(peer.total)),
                        PeerPhase::Delivered => "they have everything".to_string(),
                        PeerPhase::Failed => "the connection failed".to_string(),
                        PeerPhase::Left => "they left".to_string(),
                    };
                    let sending = peer.phase == PeerPhase::Sending;
                    if out.json || !sending || shown.elapsed() >= Duration::from_secs(1) {
                        shown = Instant::now();
                        out.event(
                            json!({"event": "peer", "id": peer.id, "phase": phase, "confirmed": peer.confirmed,
                                   "arrived": peer.arrived, "total": peer.total, "reconnecting": peer.reconnecting}),
                            &format!("[{}] {text}", peer.id),
                        );
                    }
                    if once && peer.phase == PeerPhase::Delivered {
                        code = ExitCode::SUCCESS;
                        sharing.stop();
                    }
                }
                Some(ShareEvent::Failed(error)) => {
                    let (kind, text) = match error {
                        ShareError::Gone => ("gone", "The connection to the server was down too long; the link stopped working.".to_string()),
                        ShareError::Lost => ("lost", "Lost the connection to the server.".to_string()),
                        ShareError::Refused(reason) => ("refused", format!("The server wouldn't make a link: {reason}")),
                    };
                    out.error(kind, &text);
                }
            },
            _ = tokio::signal::ctrl_c() => {
                sharing.stop();
                if !once {
                    code = ExitCode::SUCCESS;
                }
            }
        }
    }
    code
}

async fn receive_link(out: &Out, link: &str, dir: PathBuf, yes: bool) -> ExitCode {
    let link = match parse_link(link) {
        Ok(link) => link,
        Err(e) => {
            out.error("bad-link", &format!("That isn't a link to receive with ({e})."));
            return ExitCode::from(2);
        }
    };
    let (events, mut rx) = mpsc::unbounded_channel();
    let receiving = receive(link, events);
    let sink = match FolderSink::new(&dir) {
        Ok(sink) => sink.shared(),
        Err(e) => {
            out.error("folder", &format!("Can't save into {}: {e}", dir.display()));
            receiving.cancel();
            return ExitCode::FAILURE;
        }
    };
    let mut code = ExitCode::FAILURE;
    let mut shown = Instant::now() - Duration::from_secs(10);
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                None => break,
                Some(ReceiveEvent::Waiting(waiting)) => {
                    let (what, text) = match waiting {
                        Some(WaitingFor::Sender) => ("sender", "Waiting for the sender to come back."),
                        Some(WaitingFor::Connection) => ("connection", "The connection to the server dropped; trying again."),
                        None => ("", ""),
                    };
                    if !what.is_empty() || out.json {
                        out.event(json!({"event": "waiting", "for": if what.is_empty() { Value::Null } else { what.into() }}), text);
                    }
                }
                Some(ReceiveEvent::Offer(offer)) => {
                    show_offer(out, &offer);
                    if offer.files.is_empty() {
                        continue;
                    }
                    if yes || ask("Save it? [y/N] ").await {
                        receiving.accept(Box::new(sink.clone()));
                    } else {
                        receiving.decline();
                    }
                }
                Some(ReceiveEvent::Progress { written, arrived, total }) => {
                    if out.json || shown.elapsed() >= Duration::from_secs(1) || written == total {
                        shown = Instant::now();
                        out.event(
                            json!({"event": "progress", "written": written, "arrived": arrived, "total": total}),
                            &format!("{} of {}", size(written), size(total)),
                        );
                    }
                }
                Some(ReceiveEvent::Reconnecting(on)) => out.event(
                    json!({"event": "reconnecting", "on": on}),
                    if on { "The connection dropped; bringing it back." } else { "Connected again." },
                ),
                Some(ReceiveEvent::Done) => {
                    code = ExitCode::SUCCESS;
                    let saved: Vec<String> = sink.saved().iter().map(|p| p.display().to_string()).collect();
                    let text = if saved.is_empty() { "Done.".to_string() } else { format!("Saved:\n  {}", saved.join("\n  ")) };
                    out.event(json!({"event": "done", "saved": saved}), &text);
                }
                Some(ReceiveEvent::Failed(error)) => {
                    let (kind, text) = match error {
                        ReceiveError::Gone => ("gone", "This link is gone: the sender stopped sharing, or it was never made."),
                        ReceiveError::Full => ("full", "This link has as many people as it takes."),
                        ReceiveError::Limited => ("limited", "Too many wrong links from this network for now; try again later."),
                        ReceiveError::BadKey => ("bad-key", "The link's key doesn't match its files: it was copied wrong."),
                        ReceiveError::Interrupted => ("interrupted", "The sender left before everything arrived."),
                        ReceiveError::Failed => ("failed", "Couldn't connect to the sender, or the connection broke."),
                    };
                    out.error(kind, text);
                }
            },
            _ = tokio::signal::ctrl_c() => receiving.cancel(),
        }
    }
    code
}

fn show_offer(out: &Out, offer: &Offer) {
    let files: Vec<Value> = offer
        .files
        .iter()
        .map(|f| json!({"name": f.name, "size": f.size, "type": f.mime}))
        .collect();
    let mut text = String::new();
    if let Some(message) = &offer.text {
        text.push_str(&format!("Message:\n{message}\n"));
    }
    if !offer.files.is_empty() {
        let count = offer.files.len();
        text.push_str(&format!(
            "{} {}, {}:\n",
            count,
            if count == 1 { "file" } else { "files" },
            size(offer.total_size())
        ));
        for f in &offer.files {
            text.push_str(&format!("  {} ({})\n", f.name, size(f.size)));
        }
    }
    out.event(
        json!({"event": "offer", "files": files, "text": offer.text}),
        text.trim_end(),
    );
}

/// Asks on the terminal; anything but yes is no, and so is no terminal.
async fn ask(question: &str) -> bool {
    if !std::io::stdin().is_terminal() {
        eprintln!("Not saved: run with --yes to save without being asked.");
        return false;
    }
    eprint!("{question}");
    let mut line = String::new();
    let mut stdin = tokio::io::BufReader::new(tokio::io::stdin());
    if stdin.read_line(&mut line).await.is_err() {
        return false;
    }
    matches!(line.trim().to_lowercase().as_str(), "y" | "yes")
}

fn size(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["bytes", "KB", "MB", "GB", "TB"];
    if bytes < 1000 {
        return format!("{bytes} bytes");
    }
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1000.0 && unit < UNITS.len() - 1 {
        value /= 1000.0;
        unit += 1;
    }
    format!("{value:.1} {}", UNITS[unit])
}

struct Out {
    json: bool,
}

impl Out {
    fn event(&self, value: Value, text: &str) {
        if self.json {
            line(&value.to_string());
        } else if !text.is_empty() {
            line(text);
        }
    }

    fn error(&self, kind: &str, text: &str) {
        if self.json {
            line(&json!({"event": "error", "error": kind, "message": text}).to_string());
        } else {
            eprintln!("{text}");
        }
    }
}

/// A line on stdout; one that can't be written (a closed pipe) is let go.
fn line(text: &str) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{text}").and_then(|_| stdout.flush());
}
