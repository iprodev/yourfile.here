//! A transfer's extra lanes (docs/PROTOCOL.md, "Lanes"; the web app's
//! lib/transfer/lanes.ts): on a path that isn't local, the sender opens up to
//! seven more WebRTC connections, each with one ordered data channel, and
//! sends numbered parts on all of them at once. Each connection has a
//! congestion window of its own, so together they get far more through a
//! slow path than one does.
//!
//! The sending side dials them; the receiving side answers, and checks that
//! each comes from the device the main connection trusts (the same
//! certificate) before it takes what arrives on them. A lane that doesn't
//! open, or goes away, is simply dropped; what it carried goes again on the
//! others (transfer/outgoing.rs).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use bytes::Bytes;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionEventHandler, RTCIceCandidateInit, RTCIceCandidateType, RTCIceGatheringState,
    RTCPeerConnectionIceEvent, RTCPeerConnectionState, RTCSessionDescription, RTCStatsReport, RTCStatsReportEntry,
    StatsSelector,
};

use crate::net::addresses::fingerprint_of;
use crate::net::ice::{self, IceConfig, IceServer};
use crate::net::peer::{self, Signal};
use crate::net::relay;

pub const MAX_LANES: u8 = 7;
/// After a transfer starts: time for the main connection to settle on its
/// path, and for a small transfer to be done without lanes.
pub const LANE_DELAY: Duration = Duration::from_millis(1500);
/// Lanes take a few seconds to open: not worth it for less than this.
pub const LANE_MIN_BYTES: u64 = 4 * 1024 * 1024;
/// A lane that hasn't opened by then is dropped.
const OPEN: Duration = Duration::from_secs(15);
/// A lane disconnected for this long is dropped.
const DROP: Duration = Duration::from_secs(3);

/// What the lanes tell the transfer.
pub enum LaneEvent {
    /// A lane's channel is open: what goes on it is sealed afresh.
    Open(u8, Arc<dyn DataChannel>),
    /// A message on a lane, in order for that lane.
    Message(u8, Bytes),
    /// A lane that was open has gone.
    Gone(u8),
}

pub type LaneEvents = Arc<dyn Fn(LaneEvent) + Send + Sync>;

/// How data travels on a connection's chosen path (the web app's
/// routeOfPair, in lib/rtc.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// Between the devices' own addresses on one network.
    Local,
    Internet,
    /// Through a relay; `own`: this device's own, at either end (net/relay.rs).
    Relay {
        own: bool,
    },
}

/// One end of the chosen pair, as the statistics describe it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct End {
    pub kind: RTCIceCandidateType,
    pub address: Option<String>,
}

/// The chosen pair's ends, local first. The other side's end, when it was
/// found on the way (peer-reflexive), isn't in the report: from a device that
/// gave only relays it's one of those, and otherwise it's left out.
pub fn chosen_pair(report: &RTCStatsReport) -> Option<Vec<End>> {
    let selected = report.iter().find_map(|entry| match entry {
        RTCStatsReportEntry::Transport(t) if !t.selected_candidate_pair_id.is_empty() => {
            Some(t.selected_candidate_pair_id.clone())
        }
        _ => None,
    });
    let pair = report
        .candidate_pairs()
        .find(|p| selected.as_deref() == Some(p.stats.id.as_str()))
        .or_else(|| report.candidate_pairs().find(|p| p.nominated))?;
    let end = |id: &str| {
        report.iter().find_map(|entry| match entry {
            RTCStatsReportEntry::LocalCandidate(c) | RTCStatsReportEntry::RemoteCandidate(c)
                if peer::is_candidate(entry.id(), id) =>
            {
                Some(End {
                    kind: c.candidate_type,
                    address: c.address.clone(),
                })
            }
            _ => None,
        })
    };
    let remote = end(&pair.remote_candidate_id).or_else(|| {
        let given: Vec<RTCIceCandidateType> = report
            .iter()
            .filter_map(|entry| match entry {
                RTCStatsReportEntry::RemoteCandidate(c) => Some(c.candidate_type),
                _ => None,
            })
            .collect();
        (!given.is_empty() && given.iter().all(|kind| *kind == RTCIceCandidateType::Relay)).then_some(End {
            kind: RTCIceCandidateType::Relay,
            address: None,
        })
    });
    Some([end(&pair.local_candidate_id), remote].into_iter().flatten().collect())
}

