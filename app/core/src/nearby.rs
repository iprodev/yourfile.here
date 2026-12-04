//! Nearby mode (docs/PROTOCOL.md): this device among the others the server
//! lists (on its network, paired with it, in its room), sending to one and
//! taking what one sends, as the web app's `pages/useNearby.ts` and
//! `lib/nearby/session.ts` do. Nothing is encrypted on top of the
//! connection's own DTLS; both sides show a six-digit code made from both
//! certificates instead, for people to compare.
//!
//! One connection to the server (`/ws/nearby`), kept and brought back when it
//! drops, and one WebRTC connection per transfer, whose signals carry the
//! transfer's id (`sid`).

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use crate::codec::Plain;
use crate::direct::{self, DirectStart, Way};
use crate::frame::{ACCEPT_PARTS, COMMIT, PROOF, REVEAL, frame};
use crate::net::addresses::{fingerprint_of, without_own_addresses};
use crate::net::beacon::{self, Beacon, FindProblem, Target};
use crate::net::ice::{self, IceConfig};
use crate::net::lanes::{self, LaneEvent, Lanes};
use crate::net::mdns::{Announce, Found, Mdns, MdnsEvent};
use crate::net::origin_of;
use crate::net::p2p::{Dial, P2p, Paths, RelayState};
use crate::net::peer::{self, LinkEvent, PeerLink};
use crate::net::relay::{self, RelayUse};
use crate::net::sending::{ROOM_POLL, Sending, Step};
use crate::net::socket::{self, Socket, SocketEvent};
use crate::offer::Offer;
use crate::pairing::{self, Ended, PairKey, Pairing, Role, Step as PairStep};
use crate::sas::{self, NONCE_BYTES};
use crate::speaks::{PAIR2, Speaks};
use crate::transfer::incoming::{Incoming, Output};
use crate::transfer::outgoing::{self, Outgoing, Phase as Sent};
use crate::transfer::{Sink, Source};

/// The code has to be there this long after a transfer starts, or it has failed.
const VERIFY_TIMEOUT: Duration = Duration::from_secs(30);
/// Coming back to the server after a drop: the first wait, and the longest.
const RETRY_FIRST: Duration = Duration::from_secs(1);
const RETRY_MOST: Duration = Duration::from_secs(30);
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
const TICK: Duration = Duration::from_secs(1);
/// A last frame (Done, Decline) gets this long to leave before the connection closes.
const LINGER: Duration = Duration::from_millis(1500);
/// Transfers at once, both ways: more than that and a new one from outside isn't answered.
const MAX_TRANSFERS: usize = 16;

/// Transfers that ended here, the last few (docs/PROTOCOL.md, `gone`): a
/// signal for one is answered that it's over, and never starts another. The
/// other side bringing back a connection that went quiet sends a new offer,
/// which would otherwise look like a new transfer.
#[derive(Default)]
pub(crate) struct Over(VecDeque<String>);

impl Over {
    const KEPT: usize = 64;

    pub(crate) fn add(&mut self, sid: String) {
        if self.0.len() == Self::KEPT {
            self.0.pop_front();
        }
        self.0.push_back(sid);
    }

    pub(crate) fn has(&self, sid: &str) -> bool {
        self.0.iter().any(|s| s == sid)
    }
}
/// Apps found by address (net/beacon.rs): asked again this often, and no
/// longer shown after this long without a word.
const BEACON_TICK: Duration = Duration::from_secs(25);
const BEACON_QUIET: Duration = Duration::from_secs(80);

/// Whether nearby mode also has an endpoint of its own for other apps
/// (net/p2p.rs): it finds them on the network by itself (mDNS), and sends to
/// them over QUIC (direct.rs), on the network or through the site's relay
/// for apps. On unless turned off.
static DIRECT: AtomicBool = AtomicBool::new(true);

/// Turns finding other apps without the server, and QUIC between them, on or off.
pub fn set_direct(on: bool) {
    DIRECT.store(on, Ordering::Relaxed);
}

/// Whether it's on.
pub fn direct() -> bool {
    DIRECT.load(Ordering::Relaxed)
}

/// Whether nearby mode finds other apps on the network by itself (mDNS).
/// Without it, they're reached through the site's relay for apps, which
/// still lets two apps connect directly where it can: for checking that way.
static MDNS: AtomicBool = AtomicBool::new(true);

pub fn set_mdns(on: bool) {
    MDNS.store(on, Ordering::Relaxed);
}

/// The paths QUIC between apps may take, as this device's own relay allows
/// (net/relay.rs), or none. Everything through that relay: none, so the other
/// device never learns this one's address. That relay instead of the site's:
/// the network's, never the site's relay for apps. Only through relays
/// (peer::set_relay_only): the site's relay for apps alone.
fn paths(direct: bool, relay_only: bool, own: Option<RelayUse>) -> Option<Paths> {
    match (direct, relay_only, own) {
        (false, ..) | (_, _, Some(RelayUse::Always)) | (_, true, Some(RelayUse::Instead)) => None,
        (_, false, Some(RelayUse::Instead)) => Some(Paths::Network),
        (_, true, _) => Some(Paths::Relayed),
        _ => Some(Paths::Everywhere),
    }
}

fn paths_now() -> Option<Paths> {
    paths(direct(), peer::relay_only(), relay::own_relay().map(|r| r.use_))
}

/// Whether this app sends to other apps over QUIC now.
pub fn quic() -> bool {
    paths_now().is_some()
}

/// What two apps say they speak to send over QUIC.
pub const QUIC: &str = "quic";

/// This device, as the others see it.
#[derive(Debug, Clone)]
pub struct Me {
    pub name: String,
    /// `desktop`, `mobile` or `tablet`.
    pub device: String,
    /// One of `iphone ipad android mac windows linux chromeos`, or empty.
    pub platform: String,
    /// The devices this one is paired with: each pairing's id, and its
    /// secret when the two paired end to end.
    pub pairs: Vec<PairKey>,
}

/// Another device the server lists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peer {
    pub id: String,
    pub name: String,
    pub device: String,
    pub platform: String,
    /// Random per start: the same tag seen twice is the same device.
    pub tag: String,
    /// How it's seen: `network`, `paired`, `room`.
    pub via: Vec<String>,
    pub room: String,
    pub speaks: Speaks,
    /// Another app this one can reach over their own connection (QUIC),
    /// found on the network or through the relay.
    pub direct: bool,
    /// Its endpoint's key, if it's an app with one (net/p2p.rs).
    pub p2p: Option<String>,
    /// The ids of the pairings it shares with this device, as the server lists them.
    pub pairs: Vec<String>,
}

impl Peer {
    /// On this device's network, as far as the server can tell.
    pub fn near(&self) -> bool {
        self.via.iter().any(|v| v == "network")
    }

