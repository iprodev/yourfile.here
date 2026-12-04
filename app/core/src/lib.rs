//! The yourfile.here app's core: the protocol the web app speaks, as
//! `docs/PROTOCOL.md` describes it, checked against the worked examples the
//! web app's own code makes (`protocol/vectors/`).
//!
//! - The parts that are bytes and arithmetic: data channel frames and
//!   acknowledgements ([`frame`]), offers and the paths a receiver uses
//!   ([`offer`]), link keys ([`link`]), link mode's sealed frames
//!   ([`crypto`], [`codec`]) and nearby mode's short code ([`sas`]).
//! - The transfer, without any I/O of its own ([`transfer`]): what the
//!   receiving side and the sending side do with each frame.
//! - Files on disk to send, and a folder to receive into ([`files`]).
//! - The connection: the server's signaling, its ICE servers and a WebRTC
//!   connection that brings in the relay only when it must ([`net`]).
//! - Link mode, both ends ([`share`], [`receive`]).

pub mod codec;
pub mod crypto;
pub mod direct;
pub mod files;
pub mod frame;
pub mod link;
pub mod nearby;
pub mod net;
pub mod offer;
pub mod offline;
pub mod pairing;
pub mod qr;
pub mod receive;
pub mod sas;
pub mod share;
pub mod speaks;
pub mod text;
pub mod transfer;

use std::fmt;

/// What went wrong with something that came off the wire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// A frame too short, or otherwise not one.
    BadFrame(&'static str),
    /// An offer a receiver won't take.
    BadOffer(&'static str),
    /// A link key that isn't 16 bytes of base64url, or a link that isn't one.
    BadLink(&'static str),
    /// A sealed frame that doesn't open: wrong key, or lost, repeated or reordered.
    Sealed,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::BadFrame(why) => write!(f, "bad frame: {why}"),
            Error::BadOffer(why) => write!(f, "bad offer: {why}"),
            Error::BadLink(why) => write!(f, "bad link: {why}"),
            Error::Sealed => write!(f, "a sealed frame didn't open"),
        }
    }
}

impl std::error::Error for Error {}

/// JavaScript's `text.slice(0, n)`: the first `n` UTF-16 code units, without
/// splitting a character that takes two.
pub(crate) fn utf16_prefix(text: &str, n: usize) -> &str {
    let mut units = 0;
    for (at, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > n {
            return &text[..at];
        }
    }
    text
}

/// Random bytes from the system.
pub(crate) fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the system has randomness");
    bytes
}

/// Milliseconds since 1970, as JavaScript's `Date.now()`.
pub(crate) fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}
