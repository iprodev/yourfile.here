//! A WebRTC connection wired to the signaling, as the web app's `PeerLink`
//! (web/src/lib/rtc.ts) does it: it tries without the site's relay first and
//! brings it in only when that doesn't work, and once connected it brings a
//! connection that drops back, from the side that made the offer.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rtc::peer_connection::configuration::RTCOfferOptions;
use rtc::statistics::stats::ice_candidate_pair::RTCStatsIceCandidatePairState;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use webrtc::data_channel::DataChannel;
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCCertificate, RTCConfigurationBuilder,
    RTCIceCandidateInit, RTCIceCandidateType, RTCIceGatheringState, RTCIceTransportPolicy, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState, RTCSdpType, RTCSessionDescription, RTCStatsReport, RTCStatsReportEntry, StatsSelector,
};
use webrtc::runtime::TokioRuntime;

use crate::net::ice::{self, IceConfig, IceServer};
use crate::net::relay;
use crate::speaks::Speaks;

// A direct connection normally forms within a second or two. Past this, the
// side that made the offer brings in the relay, unless a direct path is still
// forming: then it waits, in steps, up to DIRECT_MAX. Bringing in the relay
// restarts ICE, which throws away the checks under way.
const DIRECT: Duration = Duration::from_secs(4);
const DIRECT_STEP: Duration = Duration::from_secs(2);
const DIRECT_MAX: Duration = Duration::from_secs(12);
// Once the relay is in, how long a connection may take before it counts as failed.
const RELAY: Duration = Duration::from_secs(20);
// Once connected, a connection that drops (disconnected for DROP, or failed)
// is restarted from the side that made the offer, every RESTART, until it's
// back or RECOVER has passed. The data channel waits meanwhile.
const DROP: Duration = Duration::from_secs(3);
const RESTART: Duration = Duration::from_secs(5);
const RECOVER: Duration = Duration::from_secs(120);

/// How long the side that made a channel waits, once it's open, before its
/// first message on it. Sent at once, the message can share a packet with
/// "open this channel", and the driver at the other end (this one, in another
/// app) hands it out before it has the channel to give it to, and drops it
/// ("Failed to get data_channel"): the transfer then never starts. A moment
/// later it travels in a packet of its own. The web app waits the same
/// (`FIRST_MS`, web/src/lib/transfer/channel.ts).
pub const FIRST_FRAME_AFTER: Duration = Duration::from_millis(100);

/// Each data channel holds at most this much sent and not yet acknowledged;
/// a send past it waits. About what a browser holds at most when it sends.
pub const SEND_BUFFER: usize = 8 * 1024 * 1024;
/// The largest message this side takes (and so, sends): WebRTC's default, 64 KiB.
pub const MAX_MESSAGE: usize = 64 * 1024;

static CERTIFICATE: OnceLock<RTCCertificate> = OnceLock::new();
static RELAY_ONLY: AtomicBool = AtomicBool::new(false);

/// Every connection made from now on goes through a relay, never direct: to
/// check that the relay works (the web app's end-to-end checks force their
/// browsers the same way, with FORCE_RELAY).
pub fn set_relay_only(on: bool) {
    RELAY_ONLY.store(on, Ordering::Relaxed);
}

/// Whether every connection goes through a relay (set_relay_only).
pub fn relay_only() -> bool {
    RELAY_ONLY.load(Ordering::Relaxed)
}

fn policy() -> RTCIceTransportPolicy {
    if RELAY_ONLY.load(Ordering::Relaxed) || relay::always() {
        RTCIceTransportPolicy::Relay
    } else {
        RTCIceTransportPolicy::All
    }
}

/// This process's one DTLS certificate (ECDSA P-256), for all its connections:
/// a transfer's lanes and nearby's short code rely on it (docs/PROTOCOL.md).
pub fn certificate() -> RTCCertificate {
    CERTIFICATE
        .get_or_init(|| {
            let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).expect("an ECDSA P-256 key");
            RTCCertificate::from_key_pair(key).expect("a certificate for it")
        })
        .clone()
}