/// The route of a pair's ends. `near`: the two devices are known to share a
/// network; `own_hosts`: where this device's own relay answers.
pub fn route_of(ends: &[End], near: bool, own_hosts: &[String]) -> Route {
    if ends.iter().any(|e| e.kind == RTCIceCandidateType::Relay) {
        let own = ends.iter().any(|e| {
            e.kind == RTCIceCandidateType::Relay
                && shown(e).is_some_and(|a| own_hosts.contains(&a.to_ascii_lowercase()))
        });
        return Route::Relay { own };
    }
    if ends.iter().any(|e| e.kind == RTCIceCandidateType::Srflx) {
        return Route::Internet;
    }
    if near
        && ends
            .iter()
            .all(|e| e.kind != RTCIceCandidateType::Prflx || shown(e).is_none_or(not_public))
    {
        return Route::Local;
    }
    // Only this end is known (the other was found on the way): its own
    // address, private behind a router either way, says nothing about the
    // path.
    if ends.len() < 2 {
        return Route::Internet;
    }
    let addresses: Vec<&str> = ends.iter().filter_map(shown).collect();
    if addresses.iter().all(|a| private(a)) {
        return Route::Local;
    }
    if addresses.len() < 2 {
        return if near { Route::Local } else { Route::Internet };
    }
    if same_network(addresses[0], addresses[1]) {
        Route::Local
    } else {
        Route::Internet
    }
}

/// An end's address, unless it's hidden (a .local name, or none).
fn shown(e: &End) -> Option<&str> {
    e.address.as_deref().filter(|a| !a.is_empty() && !a.ends_with(".local"))
}

fn ip(address: &str) -> Option<IpAddr> {
    address.split('%').next()?.parse().ok()
}

