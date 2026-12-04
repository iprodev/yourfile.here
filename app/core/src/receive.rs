//! Receiving with a link, as the web app's receive page does it
//! (web/src/pages/Receive.tsx with lib/link/receiver.ts): join the link on
//! the server, answer the sender's connection, open its Hello and offer, and
//! once the person accepts, write the files into a sink.
//!
//! It takes lanes (net/lanes.rs): the Accept frame asks for numbered parts,
//! and the sender may send them on extra connections as well.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use crate::crypto::{
    RECEIVER_TO_SENDER, SALT_BYTES, SENDER_TO_RECEIVER, SecureChannel, lane_receiver_to_sender,
    lane_sender_to_receiver, session_key,
};
use crate::frame::{ACCEPT_PARTS, HELLO};
use crate::link::Link;
use crate::net::ice::{self, IceConfig};
use crate::net::lanes::{LaneEvent, Lanes};
use crate::net::peer::{LinkEvent, PeerLink};
use crate::net::socket::{self, Socket, SocketEvent};
use crate::offer::Offer;
use crate::transfer::Sink;
use crate::transfer::incoming::{Incoming, IncomingError, Output};

// Give up on finding the sender after this long, unless the server says the
// sender is only away for now.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(25);
// While the connection to the server is down before the transfer starts, try
// again this often, for this long.
const RETRY_EVERY: Duration = Duration::from_secs(2);
const RETRY_FOR: Duration = Duration::from_secs(150);
// Once the transfer runs, taking this side's place in the link back after the
// connection to the server drops: first after this, doubling up to the most.
const REJOIN_FIRST: Duration = Duration::from_secs(1);
const REJOIN_MOST: Duration = Duration::from_secs(10);
// How often progress is told, at most, and at least while saving.
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
const TICK: Duration = Duration::from_secs(1);
// After Done, how long the connection stays, so the Done frame gets out.
const LINGER: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiveError {
    /// No such link, or it ended.
    Gone,
    /// The link has as many people as it takes.
    Full,
    /// Too many wrong codes from this network for now.
    Limited,
    /// The link's key doesn't match its files: it was copied wrong.
    BadKey,
    /// The sender left in the middle.
    Interrupted,
    /// Couldn't connect to the sender, or the connection broke.
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitingFor {
    /// The sender's connection to the server dropped, or the server has just restarted.
    Sender,
    /// This side's connection to the server is down.
    Connection,
}

#[derive(Debug)]
pub enum ReceiveEvent {
    /// Waiting for something before it can go on, or (None) no longer.
    Waiting(Option<WaitingFor>),
    /// What the sender offers: accept it, with somewhere to put it, or decline.
    Offer(Offer),
    Progress {
        written: u64,
        arrived: u64,
        total: u64,
    },
    /// The connection to the sender dropped and is being brought back (true), or it's back.
    Reconnecting(bool),
    /// How many extra lanes are open now.
    Lanes(u8),
    /// Everything has arrived (a message, at once, with its offer).
    Done,
    Failed(ReceiveError),
}

/// A link being received. Dropping it doesn't stop it: cancel does.
pub struct Receiving {
    inputs: mpsc::UnboundedSender<In>,
}

impl Receiving {
    /// Takes what was offered, writing it into `sink`.
    pub fn accept(&self, sink: Box<dyn Sink>) {
        let _ = self.inputs.send(In::Accept(sink));
    }

    pub fn decline(&self) {
        let _ = self.inputs.send(In::Decline);
    }

    pub fn cancel(&self) {
        let _ = self.inputs.send(In::Cancel);
    }
}

/// Starts receiving what `link` offers. Events come on `events` until it ends.
pub fn receive(link: Link, events: mpsc::UnboundedSender<ReceiveEvent>) -> Receiving {
    let (inputs, rx) = mpsc::unbounded_channel();
    let receiver = Receiver {
        origin: link.origin.clone(),
        link,
        events,
        inputs: inputs.clone(),
        phase: Phase::Connecting,
        config: IceConfig::default(),
        socket: Arc::new(Mutex::new(None)),
        socket_gen: 0,
        me: None,
        session: None,
        rejoining: false,
        rejoin_delay: Duration::ZERO,
        retry_until: None,
        timer_gen: 0,
        connect_gen: 0,
        peer: None,
        dc: None,
        incoming: None,
        key: None,
        lanes: None,
        accepting: Arc::new(AtomicBool::new(false)),
        lane_codecs: HashMap::new(),
        lanes_open: BTreeSet::new(),
        total: 0,
        told: None,
        linger: false,
    };
    tokio::spawn(receiver.run(rx));
    Receiving { inputs }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// Finding the sender, until its offer comes.
    Connecting,
    /// The offer is here; waiting for the person.
    Ready,
    Saving,
    Ended,
}

enum In {
    Opened(u64, Socket),
    Socket(u64, SocketEvent),
    Link(LinkEvent),
    Channel(DataChannelEvent),
    Lane(LaneEvent),
    Accept(Box<dyn Sink>),
    Decline,
    Cancel,
    /// Join (again) now.
    Join(u64),
    ConnectTimeout(u64),
}

struct Receiver {
    link: Link,
    origin: String,
    events: mpsc::UnboundedSender<ReceiveEvent>,
    inputs: mpsc::UnboundedSender<In>,
    phase: Phase,
    config: IceConfig,
    /// The current connection to the server, which signals go through.
    socket: Arc<Mutex<Option<Socket>>>,
    socket_gen: u64,
    /// This side's place in the link, to take it back after a drop.
    me: Option<(String, String)>,
    /// Its session, named when the relay's credentials are asked for.
    session: Option<ice::Session>,
    rejoining: bool,
    rejoin_delay: Duration,
    retry_until: Option<Instant>,
    timer_gen: u64,
    connect_gen: u64,
    peer: Option<PeerLink>,
    dc: Option<Arc<dyn DataChannel>>,
    incoming: Option<Incoming>,
    /// This connection's session key, for the lanes' channels.
    key: Option<[u8; 16]>,
    lanes: Option<Lanes>,
    /// Whether lanes are taken: the transfer is under way.
    accepting: Arc<AtomicBool>,
    lane_codecs: HashMap<u8, SecureChannel>,
    lanes_open: BTreeSet<u8>,
    total: u64,
    told: Option<Instant>,
    linger: bool,
}

impl Receiver {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<In>) {
        self.config = ice::fetch(&self.origin).await;
        self.join();
        let mut tick = tokio::time::interval(TICK);
        while self.phase != Phase::Ended {
            tokio::select! {
                input = rx.recv() => match input {
                    Some(input) => self.on_input(input).await,
                    None => break,
                },
                _ = tick.tick() => {
                    if self.phase == Phase::Saving {
                        self.progress(true);
                    }
                }
            }
        }
        // A last frame (Done, Decline) gets out before the connection closes.
        if self.linger {
            tokio::time::sleep(LINGER).await;
        }
        self.lanes = None;
        if let Some(dc) = self.dc.take() {
            let _ = dc.close().await;
        }
        if let Some(peer) = self.peer.take() {
            peer.shutdown().await;
        }
    }

    async fn on_input(&mut self, input: In) {
        match input {
            In::Opened(generation, socket) => {
                if generation == self.socket_gen {
                    *self.socket.lock().unwrap() = Some(socket);
                } else {
                    socket.close();
                }
            }
            In::Socket(generation, event) if generation == self.socket_gen => match event {
                SocketEvent::Message(message) => self.on_message(message).await,
                SocketEvent::Closed { unexpected: true } => self.on_socket_lost(),
                SocketEvent::Closed { unexpected: false } => {}
            },
            In::Socket(..) => {}
            In::Link(LinkEvent::DataChannel(dc)) => {
                if self.dc.is_none() {
                    let inputs = self.inputs.clone();
                    let reader = dc.clone();
                    tokio::spawn(async move {
                        while let Some(event) = reader.poll().await {
                            if inputs.send(In::Channel(event)).is_err() {
                                return;
                            }
                        }
                        let _ = inputs.send(In::Channel(DataChannelEvent::OnClose));
                    });
                    self.dc = Some(dc);
                }
            }
            In::Link(LinkEvent::Recovering(on)) => self.tell(ReceiveEvent::Reconnecting(on)),
            In::Link(LinkEvent::Failed) => self.fail(ReceiveError::Failed),
            In::Channel(DataChannelEvent::OnMessage(message)) => self.on_frame(&message.data).await,
            In::Channel(DataChannelEvent::OnClose) => self.fail(ReceiveError::Failed),
            In::Channel(_) => {}
            In::Lane(event) => self.on_lane(event).await,
            In::Accept(sink) => {
                if self.phase == Phase::Ready
                    && let Some(incoming) = self.incoming.as_mut()
                {
                    let out = incoming.accept(sink, ACCEPT_PARTS);
                    self.phase = Phase::Saving;
                    self.accepting.store(true, Ordering::Relaxed);
                    self.handle(out).await;
                }
            }
            In::Decline => {
                if let Some(incoming) = self.incoming.as_mut() {
                    let out = incoming.decline();
                    self.handle(out).await;
                }
                self.end(true);
            }
            In::Cancel => {
                if let Some(incoming) = self.incoming.as_mut() {
                    incoming.abort();
                }
                self.end(false);
            }
            In::Join(generation) => {
                if generation == self.timer_gen && self.phase != Phase::Ended {
                    self.join();
                }
            }
            In::ConnectTimeout(generation) => {
                if generation == self.connect_gen && self.phase == Phase::Connecting {
                    self.fail(ReceiveError::Failed);
                }
            }
        }
    }

    /// Opens a connection to the server: to join the link, or to take this side's place back.
    fn join(&mut self) {
        if let Some(old) = self.socket.lock().unwrap().take() {
            old.close();
        }
        self.socket_gen += 1;
        let generation = self.socket_gen;
        let mut query = vec![("role", "receiver".to_string()), ("code", self.link.code.clone())];
        if self.rejoining
            && let Some((peer, token)) = &self.me
        {
            query.push(("peer", peer.clone()));
            query.push(("ptoken", token.clone()));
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

    async fn on_message(&mut self, message: Value) {
        match message["type"].as_str().unwrap_or("") {
            "gone" => {
                // The link ended while this side was away: the connection to the
                // sender carries on without the server, or ends by itself.
                if self.rejoining {
                    self.me = None;
                } else {
                    self.fail(ReceiveError::Gone);
                }
            }
            "wait" => {
                self.connect_gen += 1;
                self.tell(ReceiveEvent::Waiting(Some(WaitingFor::Sender)));
            }
            "full" => {
                if !self.rejoining {
                    self.fail(ReceiveError::Full);
                }
            }
            "limited" => {
                if self.rejoining {
                    self.me = None;
                } else {
                    self.fail(ReceiveError::Limited);
                }
            }
            "joined" => {
                let peer = message["peer"].as_str().unwrap_or_default().to_string();
                if self.rejoining {
                    self.rejoining = false;
                    self.rejoin_delay = Duration::ZERO;
                    // Not its old place: the sender would start over with this
                    // one, so leave the server and keep the connection there is.
                    if self.me.as_ref().map(|(p, _)| p) != Some(&peer) {
                        self.me = None;
                        if let Some(socket) = self.socket.lock().unwrap().take() {
                            socket.close();
                        }
                    }
                    return;
                }
                self.me = message["token"].as_str().map(|token| (peer, token.to_string()));
                self.session = self.me.as_ref().map(|(peer, token)| {
                    ice::open_session(&self.origin, format!("receiver {} {peer} {token}", self.link.code))
                });
                self.retry_until = None;
                self.tell(ReceiveEvent::Waiting(None));
                self.connect().await;
            }
            "sender-away" => {
                if self.phase == Phase::Connecting {
                    self.connect_gen += 1;
                    self.tell(ReceiveEvent::Waiting(Some(WaitingFor::Sender)));
                }
            }
            "sender-back" => {
                self.tell(ReceiveEvent::Waiting(None));
                if self.phase == Phase::Connecting {
                    self.start_connect_timer();
                }
            }
            "signal" => {
                let data = message["data"].clone();
                if let Some(lane) = data.get("lane") {
                    if let Some(lanes) = &self.lanes {
                        lanes.handle(data);
                    } else if data.get("sdp").is_some() {
                        self.signal(json!({ "lane": lane, "refuse": true }));
                    }
                } else if let Some(peer) = &self.peer {
                    peer.handle(data);
                }
            }
            "sender-left" => match self.phase {
                Phase::Saving => self.fail(ReceiveError::Interrupted),
                Phase::Connecting | Phase::Ready => self.fail(ReceiveError::Gone),
                Phase::Ended => {}
            },
            _ => {}
        }
    }

    /// Joined: a connection for the sender's offer to come on.
    async fn connect(&mut self) {
        // A try from before the drop that never reached the sender.
        self.peer = None;
        self.dc = None;
        self.incoming = None;
        self.lanes = None;
        if !self.config.fresh() {
            self.config = ice::fetch(&self.origin).await;
        }
        let socket = self.socket.clone();
        let signal = Arc::new(move |data: Value| {
            if let Some(socket) = socket.lock().unwrap().as_ref() {
                socket.send(&json!({ "type": "signal", "data": data }));
            }
        });
        let inputs = self.inputs.clone();
        let events = Arc::new(move |event| {
            let _ = inputs.send(In::Link(event));
        });
        match PeerLink::new(&self.origin, &self.config, false, signal, events).await {
            Ok(peer) => {
                self.peer = Some(peer);
                self.start_connect_timer();
            }
            Err(e) => {
                log::warn!("{e}");
                self.fail(ReceiveError::Failed);
            }
        }
    }

    fn start_connect_timer(&mut self) {
        self.connect_gen += 1;
        let generation = self.connect_gen;
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(CONNECT_TIMEOUT).await;
            let _ = inputs.send(In::ConnectTimeout(generation));
        });
    }

    fn signal(&self, data: Value) {
        if let Some(socket) = self.socket.lock().unwrap().as_ref() {
            socket.send(&json!({ "type": "signal", "data": data }));
        }
    }

    /// The connection to the server dropped.
    fn on_socket_lost(&mut self) {
        match self.phase {
            Phase::Connecting => {
                let until = *self.retry_until.get_or_insert_with(|| Instant::now() + RETRY_FOR);
                if Instant::now() > until {
                    return self.fail(ReceiveError::Failed);
                }
                self.connect_gen += 1;
                self.tell(ReceiveEvent::Waiting(Some(WaitingFor::Connection)));
                self.join_after(RETRY_EVERY);
            }
            // Takes this side's place in the link back, so the sender can reach
            // it to bring the connection back if it drops. The transfer doesn't
            // wait for this: it carries on as long as the connection holds.
            Phase::Ready | Phase::Saving if self.me.is_some() => {
                self.rejoining = true;
                self.rejoin_delay = if self.rejoin_delay.is_zero() {
                    REJOIN_FIRST
                } else {
                    (self.rejoin_delay * 2).min(REJOIN_MOST)
                };
                self.join_after(self.rejoin_delay);
            }
            _ => {}
        }
    }

    fn join_after(&mut self, delay: Duration) {
        self.timer_gen += 1;
        let generation = self.timer_gen;
        let inputs = self.inputs.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = inputs.send(In::Join(generation));
        });
    }

    async fn on_frame(&mut self, data: &[u8]) {
        if self.phase == Phase::Ended {
            return;
        }
        let Some(incoming) = self.incoming.as_mut() else {
            // The Hello: the salt this connection's session key is made with.
            if data.first() != Some(&HELLO) || data.len() != 1 + SALT_BYTES {
                return self.fail(ReceiveError::Failed);
            }
            let key = session_key(&self.link.key, &data[1..]);
            let codec = SecureChannel::new(&key, RECEIVER_TO_SENDER, SENDER_TO_RECEIVER);
            self.incoming = Some(Incoming::new(Box::new(codec)));
            self.key = Some(key);
            if let Some(peer) = &self.peer {
                let socket = self.socket.clone();
                let signal = Arc::new(move |data: Value| {
                    if let Some(socket) = socket.lock().unwrap().as_ref() {
                        socket.send(&json!({ "type": "signal", "data": data }));
                    }
                });
                let inputs = self.inputs.clone();
                self.lanes = Some(Lanes::answerer(
                    peer.pc(),
                    self.origin.clone(),
                    self.config.clone(),
                    signal,
                    self.accepting.clone(),
                    Arc::new(move |event| {
                        let _ = inputs.send(In::Lane(event));
                    }),
                ));
            }
            return;
        };
        let out = incoming.receive(data);
        self.handle(out).await;
    }

    async fn on_lane(&mut self, event: LaneEvent) {
        if self.phase == Phase::Ended {
            return;
        }
        match event {
            LaneEvent::Open(id, _) => {
                // A lane's connection seals from the start: a new one for the same number too.
                let Some(key) = &self.key else { return };
                let codec = SecureChannel::new(
                    key,
                    lane_receiver_to_sender(id as u32),
                    lane_sender_to_receiver(id as u32),
                );
                self.lane_codecs.insert(id, codec);
                self.lanes_open.insert(id);
                self.tell(ReceiveEvent::Lanes(self.lanes_open.len() as u8));
            }
            LaneEvent::Gone(id) => {
                self.lane_codecs.remove(&id);
                if self.lanes_open.remove(&id) {
                    self.tell(ReceiveEvent::Lanes(self.lanes_open.len() as u8));
                }
            }
            LaneEvent::Message(id, raw) => {
                let (Some(codec), Some(incoming)) = (self.lane_codecs.get_mut(&id), self.incoming.as_mut()) else {
                    return;
                };
                let out = match codec.open(&raw) {
                    Ok(plain) => incoming.receive_lane(&plain, id),
                    Err(_) => return self.fail(ReceiveError::Failed),
                };
                self.handle(out).await;
            }
        }
    }

    async fn handle(&mut self, outputs: Vec<Output>) {
        for output in outputs {
            match output {
                Output::Send(frame) => {
                    if let Some(dc) = &self.dc
                        && let Err(e) = dc.send(BytesMut::from(&frame[..])).await
                    {
                        log::debug!("send: {e}");
                    }
                }
                Output::Offer(offer) => {
                    self.connect_gen += 1;
                    self.total = offer.total_size();
                    self.phase = Phase::Ready;
                    self.tell(ReceiveEvent::Offer(offer));
                }
                Output::Progress { .. } => self.progress(false),
                Output::Done => {
                    self.progress(true);
                    self.tell(ReceiveEvent::Done);
                    self.end(true);
                }
                Output::Error(IncomingError::BadKey) => self.fail(ReceiveError::BadKey),
                Output::Error(IncomingError::Failed) => self.fail(ReceiveError::Failed),
            }
        }
    }

    /// Progress, at most every PROGRESS_EVERY unless `now`.
    fn progress(&mut self, now: bool) {
        if !now && self.told.is_some_and(|at| at.elapsed() < PROGRESS_EVERY) {
            return;
        }
        let Some(incoming) = &self.incoming else { return };
        let (written, arrived) = incoming.progress();
        self.told = Some(Instant::now());
        self.tell(ReceiveEvent::Progress {
            written,
            arrived,
            total: self.total,
        });
    }

    fn tell(&self, event: ReceiveEvent) {
        let _ = self.events.send(event);
    }

    fn fail(&mut self, kind: ReceiveError) {
        if self.phase == Phase::Ended {
            return;
        }
        if let Some(incoming) = self.incoming.as_mut() {
            incoming.abort();
        }
        self.tell(ReceiveEvent::Failed(kind));
        self.end(false);
    }

    /// Leaves the server; the connection closes once the loop ends, after a
    /// moment if `linger`, so a last frame (Done, Decline) gets out.
    fn end(&mut self, linger: bool) {
        self.phase = Phase::Ended;
        self.accepting.store(false, Ordering::Relaxed);
        self.linger = linger;
        self.timer_gen += 1;
        self.connect_gen += 1;
        if let Some(socket) = self.socket.lock().unwrap().take() {
            socket.close();
        }
    }
}
