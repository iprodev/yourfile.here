//! Connect offline (the web app's `lib/nearby/offline.ts`): two devices on
//! one Wi-Fi or hotspot connect without the server by showing each other a
//! code, as a QR code or as text.
//!
//! The inviting device shows an invitation (its ICE credentials, certificate
//! fingerprint and local addresses); the other reads it and shows its answer;
//! the inviter reads that. The result is a direct connection with a small
//! control channel, which then does the server's job for this pair: who's
//! there, and the signals for each transfer. Transfers run exactly as in
//! nearby mode (same code on both screens), each on a connection of its own.
//!
//! Only what a connection needs goes into a code, so it stays small enough
//! to scan; the session description is rebuilt from it on the other side.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionEventHandler, RTCIceGatheringState, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState, RTCSessionDescription,
};

use crate::nearby::{Me, Over, SessionEvent, SessionIn, Start, Tell, Transfer, start};
use crate::net::ice::IceConfig;
use crate::net::peer;
use crate::offer::Offer;
use crate::transfer::{Sink, Source};

const PREFIX: &str = "YF1";
/// How long a code waits for this device's addresses.
const GATHER: Duration = Duration::from_secs(3);
const MAX_CANDIDATES: usize = 5;
/// Until the other side's hello arrives, ours is repeated this often: a
/// message sent the moment a channel opens can be lost.
const GREET_EVERY: Duration = Duration::from_millis(700);
const GREET_TRIES: u32 = 30;
const CONTROL: &str = "yourfile-offline";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeKind {
    Invite,
    Answer,
}

/// Which of the two codes a text is, if it's one at all.
pub fn code_kind(code: &str) -> Option<CodeKind> {
    let mut parts = code.trim().split('|');
    if parts.next() != Some(PREFIX) {
        return None;
    }
    match parts.next() {
        Some("o") => Some(CodeKind::Invite),
        Some("a") => Some(CodeKind::Answer),
        _ => None,
    }
}

/// What's wrong with a code that was read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeProblem {
    /// Not one of these codes, or not a whole one.
    NotOurs,
    /// An invitation where an answer was wanted.
    IsInvite,
    /// An answer where an invitation was wanted.
    IsAnswer,
}

#[derive(Debug)]
pub enum JoinError {
    Code(CodeProblem),
    Failed(String),
}

#[derive(Debug)]
pub enum OfflineEvent {
    /// The two are connected.
    Open,
    /// Who's on the other side.
    Hello {
        name: String,
        device: String,
        platform: String,
    },
    /// The other device wants to send this: answer with `accept` or `decline`.
    Request {
        sid: String,
        name: String,
        code: String,
        offer: Offer,
    },
    Transfer(Transfer),
    /// The connection is over: it never formed, it broke, or either side left.
    Closed,
}

/// A connection made offline. Dropping it leaves.
pub struct OfflineLink {
    inputs: mpsc::UnboundedSender<In>,
}

impl OfflineLink {
    /// Starts a connection: the link, and the invitation to show the other device.
    pub async fn invite(me: Me, events: mpsc::UnboundedSender<OfflineEvent>) -> Result<(OfflineLink, String), String> {
        let (inputs, rx) = mpsc::unbounded_channel();
        let (pc, gathered) = connection(&inputs).await?;
        let control = pc.create_data_channel(CONTROL, None).await.map_err(|e| e.to_string())?;
        let offer = pc.create_offer(None).await.map_err(|e| e.to_string())?;
        pc.set_local_description(offer).await.map_err(|e| e.to_string())?;
        let code = pack('o', &described(&pc, &gathered).await)?;
        let mut link = Link::new(pc, me, events, inputs.clone());
        link.attach(control);
        tokio::spawn(link.run(rx));
        Ok((OfflineLink { inputs }, code))
    }