fn private(address: &str) -> bool {
    match ip(address) {
        Some(IpAddr::V4(v4)) => v4.is_private() || v4.is_link_local() || v4.is_loopback(),
        Some(IpAddr::V6(v6)) => {
            let first = v6.segments()[0];
            (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80 || v6.is_loopback()
        }
        None => false,
    }
}

/// Can only be a device's own: private, the carriers' shared range, or the
/// address a phone gives itself to reach IPv4 over IPv6 only.
fn not_public(address: &str) -> bool {
    if private(address) {
        return true;
    }
    match ip(address) {
        Some(IpAddr::V4(v4)) => {
            let [a, b, c, d] = v4.octets();
            (a == 100 && (64..=127).contains(&b)) || (a == 192 && b == 0 && c == 0 && d <= 7)
        }
        _ => false,
    }
}

fn same_network(a: &str, b: &str) -> bool {
    match (ip(a), ip(b)) {
        (Some(IpAddr::V4(a)), Some(IpAddr::V4(b))) => a.octets()[..3] == b.octets()[..3],
        (Some(IpAddr::V6(a)), Some(IpAddr::V6(b))) => a.segments()[..4] == b.segments()[..4],
        _ => false,
    }
}

/// The main connection's route now; None before it has one.
pub async fn route(main: &Arc<dyn PeerConnection>, near: bool) -> Option<Route> {
    let own_hosts = relay::own_relay_hosts().await;
    let ends = chosen_pair(&main.get_stats(Instant::now(), StatsSelector::None).await)?;
    Some(route_of(&ends, near, &own_hosts))
}

/// Whether a transfer is worth lanes: enough left to send, on anything but the local network.
pub async fn wants_lanes(main: &Arc<dyn PeerConnection>, bytes_left: u64, near: bool) -> bool {
    bytes_left >= LANE_MIN_BYTES && route(main, near).await.is_some_and(|r| r != Route::Local)
}

/// The ICE servers for this side's lanes (web lanes.ts laneServers): STUN
/// only when the main connection doesn't go through a relay; when it does,
/// the lanes' relay of the site, or only this device's own when the main
/// connection goes through that. None if they'd need a relay and there's none.
pub async fn lane_servers(main: &Arc<dyn PeerConnection>, config: &IceConfig, origin: &str) -> Option<Vec<IceServer>> {
    let direct = config.direct();
    match route(main, false).await? {
        Route::Local | Route::Internet => Some(direct),
        Route::Relay { own: true } => Some(direct.into_iter().chain(relay::lane_relays(&[])).collect()),
        Route::Relay { own: false } => {
            let site = if config.fresh() && !config.lane_servers.is_empty() {
                config.lane_servers.clone()
            } else {
                ice::fetch(origin).await.lane_servers
            };
            let relays = relay::lane_relays(&site);
            (!ice::to_rtc(&relays).is_empty()).then(|| direct.into_iter().chain(relays).collect())
        }
    }
}

/// A transfer's lanes, on either side. Dropping it closes them.
pub struct Lanes {
    inputs: mpsc::UnboundedSender<In>,
}

impl Lanes {
    /// The sending side: it opens lanes when told to (open).
    pub fn dialer(
        main: Arc<dyn PeerConnection>,
        origin: String,
        config: IceConfig,
        signal: Signal,
        events: LaneEvents,
    ) -> Lanes {
        Lanes::start(main, origin, config, signal, None, events)
    }

    /// The receiving side: it answers the sender's lanes while `accepting`
    /// (the transfer is under way and takes parts), and refuses them otherwise.
    pub fn answerer(
        main: Arc<dyn PeerConnection>,
        origin: String,
        config: IceConfig,
        signal: Signal,
        accepting: Arc<AtomicBool>,
        events: LaneEvents,
    ) -> Lanes {
        Lanes::start(main, origin, config, signal, Some(accepting), events)
    }

    fn start(
        main: Arc<dyn PeerConnection>,
        origin: String,
        config: IceConfig,
        signal: Signal,
        accepting: Option<Arc<AtomicBool>>,
        events: LaneEvents,
    ) -> Lanes {
        let (inputs, rx) = mpsc::unbounded_channel();
        let actor = Actor {
            main,
            origin,
            config,
            signal,
            accepting,
            events,
            inputs: inputs.clone(),
            lanes: HashMap::new(),
            closed: false,
        };
        tokio::spawn(actor.run(rx));
        Lanes { inputs }
    }

    /// Opens up to `count` lanes (the sending side).
    pub fn open(&self, count: u8) {
        let _ = self.inputs.send(In::Open(count.min(MAX_LANES)));
    }

    /// A lane signal from the other side (`{"lane":n,…}`).
    pub fn handle(&self, data: Value) {
        let _ = self.inputs.send(In::Signal(data));
    }
}

impl Drop for Lanes {
    fn drop(&mut self) {
        let _ = self.inputs.send(In::Close);
    }
}

enum In {
    Open(u8),
    Signal(Value),
    Local(u8, u64, Option<RTCIceCandidateInit>),
    /// The answering side's channel, as the other side opened it.
    Channel(u8, u64, Arc<dyn DataChannel>),
    /// The dialing side's channel opened.
    Opened(u8, u64),
    State(u8, u64, RTCPeerConnectionState),
    /// The lane's channel closed.
    Closed(u8, u64),
    OpenTimeout(u8, u64),
    DropTimeout(u8, u64),
    Close,
}

struct Lane {
    pc: Arc<dyn PeerConnection>,
    dc: Option<Arc<dyn DataChannel>>,
    /// Which connection for this lane number it is: events of an older one are ignored.
    generation: u64,
    open: bool,
    connected: bool,
    /// Its description has gone to the other side: its candidates may follow.
    described: bool,
    early: Vec<Value>,
}

struct Handler {
    id: u8,
    generation: u64,
    inputs: mpsc::UnboundedSender<In>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        if let Ok(init) = event.candidate.to_json() {
            let _ = self.inputs.send(In::Local(self.id, self.generation, Some(init)));
        }
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.inputs.send(In::Local(self.id, self.generation, None));
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.inputs.send(In::State(self.id, self.generation, state));
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        let _ = self.inputs.send(In::Channel(self.id, self.generation, dc));
    }
}

struct Actor {
    main: Arc<dyn PeerConnection>,
    origin: String,
    config: IceConfig,
    signal: Signal,
    /// Some on the answering side.
    accepting: Option<Arc<AtomicBool>>,
    events: LaneEvents,
    inputs: mpsc::UnboundedSender<In>,
    lanes: HashMap<u8, Lane>,
    closed: bool,
}

static GENERATIONS: AtomicU64 = AtomicU64::new(1);

