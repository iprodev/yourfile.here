//! The sending side of one offer (web/src/lib/transfer/outgoing.ts): on the
//! main channel, and on any lanes added while it runs (net/lanes.rs).
//!
//! With lanes, the receiver writes chunks in order, so one chunk held up on a
//! slow channel holds everything up. So each channel holds little unsent
//! (see the queue limits below); chunks still waiting on a channel when a
//! lane joins, or when the receiver waits on them, go again on an idle one if
//! they'd get there sooner; and if the receiver writes nothing for STALL, the
//! first few it waits for go again on another channel. The receiver reports
//! how many parts have come on each channel, and channels deliver in order,
//! so none of this sends a part that has already arrived. The receiver takes
//! whichever copy comes first. A lane that goes away takes nothing with it:
//! what it sent and wasn't confirmed goes again on the others.
//!
//! It does no I/O: its owner tells it how much each channel holds (Room),
//! sends what it hands out on the channel it names, and calls watch every
//! WATCH_EVERY while it sends.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::io;
use std::time::{Duration, Instant};

use crate::codec::Codec;
use crate::frame::{
    ACCEPT, ACCEPT_PARTS, ACK, AckReport, CHUNK, DECLINE, DONE, END, OFFER, WINDOW_CHUNKS, chunk_bytes, decode_ack,
    frame, part_frame,
};
use crate::offer::Offer;
use crate::transfer::Source;

// How much each channel may hold: about a second of what it sends (half of
// one with lanes), within these bounds. A deep queue on a slow path holds
// parts the receiver will be waiting for, and whatever has to go again on
// another channel stays queued here too, to be sent twice. A channel here
// counts what is on its way, unacknowledged, as well (the web app's browsers
// count only what hasn't left), so the bounds are a little higher.
const QUEUE_SECONDS: f64 = 1.0;
const MIN_QUEUE: f64 = 256.0 * 1024.0;
const MAX_QUEUE: f64 = 8.0 * 1024.0 * 1024.0;
const LANE_QUEUE_SECONDS: f64 = 0.5;
const LANE_MIN_QUEUE: f64 = 256.0 * 1024.0;
const LANE_MAX_QUEUE: f64 = 1024.0 * 1024.0;
/// How often the owner calls watch.
pub const WATCH_EVERY: Duration = Duration::from_millis(100);
/// How often each channel's speed is measured.
const RATE_EVERY: Duration = Duration::from_millis(500);
/// A part waiting on a channel goes again on another, idle one only if it
/// would come this much sooner there (seconds): otherwise it's just sent twice.
const RESCUE_GAIN: f64 = 0.5;
/// What a channel's speed is taken to be when no channel's is measured yet.
const UNMEASURED_RATE: f64 = 64.0 * 1024.0;
/// If the receiver hasn't written any for this long, the first few it waits
/// for (and isn't known to have) go again on another channel.
const STALL: Duration = Duration::from_millis(1500);
const HEDGE_CHUNKS: u64 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// The offer is out; the receiver hasn't answered.
    Offered,
    Sending,
    Delivered,
    Declined,
    Failed,
}