    /// Joins the device that showed `invitation`: the link, and the answer to show it.
    pub async fn join(
        invitation: &str,
        me: Me,
        events: mpsc::UnboundedSender<OfflineEvent>,
    ) -> Result<(OfflineLink, String), JoinError> {
        let sdp = unpack(invitation, 'o').map_err(JoinError::Code)?;
        let failed = |e: String| JoinError::Failed(e);
        let (inputs, rx) = mpsc::unbounded_channel();
        let (pc, gathered) = connection(&inputs).await.map_err(failed)?;
        let offer = RTCSessionDescription::offer(sdp).map_err(|e| failed(e.to_string()))?;
        pc.set_remote_description(offer)
            .await
            .map_err(|e| failed(e.to_string()))?;
        let answer = pc.create_answer(None).await.map_err(|e| failed(e.to_string()))?;
        pc.set_local_description(answer)
            .await
            .map_err(|e| failed(e.to_string()))?;
        let code = pack('a', &described(&pc, &gathered).await).map_err(failed)?;
        let link = Link::new(pc, me, events, inputs.clone());
        tokio::spawn(link.run(rx));
        Ok((OfflineLink { inputs }, code))
    }

    /// The inviting side reads the other device's answer.
    pub fn answer(&self, answer: &str) -> Result<(), CodeProblem> {
        let sdp = unpack(answer, 'a')?;
        let _ = self.inputs.send(In::Answer(sdp));
        Ok(())
    }

    /// Offers files (and a message) to the other device; returns the transfer's id.
    pub fn send(&self, offer: Offer, source: Arc<dyn Source>) -> String {
        let sid: String = crate::random::<8>().iter().map(|b| format!("{b:02x}")).collect();
        let _ = self.inputs.send(In::Send(sid.clone(), offer, source));
        sid
    }

    pub fn accept(&self, sid: &str, sink: Box<dyn Sink>) {
        let _ = self.inputs.send(In::To(sid.to_string(), SessionIn::Accept(sink)));
    }

    pub fn decline(&self, sid: &str) {
        let _ = self.inputs.send(In::To(sid.to_string(), SessionIn::Decline));
    }

    pub fn cancel(&self, sid: &str) {
        let _ = self.inputs.send(In::To(sid.to_string(), SessionIn::Cancel));
    }
}

impl Drop for OfflineLink {
    fn drop(&mut self) {
        let _ = self.inputs.send(In::Close);
    }
}

enum In {
    State(RTCPeerConnectionState),
    /// A channel the other side opened: the control channel, on the joining side.
    Channel(Arc<dyn DataChannel>),
    Control(DataChannelEvent),
    Answer(String),
    Greet,
    Send(String, Offer, Arc<dyn Source>),
    To(String, SessionIn),
    /// A transfer's signal, to send to the other device.
    Signal(Value),
    Ended(String),
    Close,
}

struct Handler {
    inputs: mpsc::UnboundedSender<In>,
    gathered: Arc<Notify>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, _event: RTCPeerConnectionIceEvent) {}

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            self.gathered.notify_one();
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.inputs.send(In::State(state));
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        let _ = self.inputs.send(In::Channel(dc));
    }
}

/// A connection that uses this device's own addresses and nothing else: no
/// server is asked for anything.
async fn connection(inputs: &mpsc::UnboundedSender<In>) -> Result<(Arc<dyn PeerConnection>, Arc<Notify>), String> {
    let gathered = Arc::new(Notify::new());
    let handler = Arc::new(Handler {
        inputs: inputs.clone(),
        gathered: gathered.clone(),
    });
    Ok((peer::build(&[], handler).await?, gathered))
}

/// The local description once every address is in it (or after a few seconds).
async fn described(pc: &Arc<dyn PeerConnection>, gathered: &Notify) -> String {
    let _ = tokio::time::timeout(GATHER, gathered.notified()).await;
    pc.local_description().await.map(|d| d.sdp).unwrap_or_default()
}

/// The connection and what goes over its control channel.
struct Link {
    pc: Arc<dyn PeerConnection>,
    me: Me,
    tag: String,
    events: mpsc::UnboundedSender<OfflineEvent>,
    inputs: mpsc::UnboundedSender<In>,
    control: Option<Arc<dyn DataChannel>>,
    opened: bool,
    heard: bool,
    greets: u32,
    /// The other device's name, for requests.
    name: String,
    transfers: HashMap<String, mpsc::UnboundedSender<SessionIn>>,
    over: Over,
    config: Arc<tokio::sync::Mutex<IceConfig>>,
    ended: bool,
}

