//! Sharing with a link, as the web app does it (web/src/pages/useShare.ts
//! with lib/link/sender.ts): the server gives the link a code, and everyone
//! who opens it gets their own connection and session key, and the files.
//!
//! On a slow path or through a relay, a transfer also opens lanes
//! (net/lanes.rs) and sends on all of them at once.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use crate::crypto::{
    LINK_KEY_BYTES, RECEIVER_TO_SENDER, SALT_BYTES, SENDER_TO_RECEIVER, SecureChannel, lane_receiver_to_sender,
    lane_sender_to_receiver, session_key,
};
use crate::frame::{HELLO, frame};
use crate::link::encode_link_key;
use crate::net::ice::{self, IceConfig};
use crate::net::lanes::{self, LaneEvent, Lanes};
use crate::net::origin_of;
use crate::net::peer::{self, LinkEvent, PeerLink};
use crate::net::sending::{ROOM_POLL, Sending, Step};
use crate::net::socket::{self, Socket, SocketEvent};
use crate::offer::Offer;
use crate::transfer::Source;
use crate::transfer::outgoing::{self, Outgoing, Phase};

// While the connection to the server is down, try again this often (doubling
// up to the most), and give up after this long. The server keeps a link for
// two minutes after its sender's connection drops, and says itself when the
// link is gone.
const RETRY_FIRST: Duration = Duration::from_secs(1);
const RETRY_MOST: Duration = Duration::from_secs(10);
const GIVE_UP: Duration = Duration::from_secs(10 * 60);
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
const TICK: Duration = Duration::from_secs(1);
// After a delivery, how long the connection stays, so the last frames settle.
const LINGER: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerPhase {
    Connecting,
    /// Connected; waiting for the person to accept.
    Waiting,
    Sending,
    Delivered,
    Failed,
    /// They went away, or declined.
    Left,
}

impl PeerPhase {
    pub fn finished(self) -> bool {
        matches!(self, PeerPhase::Delivered | PeerPhase::Failed | PeerPhase::Left)
    }
}

/// One person who opened the link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerState {
    pub id: String,
    pub phase: PeerPhase,
    /// Bytes they've written.
    pub confirmed: u64,
    /// Bytes that have reached them, written or not yet: for their speed.
    pub arrived: u64,
    pub total: u64,
    /// The connection dropped and is being brought back; the transfer waits.
    pub reconnecting: bool,
    /// Extra lanes carrying chunks now.
    pub lanes: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShareError {
    /// The connection to the server was down too long, and the link with it.
    Gone,
    /// The connection to the server dropped before there was a link.
    Lost,
    /// The server wouldn't make a link: what it said.
    Refused(String),
}

#[derive(Debug)]
pub enum ShareEvent {
    /// The link to give out.
    Link(String),
    /// The connection to the server dropped: the link waits for it (true), or it's back.
    Reconnecting(bool),
    Peer(PeerState),
    /// The link stopped working.
    Failed(ShareError),
}

/// A link being served. Dropping it doesn't stop it: stop does.
pub struct Sharing {
    inputs: mpsc::UnboundedSender<In>,
}

impl Sharing {
    /// Ends the link at once, and every transfer on it.
    pub fn stop(&self) {
        let _ = self.inputs.send(In::Stop);
    }
}

/// Opens a link on `site` for `offer`, whose files `source` reads. Events come
/// on `events` until it ends.
pub fn share(site: &str, offer: Offer, source: Arc<dyn Source>, events: mpsc::UnboundedSender<ShareEvent>) -> Sharing {
    let (inputs, rx) = mpsc::unbounded_channel();
    let sharer = Sharer {
        origin: origin_of(site),
        shared: Arc::new(Shared {
            offer,
            source,
            key: crate::random::<LINK_KEY_BYTES>(),
            config: tokio::sync::Mutex::new(IceConfig::default()),
        }),
        events,
        inputs: inputs.clone(),
        socket: Arc::new(Mutex::new(None)),
        socket_gen: 0,
        code: None,
        token: None,
        session: None,
        ended: false,
        retries: 0,
        down_since: None,
        timer_gen: 0,
        peers: HashMap::new(),
        tasks: Vec::new(),
    };
    tokio::spawn(sharer.run(rx));
    Sharing { inputs }
}

/// What every recipient gets.
struct Shared {
    offer: Offer,
    source: Arc<dyn Source>,
    key: [u8; LINK_KEY_BYTES],
    /// TURN credentials expire: fetched again for a new recipient when old.
    config: tokio::sync::Mutex<IceConfig>,
}