/// The certificate's fingerprint as SDP writes it: "sha-256 AB:CD:…".
pub fn fingerprint() -> String {
    certificate()
        .get_fingerprints()
        .into_iter()
        .find(|f| f.algorithm.eq_ignore_ascii_case("sha-256"))
        .map(|f| format!("sha-256 {}", f.value.to_uppercase()))
        .unwrap_or_default()
}

/// What happens to the connection, for its owner.
pub enum LinkEvent {
    /// A data channel the other side opened.
    DataChannel(Arc<dyn DataChannel>),
    /// It dropped after it had connected and is being brought back (true), or it's back (false).
    Recovering(bool),
    /// It didn't connect, or didn't come back: give up on it.
    Failed,
}

/// Sends a signal to the other side, through whichever connection to the server is current.
pub type Signal = Arc<dyn Fn(Value) + Send + Sync>;
pub type Events = Arc<dyn Fn(LinkEvent) + Send + Sync>;

/// One connection. Dropping it closes it.
pub struct PeerLink {
    pc: Arc<dyn PeerConnection>,
    inputs: mpsc::UnboundedSender<Input>,
    remote: Arc<Mutex<Speaks>>,
}

impl PeerLink {
    /// A connection with the site's servers less its relays; those come in
    /// later, freshly fetched from `origin`, if they must. `patient`: the two
    /// devices share a network, so a direct path gets the longest wait.
    pub async fn new(
        origin: &str,
        config: &IceConfig,
        patient: bool,
        signal: Signal,
        events: Events,
    ) -> Result<PeerLink, String> {
        // This device's own relay, if it has one, is in from the start; the
        // site's relays come in later, unless it uses only its own (net/relay.rs).
        let direct = relay::first_servers(&config.direct());
        let relays = relay::site_relays(config.relays());
        let (inputs, rx) = mpsc::unbounded_channel();
        let handler = Arc::new(Handler {
            inputs: inputs.clone(),
            events: events.clone(),
        });
        // Relays only: they're all there is, from the start. The other side
        // still brings its own in when this one restarts ICE, as it would for
        // a connection that didn't form without them.
        let first: Vec<IceServer> = if policy() == RTCIceTransportPolicy::Relay {
            direct.iter().chain(&relays).cloned().collect()
        } else {
            direct.clone()
        };
        let pc = build(&first, handler).await?;
        let remote = Arc::new(Mutex::new(Speaks::default()));
        let actor = Actor {
            pc: pc.clone(),
            remote: remote.clone(),
            origin: origin.to_string(),
            direct,
            // No relay to bring in: unless the site has one it hasn't given
            // credentials for yet (asked before a session was open).
            relayed: ice::to_rtc(&relays).is_empty() && !config.has_relay,
            relays,
            patient,
            signal,
            events,
            inputs: inputs.clone(),
            offerer: false,
            done: false,
            state: RTCPeerConnectionState::New,
            answered_at: None,
            dtls_server: None,
            was_connected: false,
            lost_at: None,
            timers: [0; 4],
        };
        tokio::spawn(actor.run(rx));
        Ok(PeerLink { pc, inputs, remote })
    }

    /// What the other side said it speaks, beside its last description
    /// (docs/PROTOCOL.md, "Versions"); version 1, plainly, until it has said.
    pub fn remote(&self) -> Speaks {
        self.remote.lock().unwrap().clone()
    }

    pub fn pc(&self) -> Arc<dyn PeerConnection> {
        self.pc.clone()
    }

    /// Makes the offer: this side is the one that sends.
    pub fn offer(&self) {
        let _ = self.inputs.send(Input::Offer);
    }

    /// A signal from the other side.
    pub fn handle(&self, data: Value) {
        let _ = self.inputs.send(Input::Signal(data));
    }

    pub fn close(&self) {
        let _ = self.inputs.send(Input::Close);
    }

    /// Closes it and waits until it's closed.
    pub async fn shutdown(self) {
        let _ = self.pc.close().await;
    }
}

impl Drop for PeerLink {
    fn drop(&mut self) {
        self.close();
    }
}

/// Each UDP socket's buffers, asked for (the system may give less). A burst
/// that overflows the usual ~200 KB is lost, and SCTP waits out a timeout of
/// a second or more before it sends it again.
const SOCKET_BUFFER: usize = 4 * 1024 * 1024;

/// WebRTC's Tokio runtime, with bigger socket buffers.
#[derive(Debug)]
struct Runtime;