    fn of(value: &Value) -> Option<Peer> {
        let text = |key: &str| value[key].as_str().unwrap_or_default().to_string();
        let id = text("id");
        let p2p = value["p2p"]
            .as_str()
            .filter(|id| endpoint_id(id))
            .map(str::to_ascii_lowercase);
        (!id.is_empty()).then(|| Peer {
            id,
            name: clean_name(&text("name")),
            device: text("device"),
            platform: text("platform"),
            tag: text("tag"),
            via: value["via"]
                .as_array()
                .map(|via| via.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
            room: text("room"),
            speaks: Speaks::of(value),
            direct: false,
            p2p,
            pairs: value["pairs"]
                .as_array()
                .map(|ids| ids.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
        })
    }

    /// Another app found on the network, that the server doesn't list.
    fn found(found: &Found) -> Peer {
        Peer {
            id: direct_id(&found.tag),
            name: found.name.clone(),
            device: found.device.clone(),
            platform: found.platform.clone(),
            tag: found.tag.clone(),
            via: vec!["network".into()],
            room: String::new(),
            speaks: found.speaks.clone(),
            direct: true,
            p2p: Some(found.id.clone()),
            pairs: Vec::new(),
        }
    }
}

/// Which device an endpoint's key is, among those shown: the server's id
/// for it and its name.
fn known(shown: &[Peer], id: &str) -> direct::Known {
    match shown.iter().find(|p| p.p2p.as_deref() == Some(id)) {
        Some(p) => direct::Known {
            id: p.id.clone(),
            name: p.name.clone(),
        },
        None => direct::Known {
            id: format!("direct-{}", &id[..id.len().min(16)]),
            name: String::new(),
        },
    }
}

/// What a sender proves it's paired with a device with (a Proof frame): a
/// pairing made end to end that the server lists the two as sharing, if the
/// device takes a proof at all (it says `pair2`).
fn proof_for(peer: &Peer, pairs: &[PairKey]) -> Option<Proof> {
    if !peer.speaks.can(PAIR2) {
        return None;
    }
    peer.pairs.iter().find_map(|id| {
        let secret = pairs.iter().find(|p| &p.key == id)?.secret?;
        Some(Proof {
            key: pairing::id_bytes(id)?,
            secret,
        })
    })
}

/// The longest name a device is shown with (as the server keeps names).
const MAX_NAME_CHARS: usize = 40;

/// A name another device gives itself, as it's shown: without control
/// characters or invisible ones (Unicode's format characters, but for the
/// zero-width non-joiner and joiner that Persian and emoji need), so one
/// can't look like another's; its spaces as one; at most 40 characters. The
/// server does the same to the names it lists (lobby.go, cleanName); this is
/// for the ones that come without it: an offline link, another app on the network.
pub fn clean_name(name: &str) -> String {
    let kept: String = name.chars().filter(|c| !c.is_control() && !invisible(*c)).collect();
    let one = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    one.chars()
        .take(MAX_NAME_CHARS)
        .collect::<String>()
        .trim_end()
        .to_string()
}

/// Unicode's format characters (general category Cf), but for the zero-width
/// non-joiner and joiner (0x200C, 0x200D).
fn invisible(c: char) -> bool {
    matches!(
        c as u32,
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B
            | 0x200E..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

/// Whether it's an endpoint's key as the protocol writes one: 64 hex digits.
fn endpoint_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The id of a device found on the network rather than listed by the server.
fn direct_id(tag: &str) -> String {
    format!("direct-{tag}")
}

/// The devices to show: those the server lists, and those found on the
/// network; one that's both (the same tag) is shown once, as the server
/// lists it. Another app is reached over QUIC when it's on the network, or,
/// with `relay` (this side has the site's relay for apps), when the server
/// gives its key.
fn merged(listed: &[Peer], found: &[Found], relay: bool) -> Vec<Peer> {
    let quic = |f: &Found| f.speaks.can(QUIC);
    let mut peers: Vec<Peer> = listed
        .iter()
        .map(|p| {
            let near = found.iter().find(|f| f.tag == p.tag && !p.tag.is_empty() && quic(f));
            let far = relay && p.p2p.is_some() && p.speaks.can(QUIC);
            Peer {
                direct: near.is_some() || far,
                p2p: p.p2p.clone().or_else(|| near.map(|f| f.id.clone())),
                ..p.clone()
            }
        })
        .collect();
    for f in found.iter().filter(|f| quic(f)) {
        if !listed.iter().any(|p| p.tag == f.tag) {
            peers.push(Peer::found(f));
        }
    }
    peers
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Connecting,
    Online,
    /// The server can't be reached; it's being tried again.
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// Finding the other device, until both have the code.
    Connecting,
    /// Receiving: the offer is here, waiting for the person.
    Asking,
    /// Sending: the offer is there, waiting for theirs.
    Waiting,
    Moving,
    Done,
    /// The receiving side said no.
    Declined,
    /// This side stopped it; or, receiving, the sending side did before it was answered.
    Stopped,
    Failed,
}

impl Phase {
    pub fn finished(self) -> bool {
        matches!(self, Phase::Done | Phase::Declined | Phase::Stopped | Phase::Failed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    /// It didn't connect, or the connection was lost.
    Failed,
    /// The other side's nonce isn't the one it committed to: someone is in between.
    Tampered,
    /// Too many files for one offer.
    TooLarge,
}

/// One transfer, either way, as it stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transfer {
    pub sid: String,
    /// The other device's id.
    pub peer: String,
    /// This side sends.
    pub outgoing: bool,
    pub phase: Phase,
    /// The code both screens show ("123 456"), once there is one.
    pub code: String,
    /// Bytes written (receiving) or confirmed written (sending).
    pub moved: u64,
    /// Bytes that have arrived, written or not yet.
    pub arrived: u64,
    pub total: u64,
    /// The connection dropped and is being brought back.
    pub reconnecting: bool,
    pub problem: Option<Problem>,
    /// It goes over QUIC, between two apps (direct.rs), rather than WebRTC.
    pub direct: bool,
    /// And through the relay now, rather than straight between the two.
    pub relayed: bool,
    /// Extra lanes carrying it now (WebRTC).
    pub lanes: u8,
}

#[derive(Debug)]
pub enum NearbyEvent {
    Status(Status),
    /// This device's id on the server.
    Welcome {
        id: String,
    },
    Peers(Vec<Peer>),
    /// The code to give another device to pair with this one.
    PairCode {
        code: String,
        expires_in: u64,
    },
    /// Pairing with the device that typed this one's code (or showed the
    /// code typed here): the code both screens show, to compare (`pair_confirm`
    /// or `pair_cancel`), once there is one (empty until then).
    PairCheck {
        name: String,
        code: String,
    },
    /// Paired: the pairing to keep (and say in the next hello), and the other
    /// device's name. Its secret, when the two paired end to end; with a
    /// device too old for that, none: the server made up the key, and what
    /// comes from that device asks first.
    Paired {
        key: String,
        name: String,
        secret: Option<[u8; 32]>,
    },
    /// The server turned a pairing code down (its reason, to show).
    PairError(String),
    /// Pairing ended without the two being paired: the other device
    /// cancelled, or not (it failed, took too long, or the other left).
    PairEnded {
        cancelled: bool,
    },
    /// The room this device is in; empty for none.
    Room(String),
    RoomError(String),
    /// A device wants to send this: answer with `accept` or `decline`.
    Request {
        sid: String,
        /// The sending device's id and name.
        from: String,
        name: String,
        code: String,
        offer: Offer,
        /// It's a device this one paired with end to end, and it proved it
        /// with their secret (a Proof frame). Never from the server's word
        /// alone, a name, or what a device announces on the network.
        paired: bool,
    },
    Transfer(Transfer),
    /// How this app stands with the site's relay for apps: told when it changes.
    RelayForApps(Vec<RelayState>),
}

/// Nearby mode, running. Dropping it leaves.
pub struct Nearby {
    inputs: mpsc::UnboundedSender<In>,
    /// The port this app answers on for finding it by address (net/beacon.rs), while it does.
    beacon_port: Arc<Mutex<Option<u16>>>,
}

impl Nearby {
    /// Offers files (and a message) to a device; returns the transfer's id.
    pub fn send(&self, to: &str, offer: Offer, source: Arc<dyn Source>) -> String {
        self.send_at(to, None, offer, source)
    }

    /// The same, to another app reached at `at` rather than where it says it
    /// is (one behind a port forward, or a simulated path in a benchmark).
    pub fn send_at(&self, to: &str, at: Option<SocketAddr>, offer: Offer, source: Arc<dyn Source>) -> String {
        let sid: String = crate::random::<8>().iter().map(|b| format!("{b:02x}")).collect();
        self.tell(Command::Send {
            to: to.to_string(),
            at,
            sid: sid.clone(),
            offer,
            source,
        });
        sid
    }

    /// Takes what a request offers, into `sink`.
    pub fn accept(&self, sid: &str, sink: Box<dyn Sink>) {
        self.tell(Command::Accept(sid.to_string(), sink));
    }

    pub fn decline(&self, sid: &str) {
        self.tell(Command::Decline(sid.to_string()));
    }

    /// Stops a transfer, either way, wherever it is.
    pub fn cancel(&self, sid: &str) {
        self.tell(Command::Cancel(sid.to_string()));
    }

    pub fn rename(&self, name: &str) {
        self.tell(Command::Rename(name.to_string()));
    }

    /// Asks for a code another device can pair with (`PairCode` follows,
    /// then `PairCheck` once the other device typed it).
    pub fn pair_start(&self) {
        self.tell(Command::Pair(PairDo::Start));
    }

    /// Stops pairing: the code this device shows, or comparing codes with
    /// another device (which is told).
    pub fn pair_cancel(&self) {
        self.tell(Command::Pair(PairDo::Cancel));
    }

    /// Pairs with the device showing this code (`PairCheck`, or `PairError`).
    pub fn pair_join(&self, code: &str) {
        self.tell(Command::Pair(PairDo::Join(code.to_string())));
    }

    /// The code the other device shows is the same as this one's (`PairCheck`):
    /// `Paired` follows once it's confirmed there too.
    pub fn pair_confirm(&self) {
        self.tell(Command::Pair(PairDo::Confirm));
    }

    /// The devices this one is paired with, after one was added or forgotten.
    pub fn set_pairs(&self, pairs: Vec<PairKey>) {
        self.tell(Command::Pairs(pairs));
    }

    pub fn room_create(&self) {
        self.tell(Command::Say(json!({ "type": "room-create" })));
    }

    pub fn room_join(&self, code: &str) {
        self.tell(Command::Say(json!({ "type": "room-join", "code": code })));
    }

    pub fn room_leave(&self) {
        self.tell(Command::Say(json!({ "type": "room-leave" })));
    }

    /// Finds another app at an address someone typed (net/beacon.rs): it's
    /// shown with the others from then on, as long as it answers. Gives its name.
    pub fn find_at(&self, address: &str) -> impl Future<Output = Result<String, FindProblem>> + Send + 'static {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.tell(Command::FindAt(address.to_string(), tx));
        async move { rx.await.unwrap_or(Err(FindProblem::Unavailable)) }
    }

    /// Keeps asking at these addresses (ones found before, kept by the app), in
    /// place of the ones before: the devices there are shown while they answer.
    pub fn ask_at(&self, addresses: Vec<String>) {
        self.tell(Command::AskAt(addresses));
    }

    /// This device's addresses, as another app's person would type them to
    /// find it; none while it can't be found that way.
    pub fn addresses(&self) -> Vec<String> {
        let Some(port) = *self.beacon_port.lock().unwrap() else {
            return Vec::new();
        };
        beacon::own_addresses()
            .into_iter()
            .map(|ip| beacon::written(ip, port))
            .collect()
    }

    fn tell(&self, command: Command) {
        let _ = self.inputs.send(In::Do(command));
    }
}

impl Drop for Nearby {
    fn drop(&mut self) {
        self.tell(Command::Close);
    }
}

/// Joins the site's nearby mode as `me`. What happens comes on `events`.
pub fn nearby(site: &str, me: Me, events: mpsc::UnboundedSender<NearbyEvent>) -> Nearby {
    let (inputs, rx) = mpsc::unbounded_channel();
    let beacon_port = Arc::new(Mutex::new(None));
    let lobby = Lobby {
        origin: origin_of(site),
        pairs: Arc::new(Mutex::new(me.pairs.clone())),
        pairing: None,
        pairings_begun: 0,
        me,
        tag: crate::random::<8>().iter().map(|b| format!("{b:02x}")).collect(),
        events,
        inputs: inputs.clone(),
        socket: Arc::new(Mutex::new(None)),
        socket_gen: 0,
        kept: None,
        session: None,
        retry: RETRY_FIRST,
        peers: Vec::new(),
        transfers: HashMap::new(),
        over: Over::default(),
        config: Arc::new(tokio::sync::Mutex::new(IceConfig::default())),
        direct: None,
        found: Vec::new(),
        found_at: Vec::new(),
        asked: Vec::new(),
        beacon_port: beacon_port.clone(),
        shown: Arc::new(Mutex::new(Vec::new())),
    };
    tokio::spawn(lobby.run(rx));
    Nearby { inputs, beacon_port }
}

enum Command {
    Send {
        to: String,
        at: Option<SocketAddr>,
        sid: String,
        offer: Offer,
        source: Arc<dyn Source>,
    },
    Accept(String, Box<dyn Sink>),
    Decline(String),
    Cancel(String),
    Rename(String),
    Pair(PairDo),
    Pairs(Vec<PairKey>),
    /// A message for the server as it is.
    Say(Value),
    /// Find another app at an address someone typed.
    FindAt(String, tokio::sync::oneshot::Sender<Result<String, FindProblem>>),
    /// The addresses to keep asking at.
    AskAt(Vec<String>),
    Close,
}

enum PairDo {
    Start,
    Cancel,
    Join(String),
    Confirm,
}

enum In {
    Opened(u64, Socket),
    Socket(u64, SocketEvent),
    /// Connect (again) now.
    Connect(u64),
    Do(Command),
    /// A transfer's task is over.
    Ended(String),
    Mdns(MdnsEvent),
    /// Another app, by address: one that asked here, or answered here.
    Beacon(Found),
    /// An address answered: it's asked again now and then.
    Asked(Target),
    /// The addresses to keep asking at, read.
    AskAt(Vec<Target>),
    /// Time to ask again, and to forget apps found by address that went quiet.
    BeaconTick,
    /// Another app connects over QUIC.
    Incoming(Box<iroh::endpoint::Incoming>),
    /// The site's configuration, with its relay for apps.
    Config(Box<IceConfig>),
    /// Another app couldn't be reached over QUIC for a transfer to it.
    Unreachable {
        sid: String,
        with: String,
        giving: (Offer, Arc<dyn Source>),
    },
    /// This device's own relay changed.
    RelayChanged,
    /// The time for pairing number this is up.
    PairExpired(u64),
}

/// Pairing with the device the server matched this one with.
struct PairingWith {
    /// The other device's id on the server, and its name.
    peer: String,
    name: String,
    pairing: Pairing,
    n: u64,
}

/// This app's own endpoint, and its announcement on the network.
struct Direct {
    p2p: Arc<P2p>,
    /// None when it uses only the relay (peer::set_relay_only).
    mdns: Option<Mdns>,
    /// Its answering by address; None when it uses only the relay, or no port was free.
    beacon: Option<Arc<Beacon>>,
    /// The paths it takes.
    paths: Paths,
}

/// The connection to the server and the transfers it carries signals for.
struct Lobby {
    origin: String,
    me: Me,
    /// The devices this one is paired with, for transfers to check a paired
    /// sender's proof against (`me.pairs` is the same, as the hello says them).
    pairs: Secrets,
    /// Pairing under way with another device, if any.
    pairing: Option<PairingWith>,
    /// How many were begun, which numbers each (for its time running out).
    pairings_begun: u64,
    tag: String,
    events: mpsc::UnboundedSender<NearbyEvent>,
    inputs: mpsc::UnboundedSender<In>,
    /// The current connection to the server, which signals go through.
    socket: Arc<Mutex<Option<Socket>>>,
    socket_gen: u64,
    /// This device's id and the token that keeps it across a drop.
    kept: Option<(String, String)>,
    /// Nearby mode's session, named when the relay's credentials are asked for.
    session: Option<ice::Session>,
    retry: Duration,
    /// The devices the server lists.
    peers: Vec<Peer>,
    transfers: HashMap<String, mpsc::UnboundedSender<SessionIn>>,
    over: Over,
    config: Arc<tokio::sync::Mutex<IceConfig>>,
    direct: Option<Direct>,
    /// Other apps found on the network.
    found: Vec<Found>,
    /// Other apps found by address, and when each last answered or asked.
    found_at: Vec<(Found, Instant)>,
    /// The addresses this app found another at, asked again now and then.
    asked: Vec<Target>,
    beacon_port: Arc<Mutex<Option<u16>>>,
    /// What was last shown: the server's and the network's, merged.
    shown: Arc<Mutex<Vec<Peer>>>,
}

impl Lobby {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<In>) {
        self.tell(NearbyEvent::Status(Status::Connecting));
        self.follow_relay();
        self.restart_direct().await;
        self.connect();
        while let Some(input) = rx.recv().await {
            match input {
                In::Opened(generation, socket) => {
                    if generation != self.socket_gen {
                        socket.close();
                        continue;
                    }
                    socket.send(&self.hello());
                    *self.socket.lock().unwrap() = Some(socket);
                    self.retry = RETRY_FIRST;
                    self.tell(NearbyEvent::Status(Status::Online));
                }
                In::Socket(generation, event) if generation == self.socket_gen => match event {
                    SocketEvent::Message(message) => self.on_message(message),
                    SocketEvent::Closed { .. } => self.lost(),
                },
                In::Socket(..) => {}
                In::Connect(generation) => {
                    if generation == self.socket_gen {
                        self.connect();
                    }
                }
                In::Ended(sid) => {
                    self.transfers.remove(&sid);
                    self.over.add(sid);
                }
                In::Mdns(MdnsEvent::Seen(found)) => {
                    self.found.retain(|f| f.tag != found.tag);
                    self.found.push(found);
                    self.show();
                }
                In::Mdns(MdnsEvent::Gone(tag)) => {
                    self.found.retain(|f| f.tag != tag);
                    self.show();
                }
                In::Beacon(found) => {
                    self.found_at.retain(|(f, _)| f.tag != found.tag);
                    self.found_at.push((found, Instant::now()));
                    self.show();
                }
                In::Asked(target) => {
                    if !self.asked.contains(&target) {
                        self.asked.push(target);
                    }
                }
                In::AskAt(targets) => {
                    self.asked = targets;
                    self.beacon_tick();
                }
                In::BeaconTick => self.beacon_tick(),
                In::Incoming(incoming) => self.answer_direct(incoming),
                In::RelayChanged => {
                    if self.direct.as_ref().map(|d| d.paths) != paths_now() {
                        self.restart_direct().await;
                        self.show();
                        // The server passes on what the hello said (this app's key).
                        if let Some(socket) = self.socket.lock().unwrap().take() {
                            socket.close();
                        }
                        self.connect();
                    }
                }
                In::Config(config) => {
                    if let Some(direct) = self.direct.as_ref().filter(|d| d.paths.relay()) {
                        direct.p2p.add_relays(&config.p2p_relays).await;
                        self.show();
                    }
                    let mut current = self.config.lock().await;
                    if !current.fresh() {
                        *current = *config;
                    }
                }
                In::Unreachable { sid, with, giving } => {
                    self.transfers.remove(&sid);
                    // Through the server instead, if it lists the device.
                    if self.peers.iter().any(|p| p.id == with) {
                        self.start(with, sid, Some(giving), None);
                    } else {
                        self.tell(NearbyEvent::Transfer(Transfer {
                            sid,
                            peer: with,
                            outgoing: true,
                            phase: Phase::Failed,
                            code: String::new(),
                            moved: 0,
                            arrived: 0,
                            total: giving.0.total_size(),
                            reconnecting: false,
                            problem: Some(Problem::Failed),
                            direct: true,
                            relayed: false,
                            lanes: 0,
                        }));
                    }
                }
                In::PairExpired(n) => {
                    if let Some(with) = self.pairing.as_mut().filter(|w| w.n == n) {
                        let steps = with.pairing.end(Ended::Failed, true);
                        self.pair_steps(steps);
                    }
                }
                In::Do(Command::Close) => break,
                In::Do(command) => self.on_command(command),
            }
        }
        self.socket_gen += 1;
        if let Some(socket) = self.socket.lock().unwrap().take() {
            socket.close();
        }
        for transfer in self.transfers.values() {
            let _ = transfer.send(SessionIn::Cancel);
        }
        self.stop_direct().await;
    }

    /// Hears when this device's own relay changes, for as long as this runs.
    fn follow_relay(&self) {
        let inputs = self.inputs.clone();
        let mut changes = relay::changes();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = changes.changed() => {
                        if changed.is_err() || inputs.send(In::RelayChanged).is_err() {
                            return;
                        }
                    }
                    _ = inputs.closed() => return,
                }
            }
        });
    }

    /// This app's own endpoint, as it may be now: none, on the network only,
    /// or with the site's relay for apps too. A new one has a new key.
    async fn restart_direct(&mut self) {
        self.stop_direct().await;
        let Some(paths) = paths_now() else { return };
        self.direct = self
            .start_direct(paths)
            .await
            .map_err(|e| log::info!("no direct: {e}"))
            .ok();
        if paths.relay() {
            self.fetch_relays();
        }
    }

    async fn stop_direct(&mut self) {
        self.found.clear();
        self.found_at.clear();
        *self.beacon_port.lock().unwrap() = None;
        if let Some(direct) = self.direct.take() {
            drop(direct.mdns);
            drop(direct.beacon);
            direct.p2p.close().await;
        }
    }

    /// This app's endpoint, its announcement on the network, and the looking
    /// for others. Without the relay for now: the site's configuration brings it.
    async fn start_direct(&mut self, paths: Paths) -> Result<Direct, String> {
        let relay_only = paths == Paths::Relayed;
        // Only through the relay: it has to be there from the start.
        let relays = if relay_only {
            let config = ice::fetch(&self.origin).await;
            let relays = config.p2p_relays.clone();
            *self.config.lock().await = config;
            relays
        } else {
            Vec::new()
        };
        let p2p = Arc::new(P2p::bind(&relays, paths).await?);
        let mdns = if relay_only || !MDNS.load(Ordering::Relaxed) {
            None
        } else {
            let inputs = self.inputs.clone();
            let (port, port6) = p2p.ports();
            let found = Mdns::start(
                Announce {
                    tag: self.tag.clone(),
                    id: p2p.id(),
                    name: self.me.name.clone(),
                    device: self.me.device.clone(),
                    platform: self.me.platform.clone(),
                    port,
                    port6,
                },
                move |event| {
                    let _ = inputs.send(In::Mdns(event));
                },
            );
            // Without it, the others are still reached through the relay.
            found.map_err(|e| log::info!("no mDNS: {e}")).ok()
        };
        // Being found by address, and finding others so, on a network where mDNS doesn't get through.
        let beacon = if relay_only {
            None
        } else {
            let inputs = self.inputs.clone();
            let (port, port6) = p2p.ports();
            let started = Beacon::start(
                Announce {
                    tag: self.tag.clone(),
                    id: p2p.id(),
                    name: self.me.name.clone(),
                    device: self.me.device.clone(),
                    platform: self.me.platform.clone(),
                    port,
                    port6,
                },
                move |found| {
                    let _ = inputs.send(In::Beacon(found));
                },
            )
            .await;
            started.map(Arc::new).map_err(|e| log::info!("no beacon: {e}")).ok()
        };
        *self.beacon_port.lock().unwrap() = beacon.as_ref().map(|b| b.port());
        if let Some(beacon) = beacon.as_ref() {
            let inputs = self.inputs.clone();
            let alive = Arc::downgrade(beacon);
            // Right away too: after a restart, the addresses that answered before are asked again.
            tokio::spawn(async move {
                while alive.strong_count() > 0 && inputs.send(In::BeaconTick).is_ok() {
                    tokio::time::sleep(BEACON_TICK).await;
                }
            });
        }
        let (endpoint, events) = (p2p.clone(), self.events.clone());
        tokio::spawn(async move {
            endpoint
                .follow_relays(|states| {
                    let _ = events.send(NearbyEvent::RelayForApps(states));
                })
                .await;
        });
        let (endpoint, inputs) = (p2p.clone(), self.inputs.clone());
        tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                if inputs.send(In::Incoming(Box::new(incoming))).is_err() {
                    return;
                }
            }
        });
        Ok(Direct {
            p2p,
            mdns,
            beacon,
            paths,
        })
    }

    /// The site's configuration, for its relay for apps.
    fn fetch_relays(&self) {
        let (origin, inputs) = (self.origin.clone(), self.inputs.clone());
        tokio::spawn(async move {
            let config = ice::fetch(&origin).await;
            // From the site (its relay for apps), even if asked for before
            // nearby mode's session was open.
            if config.fetched.is_some() {
                let _ = inputs.send(In::Config(Box::new(config)));
            }
        });
    }

    /// Other apps on the network: found over mDNS, and by address (the same app once).
    fn on_network(&self) -> Vec<Found> {
        let mut all = self.found.clone();
        for (found, _) in &self.found_at {
            if !all.iter().any(|f| f.tag == found.tag) {
                all.push(found.clone());
            }
        }
        all
    }

    /// Asks again at the addresses that answered (so both sides keep each
    /// other), and forgets apps found by address that went quiet.
    fn beacon_tick(&mut self) {
        let before = self.found_at.len();
        self.found_at.retain(|(_, seen)| seen.elapsed() < BEACON_QUIET);
        if self.found_at.len() != before {
            self.show();
        }
        let Some(beacon) = self.direct.as_ref().and_then(|d| d.beacon.clone()) else {
            return;
        };
        for target in self.asked.clone() {
            let beacon = beacon.clone();
            tokio::spawn(async move {
                let _ = beacon.ask(target).await;
            });
        }
    }

    /// Finds another app at an address: the answer comes as In::Beacon too.
    fn find_at(&self, address: String, reply: tokio::sync::oneshot::Sender<Result<String, FindProblem>>) {
        let Some(beacon) = self.direct.as_ref().and_then(|d| d.beacon.clone()) else {
            let _ = reply.send(Err(FindProblem::Unavailable));
            return;
        };
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            let found = match beacon::target(&address).await {
                Ok(target) => beacon.ask(target).await.map(|found| (target, found)),
                Err(problem) => Err(problem),
            };
            let _ = reply.send(found.map(|(target, found)| {
                let _ = inputs.send(In::Asked(target));
                found.name
            }));
        });
    }

    /// Shows the devices: the server's and the network's.
    fn show(&self) {
        let relay = self.direct.as_ref().is_some_and(|d| d.p2p.relay().is_some());
        let peers = merged(&self.peers, &self.on_network(), relay);
        *self.shown.lock().unwrap() = peers.clone();
        self.tell(NearbyEvent::Peers(peers));
    }

    /// Where to reach a device over QUIC, if it's another app this one can
    /// reach so: its key, and its addresses on the network, the relay or both.
    fn direct_to(&self, id: &str) -> Option<Dial> {
        let direct = self.direct.as_ref()?;
        let peer = self
            .shown
            .lock()
            .unwrap()
            .iter()
            .find(|p| p.id == id && p.direct)
            .cloned()?;
        let network = self.on_network();
        let near = network.iter().find(|f| f.tag == peer.tag && f.speaks.can(QUIC));
        Some(Dial {
            id: peer.p2p?,
            relay: direct.p2p.relay(),
            addrs: near.map(|f| f.addrs.clone()).unwrap_or_default(),
        })
    }

    /// Where to reach another app that's said where: its key, at that address only.
    fn dial_at(&self, id: &str, at: SocketAddr) -> Option<Dial> {
        self.direct.as_ref()?;
        let peer = self.shown.lock().unwrap().iter().find(|p| p.id == id).cloned()?;
        Some(Dial {
            id: peer.p2p?,
            relay: None,
            addrs: vec![at],
        })
    }

    /// Another app connects to send something.
    fn answer_direct(&mut self, incoming: Box<iroh::endpoint::Incoming>) {
        let Some(direct) = &self.direct else { return };
        if self.transfers.len() >= MAX_TRANSFERS {
            incoming.refuse();
            return;
        }
        let sid: String = crate::random::<8>().iter().map(|b| format!("{b:02x}")).collect();
        let shown = self.shown.clone();
        let who: direct::Who = Arc::new(move |id: &str| known(&shown.lock().unwrap(), id));
        let transfer = direct::start(DirectStart {
            sid: sid.clone(),
            with: String::new(),
            name: String::new(),
            giving: None,
            way: Way::Accepted(incoming),
            p2p: direct.p2p.clone(),
            who,
            proof: None,
            secrets: self.pairs.clone(),
            tell: self.teller(),
        });
        self.transfers.insert(sid, transfer);
    }

    /// What a transfer tells, passed on.
    fn teller(&self) -> Tell {
        let events = self.events.clone();
        let lobby = self.inputs.clone();
        Arc::new(move |event| match event {
            SessionEvent::Request {
                sid,
                from,
                proven,
                name,
                code,
                offer,
            } => {
                let _ = events.send(NearbyEvent::Request {
                    sid,
                    from,
                    name,
                    code,
                    offer,
                    paired: proven,
                });
            }
            SessionEvent::Transfer(transfer) => {
                let _ = events.send(NearbyEvent::Transfer(transfer));
            }
            SessionEvent::Ended(sid) => {
                let _ = lobby.send(In::Ended(sid));
            }
            SessionEvent::Unreachable { sid, with, giving } => {
                let _ = lobby.send(In::Unreachable { sid, with, giving });
            }
        })
    }

    fn connect(&mut self) {
        self.socket_gen += 1;
        let generation = self.socket_gen;
        let origin = self.origin.clone();
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            match socket::connect(&origin, "/ws/nearby", &[]).await {
                Ok((socket, mut events)) => {
                    if inputs.send(In::Opened(generation, socket)).is_err() {
                        return;
                    }
                    while let Some(event) = events.recv().await {
                        if inputs.send(In::Socket(generation, event)).is_err() {
                            return;
                        }
                    }
                }
                Err(e) => {
                    log::info!("{e}");
                    let _ = inputs.send(In::Socket(generation, SocketEvent::Closed { unexpected: true }));
                }
            }
        });
    }

    /// The connection to the server is gone (or never came): nobody is in
    /// sight until it's back. Transfers under way keep their own connections.
    fn lost(&mut self) {
        self.socket.lock().unwrap().take();
        self.peers.clear();
        // The server forgot this device, and with it the pairing under way.
        if let Some(with) = self.pairing.as_mut() {
            let steps = with.pairing.end(Ended::Failed, false);
            self.pair_steps(steps);
        }
        self.tell(NearbyEvent::Status(Status::Offline));
        // Apps found on the network stay: they don't need the server.
        self.show();
        self.socket_gen += 1;
        let generation = self.socket_gen;
        let delay = self.retry;
        self.retry = (self.retry * 2).min(RETRY_MOST);
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = inputs.send(In::Connect(generation));
        });
    }

    fn hello(&self) -> Value {
        let mut hello = json!({
            "type": "hello",
            "name": self.me.name,
            "device": self.me.device,
            "tag": self.tag,
            "pairKeys": self.pair_ids(),
        });
        if !self.me.platform.is_empty() {
            hello["platform"] = json!(self.me.platform);
        }
        Speaks::ours().add_to(&mut hello);
        // Its key: for other apps to reach it through the site's relay for
        // apps, and, on one network, to know it's this device that connects
        // (what they find on the network alone, anyone can announce).
        if let Some(direct) = self.direct.as_ref() {
            hello["p2p"] = json!(direct.p2p.id());
        }
        if let Some((id, token)) = &self.kept {
            hello["id"] = json!(id);
            hello["token"] = json!(token);
        }
        hello
    }

    fn say(&self, message: &Value) {
        if let Some(socket) = self.socket.lock().unwrap().as_ref() {
            socket.send(message);
        }
    }

    fn on_message(&mut self, message: Value) {
        let text = |key: &str| message[key].as_str().unwrap_or_default().to_string();
        match message["type"].as_str().unwrap_or_default() {
            "welcome" => {
                self.kept = Some((text("peer"), text("token")));
                self.session = (!text("token").is_empty())
                    .then(|| ice::open_session(&self.origin, format!("nearby {} {}", text("peer"), text("token"))));
                self.tell(NearbyEvent::Welcome { id: text("peer") });
            }
            "peers" => {
                self.peers = message["peers"]
                    .as_array()
                    .map(|list| list.iter().filter_map(Peer::of).collect())
                    .unwrap_or_default();
                self.show();
            }
            "pair-code" => self.tell(NearbyEvent::PairCode {
                code: text("code"),
                expires_in: message["expiresIn"].as_u64().unwrap_or(0),
            }),
            // With a device too old to pair end to end: the server made up the key.
            "paired" => self.tell(NearbyEvent::Paired {
                key: text("key"),
                name: text("name"),
                secret: None,
            }),
            "pair-error" => self.tell(NearbyEvent::PairError(text("reason"))),
            "pair-match" => {
                let role = if text("role") == "owner" {
                    Role::Owner
                } else {
                    Role::Joiner
                };
                self.pair_with(text("peer"), text("name"), role);
            }
            "pair-signal" => {
                if let Some(with) = self.pairing.as_mut().filter(|w| w.peer == text("from")) {
                    let steps = with.pairing.handle(&message["data"]);
                    self.pair_steps(steps);
                }
            }
            // It left before the two finished.
            "pair-ended" => {
                if let Some(with) = self.pairing.as_mut().filter(|w| w.peer == text("peer")) {
                    let steps = with.pairing.end(Ended::Failed, false);
                    self.pair_steps(steps);
                }
            }
            "room" => self.tell(NearbyEvent::Room(text("code"))),
            "room-error" => self.tell(NearbyEvent::RoomError(text("reason"))),
            "signal" => {
                let from = text("from");
                let mut data = message["data"].clone();
                let Some(sid) = data["sid"].as_str().map(str::to_string) else {
                    return;
                };
                if let Some(fields) = data.as_object_mut() {
                    fields.remove("sid");
                }
                if let Some(transfer) = self.transfers.get(&sid) {
                    let _ = transfer.send(SessionIn::Signal(data));
                    return;
                }
                // Over here: the other side is told so (and never told back).
                if self.over.has(&sid) {
                    if data["gone"] != true {
                        self.say(&json!({ "type": "signal", "to": from, "data": { "sid": sid, "gone": true } }));
                    }
                    return;
                }
                // A new transfer starts with its offer, and nothing else does.
                if data.get("lane").is_some() || data["sdp"]["type"] != "offer" || self.transfers.len() >= MAX_TRANSFERS
                {
                    return;
                }
                self.start(from, sid, None, Some(data));
            }
            _ => {}
        }
    }

    fn on_command(&mut self, command: Command) {
        match command {
            Command::Send {
                to,
                at,
                sid,
                offer,
                source,
            } => match at.and_then(|at| self.dial_at(&to, at)).or_else(|| self.direct_to(&to)) {
                Some(dial) => self.send_direct(to, sid, (offer, source), dial),
                None => self.start(to, sid, Some((offer, source)), None),
            },
            Command::Accept(sid, sink) => self.to(&sid, SessionIn::Accept(sink)),
            Command::Decline(sid) => self.to(&sid, SessionIn::Decline),
            Command::Cancel(sid) => self.to(&sid, SessionIn::Cancel),
            Command::Rename(name) => {
                self.me.name = name;
                self.say(&json!({ "type": "rename", "name": self.me.name }));
                if let Some(mdns) = self.direct.as_mut().and_then(|d| d.mdns.as_mut()) {
                    mdns.rename(&self.me.name);
                }
                if let Some(beacon) = self.direct.as_ref().and_then(|d| d.beacon.as_ref()) {
                    beacon.rename(&self.me.name);
                }
            }
            Command::Pair(what) => match what {
                PairDo::Start => {
                    self.stop_pairing();
                    self.say(&json!({ "type": "pair-start" }));
                }
                PairDo::Cancel => {
                    self.stop_pairing();
                    self.say(&json!({ "type": "pair-cancel" }));
                }
                PairDo::Join(code) => {
                    self.stop_pairing();
                    self.say(&json!({ "type": "pair-join", "code": code }));
                }
                PairDo::Confirm => {
                    if let Some(with) = self.pairing.as_mut() {
                        let steps = with.pairing.confirm();
                        self.pair_steps(steps);
                    }
                }
            },
            Command::Pairs(pairs) => {
                self.me.pairs = pairs.clone();
                *self.pairs.lock().unwrap() = pairs;
                self.say(&json!({ "type": "pair-keys", "pairKeys": self.pair_ids() }));
            }
            Command::Say(message) => self.say(&message),
            Command::FindAt(address, reply) => self.find_at(address, reply),
            Command::AskAt(addresses) => {
                let inputs = self.inputs.clone();
                tokio::spawn(async move {
                    let mut targets = Vec::new();
                    for address in addresses {
                        if let Ok(target) = beacon::target(&address).await {
                            targets.push(target);
                        }
                    }
                    let _ = inputs.send(In::AskAt(targets));
                });
            }
            Command::Close => {}
        }
    }

    /// The ids of the pairings, as the server knows them.
    fn pair_ids(&self) -> Vec<String> {
        self.me.pairs.iter().map(|p| p.key.clone()).collect()
    }

    /// The server matched this device with the one that typed its code (or
    /// showed the code typed here): the two pair between themselves.
    fn pair_with(&mut self, peer: String, name: String, role: Role) {
        // One still under way is over: the server let it go when it matched
        // this device anew, so nothing more is said about it.
        self.pairing = None;
        let (pairing, steps) = Pairing::new(role);
        self.pairings_begun += 1;
        let n = self.pairings_begun;
        self.pairing = Some(PairingWith {
            peer,
            name: name.clone(),
            pairing,
            n,
        });
        self.tell(NearbyEvent::PairCheck {
            name,
            code: String::new(),
        });
        self.pair_steps(steps);
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(pairing::TIMEOUT).await;
            let _ = inputs.send(In::PairExpired(n));
        });
    }

    /// Ends the pairing under way here, if any, telling the other device.
    fn stop_pairing(&mut self) {
        if let Some(mut with) = self.pairing.take() {
            for step in with.pairing.cancel() {
                if let PairStep::Send(data) = step {
                    self.say(&json!({ "type": "pair-signal", "to": with.peer, "data": data }));
                }
            }
            self.say(&json!({ "type": "pair-done" }));
        }
    }

    /// Does what the pairing under way says.
    fn pair_steps(&mut self, steps: Vec<PairStep>) {
        let Some((peer, name)) = self.pairing.as_ref().map(|w| (w.peer.clone(), w.name.clone())) else {
            return;
        };
        for step in steps {
            match step {
                PairStep::Send(data) => self.say(&json!({ "type": "pair-signal", "to": peer, "data": data })),
                PairStep::Code(code) => self.tell(NearbyEvent::PairCheck {
                    name: name.clone(),
                    code,
                }),
                PairStep::Paired { key, secret } => {
                    self.pairing = None;
                    self.say(&json!({ "type": "pair-done" }));
                    // The server learns the pairing's id only now, to show the two to each other.
                    self.me.pairs.retain(|p| p.key != key);
                    self.me.pairs.push(PairKey {
                        key: key.clone(),
                        secret: Some(secret),
                    });
                    *self.pairs.lock().unwrap() = self.me.pairs.clone();
                    self.say(&json!({ "type": "pair-keys", "pairKeys": self.pair_ids() }));
                    self.tell(NearbyEvent::Paired {
                        key,
                        name: name.clone(),
                        secret: Some(secret),
                    });
                }
                PairStep::Ended(why) => {
                    self.pairing = None;
                    self.say(&json!({ "type": "pair-done" }));
                    self.tell(NearbyEvent::PairEnded {
                        cancelled: why == Ended::Cancelled,
                    });
                }
            }
        }
    }

    fn to(&self, sid: &str, input: SessionIn) {
        if let Some(transfer) = self.transfers.get(sid) {
            let _ = transfer.send(input);
        }
    }

    /// A transfer with a device: sending `giving`, or answering its `first` signal.
    fn start(&mut self, with: String, sid: String, giving: Option<(Offer, Arc<dyn Source>)>, first: Option<Value>) {
        let seen = self.peers.iter().find(|p| p.id == with);
        let near = seen.is_some_and(Peer::near);
        let name = seen.map(|p| p.name.clone()).unwrap_or_default();
        let socket = self.socket.clone();
        let (to, id) = (with.clone(), sid.clone());
        // Through whichever connection to the server is current. A device
        // that isn't on this network isn't told this one's own addresses.
        let signal: peer::Signal = Arc::new(move |data: Value| {
            let Some(mut data) = (if near { Some(data) } else { without_own_addresses(data) }) else {
                return;
            };
            data["sid"] = json!(id);
            if let Some(socket) = socket.lock().unwrap().as_ref() {
                socket.send(&json!({ "type": "signal", "to": to, "data": data }));
            }
        });
        let tell = self.teller();
        // Paired with it: the proof, for its files to arrive without asking.
        let proof = match (&giving, seen) {
            (Some(_), Some(peer)) => proof_for(peer, &self.me.pairs),
            _ => None,
        };
        let transfer = start(
            Start {
                sid: sid.clone(),
                with,
                name,
                near,
                giving,
                origin: self.origin.clone(),
                config: self.config.clone(),
                fixed: false,
                signal,
                proof,
                secrets: self.pairs.clone(),
                tell,
            },
            first,
        );
        self.transfers.insert(sid, transfer);
    }

    /// A transfer to another app over QUIC.
    fn send_direct(&mut self, with: String, sid: String, giving: (Offer, Arc<dyn Source>), dial: Dial) {
        let Some(direct) = &self.direct else { return };
        let peer = self.shown.lock().unwrap().iter().find(|p| p.id == with).cloned();
        let name = peer.as_ref().map(|p| p.name.clone()).unwrap_or_default();
        let transfer = direct::start(DirectStart {
            sid: sid.clone(),
            with,
            name,
            giving: Some(giving),
            way: Way::Dial(dial),
            p2p: direct.p2p.clone(),
            // The sending side knows who it dialled; it never asks.
            who: Arc::new(|_: &str| direct::Known {
                id: String::new(),
                name: String::new(),
            }),
            proof: peer.and_then(|p| proof_for(&p, &self.me.pairs)),
            secrets: self.pairs.clone(),
            tell: self.teller(),
        });
        self.transfers.insert(sid, transfer);
    }

    fn tell(&self, event: NearbyEvent) {
        let _ = self.events.send(event);
    }
}

