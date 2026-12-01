//! Link mode's encryption (docs/PROTOCOL.md, "Link mode: encryption").

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;

use crate::Error;

pub const LINK_KEY_BYTES: usize = 16;
pub const SALT_BYTES: usize = 16;
pub const SENDER_TO_RECEIVER: u32 = 1;
pub const RECEIVER_TO_SENDER: u32 = 2;
const INFO: &[u8] = b"yourfile.here/v1 session";

/// Lane `n`'s directions, so the same session key never meets the same nonce twice.
pub fn lane_sender_to_receiver(lane: u32) -> u32 {
    0x100 + lane
}

pub fn lane_receiver_to_sender(lane: u32) -> u32 {
    0x200 + lane
}

/// A connection's session key, from the link key and the sender's Hello salt.
pub fn session_key(link_key: &[u8; LINK_KEY_BYTES], salt: &[u8]) -> [u8; 16] {
    let mut key = [0u8; 16];
    Hkdf::<Sha256>::new(Some(salt), link_key)
        .expand(INFO, &mut key)
        .expect("16 bytes is a valid HKDF-SHA256 length");
    key
}

/// Seals and opens frames in order. Nonce = 4-byte direction + 8-byte
/// counter, so the receiver also rejects anything dropped, repeated or reordered.
pub struct SecureChannel {
    cipher: Aes128Gcm,
    send_direction: u32,
    receive_direction: u32,
    sent: u64,
    received: u64,
}

impl SecureChannel {
    pub fn new(key: &[u8; 16], send_direction: u32, receive_direction: u32) -> Self {
        SecureChannel {
            cipher: Aes128Gcm::new(key.into()),
            send_direction,
            receive_direction,
            sent: 0,
            received: 0,
        }
    }

    pub fn seal(&mut self, plain: &[u8]) -> Vec<u8> {
        let nonce = nonce(self.send_direction, self.sent);
        self.sent += 1;
        self.cipher
            .encrypt(&Nonce::from(nonce), plain)
            .expect("AES-GCM seals any length we send")
    }

    /// Opens the next frame from the other side. A frame that doesn't open
    /// still uses up its place, as in the web app: the connection has failed.
    pub fn open(&mut self, sealed: &[u8]) -> Result<Vec<u8>, Error> {
        let nonce = nonce(self.receive_direction, self.received);
        self.received += 1;
        self.cipher
            .decrypt(&Nonce::from(nonce), sealed)
            .map_err(|_| Error::Sealed)
    }
}

fn nonce(direction: u32, counter: u64) -> [u8; 12] {
    let mut out = [0u8; 12];
    out[..4].copy_from_slice(&direction.to_be_bytes());
    out[4..].copy_from_slice(&counter.to_be_bytes());
    out
}