impl webrtc::runtime::Runtime for Runtime {
    fn spawn(
        &self,
        future: std::pin::Pin<Box<dyn Future<Output = ()> + Send>>,
    ) -> Box<dyn webrtc::runtime::JoinHandle> {
        TokioRuntime.spawn(future)
    }

    fn spawn_reactor(
        &self,
        size: usize,
        future: std::pin::Pin<Box<dyn Future<Output = ()> + Send>>,
    ) -> Box<dyn webrtc::runtime::JoinHandle> {
        TokioRuntime.spawn_reactor(size, future)
    }

    fn wrap_udp_socket(
        &self,
        socket: std::net::UdpSocket,
    ) -> std::io::Result<Arc<dyn webrtc::runtime::AsyncUdpSocket>> {
        let tuned = socket2::SockRef::from(&socket);
        let _ = tuned.set_recv_buffer_size(SOCKET_BUFFER);
        let _ = tuned.set_send_buffer_size(SOCKET_BUFFER);
        TokioRuntime.wrap_udp_socket(socket)
    }

    fn wrap_tcp_listener(
        &self,
        listener: std::net::TcpListener,
    ) -> std::io::Result<Arc<dyn webrtc::runtime::AsyncTcpListener>> {
        TokioRuntime.wrap_tcp_listener(listener)
    }

    fn connect_tcp<'a>(
        &'a self,
        remote: std::net::SocketAddr,
    ) -> std::pin::Pin<Box<dyn Future<Output = std::io::Result<Arc<dyn webrtc::runtime::AsyncTcpStream>>> + Send + 'a>>
    {
        TokioRuntime.connect_tcp(remote)
    }

    fn resolve_host<'a>(
        &'a self,
        host: &'a str,
    ) -> std::pin::Pin<Box<dyn Future<Output = std::io::Result<Vec<std::net::SocketAddr>>> + Send + 'a>> {
        TokioRuntime.resolve_host(host)
    }

    fn sleep(&self, duration: Duration) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + 'static>> {
        TokioRuntime.sleep(duration)
    }

    fn interval(&self, period: Duration) -> Box<dyn webrtc::runtime::AsyncInterval> {
        TokioRuntime.interval(period)
    }

    fn block_on(&self, future: std::pin::Pin<Box<dyn Future<Output = ()> + '_>>) {
        TokioRuntime.block_on(future)
    }

    fn yield_now(&self) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + 'static>> {
        TokioRuntime.yield_now()
    }

    fn name(&self) -> &'static str {
        "tokio"
    }
}

/// Builds the connection: every interface's IPv4 and IPv6 addresses, or IPv4
/// alone where IPv6 can't be had.
pub(crate) async fn build<H: PeerConnectionEventHandler + 'static>(
    servers: &[IceServer],
    handler: Arc<H>,
) -> Result<Arc<dyn PeerConnection>, String> {
    let policy = policy();
    let mut last = String::new();
    for addrs in [vec!["0.0.0.0:0", "[::]:0"], vec!["0.0.0.0:0"]] {
        let config = RTCConfigurationBuilder::new()
            .with_ice_servers(ice::to_rtc(servers))
            .with_ice_transport_policy(policy)
            .with_certificates(vec![certificate()])
            .build();
        let built = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_handler(handler.clone())
            .with_udp_addrs(addrs.into_iter().map(String::from).collect())
            .with_data_channel_send_buffer_limit(SEND_BUFFER)
            .with_runtime(Arc::new(Runtime))
            .build()
            .await;
        match built {
            Ok(pc) => return Ok(Arc::new(pc)),
            Err(e) => last = e.to_string(),
        }
    }
    Err(format!("couldn't make a connection: {last}"))
}

enum Input {
    Offer,
    Signal(Value),
    /// A candidate of this side's, or None when gathering is complete.
    Local(Option<RTCIceCandidateInit>),
    State(RTCPeerConnectionState),
    Timer(Timer, u64),
    Close,
}

#[derive(Clone, Copy)]
enum Timer {
    /// The one that decides about the relay, or gives up: a new one replaces the last.
    Main(MainTimer),
    Drop,
    Restart,
    GiveUp,
}