/// What a transfer tells whoever started it.
pub(crate) enum SessionEvent {
    Request {
        sid: String,
        from: String,
        /// The sender proved it's a device this one paired with end to end
        /// (a Proof frame, checked with the pairing's secret).
        proven: bool,
        name: String,
        code: String,
        offer: Offer,
    },
    Transfer(Transfer),
    /// Its task is over.
    Ended(String),
    /// The sending side of a transfer over QUIC couldn't reach the other app:
    /// it's over, and what it was to send is back.
    Unreachable {
        sid: String,
        with: String,
        giving: (Offer, Arc<dyn Source>),
    },
}

pub(crate) type Tell = Arc<dyn Fn(SessionEvent) + Send + Sync>;

/// The pairings this device has, for a transfer to check a paired sender's proof against.
pub(crate) type Secrets = Arc<Mutex<Vec<PairKey>>>;

/// What a paired sender proves it's that device with: the pairing's id (as
/// 32 bytes) and its secret.
#[derive(Clone, Copy)]
pub(crate) struct Proof {
    pub key: [u8; 32],
    pub secret: [u8; 32],
}

/// What both sides' short code is made from, which a proof covers too:
/// both certificates' fingerprints (or, between two apps, their keys) and
/// both nonces, the offerer's (the sender's) first.
pub(crate) struct Transcript {
    pub fp_offerer: String,
    pub fp_answerer: String,
    pub n_offerer: [u8; NONCE_BYTES],
    pub n_answerer: [u8; NONCE_BYTES],
}

