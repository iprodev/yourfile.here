//! What a client says of itself (docs/PROTOCOL.md, "Versions"): the version
//! of the protocol it speaks and, by name, what it can do beyond that
//! version's plain form. Said in nearby's hello and beside every session
//! description, so each side knows before a transfer starts.

use serde_json::{Value, json};

/// The version of docs/PROTOCOL.md this core speaks.
pub const VERSION: u32 = 1;

/// What this core can do beyond the plain form. `quic`: it sends to other
/// apps over QUIC and finds them on its network by itself (docs/PROTOCOL.md,
/// "Between two apps"), unless that's turned off (nearby::set_direct) or
/// everything goes through this device's own relay (nearby::quic). `retry`:
/// it answers a `retry` offer whichever side makes it, also the one that
/// answered first (net/peer.rs, `settled`). `pair2`: it pairs end to end,
/// and takes a paired sender's Proof (pairing.rs).
pub const CAPABILITIES: &[&str] = &["quic", "retry", PAIR2];

/// The capability named `pair2` (see CAPABILITIES).
pub const PAIR2: &str = "pair2";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Speaks {
    pub v: u32,
    pub caps: Vec<String>,
}

impl Default for Speaks {
    /// A client that says nothing: version 1, plainly.
    fn default() -> Self {
        Speaks { v: 1, caps: Vec::new() }
    }
}

impl Speaks {
    pub fn ours() -> Speaks {
        let direct = crate::nearby::quic();
        Speaks {
            v: VERSION,
            caps: CAPABILITIES
                .iter()
                .filter(|c| direct || **c != crate::nearby::QUIC)
                .map(|c| c.to_string())
                .collect(),
        }
    }

    pub fn can(&self, capability: &str) -> bool {
        self.caps.iter().any(|c| c == capability)
    }

    /// Writes it into a hello or a signal: `"v"`, and `"caps"` when there are any.
    pub fn add_to(&self, message: &mut Value) {
        if let Some(fields) = message.as_object_mut() {
            fields.insert("v".into(), json!(self.v));
            if !self.caps.is_empty() {
                fields.insert("caps".into(), json!(self.caps));
            }
        }
    }

    /// What a hello, a listed device or a signal says: a version that isn't a
    /// whole number from 1 counts as 1, and names that aren't text are left out.
    pub fn of(message: &Value) -> Speaks {
        let v = message["v"]
            .as_u64()
            .filter(|v| (1..=u32::MAX as u64).contains(v))
            .unwrap_or(1) as u32;
        let caps = message["caps"]
            .as_array()
            .map(|caps| caps.iter().filter_map(|c| c.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        Speaks { v, caps }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn said_and_heard() {
        let mut signal = json!({ "sdp": { "type": "offer", "sdp": "" } });
        Speaks::ours().add_to(&mut signal);
        assert_eq!(signal["v"], VERSION);
        assert_eq!(Speaks::of(&signal), Speaks::ours());
        // A client from before any of this, and one that says something odd.
        assert_eq!(Speaks::of(&json!({})), Speaks::default());
        assert_eq!(Speaks::of(&json!({ "v": "2", "caps": "quic" })), Speaks::default());
        // A newer one: kept as said, names this core doesn't know too.
        let newer = Speaks::of(&json!({ "v": 2, "caps": ["quic", 7, "something-new"] }));
        assert_eq!(newer.v, 2);
        assert!(newer.can("quic") && newer.can("something-new") && !newer.can("lanes"));
    }
}
