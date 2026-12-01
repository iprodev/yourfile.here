//! The sending side of one offer (web/src/lib/transfer/outgoing.ts), on one
//! channel: no lanes yet, so nothing is ever sent twice.

use std::io;

use crate::codec::Codec;
use crate::frame::{
    ACCEPT, ACCEPT_PARTS, ACK, CHUNK, DECLINE, DONE, END, OFFER, WINDOW_CHUNKS, chunk_bytes, decode_ack, frame,
    part_frame,
};
use crate::offer::Offer;
use crate::transfer::Source;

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

/// Sends one offer and, once accepted, its files with flow control: at most
/// [`WINDOW_CHUNKS`] unacknowledged.
pub struct Outgoing {
    codec: Box<dyn Codec>,
    offer: Offer,
    max_message: usize,
    chunk_bytes: u64,
    /// How many chunks each file makes.
    file_chunks: Vec<u64>,
    total_chunks: u64,
    /// Numbered parts rather than Chunk frames: the receiver takes them.
    parts: bool,
    /// The next chunk to send.
    next: u64,
    /// Chunks the receiver has written, in order.
    confirmed_chunks: u64,
    end_sent: bool,
    progress: Progress,
}

impl Outgoing {
    /// `max_message`: the largest message the receiver takes.
    pub fn new(codec: Box<dyn Codec>, offer: Offer, max_message: usize) -> Self {
        // Room for the frame type, a part's number and the seal.
        let chunk = chunk_bytes(max_message) as u64;
        let file_chunks: Vec<u64> = offer.files.iter().map(|f| f.size.div_ceil(chunk)).collect();
        let total = offer.total_size();
        Outgoing {
            codec,
            max_message,
            chunk_bytes: chunk,
            total_chunks: file_chunks.iter().sum(),
            file_chunks,
            offer,
            parts: false,
            next: 0,
            confirmed_chunks: 0,
            end_sent: false,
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
            }
            Some(&DECLINE) if self.progress.phase == Phase::Offered => {
                self.progress.phase = Phase::Declined;
            }
            Some(&ACK) => {
                // One it doesn't understand is ignored, as the web app's sender does.
                let Ok(ack) = decode_ack(&plain[1..]) else {
                    return false;
                };
                self.confirmed_chunks = self.confirmed_chunks.max(ack.chunks as u64);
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

    /// The next frame to send, sealed, if one may go now: the next chunk while
    /// the window allows, then End. None when it's waiting for the receiver.
    pub fn next_frame(&mut self, source: &dyn Source) -> io::Result<Option<Vec<u8>>> {
        if self.progress.phase != Phase::Sending {
            return Ok(None);
        }
        if self.next < self.total_chunks {
            if self.next - self.confirmed_chunks >= WINDOW_CHUNKS as u64 {
                return Ok(None);
            }
            let seq = self.next;
            let (file, offset, len) = self.locate(seq);
            let mut piece = vec![0u8; len];
            source.read_at(file, offset, &mut piece)?;
            self.next += 1;
            let plain = if self.parts {
                let seq = u32::try_from(seq).map_err(|_| io::Error::other("too many chunks"))?;
                part_frame(seq, &piece)
            } else {
                frame(CHUNK, &piece)
            };
            return Ok(Some(self.codec.seal(&plain)));
        }
        if !self.end_sent {
            self.end_sent = true;
            return Ok(Some(self.codec.seal(&frame(END, &[]))));
        }
        Ok(None)
    }

    /// The connection broke, or a frame didn't open.
    pub fn fail(&mut self) {
        if !self.progress.phase.finished() {
            self.progress.phase = Phase::Failed;
        }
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
            while let Some(f) = out.next_frame(&source).unwrap() {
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

    #[test]
    fn only_empty_files() {
        let got = run(vec![vec![], vec![]], ACCEPT_PARTS);
        assert_eq!(got, vec![("f0".into(), vec![]), ("f1".into(), vec![])]);
    }
}