enum In {
    Opened(u64, Socket),
    Socket(u64, SocketEvent),
    Peer(PeerState),
    Connect(u64),
    Stop,
}

struct Sharer {
    origin: String,
    shared: Arc<Shared>,
    events: mpsc::UnboundedSender<ShareEvent>,
    inputs: mpsc::UnboundedSender<In>,
    socket: Arc<Mutex<Option<Socket>>>,
    socket_gen: u64,
    /// What it takes to get the link back after the connection drops.
    code: Option<String>,
    token: Option<String>,
    /// The link's session, named when the relay's credentials are asked for.
    session: Option<ice::Session>,
    ended: bool,
    retries: u32,
    down_since: Option<Instant>,
    timer_gen: u64,
    peers: HashMap<String, mpsc::UnboundedSender<PeerIn>>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Sharer {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<In>) {
        self.connect();
        while let Some(input) = rx.recv().await {
            match input {
                In::Opened(generation, socket) => {
                    if generation == self.socket_gen {
                        *self.socket.lock().unwrap() = Some(socket);
                    } else {
                        socket.close();
                    }
                }
                In::Socket(generation, event) if generation == self.socket_gen => match event {
                    SocketEvent::Message(message) => self.on_message(message),
                    SocketEvent::Closed { unexpected: true } => self.reconnect(),
                    SocketEvent::Closed { unexpected: false } => {}
                },
                In::Socket(..) => {}
                In::Peer(state) => {
                    if state.phase.finished() {
                        self.peers.remove(&state.id);
                    }
                    let _ = self.events.send(ShareEvent::Peer(state));
                }
                In::Connect(generation) => {
                    if generation == self.timer_gen && !self.ended {
                        self.connect();
                    }
                }
                In::Stop => {
                    if let Some(socket) = self.socket.lock().unwrap().take() {
                        socket.send(&json!({ "type": "stop" }));
                        socket.close();
                    }
                    self.ended = true;
                }
            }
            if self.ended {
                break;
            }
        }
        // Every transfer ends with the link, and is closed before this ends.
        for (_, peer) in self.peers.drain() {
            let _ = peer.send(PeerIn::Stop);
        }
        for task in self.tasks.drain(..) {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
    }

    /// One connection to the server at a time: a try still under way gives way to this one.
    fn connect(&mut self) {
        if let Some(old) = self.socket.lock().unwrap().take() {
            old.close();
        }
        self.socket_gen += 1;
        let generation = self.socket_gen;
        let mut query = vec![("role", "sender".to_string())];
        if let (Some(code), Some(token)) = (&self.code, &self.token) {
            query.push(("code", code.clone()));
            query.push(("token", token.clone()));
        }
        let origin = self.origin.clone();
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            let query: Vec<(&str, &str)> = query.iter().map(|(k, v)| (*k, v.as_str())).collect();
            match socket::connect(&origin, "/ws", &query).await {
                Ok((socket, mut events)) => {
                    let _ = inputs.send(In::Opened(generation, socket));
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

    fn on_message(&mut self, message: Value) {
        match message["type"].as_str().unwrap_or("") {
            "room" => {
                let code = message["code"].as_str().unwrap_or_default().to_string();
                self.token = message["token"].as_str().map(String::from);
                self.session = self
                    .token
                    .as_ref()
                    .map(|token| ice::open_session(&self.origin, format!("sender {code} {token}")));
                self.retries = 0;
                if self.down_since.take().is_some() {
                    let _ = self.events.send(ShareEvent::Reconnecting(false));
                }
                if self.code.is_none() {
                    let url = format!("{}/{}#{}", self.origin, code, encode_link_key(&self.shared.key));
                    let _ = self.events.send(ShareEvent::Link(url));
                }
                self.code = Some(code);
                // Taken back after a drop: whoever opened the link meanwhile is waiting.
                for peer in message["peers"].as_array().into_iter().flatten() {
                    if let Some(peer) = peer.as_str() {
                        self.start_peer(peer);
                    }
                }
            }
            "gone" => self.fail(ShareError::Gone),
            "error" => {
                if self.code.is_some() {
                    // Couldn't take the link back yet (the server is busy): try again.
                    self.reconnect();
                } else {
                    let reason = message["reason"].as_str().unwrap_or("").to_string();
                    self.fail(ShareError::Refused(reason));
                }
            }
            "peer-joined" => {
                if let Some(peer) = message["peer"].as_str() {
                    self.start_peer(peer);
                }
            }
            "signal" => {
                if let (Some(from), Some(peer)) = (message["from"].as_str(), message.get("data"))
                    && let Some(transfer) = self.peers.get(from)
                {
                    let _ = transfer.send(PeerIn::Signal(peer.clone()));
                }
            }
            "peer-left" => {
                if let Some(transfer) = message["peer"].as_str().and_then(|p| self.peers.get(p)) {
                    let _ = transfer.send(PeerIn::Left);
                }
            }
            _ => {}
        }
    }

    /// The connection to the server dropped. Transfers already running carry
    /// on without it; the link itself waits for it to come back.
    fn reconnect(&mut self) {
        if self.ended {
            return;
        }
        if self.code.is_none() || self.token.is_none() {
            return self.fail(ShareError::Lost);
        }
        let since = *self.down_since.get_or_insert_with(|| {
            let _ = self.events.send(ShareEvent::Reconnecting(true));
            Instant::now()
        });
        if since.elapsed() > GIVE_UP {
            return self.fail(ShareError::Gone);
        }
        let delay = RETRY_FIRST.saturating_mul(1 << self.retries.min(5)).min(RETRY_MOST);
        self.retries += 1;
        self.timer_gen += 1;
        let generation = self.timer_gen;
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = inputs.send(In::Connect(generation));
        });
    }

    fn fail(&mut self, error: ShareError) {
        if self.ended {
            return;
        }
        self.ended = true;
        if let Some(socket) = self.socket.lock().unwrap().take() {
            socket.close();
        }
        let _ = self.events.send(ShareEvent::Failed(error));
    }

    fn start_peer(&mut self, id: &str) {
        if self.peers.contains_key(id) {
            return;
        }
        let (tx, rx) = mpsc::unbounded_channel();
        self.peers.insert(id.to_string(), tx.clone());
        let socket = self.socket.clone();
        let to = id.to_string();
        // Through whichever connection to the server is current.
        let signal = Arc::new(move |data: Value| {
            if let Some(socket) = socket.lock().unwrap().as_ref() {
                socket.send(&json!({ "type": "signal", "to": to, "data": data }));
            }
        });
        let total = self.shared.offer.total_size();
        let transfer = Transfer {
            state: PeerState {
                id: id.to_string(),
                phase: PeerPhase::Connecting,
                confirmed: 0,
                arrived: 0,
                total,
                reconnecting: false,
                lanes: 0,
            },
            shared: self.shared.clone(),
            origin: self.origin.clone(),
            states: self.inputs.clone(),
            inputs: tx,
            peer: None,
            dc: None,
            outgoing: None,
            sending: None,
            key: None,
            config: IceConfig::default(),
            signal: signal.clone(),
            lanes: None,
            told: None,
        };
        self.tasks.retain(|task| !task.is_finished());
        self.tasks.push(tokio::spawn(transfer.run(rx, signal)));
    }
}

enum PeerIn {
    Signal(Value),
    /// Their connection to the server closed.
    Left,
    Link(LinkEvent),
    Channel(DataChannelEvent),
    Lane(LaneEvent),
    /// Time to see whether lanes would help.
    OpenLanes,
    /// The link is ending.
    Stop,
}

/// One recipient: their own connection and session key.
struct Transfer {
    state: PeerState,
    shared: Arc<Shared>,
    origin: String,
    states: mpsc::UnboundedSender<In>,
    inputs: mpsc::UnboundedSender<PeerIn>,
    peer: Option<PeerLink>,
    dc: Option<Arc<dyn DataChannel>>,
    outgoing: Option<Outgoing>,
    sending: Option<Sending>,
    /// This connection's session key, for the lanes' channels.
    key: Option<[u8; 16]>,
    config: IceConfig,
    signal: peer::Signal,
    lanes: Option<Lanes>,
    told: Option<Instant>,
}

impl Transfer {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<PeerIn>, signal: peer::Signal) {
        self.tell();
        if let Err(e) = self.open(signal).await {
            log::warn!("{e}");
            self.finish(PeerPhase::Failed);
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
            let step = self.send_next().await;
            if step == Step::Sent {
                continue;
            }
            let full = self.outgoing.as_ref().is_some_and(|o| o.waiting_for_room());
            let watching = self.state.phase == PeerPhase::Sending;
            tokio::select! {
                input = rx.recv() => match input {
                    Some(input) => self.on_input(input).await,
                    None => self.finish(PeerPhase::Left),
                },
                _ = tick.tick() => self.progress(true),
                _ = tokio::time::sleep(ROOM_POLL), if full => {}
                _ = tokio::time::sleep(outgoing::WATCH_EVERY), if watching && !full => {}
            }
        }
        self.lanes = None;
        if self.state.phase == PeerPhase::Delivered {
            tokio::time::sleep(LINGER).await;
        }
        if let Some(dc) = self.dc.take() {
            let _ = dc.close().await;
        }
        if let Some(peer) = self.peer.take() {
            peer.shutdown().await;
        }
    }

    /// A connection with one data channel, and the offer to make it.
    async fn open(&mut self, signal: peer::Signal) -> Result<(), String> {
        let config = {
            let mut config = self.shared.config.lock().await;
            if !config.fresh() {
                *config = ice::fetch(&self.origin).await;
            }
            config.clone()
        };
        self.config = config.clone();
        let inputs = self.inputs.clone();
        let events = Arc::new(move |event| {
            let _ = inputs.send(PeerIn::Link(event));
        });
        let peer = PeerLink::new(&self.origin, &config, false, signal, events).await?;
        let dc = peer
            .pc()
            .create_data_channel("file", None)
            .await
            .map_err(|e| e.to_string())?;
        let reader = dc.clone();
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            while let Some(event) = reader.poll().await {
                if inputs.send(PeerIn::Channel(event)).is_err() {
                    return;
                }
            }
            let _ = inputs.send(PeerIn::Channel(DataChannelEvent::OnClose));
        });
        peer.offer();
        self.peer = Some(peer);
        self.dc = Some(dc);
        Ok(())
    }

    async fn on_input(&mut self, input: PeerIn) {
        match input {
            PeerIn::Signal(data) => {
                if data.get("lane").is_some() {
                    if let Some(lanes) = &self.lanes {
                        lanes.handle(data);
                    }
                } else if let Some(peer) = &self.peer {
                    peer.handle(data);
                }
            }
            PeerIn::Lane(event) => self.on_lane(event).await,
            PeerIn::OpenLanes => self.open_lanes().await,
            PeerIn::Left => {
                // A recipient that's done leaves before its Done is read: the
                // data channel says what happened once it's open.
                if self.state.phase == PeerPhase::Connecting {
                    self.finish(PeerPhase::Left);
                }
            }
            PeerIn::Link(LinkEvent::Failed) => self.finish(PeerPhase::Failed),
            PeerIn::Link(LinkEvent::Recovering(on)) => {
                self.state.reconnecting = on;
                self.tell();
            }
            PeerIn::Link(LinkEvent::DataChannel(_)) => {}
            PeerIn::Channel(DataChannelEvent::OnOpen) => {
                // This side made the channel: its Hello goes a moment after it opens.
                tokio::time::sleep(crate::net::peer::FIRST_FRAME_AFTER).await;
                if let Err(e) = self.handshake().await {
                    log::warn!("{e}");
                    self.finish(PeerPhase::Failed);
                }
            }
            PeerIn::Channel(DataChannelEvent::OnMessage(message)) => {
                let Some(outgoing) = self.outgoing.as_mut() else { return };
                let offered = outgoing.phase() == Phase::Offered;
                if outgoing.receive(&message.data) {
                    // Accepted, and the receiver takes parts: lanes may help, once the path has settled.
                    if offered && outgoing.phase() == Phase::Sending && outgoing.takes_parts() {
                        let inputs = self.inputs.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(lanes::LANE_DELAY).await;
                            let _ = inputs.send(PeerIn::OpenLanes);
                        });
                    }
                    self.follow();
                }
            }
            PeerIn::Channel(DataChannelEvent::OnClose) => {
                // Once connected, the data channel is the source of truth: a
                // close means the recipient went away.
                let phase = if self.state.phase == PeerPhase::Connecting {
                    PeerPhase::Failed
                } else {
                    PeerPhase::Left
                };
                self.finish(phase);
            }
            PeerIn::Channel(_) => {}
            PeerIn::Stop => self.finish(PeerPhase::Left),
        }
    }

    /// The channel is open: the salt for this connection's session key, then the offer.
    async fn handshake(&mut self) -> Result<(), String> {
        let (Some(dc), Some(peer)) = (&self.dc, &self.peer) else {
            return Ok(());
        };
        let salt = crate::random::<SALT_BYTES>();
        let key = session_key(&self.shared.key, &salt);
        let codec = SecureChannel::new(&key, SENDER_TO_RECEIVER, RECEIVER_TO_SENDER);
        let remote = peer.pc().remote_description().await.map(|d| d.sdp).unwrap_or_default();
        let mut outgoing = Outgoing::new(Box::new(codec), self.shared.offer.clone(), peer::max_message(&remote));
        let offer = outgoing
            .start()
            .map_err(|_| "the offer doesn't fit in a message".to_string())?;
        dc.send(BytesMut::from(&frame(HELLO, &salt)[..]))
            .await
            .map_err(|e| e.to_string())?;
        dc.send(BytesMut::from(&offer[..])).await.map_err(|e| e.to_string())?;
        self.sending = Some(Sending::new(dc.clone(), peer::max_message(&remote)));
        self.key = Some(key);
        self.outgoing = Some(outgoing);
        self.state.phase = PeerPhase::Waiting;
        self.tell();
        Ok(())
    }

    /// Sends the next frame, if one may go.
    async fn send_next(&mut self) -> Step {
        let (Some(outgoing), Some(sending)) = (self.outgoing.as_mut(), self.sending.as_mut()) else {
            return Step::Waiting;
        };
        if outgoing.phase() == Phase::Sending {
            sending.watch(outgoing).await;
        }
        let step = sending.step(outgoing, &*self.shared.source).await;
        if step == Step::Failed {
            self.follow();
        }
        step
    }

    /// On a slow path or through a relay, more lanes for the rest of the
    /// files, each sealed with its own nonces.
    async fn open_lanes(&mut self) {
        let (Some(outgoing), Some(peer)) = (&self.outgoing, &self.peer) else {
            return;
        };
        if self.lanes.is_some() || outgoing.phase() != Phase::Sending {
            return;
        }
        let left = outgoing.progress().total.saturating_sub(outgoing.progress().confirmed);
        let pc = peer.pc();
        if !lanes::wants_lanes(&pc, left, false).await {
            return;
        }
        let inputs = self.inputs.clone();
        let dialer = Lanes::dialer(
            pc,
            self.origin.clone(),
            self.config.clone(),
            self.signal.clone(),
            Arc::new(move |event| {
                let _ = inputs.send(PeerIn::Lane(event));
            }),
        );
        dialer.open(lanes::MAX_LANES);
        self.lanes = Some(dialer);
    }

    async fn on_lane(&mut self, event: LaneEvent) {
        let (Some(outgoing), Some(sending), Some(key)) = (self.outgoing.as_mut(), self.sending.as_mut(), &self.key)
        else {
            return;
        };
        match event {
            LaneEvent::Open(id, dc) => {
                let codec = SecureChannel::new(
                    key,
                    lane_sender_to_receiver(id as u32),
                    lane_receiver_to_sender(id as u32),
                );
                sending.add_lane(id, dc, Box::new(codec), outgoing).await;
            }
            LaneEvent::Gone(id) => sending.remove_lane(id, outgoing),
            LaneEvent::Message(..) => return,
        }
        let lanes = sending.lanes() as u8;
        if lanes != self.state.lanes {
            self.state.lanes = lanes;
            self.tell();
        }
    }

    /// The transfer's state, as this recipient's.
    fn follow(&mut self) {
        let Some(outgoing) = &self.outgoing else { return };
        let progress = outgoing.progress();
        match progress.phase {
            Phase::Offered => {}
            Phase::Sending => {
                let started = self.state.phase != PeerPhase::Sending;
                self.state.phase = PeerPhase::Sending;
                self.state.confirmed = progress.confirmed;
                self.state.arrived = progress.arrived;
                self.progress(started);
            }
            Phase::Delivered => self.finish(PeerPhase::Delivered),
            Phase::Declined => self.finish(PeerPhase::Left),
            Phase::Failed => self.finish(PeerPhase::Failed),
        }
    }

    fn progress(&mut self, now: bool) {
        if self.state.phase != PeerPhase::Sending {
            return;
        }
        if !now && self.told.is_some_and(|at| at.elapsed() < PROGRESS_EVERY) {
            return;
        }
        self.told = Some(Instant::now());
        self.tell();
    }

    fn finish(&mut self, phase: PeerPhase) {
        if self.state.phase.finished() {
            return;
        }
        self.state.phase = phase;
        if phase == PeerPhase::Delivered {
            self.state.confirmed = self.state.total;
            self.state.arrived = self.state.total;
        }
        self.tell();
    }

    fn tell(&self) {
        let _ = self.states.send(In::Peer(self.state.clone()));
    }
}
