//! A transfer between two apps over their own connection (docs/PROTOCOL.md,
//! "Between two apps"; net/p2p.rs): nearby mode's, short code and all, on
//! one stream of a QUIC connection rather than a WebRTC data channel. QUIC's
//! own encryption carries it, as DTLS does in nearby mode; the code made from
//! both endpoints' keys is what the people compare.
//!
//! The sender dials the other app by its key, at the addresses it announces
//! on the network or through the relay, and opens the stream; the receiver
//! knows who it is by its key, which the handshake checked.

use std::sync::Arc;
use std::time::{Duration, Instant};

use iroh::endpoint::{Connection, RecvStream, SendStream, VarInt};
use tokio::sync::mpsc;

use crate::codec::Plain;
use crate::frame::{COMMIT, PROOF, REVEAL, frame};
use crate::nearby::{Phase, Problem, Proof, Secrets, SessionEvent, SessionIn, Tell, Transcript, Transfer};
use crate::net::p2p::{self, Dial, P2p};
use crate::offer::Offer;
use crate::sas::{self, NONCE_BYTES};
use crate::transfer::incoming::{Incoming, Output};
use crate::transfer::outgoing::{Outgoing, Phase as Sent, Room};
use crate::transfer::{Sink, Source};

/// The code has to be there this long after a transfer starts, or it has failed.
const VERIFY_TIMEOUT: Duration = Duration::from_secs(30);
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
const TICK: Duration = Duration::from_secs(1);
/// After Done, how long the receiver waits for the sender to close.
const LINGER: Duration = Duration::from_millis(1500);
/// The one channel there is, never full: the stream's own flow control holds the writes back.
const STREAM: [Room; 1] = [Room { id: 0, queued: 0 }];

/// Who an endpoint's key is: the device's id among those listed, and its name.
pub(crate) type Who = Arc<dyn Fn(&str) -> Known + Send + Sync>;

/// An endpoint's key, as far as this side knows it.
pub(crate) struct Known {
    pub id: String,
    pub name: String,
}

pub(crate) enum Way {
    /// The sending side: where to reach the other app.
    Dial(Dial),
    /// The receiving side: the connection the other app made.
    Accepted(Box<iroh::endpoint::Incoming>),
}

pub(crate) struct DirectStart {
    pub sid: String,
    /// The other device's id, and its name (the sending side; the receiving
    /// side learns them from the other's key).
    pub with: String,
    pub name: String,
    pub giving: Option<(Offer, Arc<dyn Source>)>,
    pub way: Way,
    pub p2p: Arc<P2p>,
    pub who: Who,
    /// Sending to a device it's paired with: what it proves that with.
    pub proof: Option<Proof>,
    /// Receiving: the pairings a sender's proof is checked against.
    pub secrets: Secrets,
    pub tell: Tell,
}

/// Starts a transfer's task; what's for it afterwards goes on what this returns.
pub(crate) fn start(start: DirectStart) -> mpsc::UnboundedSender<SessionIn> {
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
            direct: true,
            relayed: false,
            lanes: 0,
        },
        name: start.name,
        giving: start.giving,
        p2p: start.p2p,
        who: start.who,
        proof: start.proof,
        secrets: start.secrets,
        proven: false,
        transcript: None,
        out: start.tell,
        connection: None,
        send: None,
        nonce: crate::random::<NONCE_BYTES>(),
        commit_sent: false,
        their_commit: None,
        outgoing: None,
        incoming: None,
        told: None,
        started: Instant::now(),
    };
    tokio::spawn(session.run(rx, start.way));
    tx
}

enum Read {
    Frame(Vec<u8>),
    /// The other side finished its stream, or the connection went.
    Closed,
}

struct Session {
    state: Transfer,
    name: String,
    giving: Option<(Offer, Arc<dyn Source>)>,
    p2p: Arc<P2p>,
    who: Who,
    proof: Option<Proof>,
    secrets: Secrets,
    /// The receiving side: the sender proved it's a paired device, before its Offer.
    proven: bool,
    /// What the code is made from, once both nonces are known.
    transcript: Option<Transcript>,
    out: Tell,
    connection: Option<Connection>,
    send: Option<SendStream>,
    nonce: [u8; NONCE_BYTES],
    commit_sent: bool,
    their_commit: Option<[u8; 32]>,
    outgoing: Option<Outgoing>,
    incoming: Option<Incoming>,
    told: Option<Instant>,
    started: Instant,
}