impl Transcript {
    pub fn code(&self) -> String {
        sas::short_code(&self.fp_offerer, &self.fp_answerer, &self.n_offerer, &self.n_answerer)
    }

    /// The Proof frame a sender paired with the receiver sends.
    pub fn proof_frame(&self, proof: &Proof) -> Vec<u8> {
        let mac = pairing::proof(
            &proof.secret,
            &self.fp_offerer,
            &self.fp_answerer,
            &self.n_offerer,
            &self.n_answerer,
        );
        frame(PROOF, &[&proof.key[..], &mac[..]].concat())
    }

    /// Whether a Proof frame is right, for one of these pairings.
    pub fn proven_by(&self, data: &[u8], secrets: &Secrets) -> bool {
        if data.len() != 65 || data[0] != PROOF {
            return false;
        }
        let Some(secret) = pairing::secret_for(&secrets.lock().unwrap(), &data[1..33]) else {
            return false;
        };
        let want = pairing::proof(
            &secret,
            &self.fp_offerer,
            &self.fp_answerer,
            &self.n_offerer,
            &self.n_answerer,
        );
        pairing::proof_matches(&want, &data[33..])
    }
}

/// What a transfer starts with.
pub(crate) struct Start {
    pub sid: String,
    /// The other device's id, and its name for the request.
    pub with: String,
    pub name: String,
    /// On this device's network: a direct path gets the longest wait.
    pub near: bool,
    /// What this side sends; `None` on the receiving side.
    pub giving: Option<(Offer, Arc<dyn Source>)>,
    pub origin: String,
    pub config: Arc<tokio::sync::Mutex<IceConfig>>,
    /// The ICE servers are as given, never asked for (a connection made without the server).
    pub fixed: bool,
    /// Sends a signal to the other device, the transfer's id with it.
    pub signal: peer::Signal,
    /// Sending to a device it's paired with: what it proves that with.
    pub proof: Option<Proof>,
    /// Receiving: the pairings a sender's proof is checked against.
    pub secrets: Secrets,
    pub tell: Tell,
}