impl Phase {
    pub fn finished(self) -> bool {
        matches!(self, Phase::Delivered | Phase::Declined | Phase::Failed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub phase: Phase,
    /// Bytes the receiver has confirmed writing.
    pub confirmed: u64,
    /// Bytes that have reached the receiver, written or waiting for an earlier
    /// part: what a speed is measured from.
    pub arrived: u64,
    pub total: u64,
}

/// The offer doesn't fit in one message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OfferTooLarge;

/// A channel that's open, and how much it holds: bytes handed to it that it
/// hasn't delivered yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Room {
    /// 0 for the main channel, lanes by their number.
    pub id: u8,
    pub queued: usize,
}

/// A part sent on a channel.
struct Flight {
    seq: u64,
    /// The channel's byte count once it was handed over: it has been
    /// delivered when that many have.
    end: u64,
    /// Sent again on another channel since.
    moved: bool,
}

/// A channel chunks go out on: the main one (id 0) or a lane.
struct Channel {
    id: u8,
    /// A lane's own; the main channel's is the transfer's.
    codec: Option<Box<dyn Codec>>,
    /// Parts sent on it that it hasn't delivered yet, in the order they went.
    flights: VecDeque<Flight>,
    /// Bytes handed to it.
    sent: u64,
    /// The receiver's count of parts on this channel's number when it joined
    /// (a lane's number can come back).
    base: u32,
    /// Parts it has delivered, from the receiver's reports.
    delivered: u32,
    /// Bytes per second it delivers, measured while it had a queue.
    rate: f64,
    rate_at: Instant,
    rate_out: u64,
}

impl Channel {
    fn new(id: u8, codec: Option<Box<dyn Codec>>, now: Instant) -> Self {
        Channel {
            id,
            codec,
            flights: VecDeque::new(),
            sent: 0,
            base: 0,
            delivered: 0,
            rate: 0.0,
            rate_at: now,
            rate_out: 0,
        }
    }
}

fn queued(rooms: &[Room], id: u8) -> Option<usize> {
    rooms.iter().find(|r| r.id == id).map(|r| r.queued)
}

/// Sends one offer and, once accepted, its files with flow control: at most
/// [`WINDOW_CHUNKS`] unacknowledged, on the main channel and any lanes.
pub struct Outgoing {
    codec: Box<dyn Codec>,
    offer: Offer,
    max_message: usize,
    chunk_bytes: u64,
    /// How many chunks each file makes.
    file_chunks: Vec<u64>,
    total_chunks: u64,
    /// The main channel first.
    channels: Vec<Channel>,
    /// Numbered parts rather than Chunk frames: the receiver takes them.
    parts: bool,
    /// The next chunk not sent yet.
    next: u64,
    /// Chunks the receiver has written, in order.
    confirmed_chunks: u64,
    /// Parts after those that have arrived, as far as reports tell.
    arrived_parts: BTreeSet<u64>,
    /// Parts sent more than once: one of those isn't taken off a channel again
    /// (only the hedge sends it again).
    copied: BTreeSet<u64>,
    /// Each channel number's latest count of parts, from the receiver.
    counts: HashMap<u8, u32>,
    /// Chunks to send again, and the channel each is stuck on (not that one
    /// again, if there's another).
    resend: BTreeSet<u64>,
    stuck_on: HashMap<u64, u8>,
    /// The channel each unconfirmed chunk last went out on.
    sent_on: HashMap<u64, u8>,
    /// When the receiver last confirmed more.
    progress_at: Instant,
    /// Bytes of chunks sent more than once.
    again: u64,
    end_sent: bool,
    waiting_for_room: bool,
    progress: Progress,
}

impl Outgoing {
    /// `max_message`: the largest message the receiver takes.
    pub fn new(codec: Box<dyn Codec>, offer: Offer, max_message: usize) -> Self {
        // Room for the frame type, a part's number and the seal.
        let chunk = chunk_bytes(max_message) as u64;
        let file_chunks: Vec<u64> = offer.files.iter().map(|f| f.size.div_ceil(chunk)).collect();
        let total = offer.total_size();
        let now = Instant::now();
        Outgoing {
            codec,
            max_message,
            chunk_bytes: chunk,
            total_chunks: file_chunks.iter().sum(),
            file_chunks,
            offer,
            channels: vec![Channel::new(0, None, now)],
            parts: false,
            next: 0,
            confirmed_chunks: 0,
            arrived_parts: BTreeSet::new(),
            copied: BTreeSet::new(),
            counts: HashMap::new(),
            resend: BTreeSet::new(),
            stuck_on: HashMap::new(),
            sent_on: HashMap::new(),
            progress_at: now,
            again: 0,
            end_sent: false,
            waiting_for_room: false,
            progress: Progress {
                phase: Phase::Offered,
                confirmed: 0,
                arrived: 0,
                total,
            },
        }
    }

