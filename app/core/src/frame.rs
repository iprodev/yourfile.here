//! Data channel frames (docs/PROTOCOL.md, "Data channels"): a type byte, then its payload.

use crate::Error;

pub const HELLO: u8 = 0x00;
pub const OFFER: u8 = 0x01;
pub const CHUNK: u8 = 0x02;
pub const END: u8 = 0x03;
pub const PART: u8 = 0x04;
pub const ACCEPT: u8 = 0x10;
pub const ACK: u8 = 0x11;
pub const DONE: u8 = 0x12;
pub const DECLINE: u8 = 0x13;
pub const COMMIT: u8 = 0x20;
pub const REVEAL: u8 = 0x21;
/// A paired sender proves it's that device (pairing.rs, `proof`), before its Offer.
pub const PROOF: u8 = 0x22;

/// Accept's flag: the receiver takes Part frames, on the main channel and on lanes.
pub const ACCEPT_PARTS: u8 = 0x01;
/// Plaintext chunk size, at most; less when the peer's message limit is smaller.
pub const CHUNK_BYTES: usize = 64 * 1024;
/// A receiver acknowledges after writing this many Chunks.
pub const ACK_EVERY: u32 = 16;
/// With Parts, after this many arrivals or chunks written.
pub const ACK_EVERY_PART: u32 = 4;
/// A sender keeps at most this many chunks unacknowledged.
pub const WINDOW_CHUNKS: u32 = 256;
/// A receiver keeps parts at most this many chunks ahead of what it has written.
pub const MAX_AHEAD: u32 = WINDOW_CHUNKS * 2;

/// A frame: its type, then the payload.
pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + payload.len());
    out.push(kind);
    out.extend_from_slice(payload);
    out
}

/// A Part frame: the chunk's number in the transfer, then the chunk.
pub fn part_frame(seq: u32, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + data.len());
    out.push(PART);
    out.extend_from_slice(&seq.to_be_bytes());
    out.extend_from_slice(data);
    out
}

/// A Part frame's payload (after the type byte): its number and its bytes.
pub fn decode_part(payload: &[u8]) -> Result<(u32, &[u8]), Error> {
    if payload.len() < 4 {
        return Err(Error::BadFrame("part shorter than its number"));
    }
    let (seq, data) = payload.split_at(4);
    Ok((u32::from_be_bytes(seq.try_into().unwrap()), data))
}

/// The plaintext chunk size for a peer that takes messages of at most `max_message` bytes.
pub fn chunk_bytes(max_message: usize) -> usize {
    CHUNK_BYTES.min(max_message.saturating_sub(64)).max(1024)
}

/// What a receiver says beyond what it has written (from 0.6.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AckReport {
    /// Bytes that have arrived: written, or waiting for an earlier chunk.
    pub arrived: u64,
    /// Parts that have come on each channel, duplicates too: (channel, count).
    /// The main channel is 0, lanes by their number.
    pub channels: Vec<(u8, u32)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ack {
    /// Chunks written, in order.
    pub chunks: u32,
    /// Their bytes.
    pub bytes: u64,
    /// None from a receiver older than 0.6.3.
    pub report: Option<AckReport>,
}

/// An Ack's payload: `[u32 chunks][f64 bytes]`, then the report:
/// `[f64 arrived][u8 n]`, n × `[u8 channel][u32 parts]`.
pub fn encode_ack(ack: &Ack) -> Vec<u8> {
    let mut out = Vec::with_capacity(21);
    out.extend_from_slice(&ack.chunks.to_be_bytes());
    out.extend_from_slice(&(ack.bytes as f64).to_be_bytes());
    if let Some(report) = &ack.report {
        let channels = &report.channels[..report.channels.len().min(255)];
        out.extend_from_slice(&(report.arrived as f64).to_be_bytes());
        out.push(channels.len() as u8);
        for (channel, parts) in channels {
            out.push(*channel);
            out.extend_from_slice(&parts.to_be_bytes());
        }
    }
    out
}

/// An Ack's payload. A report that doesn't fit is left out, as a sender older than it would.
pub fn decode_ack(payload: &[u8]) -> Result<Ack, Error> {
    if payload.len() < 12 {
        return Err(Error::BadFrame("ack shorter than 12 bytes"));
    }
    let f64_at = |at: usize| f64::from_be_bytes(payload[at..at + 8].try_into().unwrap());
    let mut ack = Ack {
        chunks: u32::from_be_bytes(payload[0..4].try_into().unwrap()),
        bytes: whole(f64_at(4)),
        report: None,
    };
    if payload.len() >= 21 {
        let n = payload[20] as usize;
        if payload.len() >= 21 + n * 5 {
            let channels = (0..n)
                .map(|i| {
                    let at = 21 + i * 5;
                    (
                        payload[at],
                        u32::from_be_bytes(payload[at + 1..at + 5].try_into().unwrap()),
                    )
                })
                .collect();
            ack.report = Some(AckReport {
                arrived: whole(f64_at(12)),
                channels,
            });
        }
    }
    Ok(ack)
}

/// A byte count sent as a float: a whole, non-negative number (anything else counts as 0).
fn whole(value: f64) -> u64 {
    if value.is_finite() && value >= 0.0 {
        value as u64
    } else {
        0
    }
}