/// Starts a transfer's task, answering `first` (the other side's offer) if
/// there is one; what's for it afterwards goes on what this returns.
pub(crate) fn start(start: Start, first: Option<Value>) -> mpsc::UnboundedSender<SessionIn> {
    let (tx, rx) = mpsc::unbounded_channel();
    let session = Session {
        state: Transfer {
            sid: start.sid,
            peer: start.with,
            outgoing: start.giving.is_some(),
            phase: Phase::Connecting,
            code: String::new(),
            moved: 0,
            arrived: 0,
            total: start.giving.as_ref().map(|(offer, _)| offer.total_size()).unwrap_or(0),
            reconnecting: false,
            problem: None,
            direct: false,
            relayed: false,
            lanes: 0,
        },
        giving: start.giving,
        name: start.name,
        near: start.near,
        origin: start.origin,
        config: start.config,
        fixed: start.fixed,
        out: start.tell,
        inputs: tx.clone(),
        signal: start.signal,
        peer: None,
        dc: None,
        nonce: crate::random::<NONCE_BYTES>(),
        commit_sent: false,
        their_commit: None,
        transcript: None,
        proof: start.proof,
        secrets: start.secrets,
        proven: false,
        outgoing: None,
        incoming: None,
        lanes: None,
        accepting: Arc::new(AtomicBool::new(false)),
        sending: None,
        told: None,
        linger: false,
        they_ended: false,
    };
    tokio::spawn(session.run(rx, first));
    tx
}