    /// The offer, sealed: the first frame after Hello.
    pub fn start(&mut self) -> Result<Vec<u8>, OfferTooLarge> {
        let body = frame(OFFER, &self.offer.encode());
        if body.len() > self.max_message.saturating_sub(64) {
            return Err(OfferTooLarge);
        }
        Ok(self.codec.seal(&body))
    }

    pub fn progress(&self) -> Progress {
        self.progress
    }

    pub fn phase(&self) -> Phase {
        self.progress.phase
    }

    /// The receiver takes numbered parts, and so lanes.
    pub fn takes_parts(&self) -> bool {
        self.parts
    }

    /// How many lanes are carrying chunks now.
    pub fn lanes(&self) -> usize {
        self.channels.len() - 1
    }

    /// Bytes of chunks that went out more than once.
    pub fn sent_again(&self) -> u64 {
        self.again
    }

    /// Whether the last next_frame found every channel full: room comes as
    /// they deliver, not with anything the receiver says.
    pub fn waiting_for_room(&self) -> bool {
        self.waiting_for_room
    }

    /// Feed every frame from the receiver, in order. Whether anything changed.
    pub fn receive(&mut self, raw: &[u8]) -> bool {
        let Ok(plain) = self.codec.open(raw) else {
            self.fail();
            return true;
        };
        match plain.first() {
            Some(&ACCEPT) if self.progress.phase == Phase::Offered => {
                self.parts = plain.get(1).copied().unwrap_or(0) & ACCEPT_PARTS != 0;
                self.progress.phase = Phase::Sending;
                self.progress_at = Instant::now();
            }
            Some(&DECLINE) if self.progress.phase == Phase::Offered => {
                self.progress.phase = Phase::Declined;
            }
            Some(&ACK) => {
                // One it doesn't understand is ignored, as the web app's sender does.
                let Ok(ack) = decode_ack(&plain[1..]) else {
                    return false;
                };
                let chunks = ack.chunks as u64;
                if chunks > self.confirmed_chunks {
                    for seq in self.confirmed_chunks..chunks {
                        self.sent_on.remove(&seq);
                    }
                    self.confirmed_chunks = chunks;
                    self.progress_at = Instant::now();
                    self.stuck_on.retain(|&seq, _| seq >= chunks);
                    self.arrived_parts = self.arrived_parts.split_off(&chunks);
                    self.copied = self.copied.split_off(&chunks);
                }
                match &ack.report {
                    Some(report) => self.learn(report),
                    None => {
                        for ch in &mut self.channels {
                            ch.flights.retain(|f| f.seq >= chunks);
                        }
                    }
                }
                let total = self.progress.total;
                let confirmed = ack.bytes.min(total);
                let arrived = ack.report.map_or(0, |r| r.arrived).max(ack.bytes).min(total);
                self.progress.confirmed = self.progress.confirmed.max(confirmed);
                self.progress.arrived = self.progress.arrived.max(arrived);
            }
            Some(&DONE) if !self.progress.phase.finished() => {
                self.progress.phase = Phase::Delivered;
                self.progress.confirmed = self.progress.total;
                self.progress.arrived = self.progress.total;
            }
            _ => return false,
        }
        true
    }