#[derive(Clone, Copy)]
enum MainTimer {
    MaybeAddRelay,
    Fail,
}

impl Timer {
    fn slot(self) -> usize {
        match self {
            Timer::Main(_) => 0,
            Timer::Drop => 1,
            Timer::Restart => 2,
            Timer::GiveUp => 3,
        }
    }
}

/// The driver's callbacks, turned into inputs so they're handled in order
/// with everything else: a candidate never goes out before the description
/// it belongs to.
struct Handler {
    inputs: mpsc::UnboundedSender<Input>,
    events: Events,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        if let Ok(mut init) = event.candidate.to_json() {
            // Its m-line by number: the empty id it comes with matches none in a browser.
            init.sdp_mid = None;
            let _ = self.inputs.send(Input::Local(Some(init)));
        }
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.inputs.send(Input::Local(None));
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.inputs.send(Input::State(state));
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        (self.events)(LinkEvent::DataChannel(dc));
    }
}

struct Actor {
    pc: Arc<dyn PeerConnection>,
    remote: Arc<Mutex<Speaks>>,
    origin: String,
    direct: Vec<IceServer>,
    relays: Vec<IceServer>,
    /// The relay is in use, or there is none to add.
    relayed: bool,
    patient: bool,
    signal: Signal,
    events: Events,
    inputs: mpsc::UnboundedSender<Input>,
    offerer: bool,
    done: bool,
    state: RTCPeerConnectionState,
    /// When both descriptions were set, to know how long a direct path has had.
    answered_at: Option<Instant>,
    /// Which side of DTLS this one is, from the first offer and answer: it's
    /// kept for the connection's life, whoever offers later (see `settled`).
    dtls_server: Option<bool>,
    was_connected: bool,
    lost_at: Option<Instant>,
    /// Each timer's generation: one that fires with an older one was cleared.
    timers: [u64; 4],
}