impl Actor {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<In>) {
        while let Some(input) = rx.recv().await {
            match input {
                In::Close => break,
                In::Open(count) => self.open(count).await,
                In::Signal(data) => self.on_signal(data).await,
                In::Local(id, generation, candidate) => {
                    let Some(lane) = self.lane(id, generation) else {
                        continue;
                    };
                    let message = json!({ "lane": id, "candidate": candidate.map_or(Value::Null, |c| json!(c)) });
                    if lane.described {
                        (self.signal)(message);
                    } else {
                        lane.early.push(message);
                    }
                }
                In::Channel(id, generation, dc) => {
                    if self.lane(id, generation).is_some_and(|lane| lane.dc.is_none()) {
                        self.read(id, generation, dc.clone());
                        self.opened(id, generation, dc);
                    }
                }
                In::Opened(id, generation) => {
                    if let Some(dc) = self.lane(id, generation).and_then(|lane| lane.dc.clone()) {
                        self.opened(id, generation, dc);
                    }
                }
                In::State(id, generation, state) => {
                    let Some(lane) = self.lane(id, generation) else {
                        continue;
                    };
                    lane.connected = state == RTCPeerConnectionState::Connected;
                    match state {
                        RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                            self.drop_lane(id, generation).await
                        }
                        RTCPeerConnectionState::Disconnected => self.after(DROP, In::DropTimeout(id, generation)),
                        _ => {}
                    }
                }
                In::DropTimeout(id, generation) => {
                    if self.lane(id, generation).is_some_and(|lane| !lane.connected) {
                        self.drop_lane(id, generation).await;
                    }
                }
                In::OpenTimeout(id, generation) => {
                    if self.lane(id, generation).is_some_and(|lane| !lane.open) {
                        self.drop_lane(id, generation).await;
                    }
                }
                In::Closed(id, generation) => self.drop_lane(id, generation).await,
            }
        }
        self.closed = true;
        for (_, lane) in self.lanes.drain() {
            shut(lane).await;
        }
    }

    fn lane(&mut self, id: u8, generation: u64) -> Option<&mut Lane> {
        self.lanes.get_mut(&id).filter(|lane| lane.generation == generation)
    }

    fn after(&self, delay: Duration, input: In) {
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = inputs.send(input);
        });
    }

    /// Hands on what comes on a lane's channel, and tells when it opens (the
    /// dialing side) or closes.
    fn read(&self, id: u8, generation: u64, dc: Arc<dyn DataChannel>) {
        let events = self.events.clone();
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            while let Some(event) = dc.poll().await {
                match event {
                    DataChannelEvent::OnOpen => {
                        // Parts go on it a moment after it opens (FIRST_FRAME_AFTER).
                        let inputs = inputs.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(crate::net::peer::FIRST_FRAME_AFTER).await;
                            let _ = inputs.send(In::Opened(id, generation));
                        });
                    }
                    DataChannelEvent::OnMessage(message) => events(LaneEvent::Message(id, message.data.freeze())),
                    DataChannelEvent::OnClose => break,
                    _ => {}
                }
            }
            let _ = inputs.send(In::Closed(id, generation));
        });
    }

    fn opened(&mut self, id: u8, generation: u64, dc: Arc<dyn DataChannel>) {
        let Some(lane) = self.lane(id, generation) else { return };
        if lane.open {
            return;
        }
        lane.open = true;
        lane.dc = Some(dc.clone());
        (self.events)(LaneEvent::Open(id, dc));
    }

    /// A connection for lane `id`, in the table, with its timer to open.
    async fn connection(&mut self, id: u8, servers: &[IceServer]) -> Result<(Arc<dyn PeerConnection>, u64), String> {
        let generation = GENERATIONS.fetch_add(1, Ordering::Relaxed);
        let handler = Arc::new(Handler {
            id,
            generation,
            inputs: self.inputs.clone(),
        });
        let pc = peer::build(servers, handler).await?;
        self.lanes.insert(
            id,
            Lane {
                pc: pc.clone(),
                dc: None,
                generation,
                open: false,
                connected: false,
                described: false,
                early: Vec::new(),
            },
        );
        self.after(OPEN, In::OpenTimeout(id, generation));
        Ok((pc, generation))
    }

    /// Its description has gone: the candidates that waited for it follow.
    fn described(&mut self, id: u8, generation: u64) {
        let Some(lane) = self.lane(id, generation) else { return };
        lane.described = true;
        let early = std::mem::take(&mut lane.early);
        for message in early {
            (self.signal)(message);
        }
    }

    // ---- The sending side

    async fn open(&mut self, count: u8) {
        if self.accepting.is_some() {
            return;
        }
        let Some(servers) = lane_servers(&self.main, &self.config, &self.origin).await else {
            log::debug!("no relay for lanes");
            return;
        };
        for id in 1..=count {
            if self.closed || self.lanes.contains_key(&id) {
                continue;
            }
            if let Err(e) = self.dial(id, &servers).await {
                log::info!("lane {id}: {e}");
            }
        }
    }

    async fn dial(&mut self, id: u8, servers: &[IceServer]) -> Result<(), String> {
        let (pc, generation) = self.connection(id, servers).await?;
        let made = async {
            let dc = pc.create_data_channel("lane", None).await?;
            let offer = pc.create_offer(None).await?;
            pc.set_local_description(offer).await?;
            Ok::<_, webrtc::error::Error>((dc, pc.local_description().await))
        };
        let (dc, local) = match made.await {
            Ok((dc, Some(local))) => (dc, local),
            Ok((_, None)) => {
                self.drop_lane(id, generation).await;
                return Err("no description".into());
            }
            Err(e) => {
                self.drop_lane(id, generation).await;
                return Err(e.to_string());
            }
        };
        if let Some(lane) = self.lane(id, generation) {
            lane.dc = Some(dc.clone());
        }
        self.read(id, generation, dc);
        (self.signal)(json!({ "lane": id, "sdp": { "type": "offer", "sdp": local.sdp } }));
        self.described(id, generation);
        Ok(())
    }

    // ---- Both

    async fn on_signal(&mut self, data: Value) {
        let Some(id) = data["lane"].as_u64().filter(|n| (1..=MAX_LANES as u64).contains(n)) else {
            return;
        };
        let id = id as u8;
        let kind = data["sdp"]["type"].as_str();
        let answering = self.accepting.is_some();
        if answering && kind == Some("offer") {
            let sdp = data["sdp"]["sdp"].as_str().unwrap_or_default().to_string();
            self.answer(id, sdp).await;
        } else if !answering && kind == Some("answer") {
            let Some(lane) = self.lanes.get(&id) else { return };
            let (pc, generation) = (lane.pc.clone(), lane.generation);
            let sdp = data["sdp"]["sdp"].as_str().unwrap_or_default().to_string();
            let set = match RTCSessionDescription::answer(sdp.clone()) {
                Ok(answer) if self.same_device(&sdp).await => pc.set_remote_description(answer).await.is_ok(),
                _ => false,
            };
            if !set {
                self.drop_lane(id, generation).await;
            }
        } else if !answering && data.get("refuse").is_some() {
            if let Some(generation) = self.lanes.get(&id).map(|lane| lane.generation) {
                self.drop_lane(id, generation).await;
            }
        } else if let Some(candidate) = data.get("candidate")
            && !candidate.is_null()
            && let Some(lane) = self.lanes.get(&id)
            && let Ok(init) = serde_json::from_value::<RTCIceCandidateInit>(candidate.clone())
        {
            let _ = lane.pc.add_ice_candidate(init).await;
        }
    }

    /// Whether a lane's other end is the device at the other end of the main connection.
    async fn same_device(&self, sdp: &str) -> bool {
        let theirs = self
            .main
            .remote_description()
            .await
            .and_then(|d| fingerprint_of(&d.sdp));
        theirs.is_some() && fingerprint_of(sdp) == theirs
    }

    // ---- The receiving side

    async fn answer(&mut self, id: u8, sdp: String) {
        if self.lanes.contains_key(&id) {
            return;
        }
        let accepting = self.accepting.as_ref().is_some_and(|a| a.load(Ordering::Relaxed));
        if !accepting || !self.same_device(&sdp).await {
            log::debug!("lane {id} refused: not this transfer's");
            return (self.signal)(json!({ "lane": id, "refuse": true }));
        }
        let Some(servers) = lane_servers(&self.main, &self.config, &self.origin).await else {
            log::debug!("lane {id} refused: no relay for lanes");
            return (self.signal)(json!({ "lane": id, "refuse": true }));
        };
        if self.closed {
            return;
        }
        let (pc, generation) = match self.connection(id, &servers).await {
            Ok(made) => made,
            Err(e) => return log::info!("lane {id}: {e}"),
        };
        let answered = async {
            pc.set_remote_description(RTCSessionDescription::offer(sdp)?).await?;
            let answer = pc.create_answer(None).await?;
            pc.set_local_description(answer).await?;
            Ok::<_, webrtc::error::Error>(pc.local_description().await)
        };
        match answered.await {
            Ok(Some(local)) => {
                (self.signal)(json!({ "lane": id, "sdp": { "type": "answer", "sdp": local.sdp } }));
                self.described(id, generation);
            }
            Ok(None) => self.drop_lane(id, generation).await,
            Err(e) => {
                log::info!("lane {id}: {e}");
                self.drop_lane(id, generation).await;
            }
        }
    }

    async fn drop_lane(&mut self, id: u8, generation: u64) {
        if self.lane(id, generation).is_none() {
            return;
        }
        let lane = self.lanes.remove(&id).expect("checked");
        let was_open = lane.open;
        shut(lane).await;
        if was_open && !self.closed {
            (self.events)(LaneEvent::Gone(id));
        }
    }
}