impl Link {
    fn new(
        pc: Arc<dyn PeerConnection>,
        me: Me,
        events: mpsc::UnboundedSender<OfflineEvent>,
        inputs: mpsc::UnboundedSender<In>,
    ) -> Link {
        Link {
            pc,
            me,
            tag: crate::random::<8>().iter().map(|b| format!("{b:02x}")).collect(),
            events,
            inputs,
            control: None,
            opened: false,
            heard: false,
            greets: 0,
            name: String::new(),
            transfers: HashMap::new(),
            over: Over::default(),
            config: Arc::new(tokio::sync::Mutex::new(IceConfig::default())),
            ended: false,
        }
    }

    fn attach(&mut self, dc: Arc<dyn DataChannel>) {
        let reader = dc.clone();
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            while let Some(event) = reader.poll().await {
                if inputs.send(In::Control(event)).is_err() {
                    return;
                }
            }
            let _ = inputs.send(In::Control(DataChannelEvent::OnClose));
        });
        self.control = Some(dc);
    }

    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<In>) {
        while !self.ended {
            let Some(input) = rx.recv().await else { break };
            match input {
                In::State(RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed) => self.end(),
                In::State(_) => {}
                In::Channel(dc) => {
                    if self.control.is_none() {
                        self.attach(dc);
                    }
                }
                In::Control(DataChannelEvent::OnOpen) => self.on_open().await,
                In::Control(DataChannelEvent::OnMessage(message)) => {
                    if message.is_string
                        && let Ok(message) = serde_json::from_slice::<Value>(&message.data)
                    {
                        self.on_message(message).await;
                    }
                }
                In::Control(DataChannelEvent::OnClose) => self.end(),
                In::Control(_) => {}
                In::Answer(sdp) => {
                    let set = match RTCSessionDescription::answer(sdp) {
                        Ok(answer) => self.pc.set_remote_description(answer).await.map_err(|e| e.to_string()),
                        Err(e) => Err(e.to_string()),
                    };
                    if let Err(e) = set {
                        log::warn!("the answer didn't take: {e}");
                        self.end();
                    }
                }
                In::Greet => {
                    if !self.heard && self.greets < GREET_TRIES {
                        self.greet(true).await;
                        self.greet_later();
                    }
                }
                In::Send(sid, offer, source) => self.start(sid, Some((offer, source)), None),
                In::To(sid, input) => {
                    if let Some(transfer) = self.transfers.get(&sid) {
                        let _ = transfer.send(input);
                    }
                }
                In::Signal(data) => self.say(&json!({ "t": "signal", "data": data })).await,
                In::Ended(sid) => {
                    self.transfers.remove(&sid);
                    self.over.add(sid);
                }
                In::Close => {
                    self.say(&json!({ "t": "bye" })).await;
                    for transfer in self.transfers.values() {
                        let _ = transfer.send(SessionIn::Cancel);
                    }
                    self.end();
                }
            }
        }
        if let Some(control) = self.control.take() {
            let _ = control.close().await;
        }
        let _ = self.pc.close().await;
    }

    async fn on_open(&mut self) {
        if self.opened {
            return;
        }
        self.opened = true;
        let _ = self.events.send(OfflineEvent::Open);
        self.greet(true).await;
        self.greet_later();
    }

    fn greet_later(&mut self) {
        self.greets += 1;
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(GREET_EVERY).await;
            let _ = inputs.send(In::Greet);
        });
    }

    /// This device, to the other; `ask` for its hello back.
    async fn greet(&mut self, ask: bool) {
        let mut hello =
            json!({ "t": "hello", "name": self.me.name, "device": self.me.device, "tag": self.tag, "ask": ask });
        if !self.me.platform.is_empty() {
            hello["platform"] = json!(self.me.platform);
        }
        self.say(&hello).await;
    }

    async fn say(&mut self, message: &Value) {
        if self.opened
            && let Some(control) = &self.control
            && let Err(e) = control.send_text(&message.to_string()).await
        {
            log::debug!("control: {e}");
        }
    }

    async fn on_message(&mut self, message: Value) {
        match message["t"].as_str().unwrap_or_default() {
            "hello" => {
                let Some(name) = message["name"].as_str() else { return };
                let name: String = name.trim().chars().take(40).collect();
                // Said again (it answers ours, or it was renamed): told once per name.
                let news = !self.heard || name != self.name;
                self.heard = true;
                self.name = name;
                if message["ask"] == true {
                    self.greet(false).await;
                }
                if news {
                    let text = |key: &str| message[key].as_str().unwrap_or_default().to_string();
                    let _ = self.events.send(OfflineEvent::Hello {
                        name: self.name.clone(),
                        device: text("device"),
                        platform: text("platform"),
                    });
                }
            }
            "signal" => {
                let mut data = message["data"].clone();
                let Some(sid) = data["sid"].as_str().map(str::to_string) else {
                    return;
                };
                if let Some(fields) = data.as_object_mut() {
                    fields.remove("sid");
                }
                if let Some(transfer) = self.transfers.get(&sid) {
                    let _ = transfer.send(SessionIn::Signal(data));
                } else if self.over.has(&sid) {
                    // Over here: the other side is told so (and never told back).
                    if data["gone"] != true {
                        let _ = self.inputs.send(In::Signal(json!({ "sid": sid, "gone": true })));
                    }
                } else if data.get("lane").is_none() && data["sdp"]["type"] == "offer" && self.transfers.len() < 16 {
                    // A new transfer starts with its offer. (One on a channel
                    // of this connection would start with "open", which only a
                    // side that says it takes them is sent; this one doesn't.)
                    self.start(sid, None, Some(data));
                }
            }
            "bye" => self.end(),
            _ => {}
        }
    }

    /// A transfer with the other device, on a connection of its own whose
    /// signals go over this one.
    fn start(&mut self, sid: String, giving: Option<(Offer, Arc<dyn Source>)>, first: Option<Value>) {
        let inputs = self.inputs.clone();
        let id = sid.clone();
        let signal: peer::Signal = Arc::new(move |mut data: Value| {
            data["sid"] = json!(id);
            let _ = inputs.send(In::Signal(data));
        });
        let events = self.events.clone();
        let inputs = self.inputs.clone();
        let tell: Tell = Arc::new(move |event| match event {
            SessionEvent::Request {
                sid, name, code, offer, ..
            } => {
                let _ = events.send(OfflineEvent::Request { sid, name, code, offer });
            }
            SessionEvent::Transfer(transfer) => {
                let _ = events.send(OfflineEvent::Transfer(transfer));
            }
            SessionEvent::Ended(sid) => {
                let _ = inputs.send(In::Ended(sid));
            }
            // Only a transfer over QUIC says so, and none goes that way here.
            SessionEvent::Unreachable { .. } => {}
        });
        let transfer = start(
            Start {
                sid: sid.clone(),
                with: "offline".into(),
                name: self.name.clone(),
                // The two found each other by their local addresses.
                near: true,
                giving,
                origin: String::new(),
                config: self.config.clone(),
                fixed: true,
                signal,
                // Pairings are between devices the server lists: nothing to prove here.
                proof: None,
                secrets: Default::default(),
                tell,
            },
            first,
        );
        self.transfers.insert(sid, transfer);
    }

    fn end(&mut self) {
        if !self.ended {
            self.ended = true;
            let _ = self.events.send(OfflineEvent::Closed);
        }
    }
}