impl Actor {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Input>) {
        while let Some(input) = rx.recv().await {
            match input {
                Input::Close => break,
                Input::Offer => {
                    self.offerer = true;
                    if let Err(e) = self.send_offer(false).await {
                        log::warn!("offer: {e}");
                        self.fail();
                    }
                }
                Input::Signal(data) => {
                    if let Err(e) = self.handle(data).await {
                        log::warn!("signal: {e}");
                    }
                }
                Input::Local(candidate) => {
                    let candidate = candidate.map_or(Value::Null, |c| json!(c));
                    (self.signal)(json!({ "candidate": candidate }));
                }
                Input::State(state) => self.on_state(state).await,
                Input::Timer(timer, generation) => {
                    if self.timers[timer.slot()] == generation && !self.done {
                        self.on_timer(timer).await;
                    }
                }
            }
            // Failed: closed now, which also lets go of a send waiting on it.
            if self.done {
                break;
            }
        }
        self.done = true;
        let _ = self.pc.close().await;
    }

    async fn on_state(&mut self, state: RTCPeerConnectionState) {
        self.state = state;
        match state {
            RTCPeerConnectionState::Connected => {
                self.stop(Timer::Main(MainTimer::Fail));
                self.was_connected = true;
                self.recovered();
            }
            // Often just a moment's silence: lost only if it lasts.
            RTCPeerConnectionState::Disconnected if self.was_connected => self.start(Timer::Drop, DROP),
            RTCPeerConnectionState::Failed => {
                if self.was_connected {
                    self.lost().await;
                } else if self.relayed {
                    self.fail();
                } else if self.offerer {
                    self.add_relay().await;
                } else {
                    // The answering side waits for the other side's offer with the relay.
                    self.start(Timer::Main(MainTimer::Fail), RELAY);
                }
            }
            _ => {}
        }
    }

    async fn on_timer(&mut self, timer: Timer) {
        if self.connected() {
            return;
        }
        match timer {
            Timer::Main(MainTimer::MaybeAddRelay) => self.maybe_add_relay().await,
            Timer::Main(MainTimer::Fail) | Timer::GiveUp => self.fail(),
            Timer::Drop => self.lost().await,
            Timer::Restart => self.restart().await,
        }
    }

    async fn handle(&mut self, data: Value) -> Result<(), String> {
        if let Some(sdp) = data.get("sdp") {
            let text = sdp["sdp"].as_str().ok_or("a description without SDP")?.to_string();
            let offer = sdp["type"] == "offer";
            *self.remote.lock().unwrap() = Speaks::of(&data);
            // A second offer is the other side bringing in the relay (an ICE
            // restart): answer with relay addresses too.
            let retry = data["retry"] == true;
            if offer && self.pc.remote_description().await.is_some() && !self.relayed && !retry {
                // Before it ever connected: the relay is its last chance. After,
                // a restart to come back has its own time (see lost).
                if !self.was_connected {
                    self.start(Timer::Main(MainTimer::Fail), RELAY);
                }
                self.use_relay().await;
            }
            // The other side's first answer says which side of DTLS it took.
            if !offer {
                self.dtls_server.get_or_insert(setup_of(&text) != Some("passive"));
            }
            let description = if offer {
                RTCSessionDescription::offer(text)
            } else {
                RTCSessionDescription::answer(text)
            }
            .map_err(|e| e.to_string())?;
            self.pc
                .set_remote_description(description)
                .await
                .map_err(|e| e.to_string())?;
            if offer {
                let answer = self.pc.create_answer(None).await.map_err(|e| e.to_string())?;
                self.pc.set_local_description(answer).await.map_err(|e| e.to_string())?;
                self.send_local().await;
                self.answered_at.get_or_insert_with(Instant::now);
            } else {
                self.answered_at.get_or_insert_with(Instant::now);
                if !self.relayed && !self.was_connected && !self.connected() {
                    self.start(Timer::Main(MainTimer::MaybeAddRelay), DIRECT);
                }
            }
        } else if let Some(candidate) = data.get("candidate").filter(|c| !c.is_null()) {
            let init: RTCIceCandidateInit = serde_json::from_value(candidate.clone()).map_err(|e| e.to_string())?;
            // An empty one marks the end of the other side's candidates.
            if !init.candidate.is_empty()
                && let Err(e) = self.pc.add_ice_candidate(init).await
            {
                log::debug!("a candidate didn't take: {e}");
            }
        }
        Ok(())
    }

    async fn send_offer(&mut self, ice_restart: bool) -> Result<(), String> {
        let offer = self
            .pc
            .create_offer(Some(RTCOfferOptions { ice_restart }))
            .await
            .map_err(|e| e.to_string())?;
        self.pc.set_local_description(offer).await.map_err(|e| e.to_string())?;
        self.send_local().await;
        Ok(())
    }

    async fn send_local(&mut self) {
        if let Some(local) = self.pc.local_description().await {
            let answer = local.sdp_type != RTCSdpType::Offer;
            let mut sdp = local.sdp;
            if answer {
                // This side's first answer takes a side of DTLS; a later one
                // says the side it has.
                let server = *self.dtls_server.get_or_insert(setup_of(&sdp) == Some("passive"));
                sdp = settled(&sdp, server);
            }
            let mut signal = json!({ "sdp": { "type": if answer { "answer" } else { "offer" }, "sdp": sdp } });
            Speaks::ours().add_to(&mut signal);
            (self.signal)(signal);
        }
    }

    /// The connection dropped after it had connected: try to bring it back.
    async fn lost(&mut self) {
        if self.done || self.lost_at.is_some() {
            return;
        }
        self.lost_at = Some(Instant::now());
        (self.events)(LinkEvent::Recovering(true));
        self.start(Timer::GiveUp, RECOVER);
        // The side that made the offer restarts ICE; the other answers.
        if self.offerer {
            self.restart().await;
        }
    }

    async fn restart(&mut self) {
        self.stop(Timer::Restart);
        if self.done || self.lost_at.is_none() || self.connected() {
            return;
        }
        // The network it's on now may need the relay.
        if !self.relayed {
            self.use_relay().await;
        }
        // An offer the other side never answered (the server was out of reach too) is simply replaced.
        if let Err(e) = self.send_offer(true).await {
            log::warn!("restart: {e}");
        }
        self.start(Timer::Restart, RESTART);
    }

    fn recovered(&mut self) {
        if self.lost_at.take().is_none() {
            return;
        }
        for timer in [Timer::Drop, Timer::Restart, Timer::GiveUp] {
            self.stop(timer);
        }
        (self.events)(LinkEvent::Recovering(false));
    }

    /// Waits longer for a path that is still forming; otherwise brings in the site's relay.
    async fn maybe_add_relay(&mut self) {
        if self.relayed || self.done || self.connected() {
            return;
        }
        let waited = self.answered_at.map_or(Duration::ZERO, |at| at.elapsed());
        let pairs = pairs_under_way(&self.pc.get_stats(Instant::now(), StatsSelector::None).await);
        if keep_waiting(waited, self.patient, pairs) {
            self.start(Timer::Main(MainTimer::MaybeAddRelay), DIRECT_STEP);
            return;
        }
        self.add_relay().await;
    }

    /// Offering side: add the relay and restart ICE, unless it connected meanwhile.
    async fn add_relay(&mut self) {
        if self.relayed || self.done || self.connected() {
            return;
        }
        self.start(Timer::Main(MainTimer::Fail), RELAY);
        self.use_relay().await;
        if let Err(e) = self.send_offer(true).await {
            log::warn!("relay offer: {e}");
            self.fail();
        }
    }

    /// Adds the site's relays, with credentials fetched for this connection
    /// alone (falling back to the ones it was given).
    async fn use_relay(&mut self) {
        self.relayed = true;
        let fresh = relay::site_relays(ice::fetch(&self.origin).await.relays());
        let relays = if ice::to_rtc(&fresh).is_empty() {
            self.relays.clone()
        } else {
            fresh
        };
        let servers: Vec<IceServer> = self.direct.iter().chain(&relays).cloned().collect();
        let config = RTCConfigurationBuilder::new()
            .with_ice_servers(ice::to_rtc(&servers))
            .with_ice_transport_policy(policy())
            .build();
        if let Err(e) = self.pc.set_configuration(config).await {
            log::warn!("couldn't add the relay: {e}");
        }
    }

    fn connected(&self) -> bool {
        self.state == RTCPeerConnectionState::Connected
    }

    fn start(&mut self, timer: Timer, after: Duration) {
        let slot = timer.slot();
        self.timers[slot] += 1;
        let generation = self.timers[slot];
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(after).await;
            let _ = inputs.send(Input::Timer(timer, generation));
        });
    }

    fn stop(&mut self, timer: Timer) {
        self.timers[timer.slot()] += 1;
    }

    fn fail(&mut self) {
        if self.done {
            return;
        }
        self.done = true;
        for slot in &mut self.timers {
            *slot += 1;
        }
        (self.events)(LinkEvent::Failed);
    }
}

