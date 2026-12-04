//! yourfile.here from a terminal: the app's core, sending with a link and
//! receiving what a link offers, and nearby mode (devices on one network, or
//! in a room), to and from the web app or another of these.
//!
//! `--json` prints one JSON object per line instead of text, for scripts and
//! the end-to-end checks (web/e2e/native.mjs).
//!
//! `pair` pairs it with another device, kept between runs (state.rs), once
//! the person has compared the code both screens show, and `nearby --paired`
//! then saves what paired devices send without asking and turns down the
//! rest: a computer nobody watches, always ready to receive.

mod state;

use std::io::{IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use tokio::io::AsyncBufReadExt;
use tokio::sync::mpsc;
use yourfile_core::files::{DiskFiles, FolderSink, NoRoom, room_for};
use yourfile_core::link::parse_link;
use yourfile_core::nearby::{Me, NearbyEvent, Peer, Phase, Problem, Status, Transfer, nearby};
use yourfile_core::net::relay::{self, OwnRelay, RelayCheck, RelayUse, set_own_relay};
use yourfile_core::offer::{MAX_TEXT_CHARS, Offer};
use yourfile_core::offline::{CodeProblem, JoinError, OfflineEvent, OfflineLink};
use yourfile_core::pairing::{PairKey, secret_text};
use yourfile_core::receive::{ReceiveError, ReceiveEvent, WaitingFor, receive};
use yourfile_core::share::{PeerPhase, ShareError, ShareEvent, share};

use crate::state::State;

/// How long to wait for another app the server lists to be found on the
/// network as well, before sending to it through the server.
const FIND_DIRECT: Duration = Duration::from_secs(4);

/// The release's version when it's built for one (tool/build-cli.sh), else the crate's.
const VERSION: &str = match option_env!("YOURFILE_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

#[derive(Parser)]
#[command(
    name = "yourfile-cli",
    version = VERSION,
    about = "Send files with a yourfile.here link, receive what a link offers, or send to and receive from devices nearby"
)]
struct Cli {
    /// One JSON object per line instead of text.
    #[arg(long, global = true)]
    json: bool,
    /// Connect only through the site's relay, never directly: to check the relay works.
    #[arg(long, global = true)]
    relay_only: bool,
    /// Nearby, don't look for other apps on the network by itself, nor send to
    /// them over QUIC: only through the server, over WebRTC.
    #[arg(long, global = true)]
    no_direct: bool,
    /// Nearby, don't look for other apps on the network by itself (mDNS): reach
    /// them over QUIC through the site's relay for apps, connecting directly
    /// where that works. With --relay-only, through the relay all the way.
    #[arg(long, global = true)]
    no_mdns: bool,
    /// This device's own relay (a TURN server): its address, or a setup link
    /// (from YourTURN, say), which carries the rest.
    #[arg(long, global = true)]
    relay: Option<String>,
    #[arg(long, global = true)]
    relay_user: Option<String>,
    #[arg(long, global = true)]
    relay_password: Option<String>,
    /// How it's used: alongside the site's relays, instead of them, or always
    /// (everything goes through it, never directly).
    #[arg(long, global = true, default_value = "alongside")]
    relay_use: String,
    /// The file the devices it's paired with are kept in: else YOURFILE_STATE,
    /// or yourfile.here/cli.json in your settings folder.
    #[arg(long, global = true)]
    state: Option<PathBuf>,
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
    /// Nearby mode: seen by devices on this network (or in a room), receiving
    /// what they send; with --to, sends to one of them instead.
    Nearby {
        /// With --to: files, and folders with everything in them.
        paths: Vec<PathBuf>,
        /// Send to the device with this name, once it's in sight, then leave.
        #[arg(long)]
        to: Option<String>,
        /// With --to: a message, with the files or without.
        #[arg(long)]
        text: Option<String>,
        /// This device's name, as the others see it.
        #[arg(long, default_value = "Terminal")]
        name: String,
        /// Join the room with this code, or make one with "new".
        #[arg(long)]
        room: Option<String>,
        /// The folder to save into.
        #[arg(long, default_value = ".")]
        out: PathBuf,
        /// Accept what's sent without asking.
        #[arg(long, short)]
        yes: bool,
        /// Leave after the first transfer that arrives.
        #[arg(long)]
        once: bool,
        #[arg(long, default_value = "https://yourfile.here")]
        site: String,
        /// The UDP port for other apps to reach this one on (QUIC), rather than any.
        #[arg(long)]
        p2p_port: Option<u16>,
        /// With --to: reach the other app at this address (IP:port), rather
        /// than where it says it is: one behind a port forward, or a simulated path.
        #[arg(long)]
        to_addr: Option<std::net::SocketAddr>,
        /// Find another app at this address on the network (192.168.1.20, say),
        /// where the two don't see each other by themselves.
        #[arg(long)]
        find: Option<String>,
        /// Save what the devices it's paired with send, without asking, and
        /// turn down everything else: for a computer nobody watches.
        #[arg(long, conflicts_with = "yes")]
        paired: bool,
    },
    /// Pairs this device with another, so the two find each other on any
    /// network: give the six-digit code the other shows (under Pair a
    /// device), or none, to show one to type there. Then both show a second
    /// code to compare: confirm on both if it's the same (with --json, a
    /// script answers on stdin: "confirm" or "cancel").
    Pair {
        /// The code the other device shows.
        code: Option<String>,
        /// This device's name, as the other sees it.
        #[arg(long, default_value = "Terminal")]
        name: String,
        #[arg(long, default_value = "https://yourfile.here")]
        site: String,
        /// List the devices it's paired with, instead.
        #[arg(long, conflicts_with_all = ["code", "forget"])]
        list: bool,
        /// Forget the pairing with the device of this name, or "all".
        #[arg(long, conflicts_with = "code")]
        forget: Option<String>,
    },
    /// Connect offline: two devices on one Wi-Fi or hotspot, without the
    /// server. Prints an invitation and reads the other device's answer on
    /// stdin, or with --join reads its invitation and prints the answer; then
    /// sends the files given, or receives.
    Offline {
        /// Files, and folders with everything in them, to send once connected.
        paths: Vec<PathBuf>,
        /// The other device's invitation.
        #[arg(long)]
        join: Option<String>,
        /// A message, with the files or without.
        #[arg(long)]
        text: Option<String>,
        /// This device's name, as the other sees it.
        #[arg(long, default_value = "Terminal")]
        name: String,
        /// The folder to save into.
        #[arg(long, default_value = ".")]
        out: PathBuf,
        /// Accept what's sent without asking.
        #[arg(long, short)]
        yes: bool,
    },
    /// Asks this device's own relay (--relay) for a session, as a connection
    /// would; prints its setup link when it gives one.
    RelayCheck {
        #[arg(long, default_value = "https://yourfile.here")]
        site: String,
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
    yourfile_core::nearby::set_direct(!cli.no_direct);
    yourfile_core::nearby::set_mdns(!cli.no_mdns);
    let own = match own_relay(&cli) {
        Ok(own) => own,
        Err(code) => {
            out.error(
                "relay",
                "That isn't a relay: give its address (turn: or turns:), username and password, or its setup link.",
            );
            return code;
        }
    };
    set_own_relay(own.clone());
    let state = cli.state.clone().or_else(state::default_path);
    match cli.command {
        Command::RelayCheck { site } => {
            let Some(relay) = own else {
                out.error("relay", "Give the relay to check with --relay.");
                return ExitCode::from(2);
            };
            let result = relay::check(&relay, Duration::from_secs(8)).await;
            let (word, text) = match result {
                RelayCheck::Works => ("works", "It works."),
                RelayCheck::Refused => ("refused", "The relay turned down this username or password."),
                RelayCheck::Unreachable => ("unreachable", "Couldn't reach the relay."),
                RelayCheck::NoUdp => (
                    "no-udp",
                    "The app reaches a relay over UDP only: give its turn: address without ?transport=tcp.",
                ),
            };
            out.event(
                json!({"event": "relay", "result": word, "link": relay.setup_link(&site)}),
                text,
            );
            return if result == RelayCheck::Works {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            };
        }
        Command::Send {
            paths,
            text,
            site,
            once,
        } => send(&out, paths, text, site, once).await,
        Command::Receive { link, out: dir, yes } => receive_link(&out, &link, dir, yes).await,
        Command::Nearby {
            paths,
            to,
            text,
            name,
            room,
            out: dir,
            yes,
            once,
            site,
            p2p_port,
            to_addr,
            find,
            paired,
        } => {
            if let Some(port) = p2p_port {
                yourfile_core::net::p2p::set_port(port);
            }
            let kept = match load_state(&out, state.as_deref(), paired) {
                Ok(kept) => kept,
                Err(code) => return code,
            };
            let sending = match to {
                Some(to) => match offer_of(&out, paths, text) {
                    Ok((offer, files)) => Some((to, offer, files)),
                    Err(code) => return code,
                },
                None => None,
            };
            let answer = if paired {
                Answer::Paired
            } else if yes {
                Answer::Yes
            } else {
                Answer::Ask
            };
            let me = me(name, kept.pairs());
            be_nearby(&out, &site, me, room, sending, to_addr, find, dir, answer, once).await
        }
        Command::Pair {
            code,
            name,
            site,
            list,
            forget,
        } => pair(&out, state, code, name, &site, list, forget).await,
        Command::Offline {
            paths,
            join,
            text,
            name,
            out: dir,
            yes,
        } => {
            let sending = if paths.is_empty() && text.is_none() {
                None
            } else {
                match offer_of(&out, paths, text) {
                    Ok(sending) => Some(sending),
                    Err(code) => return code,
                }
            };
            be_offline(&out, join, name, sending, dir, yes).await
        }
    }
}

/// The own relay the flags name, if any: a setup link, or an address with a
/// username and password.
fn own_relay(cli: &Cli) -> Result<Option<OwnRelay>, ExitCode> {
    let Some(given) = &cli.relay else { return Ok(None) };
    let use_ = match cli.relay_use.as_str() {
        "alongside" => RelayUse::Alongside,
        "instead" => RelayUse::Instead,
        "always" => RelayUse::Always,
        _ => return Err(ExitCode::from(2)),
    };
    if let Some(mut relay) = OwnRelay::from_setup_link(given) {
        if cli.relay_use != "alongside" {
            relay.use_ = use_;
        }
        return Ok(Some(relay));
    }
    let user = cli.relay_user.as_deref().unwrap_or_default();
    let password = cli.relay_password.as_deref().unwrap_or_default();
    OwnRelay::new(given, user, password, use_)
        .map(Some)
        .ok_or(ExitCode::from(2))
}

/// What's to be sent, checked: the offer, and the files it's read from.
fn offer_of(out: &Out, paths: Vec<PathBuf>, text: Option<String>) -> Result<(Offer, Arc<DiskFiles>), ExitCode> {
    if paths.is_empty() && text.is_none() {
        out.error(
            "nothing-to-send",
            "Give files or folders to send, or a message with --text.",
        );
        return Err(ExitCode::from(2));
    }
    if text.as_ref().is_some_and(|t| t.encode_utf16().count() > MAX_TEXT_CHARS) {
        out.error(
            "too-long",
            &format!("A message can be {MAX_TEXT_CHARS} characters at most."),
        );
        return Err(ExitCode::from(2));
    }
    match DiskFiles::open(&paths) {
        Ok(files) => Ok((
            Offer {
                files: files.entries().to_vec(),
                text,
            },
            Arc::new(files),
        )),
        Err(e) => {
            out.error("files", &format!("Couldn't read the files: {e}"));
            Err(ExitCode::FAILURE)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn be_nearby(
    out: &Out,
    site: &str,
    me: Me,
    room: Option<String>,
    mut sending: Option<(String, Offer, Arc<DiskFiles>)>,
    at: Option<std::net::SocketAddr>,
    find: Option<String>,
    dir: PathBuf,
    answer: Answer,
    once: bool,
) -> ExitCode {
    let leave_after_sending = sending.is_some();
    let (events, mut rx) = mpsc::unbounded_channel();
    let near = nearby(site, me, events);
    // Each transfer that arrives, and the folder it's saved through.
    let mut sinks: std::collections::HashMap<String, yourfile_core::files::SharedSink> = Default::default();
    // What each request offers, in bytes: for an answer that comes later (--json).
    let mut asked: std::collections::HashMap<String, u64> = Default::default();
    let mut sent: Option<String> = None;
    let mut code = if leave_after_sending {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    };
    // With --json, unless they're answered by themselves, a script answers
    // each request on stdin: "accept <sid>" or "decline <sid>".
    let mut answered = if out.json && answer == Answer::Ask {
        stdin_lines()
    } else {
        mpsc::unbounded_channel().1
    };
    let mut shown = Instant::now() - Duration::from_secs(10);
    // When whoever this is for came into sight: another app the server lists
    // gets a moment to be found on the network too, to send to it over QUIC.
    let mut sighted: Option<Instant> = None;
    let mut look = tokio::time::interval(Duration::from_millis(250));
    let mut in_sight: Vec<Peer> = Vec::new();
    // Which way each transfer went, told when it ends.
    let mut ways: std::collections::HashMap<String, Way> = Default::default();
    if let Some(address) = find {
        match near.find_at(&address).await {
            Ok(name) => out.event(
                json!({"event": "found", "address": address, "name": name}),
                &format!("Found {name} at {address}."),
            ),
            Err(problem) => {
                use yourfile_core::net::beacon::FindProblem;
                let why = match problem {
                    FindProblem::NotAnAddress => "that isn't an address",
                    FindProblem::NotLocal => "that address isn't on this network",
                    FindProblem::NoAnswer => "nothing answered there",
                    FindProblem::Unavailable => "finding by address isn't on here",
                };
                out.error("find", &format!("Couldn't find a device at {address}: {why}."));
            }
        }
    }
    loop {
        if let Some((to, ..)) = &sending
            && let Some(peer) = in_sight.iter().find(|p| p.name.eq_ignore_ascii_case(to))
        {
            let seen_at = *sighted.get_or_insert_with(Instant::now);
            let other_app = yourfile_core::nearby::quic() && peer.speaks.can(yourfile_core::nearby::QUIC);
            if peer.direct || !other_app || seen_at.elapsed() >= FIND_DIRECT {
                let id = peer.id.clone();
                if let Some((_, offer, files)) = sending.take() {
                    sent = Some(near.send_at(&id, at, offer, files));
                }
            }
        }
        tokio::select! {
            event = rx.recv() => match event {
                None => break,
                Some(NearbyEvent::Status(status)) => {
                    let (word, text) = match status {
                        Status::Connecting => ("connecting", ""),
                        Status::Online => ("online", "Nearby mode is on. Ctrl-C leaves."),
                        Status::Offline => ("offline", "Can't reach the server; trying again."),
                    };
                    out.event(json!({"event": "status", "status": word}), text);
                    if status == Status::Online && let Some(room) = &room {
                        if room == "new" { near.room_create() } else { near.room_join(room) }
                    }
                }
                Some(NearbyEvent::Welcome { id }) => {
                    let addresses = near.addresses();
                    let text = match addresses.first() {
                        Some(address) => format!("Others can find this device at {address}."),
                        None => String::new(),
                    };
                    out.event(json!({"event": "me", "id": id, "addresses": addresses}), &text);
                }
                Some(NearbyEvent::Peers(peers)) => {
                    let list: Vec<Value> = peers.iter().map(peer_json).collect();
                    let names: Vec<String> = peers.iter().map(|p| p.name.clone()).collect();
                    let text = if names.is_empty() { "Nobody in sight.".to_string() } else { format!("In sight: {}", names.join(", ")) };
                    out.event(json!({"event": "peers", "peers": list}), &text);
                    in_sight = peers;
                }
                Some(NearbyEvent::Room(room)) => out.event(
                    json!({"event": "room", "code": room}),
                    &if room.is_empty() { "Left the room.".to_string() } else { format!("In room {room}.") },
                ),
                Some(NearbyEvent::RoomError(reason)) => out.error("room", &format!("Couldn't join the room ({reason}).")),
                Some(
                    NearbyEvent::PairCode { .. }
                    | NearbyEvent::PairCheck { .. }
                    | NearbyEvent::Paired { .. }
                    | NearbyEvent::PairError(_)
                    | NearbyEvent::PairEnded { .. },
                ) => {}
                Some(NearbyEvent::Request {
                    sid,
                    from,
                    name,
                    code: sas,
                    offer,
                    paired,
                }) => {
                    show_request(out, &sid, &from, &name, &sas, &offer, paired);
                    if offer.files.is_empty() {
                        continue;
                    }
                    let bytes = offer.total_size();
                    asked.insert(sid.clone(), bytes);
                    match answer {
                        // Only from a device it paired with end to end, which
                        // proved it's that device (the core's `paired`).
                        Answer::Paired if paired => accept(out, &near, &sid, &dir, bytes, &mut sinks),
                        Answer::Paired => {
                            near.decline(&sid);
                            out.event(
                                json!({"event": "declined", "sid": sid}),
                                "Turned down: not from a device this one is paired with.",
                            );
                        }
                        Answer::Yes => accept(out, &near, &sid, &dir, bytes, &mut sinks),
                        Answer::Ask if out.json => {}
                        Answer::Ask if ask("Save it? [y/N] ").await => accept(out, &near, &sid, &dir, bytes, &mut sinks),
                        Answer::Ask => near.decline(&sid),
                    }
                }
                Some(NearbyEvent::RelayForApps(states)) => show_relays(out, &states),
                Some(NearbyEvent::Transfer(t)) => {
                    show_transfer(out, &t, &mut shown);
                    let way = ways.entry(t.sid.clone()).or_default();
                    way.saw(&t);
                    if !t.phase.finished() {
                        continue;
                    }
                    if t.phase == Phase::Done {
                        let way = ways.remove(&t.sid).unwrap_or_default();
                        out.event(way.json(&t), &way.text(&t));
                    }
                    if t.phase == Phase::Done && let Some(sink) = sinks.remove(&t.sid) {
                        show_saved(out, &t.sid, &sink);
                    }
                    if sent.as_deref() == Some(&t.sid) {
                        if t.phase == Phase::Done {
                            code = ExitCode::SUCCESS;
                        }
                        break;
                    }
                    if once && !t.outgoing && t.phase == Phase::Done {
                        break;
                    }
                }
            },
            Some(answer) = answered.recv() => match answer.trim().split_once(' ') {
                Some(("accept", sid)) => {
                    let bytes = asked.get(sid.trim()).copied().unwrap_or(0);
                    accept(out, &near, sid.trim(), &dir, bytes, &mut sinks)
                }
                Some(("decline", sid)) => near.decline(sid.trim()),
                _ => {}
            },
            _ = look.tick(), if sending.is_some() => {}
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    drop(near);
    // A moment for the last frame and the goodbye to leave.
    tokio::time::sleep(Duration::from_millis(1700)).await;
    code
}

fn show_request(out: &Out, sid: &str, from: &str, name: &str, sas: &str, offer: &Offer, paired: bool) {
    let files: Vec<Value> = offer
        .files
        .iter()
        .map(|f| json!({"name": f.name, "size": f.size, "type": f.mime}))
        .collect();
    out.event(
        json!({"event": "request", "sid": sid, "from": from, "name": name, "code": sas, "files": files, "text": offer.text, "paired": paired}),
        &format!(
            "{} wants to send this. The code on both screens should be {sas}.",
            if name.is_empty() { "A nearby device" } else { name }
        ),
    );
    if !out.json {
        show_offer(out, offer);
    }
}

fn show_transfer(out: &Out, t: &Transfer, shown: &mut Instant) {
    let phase = match t.phase {
        Phase::Connecting => "connecting",
        Phase::Asking => "asking",
        Phase::Waiting => "waiting",
        Phase::Moving => "moving",
        Phase::Done => "done",
        Phase::Declined => "declined",
        Phase::Stopped => "stopped",
        Phase::Failed => "failed",
    };
    let problem = t.problem.map(|p| match p {
        Problem::Failed => "failed",
        Problem::Tampered => "tampered",
        Problem::TooLarge => "too-large",
    });
    let text = match t.phase {
        Phase::Waiting => format!(
            "Waiting for them to accept. The code on both screens should be {}.",
            t.code
        ),
        Phase::Moving if shown.elapsed() >= Duration::from_secs(1) => {
            *shown = Instant::now();
            format!("{} of {}", size(t.moved), size(t.total))
        }
        Phase::Done if t.outgoing => "Delivered.".to_string(),
        Phase::Declined if t.outgoing => "They declined.".to_string(),
        Phase::Failed => match t.problem {
            Some(Problem::Tampered) => "Stopped: something between the two devices changed what was sent.".to_string(),
            Some(Problem::TooLarge) => "Too many files to send at once.".to_string(),
            _ => "Couldn't connect, or the connection broke.".to_string(),
        },
        _ => String::new(),
    };
    out.event(
        json!({
            "event": "transfer", "sid": t.sid, "peer": t.peer, "outgoing": t.outgoing, "phase": phase,
            "code": t.code, "moved": t.moved, "arrived": t.arrived, "total": t.total,
            "reconnecting": t.reconnecting, "problem": problem, "direct": t.direct, "relayed": t.relayed, "lanes": t.lanes,
        }),
        &text,
    );
}

/// How this app stands with the site's relay for apps.
fn show_relays(out: &Out, states: &[yourfile_core::net::p2p::RelayState]) {
    for state in states {
        let text = if state.online {
            format!("Relay for apps: connected ({}).", state.url)
        } else if let Some(reason) = &state.denied {
            format!("Relay for apps: it turned this app away ({reason}).")
        } else if let Some(error) = &state.error {
            format!("Relay for apps: can't reach it yet ({error}).")
        } else {
            continue;
        };
        out.event(
            json!({"event": "relay-for-apps", "url": state.url, "online": state.online, "denied": state.denied, "error": state.error}),
            &text,
        );
    }
}

/// Which way a transfer went: over QUIC or WebRTC, and for QUIC, whether
/// through the relay for apps at any point, and at the end.
#[derive(Debug, Default, Clone)]
struct Way {
    relayed_ever: bool,
    relayed_last: bool,
    moving_since: Option<Instant>,
}

impl Way {
    fn saw(&mut self, t: &Transfer) {
        self.relayed_ever |= t.relayed;
        self.relayed_last = t.relayed;
        if t.phase == Phase::Moving && self.moving_since.is_none() {
            self.moving_since = Some(Instant::now());
        }
    }

    fn seconds(&self) -> f64 {
        self.moving_since.map_or(0.0, |since| since.elapsed().as_secs_f64())
    }

    fn json(&self, t: &Transfer) -> Value {
        let mut way = json!({
            "event": "way", "sid": t.sid, "over": if t.direct { "quic" } else { "webrtc" },
            "bytes": t.total, "seconds": (self.seconds() * 100.0).round() / 100.0,
        });
        if t.direct {
            way["relayed_ever"] = json!(self.relayed_ever);
            way["relayed_last"] = json!(self.relayed_last);
        }
        way
    }

    fn text(&self, t: &Transfer) -> String {
        let how = match (t.direct, self.relayed_ever, self.relayed_last) {
            (false, ..) => "Over WebRTC",
            (true, false, _) => "Over QUIC, directly",
            (true, true, true) => "Over QUIC, through the relay for apps",
            (true, true, false) => "Over QUIC, through the relay for apps at first, then directly",
        };
        let seconds = self.seconds();
        if seconds > 0.0 {
            let rate = (t.total as f64 / seconds) as u64;
            format!("{how}: {} in {seconds:.1} s ({}/s).", size(t.total), size(rate))
        } else {
            format!("{how}.")
        }
    }
}

/// What's saved of a transfer that arrived whole.
fn show_saved(out: &Out, sid: &str, sink: &yourfile_core::files::SharedSink) {
    let saved: Vec<String> = sink.saved().iter().map(|p| p.display().to_string()).collect();
    out.event(
        json!({"event": "done", "sid": sid, "saved": saved}),
        &format!("Saved:\n  {}", saved.join("\n  ")),
    );
}

/// A folder to save a request's files through (`bytes` of them), or the
/// reason there's none: it can't be made, or its disk hasn't room for them.
fn folder(out: &Out, dir: &std::path::Path, bytes: u64) -> Option<yourfile_core::files::SharedSink> {
    if !has_room(out, dir, bytes) {
        return None;
    }
    match FolderSink::new(dir) {
        Ok(sink) => Some(sink.shared()),
        Err(e) => {
            out.error("folder", &format!("Can't save into {}: {e}", dir.display()));
            None
        }
    }
}

/// Whether `bytes` fit on the disk `dir` is on, with some to spare; said if not.
fn has_room(out: &Out, dir: &std::path::Path, bytes: u64) -> bool {
    match room_for(dir, bytes) {
        Ok(()) => true,
        Err(NoRoom { free, needed }) => {
            out.error(
                "no-room",
                &format!(
                    "Not enough free space in {}: {} to save, {} free. Free some up, then ask for it again.",
                    dir.display(),
                    size(needed),
                    size(free)
                ),
            );
            false
        }
    }
}

/// Lines from stdin, on a thread of its own which the tool doesn't wait for
/// when it leaves: a read of stdin can't be stopped.
fn stdin_lines() -> mpsc::UnboundedReceiver<String> {
    let (lines, rx) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { return };
            if lines.send(line).is_err() {
                return;
            }
        }
    });
    rx
}

/// Connect offline: with no code, invites (prints an invitation, and reads
/// the other device's answer on stdin); with one, joins (prints the answer).
/// Then sends what it was given, or receives.
async fn be_offline(
    out: &Out,
    join: Option<String>,
    name: String,
    mut sending: Option<(Offer, Arc<DiskFiles>)>,
    dir: PathBuf,
    yes: bool,
) -> ExitCode {
    let me = me(name, Vec::new());
    let leave_after_sending = sending.is_some();
    let (events, mut rx) = mpsc::unbounded_channel();
    let made = match &join {
        Some(invitation) => OfflineLink::join(invitation, me, events).await.map_err(|e| match e {
            JoinError::Code(CodeProblem::IsAnswer) => {
                "That's an answer; this needs the other device's invitation.".to_string()
            }
            JoinError::Code(_) => "That isn't a Connect offline code.".to_string(),
            JoinError::Failed(e) => format!("Couldn't start a connection: {e}"),
        }),
        None => OfflineLink::invite(me, events)
            .await
            .map_err(|e| format!("Couldn't start a connection: {e}")),
    };
    let (link, code) = match made {
        Ok(made) => made,
        Err(text) => {
            out.error("offline", &text);
            return ExitCode::FAILURE;
        }
    };
    let kind = if join.is_some() { "answer" } else { "invite" };
    out.event(
        json!({"event": "code", "kind": kind, "code": code}),
        &if join.is_some() {
            format!("Show this answer to the other device:\n{code}")
        } else {
            format!("Show this invitation to the other device, then paste its answer here:\n{code}")
        },
    );
    let mut lines = stdin_lines();
    let mut sinks: std::collections::HashMap<String, yourfile_core::files::SharedSink> = Default::default();
    // What each request offers, in bytes: for an answer that comes later (--json).
    let mut asked: std::collections::HashMap<String, u64> = Default::default();
    let mut sent: Option<String> = None;
    let mut exit = if leave_after_sending {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    };
    let mut shown = Instant::now() - Duration::from_secs(10);
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                None | Some(OfflineEvent::Closed) => {
                    out.event(json!({"event": "closed"}), "The connection is over.");
                    break;
                }
                Some(OfflineEvent::Open) => out.event(json!({"event": "open"}), "Connected."),
                Some(OfflineEvent::Hello { name, device, platform }) => {
                    out.event(
                        json!({"event": "hello", "name": name, "device": device, "platform": platform}),
                        &format!("The other device is {name}."),
                    );
                    if let Some((offer, files)) = sending.take() {
                        // A moment for the other device to put this one on
                        // its screen: what comes sooner is from nobody it knows.
                        tokio::time::sleep(Duration::from_millis(600)).await;
                        sent = Some(link.send(offer, files));
                    }
                }
                Some(OfflineEvent::Request { sid, name, code: sas, offer }) => {
                    show_request(out, &sid, "offline", &name, &sas, &offer, false);
                    asked.insert(sid.clone(), offer.total_size());
                    if offer.files.is_empty() || (out.json && !yes) {
                        continue;
                    }
                    match (yes || ask("Save it? [y/N] ").await).then(|| folder(out, &dir, offer.total_size())).flatten() {
                        Some(sink) => {
                            link.accept(&sid, Box::new(sink.clone()));
                            sinks.insert(sid, sink);
                        }
                        None => link.decline(&sid),
                    }
                }
                Some(OfflineEvent::Transfer(t)) => {
                    show_transfer(out, &t, &mut shown);
                    if !t.phase.finished() {
                        continue;
                    }
                    if t.phase == Phase::Done && let Some(sink) = sinks.remove(&t.sid) {
                        show_saved(out, &t.sid, &sink);
                    }
                    if sent.as_deref() == Some(&t.sid) {
                        if t.phase == Phase::Done {
                            exit = ExitCode::SUCCESS;
                        }
                        break;
                    }
                }
            },
            Some(line) = lines.recv() => {
                let line = line.trim();
                match line.split_once(' ') {
                    Some(("accept", sid)) => match folder(out, &dir, asked.get(sid.trim()).copied().unwrap_or(0)) {
                        Some(sink) => {
                            link.accept(sid.trim(), Box::new(sink.clone()));
                            sinks.insert(sid.trim().to_string(), sink);
                        }
                        None => link.decline(sid.trim()),
                    },
                    Some(("decline", sid)) => link.decline(sid.trim()),
                    _ if line.is_empty() => {}
                    // The other device's answer to this one's invitation.
                    _ => match link.answer(line) {
                        Ok(()) => {}
                        Err(CodeProblem::IsInvite) => out.error("code", "That's an invitation; this needs the other device's answer."),
                        Err(_) => out.error("code", "That isn't a Connect offline code."),
                    },
                }
            }
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    drop(link);
    // A moment for the last frame and the goodbye to leave.
    tokio::time::sleep(Duration::from_millis(1700)).await;
    exit
}

/// How nearby mode answers what's offered.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Answer {
    /// Asks: on the terminal, or a script on stdin (--json).
    Ask,
    /// Takes everything (--yes).
    Yes,
    /// Takes what paired devices send, and turns down the rest (--paired).
    Paired,
}

/// The pairings kept between runs; a file that can't be read stops a run
/// that needs them (--paired), and is only said otherwise.
fn load_state(out: &Out, path: Option<&std::path::Path>, needed: bool) -> Result<State, ExitCode> {
    let Some(path) = path else {
        if needed {
            out.error(
                "state",
                "There's nowhere the pairings are kept: give the file with --state.",
            );
            return Err(ExitCode::from(2));
        }
        return Ok(State::default());
    };
    match State::load(path) {
        Ok(kept) => {
            if needed {
                let names: Vec<&str> = kept.pairings.iter().map(|p| p.name.as_str()).collect();
                let text = if names.is_empty() {
                    "Not paired with any device yet: pair one first (yourfile-cli pair).".to_string()
                } else {
                    format!(
                        "Saving what {} send{}, without asking.{}",
                        names.join(", "),
                        if names.len() == 1 { "s" } else { "" },
                        old_pairings(&kept)
                    )
                };
                out.event(json!({"event": "pairings", "pairings": pairings_json(&kept)}), &text);
            }
            Ok(kept)
        }
        Err(e) if needed => {
            out.error(
                "state",
                &format!("Couldn't read the pairings in {}: {e}", path.display()),
            );
            Err(ExitCode::FAILURE)
        }
        Err(e) => {
            out.error(
                "state",
                &format!(
                    "Couldn't read the pairings in {} ({e}): going on without them.",
                    path.display()
                ),
            );
            Ok(State::default())
        }
    }
}

/// The devices it's paired with, by name (a pairing's key and secret stay
/// in the file), and whether each was paired end to end.
fn pairings_json(kept: &State) -> Vec<Value> {
    kept.pairings
        .iter()
        .map(|p| json!({"name": p.name, "endToEnd": p.secret.is_some()}))
        .collect()
}

/// What to say of pairings made with an older version, if there are any:
/// their files ask first, so --paired turns them down.
fn old_pairings(kept: &State) -> String {
    let old: Vec<&str> = kept
        .pairings
        .iter()
        .filter(|p| p.secret.is_none())
        .map(|p| p.name.as_str())
        .collect();
    if old.is_empty() {
        String::new()
    } else {
        format!(
            " Paired with an older version, {} ask{} first: pair again to change that.",
            old.join(", "),
            if old.len() == 1 { "s" } else { "" }
        )
    }
}

/// A pairing code as typed: six digits, in Persian or Arabic ones too, with
/// spaces or a dash between them as it's shown.
fn pairing_code(typed: &str) -> Option<String> {
    let mut digits = String::new();
    for c in typed.trim().chars() {
        let digit = match c {
            '0'..='9' => c as u32 - '0' as u32,
            '\u{06f0}'..='\u{06f9}' => c as u32 - 0x06f0,
            '\u{0660}'..='\u{0669}' => c as u32 - 0x0660,
            ' ' | '-' | '\u{00a0}' => continue,
            _ => return None,
        };
        digits.push(char::from_digit(digit, 10)?);
    }
    (digits.len() == 6).then_some(digits)
}

/// Pairs with another device, and keeps the pairing; or lists or forgets them.
#[allow(clippy::too_many_arguments)]
async fn pair(
    out: &Out,
    state: Option<PathBuf>,
    code: Option<String>,
    name: String,
    site: &str,
    list: bool,
    forget: Option<String>,
) -> ExitCode {
    let Some(path) = state else {
        out.error(
            "state",
            "There's nowhere to keep the pairing: give a file with --state.",
        );
        return ExitCode::from(2);
    };
    let mut kept = match State::load(&path) {
        Ok(kept) => kept,
        Err(e) => {
            out.error(
                "state",
                &format!("Couldn't read the pairings in {}: {e}", path.display()),
            );
            return ExitCode::FAILURE;
        }
    };
    if list {
        let names: Vec<&str> = kept.pairings.iter().map(|p| p.name.as_str()).collect();
        let text = if names.is_empty() {
            "Not paired with any device.".to_string()
        } else {
            format!("Paired with {}.{}", names.join(", "), old_pairings(&kept))
        };
        out.event(json!({"event": "pairings", "pairings": pairings_json(&kept)}), &text);
        return ExitCode::SUCCESS;
    }
    if let Some(which) = forget {
        let gone = kept.forget(&which);
        if gone == 0 {
            out.error("not-paired", &format!("Not paired with a device called {which}."));
            return ExitCode::FAILURE;
        }
        if let Err(e) = kept.save(&path) {
            out.error(
                "state",
                &format!("Couldn't save the pairings in {}: {e}", path.display()),
            );
            return ExitCode::FAILURE;
        }
        out.event(
            json!({"event": "forgotten", "count": gone}),
            &format!("Forgot {gone} pairing{}.", if gone == 1 { "" } else { "s" }),
        );
        return ExitCode::SUCCESS;
    }
    let code = match code.as_deref().map(pairing_code) {
        Some(None) => {
            out.error("code", "A pairing code is six digits.");
            return ExitCode::from(2);
        }
        Some(code) => code,
        None => None,
    };
    let (events, mut rx) = mpsc::unbounded_channel();
    let near = nearby(site, me(name, kept.pairs()), events);
    let mut asked = false;
    // Whether the codes match: asked on the terminal, or a script answers on stdin (--json).
    let can_ask = out.json || std::io::stdin().is_terminal();
    let mut answers = if can_ask {
        stdin_lines()
    } else {
        mpsc::unbounded_channel().1
    };
    let mut comparing = false;
    let result = loop {
        tokio::select! {
            event = rx.recv() => match event {
                None => break ExitCode::FAILURE,
                Some(NearbyEvent::Status(Status::Online)) if !asked => {
                    asked = true;
                    match &code {
                        Some(code) => near.pair_join(code),
                        None => near.pair_start(),
                    }
                }
                Some(NearbyEvent::Status(Status::Offline)) => {
                    out.event(json!({"event": "status", "status": "offline"}), "Can't reach the server; trying again.")
                }
                Some(NearbyEvent::PairCode { code, expires_in }) => {
                    let shown = if code.len() == 6 { format!("{} {}", &code[..3], &code[3..]) } else { code.clone() };
                    out.event(
                        json!({"event": "pair-code", "code": code, "expiresIn": expires_in}),
                        &format!(
                            "On the other device, under Pair a device, type {shown}. It works for {} minutes.",
                            expires_in.div_ceil(60)
                        ),
                    );
                }
                // Still agreeing on what to show.
                Some(NearbyEvent::PairCheck { code: shown, .. }) if shown.is_empty() => {}
                Some(NearbyEvent::PairCheck { name: with, code: shown }) => {
                    out.event(
                        json!({"event": "pair-check", "name": with, "code": shown}),
                        &format!("Pairing with {with}. This device shows {shown}."),
                    );
                    if !can_ask {
                        near.pair_cancel();
                        out.error(
                            "pair",
                            "Couldn't ask whether the codes match: run it in a terminal, or with --json and answer on stdin.",
                        );
                        break ExitCode::FAILURE;
                    }
                    comparing = true;
                    if !out.json {
                        eprint!("Does {with} show {shown} too? [y/N] ");
                    }
                }
                Some(NearbyEvent::Paired { key, name: with, secret }) => {
                    let end_to_end = secret.is_some();
                    kept.add(key, with.clone(), secret.as_ref().map(secret_text));
                    if let Err(e) = kept.save(&path) {
                        out.error("state", &format!("Couldn't save the pairing in {}: {e}", path.display()));
                        break ExitCode::FAILURE;
                    }
                    let text = if end_to_end {
                        format!("Paired with {with}.")
                    } else {
                        format!("Paired with {with}, which has an older version: what it sends asks first, until the two pair again.")
                    };
                    out.event(json!({"event": "paired", "name": with, "endToEnd": end_to_end}), &text);
                    break ExitCode::SUCCESS;
                }
                Some(NearbyEvent::PairError(reason)) => {
                    out.error("pair", &format!("Couldn't pair: {reason}"));
                    break ExitCode::FAILURE;
                }
                Some(NearbyEvent::PairEnded { cancelled }) => {
                    let text = if cancelled {
                        "Pairing was cancelled on the other device."
                    } else {
                        "Pairing didn't finish. Try again."
                    };
                    out.error("pair", text);
                    break ExitCode::FAILURE;
                }
                _ => {}
            },
            Some(answer) = answers.recv(), if comparing => {
                comparing = false;
                if matches!(answer.trim().to_lowercase().as_str(), "y" | "yes" | "confirm") {
                    near.pair_confirm();
                    out.event(json!({"event": "pair-confirmed"}), "Confirmed here: now on the other device too.");
                } else {
                    near.pair_cancel();
                    out.error("pair", "Cancelled: not paired.");
                    break ExitCode::FAILURE;
                }
            }
            _ = tokio::signal::ctrl_c() => {
                near.pair_cancel();
                break ExitCode::FAILURE;
            }
        }
    };
    drop(near);
    // A moment for the goodbye to leave.
    tokio::time::sleep(Duration::from_millis(300)).await;
    result
}

fn me(name: String, pairs: Vec<PairKey>) -> Me {
    Me {
        name,
        device: "desktop".into(),
        platform: match std::env::consts::OS {
            "macos" => "mac",
            "windows" => "windows",
            _ => "linux",
        }
        .into(),
        pairs,
    }
}

/// Takes a request's files into the folder.
fn accept(
    out: &Out,
    near: &yourfile_core::nearby::Nearby,
    sid: &str,
    dir: &std::path::Path,
    bytes: u64,
    sinks: &mut std::collections::HashMap<String, yourfile_core::files::SharedSink>,
) {
    match folder(out, dir, bytes) {
        Some(sink) => {
            near.accept(sid, Box::new(sink.clone()));
            sinks.insert(sid.to_string(), sink);
        }
        None => near.decline(sid),
    }
}

fn peer_json(peer: &Peer) -> Value {
    json!({
        "id": peer.id, "name": peer.name, "device": peer.device, "platform": peer.platform,
        "via": peer.via, "room": peer.room, "v": peer.speaks.v, "caps": peer.speaks.caps, "direct": peer.direct, "p2p": peer.p2p,
    })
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
                                   "arrived": peer.arrived, "total": peer.total, "reconnecting": peer.reconnecting,
                                   "lanes": peer.lanes}),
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
                    if !has_room(out, &dir, offer.total_size()) {
                        receiving.decline();
                    } else if yes || ask("Save it? [y/N] ").await {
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
                Some(ReceiveEvent::Lanes(open)) => out.event(json!({"event": "lanes", "open": open}), ""),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_codes_as_typed() {
        assert_eq!(pairing_code("123456").as_deref(), Some("123456"));
        assert_eq!(pairing_code(" 123 456 ").as_deref(), Some("123456"));
        assert_eq!(pairing_code("123-456").as_deref(), Some("123456"));
        // Persian and Arabic digits, as a phone's keyboard may type them.
        assert_eq!(pairing_code("۱۲۳۴۵۶").as_deref(), Some("123456"));
        assert_eq!(pairing_code("١٢٣٤٥٦").as_deref(), Some("123456"));
        assert_eq!(pairing_code("12345"), None);
        assert_eq!(pairing_code("1234567"), None);
        assert_eq!(pairing_code("12a456"), None);
        assert_eq!(pairing_code(""), None);
    }

    fn transfer(phase: Phase, direct: bool, relayed: bool) -> Transfer {
        Transfer {
            sid: "s".into(),
            peer: "p".into(),
            outgoing: true,
            phase,
            code: String::new(),
            moved: 0,
            arrived: 0,
            total: 1000,
            reconnecting: false,
            problem: None,
            direct,
            relayed,
            lanes: 0,
        }
    }

    fn way_of(steps: &[(Phase, bool, bool)]) -> (Way, Transfer) {
        let mut way = Way::default();
        for (phase, direct, relayed) in steps {
            way.saw(&transfer(*phase, *direct, *relayed));
        }
        let last = steps.last().unwrap();
        (way, transfer(last.0, last.1, last.2))
    }

    #[test]
    fn which_way_it_went() {
        use Phase::*;
        let said = |steps: &[(Phase, bool, bool)]| {
            let (way, t) = way_of(steps);
            (
                way.text(&t)
                    .split(':')
                    .next()
                    .unwrap()
                    .trim_end_matches('.')
                    .to_string(),
                way.json(&t),
            )
        };
        let (text, json) = said(&[
            (Connecting, true, false),
            (Connecting, true, true),
            (Moving, true, true),
            (Done, true, true),
        ]);
        assert_eq!(text, "Over QUIC, through the relay for apps");
        assert_eq!(
            (
                json["over"].as_str(),
                json["relayed_ever"].as_bool(),
                json["relayed_last"].as_bool()
            ),
            (Some("quic"), Some(true), Some(true))
        );
        let (text, json) = said(&[
            (Connecting, true, true),
            (Moving, true, true),
            (Moving, true, false),
            (Done, true, false),
        ]);
        assert_eq!(text, "Over QUIC, through the relay for apps at first, then directly");
        assert_eq!(
            (json["relayed_ever"].as_bool(), json["relayed_last"].as_bool()),
            (Some(true), Some(false))
        );
        let (text, _) = said(&[(Connecting, true, false), (Moving, true, false), (Done, true, false)]);
        assert_eq!(text, "Over QUIC, directly");
        let (text, json) = said(&[(Connecting, false, false), (Moving, false, false), (Done, false, false)]);
        assert_eq!(text, "Over WebRTC");
        assert_eq!(json["over"].as_str(), Some("webrtc"));
        assert!(json.get("relayed_ever").is_none());
    }
}
