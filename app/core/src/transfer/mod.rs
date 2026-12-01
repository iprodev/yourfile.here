//! One transfer, both ends, as the web app's `lib/transfer/` does it, without
//! any I/O of its own: each side is given the frames that arrive and says
//! which to send, and what to tell the person. Files come from a [`Source`]
//! and go to a [`Sink`].

pub mod incoming;
pub mod outgoing;

use std::io;

use crate::offer::FileEntry;

/// Where received files go. Calls come strictly in order: for each file
/// `start_file`, `write` as often as it takes, `end_file`; then `finish`.
/// Or `abort`, at any point.
pub trait Sink: Send {
    fn start_file(&mut self, index: usize, entry: &FileEntry) -> io::Result<()>;
    fn write(&mut self, data: &[u8]) -> io::Result<()>;
    fn end_file(&mut self) -> io::Result<()>;
    fn finish(&mut self) -> io::Result<()>;
    /// The transfer stopped: what's half written goes.
    fn abort(&mut self);
}

/// Where sent files come from. Shared by everyone a link serves.
pub trait Source: Send + Sync {
    /// Fills `buf` with file `index`'s bytes from `offset` on.
    fn read_at(&self, index: usize, offset: u64, buf: &mut [u8]) -> io::Result<()>;
}
