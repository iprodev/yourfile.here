//! The yourfile.here app's core: the protocol the web app speaks, as
//! `docs/PROTOCOL.md` describes it, checked against the worked examples the
//! web app's own code makes (`protocol/vectors/`).
//!
//! So far the parts that are bytes and arithmetic: data channel frames and
//! acknowledgements, offers and the paths a receiver uses, link keys and the
//! sealing of link-mode frames, and nearby mode's short code. Connections and
//! the transfer itself come next.

pub mod crypto;
pub mod frame;
pub mod link;
pub mod offer;
pub mod sas;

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
