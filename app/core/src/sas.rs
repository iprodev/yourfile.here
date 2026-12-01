//! Nearby mode's short code (docs/PROTOCOL.md, "Nearby mode: the short code").

use sha2::{Digest, Sha256};

pub const NONCE_BYTES: usize = 32;

/// What a side sends in its Commit: SHA-256 of its nonce.
pub fn commit(nonce: &[u8; NONCE_BYTES]) -> [u8; 32] {
    Sha256::digest(nonce).into()
}

/// Whether a revealed nonce is the one committed to.
pub fn matches(nonce: &[u8; NONCE_BYTES], commitment: &[u8; 32]) -> bool {
    // Not secret: both were sent in the clear, so no need for constant time.
    commit(nonce) == *commitment
}

/// The code both screens show, "123 456": from both connections' certificate
/// fingerprints (as SDP writes them: "sha-256 AB:CD:…") and both nonces,
/// the offerer's (the sender's) first.
pub fn short_code(fp_offerer: &str, fp_answerer: &str, n_offerer: &[u8], n_answerer: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(format!("yourfile.here/sas/v1|{fp_offerer}|{fp_answerer}|").as_bytes());
    hash.update(n_offerer);
    hash.update(n_answerer);
    let digest = hash.finalize();
    let n = u32::from_be_bytes(digest[..4].try_into().unwrap()) % 1_000_000;
    let digits = format!("{n:06}");
    format!("{} {}", &digits[..3], &digits[3..])
}