async fn shut(lane: Lane) {
    if let Some(dc) = lane.dc {
        let _ = dc.close().await;
    }
    let _ = lane.pc.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn end(kind: RTCIceCandidateType, address: &str) -> End {
        End {
            kind,
            address: (!address.is_empty()).then(|| address.to_string()),
        }
    }

    #[test]
    fn routes() {
        use RTCIceCandidateType::{Host, Prflx, Relay, Srflx};
        let none: &[String] = &[];
        let route = |ends: &[End], near| route_of(ends, near, none);
        assert_eq!(
            route(&[end(Host, "192.168.1.4"), end(Host, "192.168.1.9")], false),
            Route::Local
        );
        assert_eq!(
            route(&[end(Host, "x.local"), end(Host, "y.local")], false),
            Route::Local
        );
        assert_eq!(
            route(&[end(Host, "192.168.1.4"), end(Srflx, "203.0.113.9")], false),
            Route::Internet
        );
        assert_eq!(
            route(&[end(Host, "203.0.113.4"), end(Host, "198.51.100.9")], false),
            Route::Internet
        );
        assert_eq!(
            route(&[end(Host, "203.0.113.4"), end(Host, "203.0.113.9")], false),
            Route::Local
        );
        assert_eq!(
            route(&[end(Host, "2001:db8:1:2::4"), end(Host, "2001:db8:1:2::9")], false),
            Route::Local
        );
        assert_eq!(route(&[end(Host, "203.0.113.4")], false), Route::Internet);
        assert_eq!(route(&[end(Host, "203.0.113.4")], true), Route::Local);
        assert_eq!(
            route(&[end(Host, "100.72.1.2"), end(Prflx, "100.72.1.9")], true),
            Route::Local
        );
        assert_eq!(
            route(&[end(Host, "192.168.1.4"), end(Relay, "203.0.113.9")], true),
            Route::Relay { own: false }
        );
        // The other end, learned on the way, isn't in the report: not local
        // unless the two are known to be near, whatever this end's address.
        assert_eq!(route(&[end(Host, "192.0.2.2")], false), Route::Internet);
        assert_eq!(route(&[end(Host, "10.1.0.4")], false), Route::Internet);
        assert_eq!(route(&[end(Host, "10.1.0.4")], true), Route::Local);
        // From a device that gave only relays, it's one of them.
        assert_eq!(
            route(
                &[
                    end(Host, "10.1.0.4"),
                    End {
                        kind: Relay,
                        address: None
                    }
                ],
                true
            ),
            Route::Relay { own: false }
        );
        let own = ["203.0.113.9".to_string()];
        assert_eq!(
            route_of(&[end(Relay, "203.0.113.9"), end(Host, "192.168.1.9")], false, &own),
            Route::Relay { own: true }
        );
    }

    #[test]
    fn limits() {
        assert_eq!(MAX_LANES, 7);
        assert!(OPEN > DROP);
    }
}