/// What a session description says after `name` on its first line that starts with it.
fn line<'a>(sdp: &'a str, name: &str) -> Result<&'a str, String> {
    sdp.lines()
        .find_map(|l| l.strip_prefix(name))
        .map(str::trim)
        .ok_or_else(|| format!("no {name} in the description"))
}

/// A code from this side's description: only what the other side needs to
/// rebuild one that connects.
fn pack(kind: char, sdp: &str) -> Result<String, String> {
    let ufrag = line(sdp, "a=ice-ufrag:")?;
    let pwd = line(sdp, "a=ice-pwd:")?;
    let print = sdp
        .lines()
        .find(|l| l.to_ascii_lowercase().starts_with("a=fingerprint:sha-256 "))
        .map(|l| l["a=fingerprint:sha-256 ".len()..].trim())
        .ok_or("no fingerprint in the description")?;
    let print: Vec<u8> = print
        .split(':')
        .map(|pair| u8::from_str_radix(pair, 16))
        .collect::<Result<_, _>>()
        .map_err(|_| "a fingerprint that isn't hex")?;
    let setup = match line(sdp, "a=setup:")? {
        "actpass" => 'p',
        "active" => 'a',
        "passive" => 's',
        other => return Err(format!("setup:{other}")),
    };
    let mid = line(sdp, "a=mid:")?;
    let candidates = pick_candidates(sdp);
    if candidates.is_empty() {
        return Err("no address to connect to".into());
    }
    Ok([
        PREFIX,
        &kind.to_string(),
        ufrag,
        pwd,
        &URL_SAFE_NO_PAD.encode(print),
        &setup.to_string(),
        mid,
        &candidates.join(","),
    ]
    .join("|"))
}

