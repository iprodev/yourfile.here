//! The receiving side of one offer (web/src/lib/transfer/incoming.ts).

use std::collections::{BTreeMap, HashMap};

use crate::codec::Codec;
use crate::frame::{
    ACCEPT, ACK, ACK_EVERY, ACK_EVERY_PART, Ack, AckReport, CHUNK, DECLINE, DONE, END, MAX_AHEAD, OFFER, PART,
    decode_part, encode_ack, frame,
};
use crate::offer::{Offer, decode_offer};
use crate::transfer::Sink;

/// Why a transfer stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IncomingError {
    /// The first sealed frame, the offer, didn't open: the link's key is wrong.
    BadKey,
    /// Anything else: a frame that didn't open or made no sense, or the files couldn't be written.
    Failed,
}

/// What came of a frame.
#[derive(Debug)]
pub enum Output {
    /// A frame to send to the sender, sealed.
    Send(Vec<u8>),
    /// What the sender offers. Accept it, with somewhere to put it, or decline.
    Offer(Offer),
    /// Bytes written so far, in order, and bytes arrived (written, or waiting
    /// for a part before them).
    Progress {
        written: u64,
        arrived: u64,
    },
    /// Everything has arrived and is written.
    Done,
    Error(IncomingError),
}

/// Receives one offer and writes its files, in order, into a sink. Chunks come
/// in order on the main channel, or as numbered parts, which can come in any
/// order (over lanes, too): those wait until the ones before them are written.
pub struct Incoming {
    codec: Box<dyn Codec>,
    offer: Option<Offer>,
    total: u64,
    sink: Option<Box<dyn Sink>>,
    /// The file being written, or the last one.
    index: Option<usize>,
    file_open: bool,
    /// Bytes of the file being written.
    written: u64,
    /// Bytes written, in order.
    received: u64,
    /// Bytes of chunks and parts that have arrived, each counted once.
    arrived: u64,
    /// Parts that have come, duplicates too, for acknowledging every few.
    arrivals: u64,
    /// And on each channel (0 the main one, lanes by number), for the report.
    per_channel: BTreeMap<u8, u32>,
    /// Chunks written, in order.
    chunks: u32,
    finished: bool,
    ahead: HashMap<u32, Vec<u8>>,
    parts: bool,
    out: Vec<Output>,
}

impl Incoming {
    pub fn new(codec: Box<dyn Codec>) -> Self {
        Incoming {
            codec,
            offer: None,
            total: 0,
            sink: None,
            index: None,
            file_open: false,
            written: 0,
            received: 0,
            arrived: 0,
            arrivals: 0,
            per_channel: BTreeMap::new(),
            chunks: 0,
            finished: false,
            ahead: HashMap::new(),
            parts: false,
            out: Vec::new(),
        }
    }

    pub fn done(&self) -> bool {
        self.finished
    }

    /// Accepted and still running.
    pub fn receiving(&self) -> bool {
        self.sink.is_some() && !self.finished
    }

    pub fn offer(&self) -> Option<&Offer> {
        self.offer.as_ref()
    }

    /// Bytes written in order, and bytes arrived.
    pub fn progress(&self) -> (u64, u64) {
        (self.received, self.arrived)
    }

    /// Takes the offer, writing into `sink`. `flags` go in the Accept frame:
    /// [`crate::frame::ACCEPT_PARTS`] for a receiver that takes numbered parts
    /// (and lanes); without it, the sender sends chunks in order on the main
    /// channel only.
    pub fn accept(&mut self, sink: Box<dyn Sink>, flags: u8) -> Vec<Output> {
        if self.offer.is_none() || self.sink.is_some() || self.finished {
            return Vec::new();
        }
        self.sink = Some(sink);
        self.send(ACCEPT, &[flags]);
        self.drain()
    }

    pub fn decline(&mut self) -> Vec<Output> {
        if !self.finished {
            self.finished = true;
            self.send(DECLINE, &[]);
        }
        self.drain()
    }

    /// Feed every frame from the sender's main channel, in order.
    pub fn receive(&mut self, raw: &[u8]) -> Vec<Output> {
        if self.finished {
            return Vec::new();
        }
        match self.codec.open(raw) {
            // The offer is the first sealed frame: failing there means a wrong key.
            Err(_) => self.fail(if self.offer.is_some() {
                IncomingError::Failed
            } else {
                IncomingError::BadKey
            }),
            Ok(plain) => {
                if self.handle(&plain).is_err() {
                    self.fail(IncomingError::Failed)
                }
            }
        }
        self.drain()
    }

    /// Feed a frame from lane `lane`, already opened with that lane's codec: only parts come that way.
    pub fn receive_lane(&mut self, plain: &[u8], lane: u8) -> Vec<Output> {
        if self.finished {
            return Vec::new();
        }
        let taken = match plain.first() {
            Some(&PART) => self.take_part(&plain[1..], lane),
            _ => Err(()),
        };
        if taken.is_err() {
            self.fail(IncomingError::Failed);
        }
        self.drain()
    }

    /// Stops here: what's half written goes.
    pub fn abort(&mut self) {
        if !self.finished
            && let Some(sink) = self.sink.as_mut()
        {
            sink.abort();
        }
        self.finished = true;
        self.ahead.clear();
    }

