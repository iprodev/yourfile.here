//! How frames are protected on the wire: sealed with the session key in link
//! mode, as they are in nearby mode, where the connection's DTLS already
//! encrypts end to end and the people compare a short code instead.

use crate::Error;
use crate::crypto::SecureChannel;

pub trait Codec: Send {
    fn seal(&mut self, plain: &[u8]) -> Vec<u8>;
    fn open(&mut self, raw: &[u8]) -> Result<Vec<u8>, Error>;
}

impl Codec for SecureChannel {
    fn seal(&mut self, plain: &[u8]) -> Vec<u8> {
        SecureChannel::seal(self, plain)
    }

    fn open(&mut self, raw: &[u8]) -> Result<Vec<u8>, Error> {
        SecureChannel::open(self, raw)
    }
}

/// Frames as they are.
pub struct Plain;

impl Codec for Plain {
    fn seal(&mut self, plain: &[u8]) -> Vec<u8> {
        plain.to_vec()
    }

    fn open(&mut self, raw: &[u8]) -> Result<Vec<u8>, Error> {
        Ok(raw.to_vec())
    }
}
