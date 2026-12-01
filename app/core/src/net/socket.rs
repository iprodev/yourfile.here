//! One signaling WebSocket to the server (docs/PROTOCOL.md, "The server").

use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

/// The app pings the server this often, and counts the socket as dead after
/// this long without hearing anything (a phone that changed networks can keep
/// a dead socket "open" for minutes).
pub const HEARTBEAT: Duration = Duration::from_secs(20);
pub const SILENCE: Duration = Duration::from_secs(45);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug)]
pub enum SocketEvent {
    /// A message from the server (not a pong).
    Message(Value),
    /// The socket closed, or went silent too long. `unexpected` is false when we closed it.
    Closed { unexpected: bool },
}

enum Out {
    Text(String),
    Close,
}

/// Sends to the server; events come on the receiver [`connect`] returns.
#[derive(Clone)]
pub struct Socket {
    tx: mpsc::UnboundedSender<Out>,
}

impl Socket {
    pub fn send(&self, message: &Value) {
        let _ = self.tx.send(Out::Text(message.to_string()));
    }

    /// Closes the socket; its events end with `Closed { unexpected: false }`.
    pub fn close(&self) {
        let _ = self.tx.send(Out::Close);
    }
}

/// Opens `/ws?…` on the site: `query` is what follows the `?`.
pub async fn connect(
    origin: &str,
    path: &str,
    query: &[(&str, &str)],
) -> Result<(Socket, mpsc::UnboundedReceiver<SocketEvent>), String> {
    let base = if let Some(rest) = origin.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = origin.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err(format!("not a web address: {origin}"));
    };
    let query: Vec<String> = query.iter().map(|(k, v)| format!("{k}={}", encode(v))).collect();
    let url = format!("{base}{path}?{}", query.join("&"));
    let (ws, _) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(url.as_str()))
        .await
        .map_err(|_| "the server didn't answer".to_string())?
        .map_err(|e| format!("couldn't reach the server: {e}"))?;
    let (mut sink, mut stream) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Out>();
    let (events, events_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut heard = Instant::now();
        let mut beat = tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
        let unexpected = loop {
            tokio::select! {
                out = rx.recv() => match out {
                    Some(Out::Text(text)) => {
                        if sink.send(Message::text(text)).await.is_err() {
                            break true;
                        }
                    }
                    Some(Out::Close) | None => {
                        let _ = sink.close().await;
                        break false;
                    }
                },
                incoming = stream.next() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        heard = Instant::now();
                        let Ok(message) = serde_json::from_str::<Value>(&text) else { continue };
                        if message["type"] != "pong" && events.send(SocketEvent::Message(message)).is_err() {
                            let _ = sink.close().await;
                            break false;
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break true,
                    Some(Ok(_)) => heard = Instant::now(),
                },
                _ = beat.tick() => {
                    if heard.elapsed() > SILENCE {
                        break true;
                    }
                    if sink.send(Message::text(json!({"type": "ping"}).to_string())).await.is_err() {
                        break true;
                    }
                }
            }
        };
        let _ = events.send(SocketEvent::Closed { unexpected });
    });
    Ok((Socket { tx }, events_rx))
}

/// A query value, percent-encoded.
fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}