/// The side of DTLS a description takes: `active` (it connects), `passive`
/// (it's connected to) or, in an offer, `actpass` (either).
fn setup_of(sdp: &str) -> Option<&str> {
    sdp.lines().find_map(|line| line.trim_end().strip_prefix("a=setup:"))
}

/// An answer with the side of DTLS this connection already has. Which side
/// each device is on is settled by the first offer and answer and can't
/// change after: an answer that says otherwise is one a browser refuses
/// ("Failed to set SSL role"), and its restart then never finishes. The
/// driver writes every answer as the connecting side, so one to an offer
/// from the device that answered the first time needs saying it right.
fn settled(sdp: &str, server: bool) -> String {
    let (from, to) = if server {
        ("a=setup:active", "a=setup:passive")
    } else {
        ("a=setup:passive", "a=setup:active")
    };
    sdp.replace(from, to)
}

/// What a connection's checks are doing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PairsUnderWay {
    /// Some address pair is still being tried.
    pub trying: bool,
    /// Checks are getting through on one.
    pub forming: bool,
    /// One still being tried goes through a relay (before the site's come in,
    /// one of the person's own).
    pub relay_trying: bool,
}

/// Whether a candidate's entry in the statistics (`RTCLocalIceCandidate_…`)
/// is the one a candidate pair names by its own id (`candidate:…`).
pub fn is_candidate(entry_id: &str, id: &str) -> bool {
    !id.is_empty() && (entry_id == id || entry_id.strip_suffix(id).is_some_and(|rest| rest.ends_with('_')))
}