    /// The next frame to send, sealed, and the channel to send it on, if one
    /// may go now: chunks while the window and the channels allow, End once
    /// all have gone once, and chunks again that are stuck or lost. None when
    /// it's waiting: for the receiver, or (waiting_for_room) for the channels
    /// in `rooms`, the open ones. A channel not in `rooms` gets nothing.
    pub fn next_frame(&mut self, source: &dyn Source, rooms: &[Room]) -> io::Result<Option<(u8, Vec<u8>)>> {
        self.waiting_for_room = false;
        if self.progress.phase != Phase::Sending {
            return Ok(None);
        }
        // The receiver is waiting on the oldest chunks: if they're still on a
        // channel, they go again on another.
        let oldest = self.confirmed_chunks + WINDOW_CHUNKS as u64 / 4;
        match self.next_to_send() {
            None => {
                if !self.end_sent {
                    self.end_sent = true;
                    return Ok(Some((0, self.codec.seal(&frame(END, &[])))));
                }
                if !self.rescue(oldest, rooms) {
                    return Ok(None);
                }
            }
            Some(_) if self.resend.is_empty() && self.next - self.confirmed_chunks >= WINDOW_CHUNKS as u64 => {
                if !self.rescue(oldest, rooms) {
                    return Ok(None);
                }
            }
            Some(_) => {}
        }
        let Some(seq) = self.next_to_send() else {
            return Ok(None);
        };
        let Some(index) = self.channel_with_room(self.stuck_on.get(&seq).copied(), rooms) else {
            self.waiting_for_room = true;
            return Ok(None);
        };
        let (file, offset, len) = self.locate(seq);
        let mut piece = vec![0u8; len];
        source.read_at(file, offset, &mut piece)?;
        if seq == self.next {
            self.next += 1;
        } else {
            self.resend.remove(&seq);
            self.again += len as u64;
            self.copied.insert(seq);
        }
        let plain = if self.parts {
            let number = u32::try_from(seq).map_err(|_| io::Error::other("too many chunks"))?;
            part_frame(number, &piece)
        } else {
            frame(CHUNK, &piece)
        };
        let channel = &mut self.channels[index];
        let sealed = match channel.codec.as_mut() {
            Some(codec) => codec.seal(&plain),
            None => self.codec.seal(&plain),
        };
        channel.sent += sealed.len() as u64;
        if self.parts {
            channel.flights.push_back(Flight {
                seq,
                end: channel.sent,
                moved: false,
            });
            self.sent_on.insert(seq, channel.id);
        }
        Ok(Some((channel.id, sealed)))
    }

    /// A lane is open: chunks go out on it too. `max_message`: the largest
    /// message it takes; `rooms`: the channels, this one among them. False if
    /// this transfer can't use lanes.
    pub fn add_lane(&mut self, id: u8, codec: Box<dyn Codec>, max_message: usize, rooms: &[Room]) -> bool {
        if !self.parts
            || self.progress.phase != Phase::Sending
            || id == 0
            || (chunk_bytes(max_message) as u64) < self.chunk_bytes
            || self.channels.iter().any(|ch| ch.id == id)
        {
            return false;
        }
        let mut lane = Channel::new(id, Some(codec), Instant::now());
        lane.base = self.counts.get(&id).copied().unwrap_or(0);
        self.channels.push(lane);
        // The main channel may hold a lot by now, which would keep the
        // receiver waiting while the lanes run ahead.
        self.rescue(u64::MAX, rooms);
        self.progress_at = Instant::now();
        true
    }

    /// A lane went away: what it sent and wasn't confirmed goes again on the others.
    pub fn remove_lane(&mut self, id: u8) {
        let Some(index) = self.channels.iter().position(|ch| ch.id == id && id != 0) else {
            return;
        };
        let lane = self.channels.remove(index);
        self.stuck_on.retain(|_, on| *on != id);
        let lost: Vec<u64> = lane
            .flights
            .iter()
            .map(|f| f.seq)
            .filter(|&seq| self.missing(seq))
            .collect();
        self.requeue(lost);
    }