/// The addresses worth putting in a code, best first: local before public,
/// IPv4 before IPv6 (which home networks route less reliably), a real address
/// before a `.local` name. A code only has room for a few.
fn pick_candidates(sdp: &str) -> Vec<String> {
    let mut found: Vec<(u8, usize, String)> = Vec::new();
    for l in sdp.lines() {
        let Some(body) = l.strip_prefix("a=candidate:") else {
            continue;
        };
        let fields: Vec<&str> = body.split(' ').collect();
        // <foundation> <component> <transport> <priority> <address> <port> typ <type> …
        if fields.len() < 8 || fields[1] != "1" || !fields[2].eq_ignore_ascii_case("udp") || fields[6] != "typ" {
            continue;
        }
        let (address, port, kind) = (fields[4], fields[5], fields[7].to_ascii_lowercase());
        if kind != "host" && kind != "srflx" {
            continue;
        }
        let entry = format!("{address} {port}");
        if address.to_ascii_lowercase().starts_with("fe80:") || found.iter().any(|(_, _, e)| *e == entry) {
            continue;
        }
        let rank = if kind == "srflx" { 4 } else { 0 }
            + if address.contains(':') { 2 } else { 0 }
            + if address.ends_with(".local") { 1 } else { 0 };
        found.push((rank, found.len(), entry));
    }
    found.sort();
    found
        .into_iter()
        .take(MAX_CANDIDATES)
        .map(|(_, _, entry)| entry)
        .collect()
}

fn all(text: &str, range: std::ops::RangeInclusive<usize>, allowed: impl Fn(char) -> bool) -> bool {
    range.contains(&text.chars().count()) && text.chars().all(allowed)
}