pub fn pairs_under_way(report: &RTCStatsReport) -> PairsUnderWay {
    let relay_ids: Vec<&str> = report
        .iter()
        .filter_map(|entry| match entry {
            RTCStatsReportEntry::LocalCandidate(c) | RTCStatsReportEntry::RemoteCandidate(c)
                if c.candidate_type == RTCIceCandidateType::Relay =>
            {
                Some(entry.id())
            }
            _ => None,
        })
        .collect();
    let mut under = PairsUnderWay::default();
    for pair in report.candidate_pairs() {
        if pair.state == RTCStatsIceCandidatePairState::Failed {
            continue;
        }
        under.trying = true;
        if pair.requests_received > 0 || pair.responses_received > 0 {
            under.forming = true;
        }
        if relay_ids
            .iter()
            .any(|e| is_candidate(e, &pair.local_candidate_id) || is_candidate(e, &pair.remote_candidate_id))
        {
            under.relay_trying = true;
        }
    }
    under
}

/// Whether to wait longer before bringing in the site's relays, `waited` after
/// the answer (web/src/lib/rtc.ts keepWaiting).
pub fn keep_waiting(waited: Duration, patient: bool, pairs: PairsUnderWay) -> bool {
    let margin = Duration::from_millis(100);
    if pairs.relay_trying && waited < RELAY - margin {
        return true;
    }
    waited < DIRECT_MAX - margin && (pairs.forming || (patient && pairs.trying))
}

/// The largest message the other side takes, from its description: its
/// `a=max-message-size` (64 KiB when it doesn't say, unlimited for 0), and
/// never more than this side's own.
pub fn max_message(remote_sdp: &str) -> usize {
    let theirs = remote_sdp
        .lines()
        .find_map(|line| line.trim().strip_prefix("a=max-message-size:"))
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(65536);
    if theirs == 0 {
        MAX_MESSAGE
    } else {
        theirs.min(MAX_MESSAGE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_in_the_statistics() {
        assert!(is_candidate(
            "RTCLocalIceCandidate_candidate:Gf+W/4",
            "candidate:Gf+W/4"
        ));
        assert!(is_candidate("candidate:Gf", "candidate:Gf"));
        assert!(!is_candidate("RTCLocalIceCandidate_candidate:XGf", "candidate:Gf"));
        assert!(!is_candidate("RTCLocalIceCandidate_candidate:Gf", ""));
    }

    #[test]
    fn an_answer_keeps_its_side_of_dtls() {
        let answer = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=setup:active\r\na=mid:0\r\n";
        assert_eq!(setup_of(answer), Some("active"));
        assert_eq!(setup_of("v=0\r\na=mid:0\r\n"), None);
        // The side that's connected to says so in every answer, and the other doesn't.
        assert_eq!(setup_of(&settled(answer, true)), Some("passive"));
        assert_eq!(settled(answer, false), answer);
        assert_eq!(setup_of(&settled(&settled(answer, true), false)), Some("active"));
        // An offer's "either" is left as it is.
        let offer = "v=0\r\na=setup:actpass\r\n";
        assert_eq!(settled(offer, true), offer);
    }

    #[test]
    fn waiting_for_the_relay() {
        let s = Duration::from_secs;
        let forming = PairsUnderWay {
            trying: true,
            forming: true,
            relay_trying: false,
        };
        let trying = PairsUnderWay {
            forming: false,
            ..forming
        };
        let own_relay = PairsUnderWay {
            relay_trying: true,
            ..trying
        };
        assert!(keep_waiting(s(4), false, forming));
        assert!(!keep_waiting(s(12), false, forming));
        assert!(!keep_waiting(s(4), false, trying));
        assert!(keep_waiting(s(4), true, trying));
        assert!(keep_waiting(s(15), false, own_relay));
        assert!(!keep_waiting(s(20), false, own_relay));
    }

    #[test]
    fn message_sizes() {
        assert_eq!(max_message("v=0\r\na=max-message-size:262144\r\n"), 65536);
        assert_eq!(max_message("a=max-message-size:16384"), 16384);
        assert_eq!(max_message("v=0"), 65536);
        assert_eq!(max_message("a=max-message-size:0"), 65536);
    }

    #[test]
    fn one_certificate() {
        let fp = fingerprint();
        assert!(fp.starts_with("sha-256 ") && fp.len() == 8 + 32 * 3 - 1, "{fp}");
        assert_eq!(fp, fingerprint());
    }
}