    /// Every WATCH_EVERY while sending: measures the channels' speeds, and
    /// with lanes, sends again what the receiver has waited too long for.
    pub fn watch(&mut self, now: Instant, rooms: &[Room]) {
        if self.progress.phase != Phase::Sending {
            return;
        }
        for ch in &mut self.channels {
            let Some(queued) = queued(rooms, ch.id) else { continue };
            let elapsed = now.saturating_duration_since(ch.rate_at);
            if elapsed < RATE_EVERY {
                continue;
            }
            let out = ch.sent.saturating_sub(queued as u64);
            // Only while it had something queued: an idle channel's speed says nothing.
            if queued > 0 {
                let rate = out.saturating_sub(ch.rate_out) as f64 / elapsed.as_secs_f64();
                ch.rate = if ch.rate > 0.0 {
                    ch.rate * 0.6 + rate * 0.4
                } else {
                    rate
                };
            }
            ch.rate_at = now;
            ch.rate_out = out;
        }
        if self.channels.len() > 1 {
            self.hedge(now);
        }
    }

    /// The connection broke, or a frame didn't open.
    pub fn fail(&mut self) {
        if !self.progress.phase.finished() {
            self.progress.phase = Phase::Failed;
        }
    }

    /// Whether chunk `seq` is still needed: not written, and not known to have arrived.
    fn missing(&self, seq: u64) -> bool {
        seq >= self.confirmed_chunks && !self.arrived_parts.contains(&seq)
    }

    /// The chunk to send next: one to send again first, then the next new
    /// one; None when all have gone.
    fn next_to_send(&mut self) -> Option<u64> {
        while let Some(&first) = self.resend.first() {
            if self.missing(first) {
                return Some(first);
            }
            self.resend.remove(&first);
        }
        (self.next < self.total_chunks).then_some(self.next)
    }

    /// A report: each channel's count of parts tells which of its parts have arrived.
    fn learn(&mut self, report: &AckReport) {
        for &(id, count) in &report.channels {
            self.counts.insert(id, count);
        }
        let confirmed = self.confirmed_chunks;
        for ch in &mut self.channels {
            let count = self.counts.get(&ch.id).copied().unwrap_or(0).saturating_sub(ch.base);
            while ch.delivered < count {
                let Some(f) = ch.flights.pop_front() else { break };
                ch.delivered += 1;
                if f.seq >= confirmed {
                    self.arrived_parts.insert(f.seq);
                }
            }
        }
    }

    /// How much a channel may hold.
    fn high_water(&self, index: usize) -> f64 {
        let (seconds, min, max) = if self.channels.len() > 1 {
            (LANE_QUEUE_SECONDS, LANE_MIN_QUEUE, LANE_MAX_QUEUE)
        } else {
            (QUEUE_SECONDS, MIN_QUEUE, MAX_QUEUE)
        };
        (self.channels[index].rate * seconds).clamp(min, max)
    }

    /// Chunks before `before` still waiting on a channel go again on another
    /// channel, once each, if one is idle and they'd get there sooner on it:
    /// when a lane joins a channel with a queue, when the receiver waits on
    /// the oldest, and at the end. Whether there were any.
    fn rescue(&mut self, before: u64, rooms: &[Room]) -> bool {
        if self.channels.len() < 2 {
            return false;
        }
        // A channel not measured yet is taken to be as fast as the others.
        let measured: Vec<f64> = self.channels.iter().map(|ch| ch.rate).filter(|&r| r > 0.0).collect();
        let typical = if measured.is_empty() {
            UNMEASURED_RATE
        } else {
            measured.iter().sum::<f64>() / measured.len() as f64
        };
        let rate_of = |ch: &Channel| if ch.rate > 0.0 { ch.rate } else { typical };
        // How long the idle channels would take to deliver what they have.
        let mut soonest = f64::INFINITY;
        for (index, ch) in self.channels.iter().enumerate() {
            let Some(queued) = queued(rooms, ch.id) else { continue };
            if queued as f64 > self.high_water(index) / 4.0 {
                continue;
            }
            soonest = soonest.min(queued as f64 / rate_of(ch));
        }
        if soonest.is_infinite() {
            return false;
        }
        let mut stuck = Vec::new();
        let (confirmed, arrived, copied) = (self.confirmed_chunks, &self.arrived_parts, &self.copied);
        for ch in &mut self.channels {
            let Some(queued) = queued(rooms, ch.id) else { continue };
            let out = ch.sent.saturating_sub(queued as u64);
            let rate = rate_of(ch);
            for f in &mut ch.flights {
                if f.end <= out
                    || f.moved
                    || f.seq >= before
                    || f.seq < confirmed
                    || arrived.contains(&f.seq)
                    || copied.contains(&f.seq)
                {
                    continue;
                }
                // Still on the channel, behind this many bytes.
                if (f.end - out) as f64 / rate < soonest + RESCUE_GAIN {
                    continue;
                }
                f.moved = true;
                self.stuck_on.insert(f.seq, ch.id);
                stuck.push(f.seq);
            }
        }
        let any = !stuck.is_empty();
        self.requeue(stuck);
        any
    }