impl Session {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<SessionIn>, way: Way) {
        self.tell();
        let (reads, mut read) = mpsc::unbounded_channel();
        let opened = match way {
            Way::Dial(to) => self.dial(&to, reads).await,
            Way::Accepted(incoming) => self.answer(*incoming, reads).await,
        };
        if let Err(e) = opened {
            log::info!("{e}");
            if self.giving.is_some() {
                // The other app couldn't be reached this way: whoever started
                // this may try another, or say so.
                let giving = self.giving.take().expect("checked");
                (self.out)(SessionEvent::Unreachable {
                    sid: self.state.sid.clone(),
                    with: self.state.peer.clone(),
                    giving,
                });
                return;
            }
            self.fail(Problem::Failed);
        }
        let mut tick = tokio::time::interval(TICK);
        while !self.state.phase.finished() {
            while let Ok(input) = rx.try_recv() {
                self.on_input(input).await;
            }
            while let Ok(got) = read.try_recv() {
                self.on_read(got).await;
            }
            if self.state.phase.finished() {
                break;
            }
            if self.send_next().await {
                continue;
            }
            tokio::select! {
                input = rx.recv() => match input {
                    Some(input) => self.on_input(input).await,
                    None => self.finish(Phase::Stopped),
                },
                got = read.recv() => self.on_read(got.unwrap_or(Read::Closed)).await,
                _ = tick.tick() => {
                    self.watch_path();
                    self.progress(true);
                    if self.state.code.is_empty() && self.started.elapsed() > VERIFY_TIMEOUT {
                        self.fail(Problem::Failed);
                    }
                }
            }
        }
        self.close().await;
        (self.out)(SessionEvent::Ended(self.state.sid.clone()));
    }

    /// The sending side: the connection, the stream and the Commit.
    async fn dial(&mut self, to: &Dial, reads: mpsc::UnboundedSender<Read>) -> Result<(), String> {
        let connection = self.p2p.connect(to).await?;
        let (send, recv) = connection.open_bi().await.map_err(|e| e.to_string())?;
        self.connection = Some(connection);
        self.send = Some(send);
        self.watch_path();
        read_all(recv, reads);
        self.send_commit().await;
        Ok(())
    }

    /// The receiving side: the connection, who it's from, and the stream the
    /// sender opens with its Commit.
    async fn answer(
        &mut self,
        incoming: iroh::endpoint::Incoming,
        reads: mpsc::UnboundedSender<Read>,
    ) -> Result<(), String> {
        let connection = tokio::time::timeout(p2p::FAR_TIMEOUT, incoming)
            .await
            .map_err(|_| "the other app went quiet".to_string())?
            .map_err(|e| e.to_string())?;
        let known = (self.who)(&p2p::their_id(&connection));
        (self.state.peer, self.name) = (known.id, known.name);
        let accepted = tokio::time::timeout(p2p::FAR_TIMEOUT, connection.accept_bi())
            .await
            .map_err(|_| "no stream".to_string())?;
        let (send, recv) = accepted.map_err(|e| e.to_string())?;
        self.connection = Some(connection);
        self.send = Some(send);
        self.watch_path();
        read_all(recv, reads);
        self.tell();
        Ok(())
    }

    /// Whether it goes through the relay now: told when that changes.
    fn watch_path(&mut self) {
        if self.sample_path() {
            self.tell();
        }
    }

    /// Reads which path the connection takes now; true when that changed.
    fn sample_path(&mut self) -> bool {
        let Some(connection) = &self.connection else {
            return false;
        };
        let relayed = p2p::relayed(connection);
        let changed = relayed != self.state.relayed;
        self.state.relayed = relayed;
        changed
    }

    async fn on_input(&mut self, input: SessionIn) {
        match input {
            SessionIn::Accept(sink) => self.accept(sink).await,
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
            _ => {}
        }
    }

    async fn accept(&mut self, sink: Box<dyn Sink>) {
        if self.state.phase != Phase::Asking {
            return;
        }
        let Some(incoming) = self.incoming.as_mut() else { return };
        // The stream is in order: Chunks, never Parts.
        let out = incoming.accept(sink, 0);
        self.state.phase = Phase::Moving;
        self.tell();
        self.handle(out).await;
    }

    async fn on_read(&mut self, read: Read) {
        match read {
            Read::Frame(data) => self.on_frame(&data).await,
            Read::Closed => {
                if !self.state.phase.finished() {
                    self.abort();
                    self.fail(Problem::Failed);
                }
            }
        }
    }

    async fn on_frame(&mut self, data: &[u8]) {
        if self.state.phase.finished() {
            return;
        }
        if self.state.code.is_empty() {
            // The code first, as in nearby mode.
            let nonce: Option<[u8; NONCE_BYTES]> = data.get(1..).and_then(|n| n.try_into().ok());
            return match (data.first(), nonce, self.their_commit) {
                (Some(&COMMIT), Some(commitment), None) => {
                    self.their_commit = Some(commitment);
                    self.send_commit().await;
                    self.write(frame(REVEAL, &self.nonce)).await;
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
            if outgoing.receive(data) {
                self.follow();
            }
        } else if let Some(incoming) = self.incoming.as_mut() {
            let out = incoming.receive(data);
            self.handle(out).await;
        }
    }

    /// Both nonces are known: the code, then the offer (sending) or the wait for it.
    async fn verified(&mut self, theirs: &[u8; NONCE_BYTES]) {
        let Some(their_id) = self.connection.as_ref().map(p2p::their_id) else {
            return self.fail(Problem::Failed);
        };
        let ours = self.p2p.id();
        // The sender is the offerer, as in nearby mode; keys in place of fingerprints.
        let transcript = if self.giving.is_some() {
            Transcript {
                fp_offerer: ours,
                fp_answerer: their_id,
                n_offerer: self.nonce,
                n_answerer: *theirs,
            }
        } else {
            Transcript {
                fp_offerer: their_id,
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
            return self.tell();
        };
        let mut outgoing = Outgoing::new(Box::new(Plain), offer.clone(), p2p::MAX_MESSAGE);
        match outgoing.start() {
            Ok(offer) => {
                // Paired with it: the proof goes first, for the offer to be taken without asking.
                if let Some(proof) = proof {
                    self.write(proof).await;
                }
                self.write(offer).await;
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
                Output::Send(frame) => self.write(frame).await,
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

    /// Sends the next frame, if one may go: whether one went.
    async fn send_next(&mut self) -> bool {
        let (Some(outgoing), Some((_, source))) = (self.outgoing.as_mut(), &self.giving) else {
            return false;
        };
        match outgoing.next_frame(&**source, &STREAM) {
            Ok(Some((_, frame))) => {
                self.write(frame).await;
                true
            }
            Ok(None) => false,
            Err(e) => {
                log::warn!("reading the files: {e}");
                outgoing.fail();
                self.follow();
                false
            }
        }
    }

    async fn write(&mut self, frame: Vec<u8>) {
        let Some(send) = self.send.as_mut() else { return };
        if let Err(e) = p2p::write_frame(send, frame).await {
            log::info!("send: {e}");
            self.abort();
            self.fail(Problem::Failed);
        }
    }

    async fn send_commit(&mut self) {
        if !self.commit_sent {
            self.commit_sent = true;
            self.write(frame(COMMIT, &sas::commit(&self.nonce))).await;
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
        self.state.phase = phase;
        if phase == Phase::Done {
            self.state.moved = self.state.total;
            self.state.arrived = self.state.total;
        }
        // The path it ended on, even if it changed since the last look (a
        // short transfer can start through the relay and move off it at once).
        self.sample_path();
        self.tell();
    }

    /// The last frame (Done, Decline) gets out before the connection closes:
    /// the receiving side finishes its stream and leaves the closing to the
    /// sender, for a moment.
    async fn close(&mut self) {
        let Some(connection) = self.connection.take() else {
            return;
        };
        if let Some(mut send) = self.send.take() {
            let _ = send.finish();
            if self.giving.is_none() && matches!(self.state.phase, Phase::Done | Phase::Declined) {
                let _ = tokio::time::timeout(LINGER, async {
                    let _ = send.stopped().await;
                    connection.closed().await
                })
                .await;
            }
        }
        connection.close(VarInt::from_u32(0), b"");
    }

    fn tell(&self) {
        (self.out)(SessionEvent::Transfer(self.state.clone()));
    }
}

/// Reads frames off the stream as they come.
fn read_all(mut recv: RecvStream, reads: mpsc::UnboundedSender<Read>) {
    tokio::spawn(async move {
        while let Ok(Some(frame)) = p2p::read_frame(&mut recv).await {
            if reads.send(Read::Frame(frame)).is_err() {
                return;
            }
        }
        let _ = reads.send(Read::Closed);
    });
}