/// Rebuilds a session description from a code. Everything is checked: a code
/// is something anyone can show.
fn unpack(code: &str, expect: char) -> Result<String, CodeProblem> {
    let parts: Vec<&str> = code.trim().split('|').collect();
    if parts.len() != 8 || parts[0] != PREFIX {
        return Err(CodeProblem::NotOurs);
    }
    let (kind, ufrag, pwd, print, setup, mid, list) =
        (parts[1], parts[2], parts[3], parts[4], parts[5], parts[6], parts[7]);
    if kind != expect.to_string() {
        return Err(match kind {
            "o" => CodeProblem::IsInvite,
            "a" => CodeProblem::IsAnswer,
            _ => CodeProblem::NotOurs,
        });
    }
    let ice = |c: char| c.is_ascii_alphanumeric() || c == '+' || c == '/';
    let print = (print.len() == 43)
        .then(|| URL_SAFE_NO_PAD.decode(print).ok())
        .flatten()
        .filter(|p| p.len() == 32);
    let setup = match setup {
        "p" => Some("actpass"),
        "a" => Some("active"),
        "s" => Some("passive"),
        _ => None,
    };
    let candidates: Vec<Vec<&str>> = list.split(',').map(|c| c.split(' ').collect()).collect();
    let addresses = candidates.len() <= MAX_CANDIDATES
        && candidates.iter().all(|c| {
            c.len() == 2
                && all(c[0], 2..=64, |ch| {
                    ch.is_ascii_alphanumeric() || matches!(ch, '.' | ':' | '-')
                })
                && all(c[1], 1..=5, |ch| ch.is_ascii_digit())
                && c[1].parse::<u32>().is_ok_and(|port| port > 0 && port < 65536)
        });
    let (Some(print), Some(setup)) = (print, setup) else {
        return Err(CodeProblem::NotOurs);
    };
    if !all(ufrag, 4..=256, ice)
        || !all(pwd, 4..=256, ice)
        || !all(mid, 1..=16, |c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        || !addresses
    {
        return Err(CodeProblem::NotOurs);
    }
    let print: Vec<String> = print.iter().map(|b| format!("{b:02X}")).collect();
    let mut lines = vec![
        "v=0".to_string(),
        "o=- 4611731400430051336 2 IN IP4 127.0.0.1".into(),
        "s=-".into(),
        "t=0 0".into(),
        format!("a=group:BUNDLE {mid}"),
        "a=msid-semantic: WMS".into(),
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel".into(),
        "c=IN IP4 0.0.0.0".into(),
        format!("a=ice-ufrag:{ufrag}"),
        format!("a=ice-pwd:{pwd}"),
        "a=ice-options:trickle".into(),
        format!("a=fingerprint:sha-256 {}", print.join(":")),
        format!("a=setup:{setup}"),
        format!("a=mid:{mid}"),
        "a=sctp-port:5000".into(),
        "a=max-message-size:262144".into(),
    ];
    for (i, c) in candidates.iter().enumerate() {
        lines.push(format!(
            "a=candidate:{} 1 udp {} {} {} typ host generation 0",
            i + 1,
            2122260223 - i as u32,
            c[0],
            c[1]
        ));
    }
    lines.push("a=end-of-candidates".into());
    lines.push(String::new());
    Ok(lines.join("\r\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SDP: &str = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\n\
        m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\n\
        a=candidate:1 1 udp 2130706431 fe80::1 5000 typ host\r\n\
        a=candidate:2 1 udp 2130706431 2001:db8::5 5001 typ host\r\n\
        a=candidate:3 1 udp 1694498815 203.0.113.7 5002 typ srflx raddr 192.168.1.20 rport 5003\r\n\
        a=candidate:4 1 udp 2130706431 192.168.1.20 5003 typ host\r\n\
        a=candidate:4 1 udp 2130706431 192.168.1.20 5003 typ host\r\n\
        a=candidate:5 2 udp 2130706431 192.168.1.21 5004 typ host\r\n\
        a=candidate:6 1 tcp 2130706431 192.168.1.22 9 typ host tcptype active\r\n\
        a=ice-ufrag:AbCd\r\na=ice-pwd:0123456789abcdefABCDEF+/\r\na=ice-options:trickle\r\n\
        a=fingerprint:sha-256 00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:FF\r\n\
        a=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\n";

    #[test]
    fn a_code_and_back() {
        let code = pack('o', SDP).unwrap();
        // Local IPv4 first, then IPv6, then the public one; link-local, the
        // second component, TCP and the repeat are left out.
        assert_eq!(
            code,
            "YF1|o|AbCd|0123456789abcdefABCDEF+/|AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHv8|p|0|192.168.1.20 5003,2001:db8::5 5001,203.0.113.7 5002"
        );
        assert_eq!(code_kind(&code), Some(CodeKind::Invite));
        let sdp = unpack(&code, 'o').unwrap();
        assert!(sdp.contains("a=ice-ufrag:AbCd\r\n") && sdp.contains("a=setup:actpass\r\n"));
        assert!(sdp.contains("a=fingerprint:sha-256 00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:FF\r\n"));
        assert!(sdp.contains("a=candidate:1 1 udp 2122260223 192.168.1.20 5003 typ host generation 0\r\n"));
        assert!(sdp.contains("a=candidate:3 1 udp 2122260221 203.0.113.7 5002 typ host generation 0\r\n"));
        assert!(sdp.ends_with("a=end-of-candidates\r\n"));
    }

    #[test]
    fn codes_that_arent() {
        let code = pack('a', &SDP.replace("actpass", "active")).unwrap();
        assert_eq!(code_kind(&code), Some(CodeKind::Answer));
        assert_eq!(unpack(&code, 'o'), Err(CodeProblem::IsAnswer));
        assert_eq!(unpack(&pack('o', SDP).unwrap(), 'a'), Err(CodeProblem::IsInvite));
        assert_eq!(code_kind("https://yourfile.here/abcde#key"), None);
        for bad in [
            "",
            "YF2|a|AbCd|pwd0|x|a|0|1.2.3.4 5",
            &code.replace("|a|AbCd|", "|a|Ab|"),
            &code.replace("192.168.1.20 5003", "192.168.1.20 0"),
            &code.replace("192.168.1.20 5003", "192.168.1.20 5003 typ relay"),
            &code.replace("|a|0|", "|x|0|"),
            &code.replace("AAEC", "AAE"),
            &format!("{code},1.1.1.1 1,1.1.1.2 2,1.1.1.3 3"),
        ] {
            assert_eq!(unpack(bad, 'a'), Err(CodeProblem::NotOurs), "{bad}");
        }
    }
}