    /// The receiver hasn't written any for a while: the first chunks it waits
    /// for go again on another channel.
    fn hedge(&mut self, now: Instant) {
        if now.saturating_duration_since(self.progress_at) < STALL {
            return;
        }
        // And again after as long, if that didn't help either.
        self.progress_at = now;
        let from = self.confirmed_chunks;
        let mut seqs = Vec::new();
        for seq in from..self.next.min(from + HEDGE_CHUNKS) {
            if let Some(&on) = self.sent_on.get(&seq)
                && self.missing(seq)
            {
                self.stuck_on.insert(seq, on);
                seqs.push(seq);
            }
        }
        self.requeue(seqs);
    }

    fn requeue(&mut self, seqs: Vec<u64>) {
        self.resend.extend(seqs);
    }

    /// The channel with the least on it, of those with room; not `avoid`, if
    /// there's another. None while the main channel is closed: its closing
    /// ends the transfer.
    fn channel_with_room(&self, avoid: Option<u8>, rooms: &[Room]) -> Option<usize> {
        queued(rooms, 0)?;
        let open: Vec<usize> = (0..self.channels.len())
            .filter(|&i| queued(rooms, self.channels[i].id).is_some())
            .collect();
        let usable = open
            .iter()
            .copied()
            .filter(|&i| open.len() < 2 || avoid != Some(self.channels[i].id));
        let mut best: Option<(usize, usize)> = None;
        for index in usable {
            let queued = queued(rooms, self.channels[index].id).unwrap_or(usize::MAX);
            if (queued as f64) < self.high_water(index) && best.is_none_or(|(_, least)| queued < least) {
                best = Some((index, queued));
            }
        }
        best.map(|(index, _)| index)
    }