    fn handle(&mut self, plain: &[u8]) -> Result<(), ()> {
        match plain.first() {
            Some(&OFFER) => {
                if self.offer.is_some() {
                    return Ok(());
                }
                let offer = decode_offer(&plain[1..], crate::now_ms()).map_err(|_| ())?;
                self.total = offer.total_size();
                self.out.push(Output::Offer(offer.clone()));
                let message = offer.files.is_empty();
                self.offer = Some(offer);
                if message {
                    // A message: nothing to accept, it has already arrived.
                    self.finished = true;
                    self.send(DONE, &[]);
                    self.out.push(Output::Done);
                }
                Ok(())
            }
            Some(&CHUNK) => self.write_chunk(&plain[1..]),
            Some(&PART) => self.take_part(&plain[1..], 0),
            Some(&END) => {
                // Chunks all came in order, before this. Parts may still be on
                // their way on lanes; the last of them finishes it (take_part).
                if !self.parts || self.complete() {
                    self.finish()?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn take_part(&mut self, payload: &[u8], channel: u8) -> Result<(), ()> {
        if self.sink.is_none() {
            return Err(());
        }
        self.parts = true;
        let (seq, data) = decode_part(payload).map_err(|_| ())?;
        self.arrivals += 1;
        *self.per_channel.entry(channel).or_insert(0) += 1;
        // Sent again (after its lane stalled or went away), but it had arrived after all.
        let fresh = seq >= self.chunks && !self.ahead.contains_key(&seq);
        if fresh {
            if seq - self.chunks > MAX_AHEAD {
                return Err(());
            }
            self.arrived += data.len() as u64;
            self.ahead.insert(seq, data.to_vec());
        }
        let before = self.chunks;
        while let Some(next) = self.ahead.remove(&self.chunks) {
            self.write_chunk(&next)?;
        }
        // Every byte is here: done, without waiting for End, which may still
        // be behind other parts in the main channel's buffer.
        if self.complete() {
            return self.finish();
        }
        if fresh && self.chunks == before {
            self.progress_out();
        }
        if self.arrivals.is_multiple_of(ACK_EVERY_PART as u64) || self.chunks - before >= ACK_EVERY_PART {
            self.ack();
        }
        Ok(())
    }

    /// Acknowledges what's written, with a report of what has arrived beyond it.
    fn ack(&mut self) {
        let ack = Ack {
            chunks: self.chunks,
            bytes: self.received,
            report: Some(AckReport {
                arrived: self.arrived,
                channels: self.per_channel.iter().map(|(c, n)| (*c, *n)).collect(),
            }),
        };
        self.send(ACK, &encode_ack(&ack));
    }

    fn complete(&self) -> bool {
        self.offer.is_some() && self.ahead.is_empty() && self.received == self.total
    }

    fn write_chunk(&mut self, data: &[u8]) -> Result<(), ()> {
        if self.offer.is_none() || self.sink.is_none() {
            return Err(());
        }
        if !self.file_open {
            self.open_next()?;
        }
        let size = self.current_size();
        if self.written + data.len() as u64 > size {
            return Err(());
        }
        let sink = self.sink.as_mut().ok_or(())?;
        sink.write(data).map_err(|_| ())?;
        self.written += data.len() as u64;
        self.received += data.len() as u64;
        // A chunk (not a part) is counted as it's written: they come in order.
        if !self.parts {
            self.arrived += data.len() as u64;
        }
        self.chunks += 1;
        if self.written == size {
            sink.end_file().map_err(|_| ())?;
            self.file_open = false;
        }
        self.progress_out();
        // Parts are acknowledged as they arrive (take_part).
        if !self.parts && self.chunks.is_multiple_of(ACK_EVERY) {
            self.ack();
        }
        Ok(())
    }

    fn current_size(&self) -> u64 {
        match (&self.offer, self.index) {
            (Some(offer), Some(i)) => offer.files[i].size,
            _ => 0,
        }
    }

    /// Opens the next file that has data, making any empty files on the way.
    fn open_next(&mut self) -> Result<(), ()> {
        let (Some(offer), Some(sink)) = (self.offer.as_ref(), self.sink.as_mut()) else {
            return Err(());
        };
        loop {
            let index = self.index.map_or(0, |i| i + 1);
            if index >= offer.files.len() {
                // More data than offered.
                return Err(());
            }
            self.index = Some(index);
            sink.start_file(index, &offer.files[index]).map_err(|_| ())?;
            self.written = 0;
            if offer.files[index].size > 0 {
                self.file_open = true;
                return Ok(());
            }
            sink.end_file().map_err(|_| ())?;
        }
    }

    fn finish(&mut self) -> Result<(), ()> {
        if self.finished {
            return Ok(());
        }
        let (Some(offer), Some(sink)) = (self.offer.as_ref(), self.sink.as_mut()) else {
            return Err(());
        };
        if self.file_open || self.received != self.total {
            return Err(());
        }
        // Empty files after the last one with data.
        for (i, entry) in offer.files.iter().enumerate().skip(self.index.map_or(0, |i| i + 1)) {
            sink.start_file(i, entry).map_err(|_| ())?;
            sink.end_file().map_err(|_| ())?;
        }
        sink.finish().map_err(|_| ())?;
        self.finished = true;
        self.progress_out();
        self.send(DONE, &[]);
        self.out.push(Output::Done);
        Ok(())
    }

    fn progress_out(&mut self) {
        self.out.push(Output::Progress {
            written: self.received,
            arrived: self.arrived,
        });
    }

    fn send(&mut self, kind: u8, payload: &[u8]) {
        let sealed = self.codec.seal(&frame(kind, payload));
        self.out.push(Output::Send(sealed));
    }

    fn fail(&mut self, kind: IncomingError) {
        if self.finished {
            return;
        }
        self.finished = true;
        if let Some(sink) = self.sink.as_mut() {
            sink.abort();
        }
        self.out.push(Output::Error(kind));
    }

    fn drain(&mut self) -> Vec<Output> {
        std::mem::take(&mut self.out)
    }
}