pub(crate) enum SessionIn {
    Signal(Value),
    Link(LinkEvent),
    Channel(DataChannelEvent),
    Lane(LaneEvent),
    /// Time to see whether lanes would help (the sending side).
    OpenLanes,
    Accept(Box<dyn Sink>),
    Decline,
    Cancel,
    VerifyTimeout,
}

/// One transfer: its connection, the code, and the frames either way.
struct Session {
    state: Transfer,
    /// What this side sends; `None` on the receiving side.
    giving: Option<(Offer, Arc<dyn Source>)>,
    /// The other device's name, for the request.
    name: String,
    near: bool,
    origin: String,
    config: Arc<tokio::sync::Mutex<IceConfig>>,
    fixed: bool,
    out: Tell,
    inputs: mpsc::UnboundedSender<SessionIn>,
    signal: peer::Signal,
    peer: Option<PeerLink>,
    dc: Option<Arc<dyn DataChannel>>,
    nonce: [u8; NONCE_BYTES],
    commit_sent: bool,
    their_commit: Option<[u8; 32]>,
    /// What the code is made from, once both nonces are known.
    transcript: Option<Transcript>,
    proof: Option<Proof>,
    secrets: Secrets,
    /// The receiving side: the sender proved it's a paired device, before its Offer.
    proven: bool,
    outgoing: Option<Outgoing>,
    incoming: Option<Incoming>,
    /// The transfer's extra lanes (net/lanes.rs): the sending side opens
    /// them on a slow path, the receiving side takes them once it accepts.
    lanes: Option<Lanes>,
    accepting: Arc<AtomicBool>,
    sending: Option<Sending>,
    told: Option<Instant>,
    linger: bool,
    /// The other side said it's over (`gone`).
    they_ended: bool,
}