    /// Which file a chunk is in, where, and how long it is.
    fn locate(&self, seq: u64) -> (usize, u64, usize) {
        let mut left = seq;
        for (i, &n) in self.file_chunks.iter().enumerate() {
            if left < n {
                let offset = left * self.chunk_bytes;
                let len = self.chunk_bytes.min(self.offer.files[i].size - offset);
                return (i, offset, len as usize);
            }
            left -= n;
        }
        unreachable!("chunk {seq} is past the last file")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::Plain;
    use crate::offer::FileEntry;
    use crate::transfer::Sink;
    use crate::transfer::incoming::{Incoming, Output};
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    struct Memory(Vec<Vec<u8>>);

    impl Source for Memory {
        fn read_at(&self, index: usize, offset: u64, buf: &mut [u8]) -> io::Result<()> {
            let at = offset as usize;
            buf.copy_from_slice(&self.0[index][at..at + buf.len()]);
            Ok(())
        }
    }

    /// Each file's name and bytes.
    type Files = Vec<(String, Vec<u8>)>;

    #[derive(Clone, Default)]
    struct Collect(Arc<Mutex<Files>>);

    impl Sink for Collect {
        fn start_file(&mut self, _index: usize, entry: &FileEntry) -> io::Result<()> {
            self.0.lock().unwrap().push((entry.name.clone(), Vec::new()));
            Ok(())
        }
        fn write(&mut self, data: &[u8]) -> io::Result<()> {
            self.0.lock().unwrap().last_mut().unwrap().1.extend_from_slice(data);
            Ok(())
        }
        fn end_file(&mut self) -> io::Result<()> {
            Ok(())
        }
        fn finish(&mut self) -> io::Result<()> {
            Ok(())
        }
        fn abort(&mut self) {}
    }

    fn entry(name: &str, size: usize) -> FileEntry {
        FileEntry {
            name: name.into(),
            size: size as u64,
            mime: String::new(),
            last_modified: 0.0,
        }
    }

    /// Runs a whole transfer between the two sides, frames passed straight across.
    fn run(files: Vec<Vec<u8>>, flags: u8) -> Files {
        let offer = Offer {
            files: files
                .iter()
                .enumerate()
                .map(|(i, f)| entry(&format!("f{i}"), f.len()))
                .collect(),
            text: None,
        };
        let source = Memory(files);
        let mut out = Outgoing::new(Box::new(Plain), offer, 4096);
        let mut inc = Incoming::new(Box::new(Plain));
        let got = Collect::default();
        let mut to_receiver = vec![out.start().unwrap()];
        let mut done = false;
        while !done {
            let mut to_sender = Vec::new();
            for f in to_receiver.drain(..) {
                for o in inc.receive(&f) {
                    match o {
                        Output::Send(f) => to_sender.push(f),
                        Output::Offer(_) => {
                            for o in inc.accept(Box::new(got.clone()), flags) {
                                if let Output::Send(f) = o {
                                    to_sender.push(f)
                                }
                            }
                        }
                        Output::Error(e) => panic!("{e:?}"),
                        _ => {}
                    }
                }
            }
            for f in to_sender {
                out.receive(&f);
            }
            done = out.phase() == Phase::Delivered;
            let rooms = [Room { id: 0, queued: 0 }];
            while let Some((id, f)) = out.next_frame(&source, &rooms).unwrap() {
                assert_eq!(id, 0);
                to_receiver.push(f);
            }
            assert!(done || !to_receiver.is_empty(), "stuck");
        }
        got.0.lock().unwrap().clone()
    }

    #[test]
    fn files_arrive_in_chunks_and_in_parts() {
        let files = vec![
            vec![7u8; 10_000],
            vec![],
            (0..=255u8).cycle().take(300_000).collect(),
            vec![1],
        ];
        for flags in [0, ACCEPT_PARTS] {
            let got = run(files.clone(), flags);
            assert_eq!(got.len(), 4);
            for (i, (name, data)) in got.iter().enumerate() {
                assert_eq!(name, &format!("f{i}"));
                assert_eq!(data, &files[i]);
            }
        }
    }

    /// A transfer over the main channel and `lanes`, each a pipe that
    /// delivers `per_round` frames a round (lanes' frames in their own
    /// order). After `lose_at` rounds, lane `lost` goes away with what it
    /// held. What arrived, how many bytes were sent twice, and how many
    /// frames went on each channel.
    fn run_lanes(
        files: Vec<Vec<u8>>,
        lanes: &[u8],
        per_round: usize,
        lost: Option<(u8, usize)>,
    ) -> (Files, u64, BTreeMap<u8, usize>) {
        let offer = Offer {
            files: files
                .iter()
                .enumerate()
                .map(|(i, f)| entry(&format!("f{i}"), f.len()))
                .collect(),
            text: None,
        };
        let source = Memory(files);
        let mut out = Outgoing::new(Box::new(Plain), offer, 4096);
        let mut inc = Incoming::new(Box::new(Plain));
        let got = Collect::default();
        let mut pipes: BTreeMap<u8, VecDeque<Vec<u8>>> = BTreeMap::new();
        pipes.insert(0, VecDeque::from([out.start().unwrap()]));
        let mut to_sender: Vec<Vec<u8>> = Vec::new();
        let mut added = false;
        let mut now = Instant::now();
        let mut carried = BTreeMap::new();
        for round in 0..20_000 {
            // What the receiver said.
            for f in to_sender.drain(..) {
                out.receive(&f);
            }
            if out.phase() == Phase::Delivered {
                return (got.0.lock().unwrap().clone(), out.sent_again(), carried);
            }
            let rooms = |pipes: &BTreeMap<u8, VecDeque<Vec<u8>>>| -> Vec<Room> {
                pipes
                    .iter()
                    .map(|(&id, q)| Room {
                        id,
                        queued: q.iter().map(Vec::len).sum(),
                    })
                    .collect()
            };
            if !added && out.phase() == Phase::Sending {
                added = true;
                for &id in lanes {
                    pipes.insert(id, VecDeque::new());
                    assert!(out.add_lane(id, Box::new(Plain), 4096, &rooms(&pipes)));
                }
            }
            if let Some((id, at)) = lost
                && round == at
            {
                pipes.remove(&id);
                out.remove_lane(id);
            }
            now += WATCH_EVERY;
            out.watch(now, &rooms(&pipes));
            while let Some((id, f)) = out.next_frame(&source, &rooms(&pipes)).unwrap() {
                pipes.get_mut(&id).expect("an open channel").push_back(f);
                *carried.entry(id).or_insert(0) += 1;
            }
            for (&id, pipe) in pipes.iter_mut() {
                for f in pipe.drain(..per_round.min(pipe.len())) {
                    let outputs = if id == 0 {
                        inc.receive(&f)
                    } else {
                        inc.receive_lane(&f, id)
                    };
                    for o in outputs {
                        match o {
                            Output::Send(f) => to_sender.push(f),
                            Output::Offer(_) => {
                                for o in inc.accept(Box::new(got.clone()), ACCEPT_PARTS) {
                                    if let Output::Send(f) = o {
                                        to_sender.push(f)
                                    }
                                }
                            }
                            Output::Error(e) => panic!("{e:?}"),
                            _ => {}
                        }
                    }
                }
            }
        }
        panic!("stuck: {:?}", out.progress());
    }

    #[test]
    fn files_arrive_over_lanes() {
        let files = vec![(0..=255u8).cycle().take(1_500_000).collect(), vec![3u8; 70_000]];
        let (got, again, carried) = run_lanes(files.clone(), &[1, 2, 3], 8, None);
        assert_eq!(got.len(), 2);
        assert!(carried.len() == 4 && carried.values().all(|&n| n > 20), "{carried:?}");
        for (i, (_, data)) in got.iter().enumerate() {
            assert_eq!(data, &files[i]);
        }
        assert!(again < 400_000, "sent twice: {again}");
    }

    #[test]
    fn a_lane_that_goes_takes_nothing_with_it() {
        let files = vec![(0..=255u8).cycle().take(1_200_000).collect()];
        let (got, again, carried) = run_lanes(files.clone(), &[1, 2], 4, Some((2, 30)));
        assert_eq!(got[0].1, files[0]);
        assert!(carried[&2] > 0 && again > 0, "{carried:?}, {again}");
    }

    #[test]
    fn lanes_only_with_parts() {
        let offer = Offer {
            files: vec![entry("f", 10)],
            text: None,
        };
        let mut out = Outgoing::new(Box::new(Plain), offer, 4096);
        out.start().unwrap();
        let rooms = [Room { id: 0, queued: 0 }];
        out.receive(&frame(ACCEPT, &[0]));
        assert!(!out.add_lane(1, Box::new(Plain), 4096, &rooms));
        assert_eq!(out.lanes(), 0);
    }

    #[test]
    fn only_empty_files() {
        let got = run(vec![vec![], vec![]], ACCEPT_PARTS);
        assert_eq!(got, vec![("f0".into(), vec![]), ("f1".into(), vec![])]);
    }
}