impl Session {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<SessionIn>, first: Option<Value>) {
        self.tell();
        match self.open().await {
            Ok(()) => {
                if let (Some(first), Some(peer)) = (first, &self.peer) {
                    peer.handle(first);
                }
                let inputs = self.inputs.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(VERIFY_TIMEOUT).await;
                    let _ = inputs.send(SessionIn::VerifyTimeout);
                });
            }
            Err(e) => {
                log::warn!("{e}");
                self.fail(Problem::Failed);
            }
        }
        let mut tick = tokio::time::interval(TICK);
        while !self.state.phase.finished() {
            // Everything that has come first: acknowledgements make room.
            while let Ok(input) = rx.try_recv() {
                self.on_input(input).await;
            }
            if self.state.phase.finished() {
                break;
            }
            if self.send_next().await == Step::Sent {
                continue;
            }
            let full = self.outgoing.as_ref().is_some_and(|o| o.waiting_for_room());
            let watching = self.outgoing.as_ref().is_some_and(|o| o.phase() == Sent::Sending);
            tokio::select! {
                input = rx.recv() => match input {
                    Some(input) => self.on_input(input).await,
                    None => self.finish(Phase::Stopped),
                },
                _ = tick.tick() => self.progress(true),
                _ = tokio::time::sleep(ROOM_POLL), if full => {}
                _ = tokio::time::sleep(outgoing::WATCH_EVERY), if watching && !full => {}
            }
        }
        if self.linger {
            tokio::time::sleep(LINGER).await;
        }
        // The other side is told it's over unless it knows: its connection may
        // have gone quiet, and it would wait, or try to bring it back.
        let they_declined = self.giving.is_some() && self.state.phase == Phase::Declined;
        if !self.they_ended && !they_declined && self.state.phase != Phase::Done {
            (self.signal)(json!({ "gone": true }));
        }
        self.lanes = None;
        if let Some(dc) = self.dc.take() {
            let _ = dc.close().await;
        }
        if let Some(peer) = self.peer.take() {
            peer.shutdown().await;
        }
        (self.out)(SessionEvent::Ended(self.state.sid.clone()));
    }

    /// The connection; on the sending side its data channel and the offer to make it.
    async fn open(&mut self) -> Result<(), String> {
        let config = {
            let mut config = self.config.lock().await;
            if !self.fixed && !config.fresh() {
                *config = ice::fetch(&self.origin).await;
            }
            config.clone()
        };
        let inputs = self.inputs.clone();
        let events = Arc::new(move |event| {
            let _ = inputs.send(SessionIn::Link(event));
        });
        let peer = PeerLink::new(&self.origin, &config, self.near, self.signal.clone(), events).await?;
        if self.giving.is_some() {
            let dc = peer
                .pc()
                .create_data_channel("nearby", None)
                .await
                .map_err(|e| e.to_string())?;
            self.attach(dc);
            peer.offer();
        }
        self.peer = Some(peer);
        Ok(())
    }

    fn attach(&mut self, dc: Arc<dyn DataChannel>) {
        let reader = dc.clone();
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            while let Some(event) = reader.poll().await {
                if inputs.send(SessionIn::Channel(event)).is_err() {
                    return;
                }
            }
            let _ = inputs.send(SessionIn::Channel(DataChannelEvent::OnClose));
        });
        self.dc = Some(dc);
    }

    async fn on_input(&mut self, input: SessionIn) {
        match input {
            SessionIn::Signal(data) => {
                if data["gone"] == true {
                    self.gone();
                } else if let Some(lane) = data.get("lane") {
                    if let Some(lanes) = &self.lanes {
                        lanes.handle(data);
                    } else if data.get("sdp").is_some() {
                        (self.signal)(json!({ "lane": lane, "refuse": true }));
                    }
                } else if let Some(peer) = &self.peer {
                    peer.handle(data);
                }
            }
            SessionIn::Link(LinkEvent::DataChannel(dc)) => {
                if self.dc.is_none() && self.giving.is_none() {
                    self.attach(dc);
                }
            }
            SessionIn::Link(LinkEvent::Recovering(on)) => {
                self.state.reconnecting = on;
                self.tell();
            }
            SessionIn::Link(LinkEvent::Failed) => self.fail(Problem::Failed),
            SessionIn::Channel(DataChannelEvent::OnOpen) => {
                // The sender speaks first; the receiver only answers. It made
                // the channel, so it speaks a moment after it opens.
                if self.giving.is_some() {
                    tokio::time::sleep(crate::net::peer::FIRST_FRAME_AFTER).await;
                    self.send_commit().await;
                }
            }
            SessionIn::Channel(DataChannelEvent::OnMessage(message)) => self.on_frame(&message.data).await,
            SessionIn::Channel(DataChannelEvent::OnClose) => self.fail(Problem::Failed),
            SessionIn::Channel(_) => {}
            SessionIn::Lane(event) => self.on_lane(event).await,
            SessionIn::OpenLanes => self.open_lanes().await,
            SessionIn::Accept(sink) => {
                if self.state.phase == Phase::Asking
                    && let Some(incoming) = self.incoming.as_mut()
                {
                    let out = incoming.accept(sink, ACCEPT_PARTS);
                    self.accepting.store(true, Ordering::Relaxed);
                    self.state.phase = Phase::Moving;
                    self.tell();
                    self.handle(out).await;
                }
            }
            SessionIn::Decline => {
                if let Some(incoming) = self.incoming.as_mut() {
                    let out = incoming.decline();
                    self.handle(out).await;
                }
                self.finish(Phase::Declined);
            }
            SessionIn::Cancel => {
                self.abort();
                self.finish(Phase::Stopped);
            }
            SessionIn::VerifyTimeout => {
                if self.state.code.is_empty() {
                    self.fail(Problem::Failed);
                }
            }
        }
    }

    async fn send(&mut self, frame: Vec<u8>) {
        if let Some(dc) = &self.dc
            && let Err(e) = dc.send(BytesMut::from(&frame[..])).await
        {
            log::debug!("send: {e}");
        }
    }

    async fn send_commit(&mut self) {
        if !self.commit_sent {
            self.commit_sent = true;
            self.send(frame(COMMIT, &sas::commit(&self.nonce))).await;
        }
    }

    async fn on_frame(&mut self, data: &[u8]) {
        if self.state.phase.finished() {
            return;
        }
        if self.state.code.is_empty() {
            // The code first (docs/PROTOCOL.md, "Nearby mode: the short code").
            let nonce: Option<[u8; NONCE_BYTES]> = data.get(1..).and_then(|n| n.try_into().ok());
            return match (data.first(), nonce, self.their_commit) {
                (Some(&COMMIT), Some(commitment), None) => {
                    self.their_commit = Some(commitment);
                    self.send_commit().await;
                    self.send(frame(REVEAL, &self.nonce)).await;
                }
                (Some(&REVEAL), Some(theirs), Some(commitment)) => {
                    if sas::matches(&theirs, &commitment) {
                        self.verified(&theirs).await;
                    } else {
                        self.fail(Problem::Tampered);
                    }
                }
                _ => self.fail(Problem::Failed),
            };
        }
        // A paired sender's proof comes before its Offer.
        if self.incoming.is_some() && self.state.phase == Phase::Connecting && data.first() == Some(&PROOF) {
            self.proven |= self
                .transcript
                .as_ref()
                .is_some_and(|t| t.proven_by(data, &self.secrets));
            return;
        }
        if let Some(outgoing) = self.outgoing.as_mut() {
            let offered = outgoing.phase() == Sent::Offered;
            if outgoing.receive(data) {
                // Accepted, and the receiver takes parts: lanes may help, once the path has settled.
                if offered && outgoing.phase() == Sent::Sending && outgoing.takes_parts() {
                    let inputs = self.inputs.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(lanes::LANE_DELAY).await;
                        let _ = inputs.send(SessionIn::OpenLanes);
                    });
                }
                self.follow();
            }
        } else if let Some(incoming) = self.incoming.as_mut() {
            let out = incoming.receive(data);
            self.handle(out).await;
        }
    }

    /// Both nonces are known: the code, then the offer (sending) or the wait for it.
    async fn verified(&mut self, theirs: &[u8; NONCE_BYTES]) {
        let Some(peer) = &self.peer else { return };
        let remote = peer.pc().remote_description().await.map(|d| d.sdp).unwrap_or_default();
        let Some(their_print) = fingerprint_of(&remote) else {
            return self.fail(Problem::Failed);
        };
        let ours = peer::fingerprint();
        // The offerer is the sender.
        let transcript = if self.giving.is_some() {
            Transcript {
                fp_offerer: ours,
                fp_answerer: their_print,
                n_offerer: self.nonce,
                n_answerer: *theirs,
            }
        } else {
            Transcript {
                fp_offerer: their_print,
                fp_answerer: ours,
                n_offerer: *theirs,
                n_answerer: self.nonce,
            }
        };
        self.state.code = transcript.code();
        let proof = self.proof.map(|proof| transcript.proof_frame(&proof));
        self.transcript = Some(transcript);
        let Some((offer, _)) = &self.giving else {
            self.incoming = Some(Incoming::new(Box::new(Plain)));
            let config = self.config.lock().await.clone();
            let inputs = self.inputs.clone();
            self.lanes = Some(Lanes::answerer(
                peer.pc(),
                self.origin.clone(),
                config,
                self.signal.clone(),
                self.accepting.clone(),
                Arc::new(move |event| {
                    let _ = inputs.send(SessionIn::Lane(event));
                }),
            ));
            return self.tell();
        };
        let mut outgoing = Outgoing::new(Box::new(Plain), offer.clone(), peer::max_message(&remote));
        match outgoing.start() {
            Ok(offer) => {
                // Paired with it: the proof goes first, for the offer to be taken without asking.
                if let Some(proof) = proof {
                    self.send(proof).await;
                }
                self.send(offer).await;
                if let Some(dc) = &self.dc {
                    self.sending = Some(Sending::new(dc.clone(), peer::max_message(&remote)));
                }
                self.outgoing = Some(outgoing);
                self.state.phase = Phase::Waiting;
                self.tell();
            }
            Err(_) => self.fail(Problem::TooLarge),
        }
    }

    /// What the receiving side's transfer wants done.
    async fn handle(&mut self, outputs: Vec<Output>) {
        for output in outputs {
            match output {
                Output::Send(frame) => self.send(frame).await,
                Output::Offer(offer) => {
                    self.state.total = offer.total_size();
                    self.state.phase = Phase::Asking;
                    (self.out)(SessionEvent::Request {
                        sid: self.state.sid.clone(),
                        from: self.state.peer.clone(),
                        proven: self.proven,
                        name: self.name.clone(),
                        code: self.state.code.clone(),
                        offer,
                    });
                    self.tell();
                }
                Output::Progress { .. } => self.progress(false),
                Output::Done => self.finish(Phase::Done),
                Output::Error(_) => self.fail(Problem::Failed),
            }
        }
    }

    /// Sends the next frame, if one may go.
    async fn send_next(&mut self) -> Step {
        let (Some(outgoing), Some(sending), Some((_, source))) =
            (self.outgoing.as_mut(), self.sending.as_mut(), &self.giving)
        else {
            return Step::Waiting;
        };
        if outgoing.phase() == Sent::Sending {
            sending.watch(outgoing).await;
        }
        let step = sending.step(outgoing, &**source).await;
        if step == Step::Failed {
            self.follow();
        }
        step
    }

    /// The sending side, on a path that isn't local: more lanes for the rest.
    async fn open_lanes(&mut self) {
        let (Some(outgoing), Some(peer)) = (&self.outgoing, &self.peer) else {
            return;
        };
        if self.lanes.is_some() || outgoing.phase() != Sent::Sending {
            return;
        }
        let left = outgoing.progress().total.saturating_sub(outgoing.progress().confirmed);
        let pc = peer.pc();
        if !lanes::wants_lanes(&pc, left, self.near).await {
            return;
        }
        let config = self.config.lock().await.clone();
        let inputs = self.inputs.clone();
        let dialer = Lanes::dialer(
            pc,
            self.origin.clone(),
            config,
            self.signal.clone(),
            Arc::new(move |event| {
                let _ = inputs.send(SessionIn::Lane(event));
            }),
        );
        dialer.open(lanes::MAX_LANES);
        self.lanes = Some(dialer);
    }

    async fn on_lane(&mut self, event: LaneEvent) {
        match event {
            // Parts on a lane come as they are, as on the main connection: each
            // lane's certificate is checked against the main one's.
            LaneEvent::Message(id, raw) => {
                if !self.state.phase.finished()
                    && let Some(incoming) = self.incoming.as_mut()
                {
                    let out = incoming.receive_lane(&raw, id);
                    self.handle(out).await;
                }
            }
            LaneEvent::Open(id, dc) => {
                let lanes = match (self.outgoing.as_mut(), self.sending.as_mut()) {
                    (Some(outgoing), Some(sending)) => {
                        sending.add_lane(id, dc, Box::new(Plain), outgoing).await;
                        sending.lanes() as u8
                    }
                    // The receiving side: one more that carries parts to it.
                    _ => self.state.lanes.saturating_add(1),
                };
                self.lanes_changed(lanes);
            }
            LaneEvent::Gone(id) => {
                let lanes = match (self.outgoing.as_mut(), self.sending.as_mut()) {
                    (Some(outgoing), Some(sending)) => {
                        sending.remove_lane(id, outgoing);
                        sending.lanes() as u8
                    }
                    _ => self.state.lanes.saturating_sub(1),
                };
                self.lanes_changed(lanes);
            }
        }
    }

    fn lanes_changed(&mut self, lanes: u8) {
        if lanes != self.state.lanes {
            self.state.lanes = lanes;
            self.tell();
        }
    }

    /// The sending side's transfer, as this one's state.
    fn follow(&mut self) {
        let Some(outgoing) = &self.outgoing else { return };
        let progress = outgoing.progress();
        match progress.phase {
            Sent::Offered => {}
            Sent::Sending => {
                let started = self.state.phase != Phase::Moving;
                self.state.phase = Phase::Moving;
                self.state.moved = progress.confirmed;
                self.state.arrived = progress.arrived;
                if started {
                    self.told = Some(Instant::now());
                    self.tell();
                } else {
                    self.progress(false);
                }
            }
            Sent::Delivered => self.finish(Phase::Done),
            Sent::Declined => self.finish(Phase::Declined),
            Sent::Failed => self.fail(Problem::Failed),
        }
    }

    /// Progress, at most every PROGRESS_EVERY unless `now`.
    fn progress(&mut self, now: bool) {
        if self.state.phase != Phase::Moving {
            return;
        }
        if !now && self.told.is_some_and(|at| at.elapsed() < PROGRESS_EVERY) {
            return;
        }
        if let Some(incoming) = &self.incoming {
            (self.state.moved, self.state.arrived) = incoming.progress();
        }
        self.told = Some(Instant::now());
        self.tell();
    }

    fn abort(&mut self) {
        if let Some(incoming) = self.incoming.as_mut() {
            incoming.abort();
        }
        if let Some(outgoing) = self.outgoing.as_mut() {
            outgoing.fail();
        }
    }

    /// The other side ended it: stopped or declined it, or gave up on it.
    fn gone(&mut self) {
        self.they_ended = true;
        if self.state.phase == Phase::Asking {
            // Taken back before anyone answered: the request just goes.
            self.abort();
            self.finish(Phase::Stopped);
        } else {
            self.fail(Problem::Failed);
        }
    }

    fn fail(&mut self, problem: Problem) {
        if self.state.phase.finished() {
            return;
        }
        self.abort();
        self.state.problem = Some(problem);
        self.finish(Phase::Failed);
    }

    fn finish(&mut self, phase: Phase) {
        if self.state.phase.finished() {
            return;
        }
        self.accepting.store(false, Ordering::Relaxed);
        self.state.phase = phase;
        if phase == Phase::Done {
            self.state.moved = self.state.total;
            self.state.arrived = self.state.total;
        }
        // A last frame (Done, Decline) has to get out before the connection closes.
        self.linger = matches!(phase, Phase::Done | Phase::Declined);
        self.tell();
    }

    fn tell(&self) {
        (self.out)(SessionEvent::Transfer(self.state.clone()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed(id: &str, tag: &str) -> Peer {
        Peer {
            id: id.into(),
            name: format!("Listed {id}"),
            device: "mobile".into(),
            platform: "android".into(),
            tag: tag.into(),
            via: vec!["paired".into()],
            room: String::new(),
            speaks: Speaks::default(),
            direct: false,
            p2p: None,
            pairs: Vec::new(),
        }
    }

    fn found(tag: &str, caps: &[&str]) -> Found {
        Found {
            tag: tag.into(),
            id: format!("{tag:0>64}"),
            name: format!("Found {tag}"),
            device: "desktop".into(),
            platform: "linux".into(),
            speaks: Speaks {
                v: 1,
                caps: caps.iter().map(|c| c.to_string()).collect(),
            },
            addrs: vec![([192, 168, 1, 9], 4433).into()],
        }
    }

    #[test]
    fn devices_found_on_the_network_and_listed_show_once() {
        let peers = merged(
            &[listed("p1", "t1"), listed("p2", "t2"), listed("p3", "")],
            &[
                found("t1", &["quic"]),
                found("t4", &["quic"]),
                found("t2", &[]),
                found("t5", &[]),
            ],
            false,
        );
        let shown: Vec<(&str, bool)> = peers.iter().map(|p| (p.id.as_str(), p.direct)).collect();
        // Listed and found: as listed, reached directly. Found alone: by its
        // tag, on this network. One that doesn't speak QUIC: as listed, or not at all.
        assert_eq!(shown, [("p1", true), ("p2", false), ("p3", false), ("direct-t4", true)]);
        assert_eq!(peers[0].via, ["paired"]);
        assert_eq!(peers[3].via, ["network"]);
        assert_eq!(peers[3].name, "Found t4");
        assert!(peers[3].near());
        assert_eq!(peers[0].p2p.as_deref(), Some(format!("{:0>64}", "t1").as_str()));
        assert_eq!(peers[3].p2p.as_deref(), Some(format!("{:0>64}", "t4").as_str()));
    }

    #[test]
    fn apps_far_away_through_the_relay() {
        let id = "ab".repeat(32);
        let mut app = listed("p1", "t1");
        (app.p2p, app.speaks) = (Some(id.clone()), Speaks::ours());
        let mut old = listed("p2", "t2");
        old.p2p = Some(id);
        let browser = listed("p3", "t3");
        let both = [app, old, browser];
        // Only an app that says it speaks QUIC, and only with the relay at this end.
        let direct = |relay| merged(&both, &[], relay).iter().map(|p| p.direct).collect::<Vec<_>>();
        assert_eq!(direct(true), [true, false, false]);
        assert_eq!(direct(false), [false, false, false]);
    }

    #[test]
    fn keys_in_the_list() {
        let peer = |p2p: Value| Peer::of(&json!({ "id": "p", "p2p": p2p })).unwrap().p2p;
        assert_eq!(peer(json!("AB".repeat(32))), Some("ab".repeat(32)));
        assert_eq!(peer(json!("ab".repeat(31))), None);
        assert_eq!(peer(json!(7)), None);
    }

    #[test]
    fn an_app_is_known_by_its_key() {
        let key = "ab".repeat(32);
        // The server lists it, with its key.
        let listed_app = Peer::of(&json!({ "id": "p1", "tag": "t1", "via": ["paired"], "p2p": key })).unwrap();
        let shown = merged(&[listed_app], &[], false);
        let app = known(&shown, &key);
        assert_eq!((app.id.as_str(), app.name.as_str()), ("p1", ""));

        // An app found on the network alone, and a key nobody shows.
        let shown = merged(&[], &[found("t3", &["quic"])], false);
        let near = known(&shown, &format!("{:0>64}", "t3"));
        assert_eq!((near.id.as_str(), near.name.as_str()), ("direct-t3", "Found t3"));
        assert!(known(&shown, &"ef".repeat(32)).id.starts_with("direct-"));
    }

    #[test]
    fn a_sender_proves_only_a_pairing_made_end_to_end_the_server_lists() {
        let (a, b, c) = ("aa".repeat(32), "bb".repeat(32), "cc".repeat(32));
        let pairs = [
            PairKey {
                key: a.clone(),
                secret: None,
            },
            PairKey {
                key: b.clone(),
                secret: Some([2; 32]),
            },
        ];
        let peer = |listed: &[&String], caps: &[&str]| {
            Peer::of(&json!({ "id": "p", "via": ["paired"], "pairs": listed, "caps": caps })).unwrap()
        };
        // Shared, and made end to end: proved, by its id and secret.
        let proof = proof_for(&peer(&[&a, &b], &["pair2"]), &pairs).expect("a proof");
        assert_eq!((proof.key, proof.secret), ([0xbb; 32], [2; 32]));
        // Made the old way (no secret), or one this device doesn't have.
        assert!(proof_for(&peer(&[&a], &["pair2"]), &pairs).is_none());
        assert!(proof_for(&peer(&[&c], &["pair2"]), &pairs).is_none());
        // A device that doesn't take a proof gets none: it would be no use to it.
        assert!(proof_for(&peer(&[&b], &["retry"]), &pairs).is_none());
        // The server listing nothing shared.
        assert!(proof_for(&peer(&[], &["pair2"]), &pairs).is_none());
    }

    #[test]
    fn a_proof_holds_for_its_own_connection_and_pairing_alone() {
        let transcript = |n: u8| Transcript {
            fp_offerer: "sha-256 AA".into(),
            fp_answerer: "sha-256 BB".into(),
            n_offerer: [n; NONCE_BYTES],
            n_answerer: [9; NONCE_BYTES],
        };
        let proof = Proof {
            key: [0xbb; 32],
            secret: [2; 32],
        };
        let sent = transcript(1).proof_frame(&proof);
        assert_eq!((sent.len(), sent[0]), (65, PROOF));
        let secrets: Secrets = Arc::new(Mutex::new(vec![PairKey {
            key: "bb".repeat(32),
            secret: Some([2; 32]),
        }]));
        assert!(transcript(1).proven_by(&sent, &secrets));
        // Another connection (other nonces), another secret, or none.
        assert!(!transcript(3).proven_by(&sent, &secrets));
        let other: Secrets = Arc::new(Mutex::new(vec![PairKey {
            key: "bb".repeat(32),
            secret: Some([3; 32]),
        }]));
        assert!(!transcript(1).proven_by(&sent, &other));
        assert!(!transcript(1).proven_by(&sent, &Secrets::default()));
        // Cut short, or something else.
        assert!(!transcript(1).proven_by(&sent[..64], &secrets));
        assert!(!transcript(1).proven_by(&[&[COMMIT][..], &sent[1..]].concat(), &secrets));
    }

    #[test]
    fn quic_as_the_own_relay_allows() {
        use RelayUse::*;
        // (turned on, only through relays, own relay) → the paths it may take
        let cases = [
            ((true, false, None), Some(Paths::Everywhere)),
            ((true, false, Some(Alongside)), Some(Paths::Everywhere)),
            // The own relay instead of the site's: never the site's relay for apps.
            ((true, false, Some(Instead)), Some(Paths::Network)),
            // Everything through the own relay: no QUIC, so no address given away.
            ((true, false, Some(Always)), None),
            ((true, true, None), Some(Paths::Relayed)),
            ((true, true, Some(Alongside)), Some(Paths::Relayed)),
            ((true, true, Some(Instead)), None),
            ((true, true, Some(Always)), None),
            ((false, false, None), None),
            ((false, true, None), None),
        ];
        for ((direct, relay_only, own), want) in cases {
            assert_eq!(paths(direct, relay_only, own), want, "{direct} {relay_only} {own:?}");
        }
        assert!(Paths::Everywhere.relay() && Paths::Relayed.relay() && !Paths::Network.relay());
    }

    #[test]
    fn names_lose_what_would_make_one_look_like_another() {
        let ch = |n: u32| char::from_u32(n).unwrap().to_string();
        // A right-to-left override, a zero-width space, a control character.
        let posing = format!("Mom{}s phone{}{}x", ch(0x202E), ch(0x200B), ch(0x07));
        assert_eq!(clean_name(&posing), "Moms phonex");
        // Persian keeps its zero-width non-joiner, an emoji its joiner.
        let persian = format!("گوشی{}ها", ch(0x200C));
        assert_eq!(clean_name(&persian), persian);
        let family = format!("{}{}{}", ch(0x1F469), ch(0x200D), ch(0x1F467));
        assert_eq!(clean_name(&family), family);
        // Spaces as one, and at most 40 characters.
        assert_eq!(clean_name("  Desk \t\n  PC  "), "Desk PC");
        assert_eq!(clean_name(&"x".repeat(60)).len(), 40);
        assert_eq!(clean_name(&ch(0xFEFF)), "");
        // From the server too.
        let listed = Peer::of(&json!({ "id": "p", "name": format!("A{}B", ch(0x2066)) })).unwrap();
        assert_eq!(listed.name, "AB");
    }

    #[test]
    fn transfers_that_ended_are_remembered_the_last_64() {
        let mut over = Over::default();
        for n in 0..70 {
            over.add(format!("{n:016x}"));
        }
        assert!(!over.has(&format!("{:016x}", 5)));
        assert!(over.has(&format!("{:016x}", 6)));
        assert!(over.has(&format!("{:016x}", 69)));
        assert!(!over.has("something else"));
    }
}
