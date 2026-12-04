//! Pairing two devices so that the server doesn't know what pairs them
//! (docs/PROTOCOL.md, "Pairing"), as the web app does it
//! (web/src/lib/nearby/pairing.ts).
//!
//! The server only brings the two together, by the code one shows and the
//! other types; through it they agree on a secret with ECDH (P-256), and both
//! screens show a six-digit code made from what each sent. The device that
//! showed the pairing code commits to its key and nonce before seeing the
//! other's, so nobody in the middle can choose what both screens show. People
//! compare the codes and confirm on both. The secret stays on the two devices;
//! the server sees only an id made from it, and a transfer from a paired
//! device proves it knows the secret ([`proof`]) before it's taken without asking.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use hmac::{KeyInit, Mac};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub const NONCE_BYTES: usize = 32;
/// A P-256 public key as SEC1 writes it uncompressed: 0x04, then x and y.
pub const KEY_BYTES: usize = 65;
/// Long enough to compare two codes and tap on both devices (the server
/// passes the two's messages on for as long).
pub const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

/// A pairing as a device keeps it: the id the server knows it by (in
/// `pairKeys`), and the secret only the two devices know. A pairing made
/// before pairing was end to end has none: the server made up its id, so
/// what comes from that device asks first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairKey {
    pub key: String,
    pub secret: Option<[u8; 32]>,
}

impl PairKey {
    /// One as an app keeps it: the id, and the secret in base64url, if any.
    /// A secret that isn't 32 bytes of base64url counts as none.
    pub fn kept(key: &str, secret: Option<&str>) -> PairKey {
        PairKey {
            key: key.to_string(),
            secret: secret.and_then(secret_of),
        }
    }
}

/// A pairing's secret as it's kept: base64url, without padding.
pub fn secret_text(secret: &[u8; 32]) -> String {
    URL_SAFE_NO_PAD.encode(secret)
}

/// A secret kept as [`secret_text`] writes it, or None if it isn't one.
pub fn secret_of(text: &str) -> Option<[u8; 32]> {
    URL_SAFE_NO_PAD.decode(text).ok()?.try_into().ok()
}

/// The secret of the pairing with this id (32 bytes, as in a Proof frame),
/// among these, if this device paired with it end to end.
pub fn secret_for(pairs: &[PairKey], id: &[u8]) -> Option<[u8; 32]> {
    let hex: String = id.iter().map(|b| format!("{b:02x}")).collect();
    pairs.iter().find(|p| p.key == hex).and_then(|p| p.secret)
}

/// A pairing's id as a Proof frame carries it: 32 bytes, or None for an id
/// that isn't 64 hex digits.
pub fn id_bytes(key: &str) -> Option<[u8; 32]> {
    if key.len() != 64 || !key.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&key[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// This side's key for one pairing.
pub struct PairKeys {
    secret: SecretKey,
    /// Uncompressed, [`KEY_BYTES`] long.
    pub public: Vec<u8>,
}

impl PairKeys {
    pub fn new() -> PairKeys {
        loop {
            // A random scalar is out of range about once in 2^32 tries.
            if let Ok(keys) = PairKeys::from_private(&crate::random::<32>()) {
                return keys;
            }
        }
    }

    /// From a private key (32 bytes, big-endian): for the worked examples.
    pub fn from_private(private: &[u8]) -> Result<PairKeys, String> {
        let secret = SecretKey::from_slice(private).map_err(|_| "not a P-256 private key".to_string())?;
        let public = secret.public_key().to_encoded_point(false).as_bytes().to_vec();
        Ok(PairKeys { secret, public })
    }

    /// The secret the two devices end with: HKDF-SHA256 of the ECDH secret,
    /// salted with what they exchanged (owner's key, joiner's key, owner's
    /// nonce, joiner's).
    pub fn secret(
        &self,
        their_key: &[u8],
        owner_key: &[u8],
        joiner_key: &[u8],
        owner_nonce: &[u8],
        joiner_nonce: &[u8],
    ) -> Result<[u8; 32], String> {
        let theirs = PublicKey::from_sec1_bytes(their_key).map_err(|_| "not a P-256 public key".to_string())?;
        let shared = p256::ecdh::diffie_hellman(self.secret.to_nonzero_scalar(), theirs.as_affine());
        let salt = Sha256::new()
            .chain_update(owner_key)
            .chain_update(joiner_key)
            .chain_update(owner_nonce)
            .chain_update(joiner_nonce)
            .finalize();
        Ok(hkdf(shared.raw_secret_bytes(), &salt, b"yourfile.here/pair/v1 secret"))
    }
}

impl Default for PairKeys {
    fn default() -> PairKeys {
        PairKeys::new()
    }
}

/// What the device that showed the pairing code commits to first: SHA-256(its key ‖ its nonce).
pub fn commit(public: &[u8], nonce: &[u8]) -> [u8; 32] {
    Sha256::new().chain_update(public).chain_update(nonce).finalize().into()
}

/// The code both screens show, "123 456": from both keys and both nonces,
/// those of the device that showed the pairing code first.
pub fn code(owner_key: &[u8], joiner_key: &[u8], owner_nonce: &[u8], joiner_nonce: &[u8]) -> String {
    let digest = Sha256::new()
        .chain_update(b"yourfile.here/pair-code/v1|")
        .chain_update(owner_key)
        .chain_update(joiner_key)
        .chain_update(owner_nonce)
        .chain_update(joiner_nonce)
        .finalize();
    let n = u32::from_be_bytes(digest[..4].try_into().unwrap()) % 1_000_000;
    let digits = format!("{n:06}");
    format!("{} {}", &digits[..3], &digits[3..])
}

/// The id the server knows a pairing by (in `pairKeys`): made from the
/// secret, which it can't be turned back into. 64 lower-case hex digits.
pub fn id(secret: &[u8; 32]) -> String {
    hkdf(secret, &[], b"yourfile.here/pair/v1 id")
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What a sender proves it's the paired device with, in a transfer (the Proof
/// frame): an HMAC with the pairing's secret of the same things the short
/// code is made from, so it holds for this connection alone.
pub fn proof(secret: &[u8; 32], fp_offerer: &str, fp_answerer: &str, n_offerer: &[u8], n_answerer: &[u8]) -> [u8; 32] {
    let mut mac = hmac::Hmac::<Sha256>::new_from_slice(secret).expect("HMAC takes any key");
    mac.update(format!("yourfile.here/paired/v1|{fp_offerer}|{fp_answerer}|").as_bytes());
    mac.update(n_offerer);
    mac.update(n_answerer);
    mac.finalize().into_bytes().into()
}

/// Whether a proof is right, in constant time.
pub fn proof_matches(want: &[u8; 32], got: &[u8]) -> bool {
    got.len() == want.len() && want.iter().zip(got).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

/// Which side of a pairing this device is: the one that showed the code
/// (the owner), or the one that typed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Owner,
    Joiner,
}

/// Why a pairing is over without the two being paired.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    /// The other device cancelled.
    Cancelled,
    /// Something didn't add up, it took too long, or one of the two left.
    Failed,
}

/// What a pairing wants done, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// Send this to the other device (a `pair-signal`'s `data`).
    Send(Value),
    /// Both screens show this code now, to compare.
    Code(String),
    /// Both confirmed: keep this.
    Paired { key: String, secret: [u8; 32] },
    /// Over, without pairing.
    Ended(Ended),
}

/// One side of pairing with the device the server matched this one with
/// (docs/PROTOCOL.md, "Pairing"), as the web app's `PairingSession`. It
/// only says what to do ([`Step`]); whoever runs it passes messages on.
pub struct Pairing {
    role: Role,
    keys: PairKeys,
    nonce: [u8; NONCE_BYTES],
    their_commit: Option<[u8; 32]>,
    sent_key: bool,
    secret: Option<[u8; 32]>,
    code: Option<String>,
    confirmed_here: bool,
    confirmed_there: bool,
    over: bool,
}

impl Pairing {
    /// A new one, and its first steps: the owner commits to its key and nonce.
    pub fn new(role: Role) -> (Pairing, Vec<Step>) {
        Pairing::with(role, PairKeys::new(), crate::random::<NONCE_BYTES>())
    }

    fn with(role: Role, keys: PairKeys, nonce: [u8; NONCE_BYTES]) -> (Pairing, Vec<Step>) {
        let steps = match role {
            Role::Owner => vec![Step::Send(
                json!({ "pair": "commit", "commit": URL_SAFE_NO_PAD.encode(commit(&keys.public, &nonce)) }),
            )],
            Role::Joiner => Vec::new(),
        };
        let pairing = Pairing {
            role,
            keys,
            nonce,
            their_commit: None,
            sent_key: false,
            secret: None,
            code: None,
            confirmed_here: false,
            confirmed_there: false,
            over: false,
        };
        (pairing, steps)
    }

    /// The code to compare, once there is one.
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }

    /// A message from the other device. One that isn't an object is ignored;
    /// anything else out of turn ends it.
    pub fn handle(&mut self, message: &Value) -> Vec<Step> {
        let Some(m) = message.as_object().filter(|_| !self.over) else {
            return Vec::new();
        };
        match m.get("pair").and_then(Value::as_str) {
            Some("cancel") => self.end(Ended::Cancelled, false),
            Some("confirm") if self.code.is_some() => {
                self.confirmed_there = true;
                self.finish()
            }
            Some("commit") if self.role == Role::Joiner && self.their_commit.is_none() => {
                match bytes(m, "commit").and_then(|c| <[u8; 32]>::try_from(c).ok()) {
                    Some(commit) => {
                        self.their_commit = Some(commit);
                        vec![self.key_message()]
                    }
                    None => self.end(Ended::Failed, true),
                }
            }
            Some("key") if self.code.is_none() => self.their_key(m),
            _ => self.end(Ended::Failed, true),
        }
    }

    fn their_key(&mut self, m: &Map<String, Value>) -> Vec<Step> {
        let (Some(key), Some(nonce)) = (bytes(m, "key"), bytes(m, "nonce")) else {
            return self.end(Ended::Failed, true);
        };
        if key.len() != KEY_BYTES || key[0] != 4 || nonce.len() != NONCE_BYTES {
            return self.end(Ended::Failed, true);
        }
        let mut steps = Vec::new();
        match self.role {
            // The joiner's key, in answer to this side's commitment: now this side's own.
            Role::Owner => steps.push(self.key_message()),
            // The owner's, which has to be what it committed to.
            Role::Joiner => {
                if !self.sent_key || self.their_commit != Some(commit(&key, &nonce)) {
                    return self.end(Ended::Failed, true);
                }
            }
        }
        let ours = self.keys.public.clone();
        let (owner_key, joiner_key, owner_nonce, joiner_nonce) = match self.role {
            Role::Owner => (&ours[..], &key[..], &self.nonce[..], &nonce[..]),
            Role::Joiner => (&key[..], &ours[..], &nonce[..], &self.nonce[..]),
        };
        let Ok(secret) = self.keys.secret(&key, owner_key, joiner_key, owner_nonce, joiner_nonce) else {
            return self.end(Ended::Failed, true);
        };
        let shown = code(owner_key, joiner_key, owner_nonce, joiner_nonce);
        self.secret = Some(secret);
        self.code = Some(shown.clone());
        steps.push(Step::Code(shown));
        steps
    }

    /// The person here compared the codes, and they match.
    pub fn confirm(&mut self) -> Vec<Step> {
        if self.code.is_none() || self.over || self.confirmed_here {
            return Vec::new();
        }
        self.confirmed_here = true;
        let mut steps = vec![Step::Send(json!({ "pair": "confirm" }))];
        steps.extend(self.finish());
        steps
    }

    /// Stops here, and tells the other device.
    pub fn cancel(&mut self) -> Vec<Step> {
        if self.over {
            return Vec::new();
        }
        self.over = true;
        vec![Step::Send(json!({ "pair": "cancel" }))]
    }

    /// Over without pairing: also when the other device left, or this one
    /// lost the server. `tell`: say so to the other device.
    pub fn end(&mut self, why: Ended, tell: bool) -> Vec<Step> {
        if self.over {
            return Vec::new();
        }
        let mut steps = Vec::new();
        if tell {
            steps.push(Step::Send(json!({ "pair": "cancel" })));
        }
        self.over = true;
        steps.push(Step::Ended(why));
        steps
    }

    fn key_message(&mut self) -> Step {
        self.sent_key = true;
        Step::Send(json!({
            "pair": "key",
            "key": URL_SAFE_NO_PAD.encode(&self.keys.public),
            "nonce": URL_SAFE_NO_PAD.encode(self.nonce),
        }))
    }

    fn finish(&mut self) -> Vec<Step> {
        match self.secret {
            Some(secret) if self.confirmed_here && self.confirmed_there && !self.over => {
                self.over = true;
                vec![Step::Paired {
                    key: id(&secret),
                    secret,
                }]
            }
            _ => Vec::new(),
        }
    }
}

/// A field of base64url bytes in a message, or None.
fn bytes(m: &Map<String, Value>, field: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(m.get(field)?.as_str()?).ok()
}

fn hkdf(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(Some(salt), ikm)
        .expand(info, &mut out)
        .expect("32 bytes is a valid length");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_sides_end_with_the_same_secret() {
        let (owner, joiner) = (PairKeys::new(), PairKeys::new());
        let (n_owner, n_joiner) = (crate::random::<NONCE_BYTES>(), crate::random::<NONCE_BYTES>());
        let here = owner
            .secret(&joiner.public, &owner.public, &joiner.public, &n_owner, &n_joiner)
            .unwrap();
        let there = joiner
            .secret(&owner.public, &owner.public, &joiner.public, &n_owner, &n_joiner)
            .unwrap();
        assert_eq!(here, there);
        assert_eq!(id(&here).len(), 64);
        assert!(
            owner
                .secret(&[4; KEY_BYTES], &owner.public, &joiner.public, &n_owner, &n_joiner)
                .is_err()
        );
        let p = proof(&here, "a", "b", &n_owner, &n_joiner);
        assert!(proof_matches(&p, &p) && !proof_matches(&p, &p[..31]) && !proof_matches(&p, &[0; 32]));
    }

    /// Passes each side's messages to the other until neither has more; what
    /// else they did, in order, by side.
    fn talk(a: &mut Pairing, b: &mut Pairing, first: Vec<Step>) -> (Vec<Step>, Vec<Step>) {
        use std::collections::VecDeque;
        // Messages on their way, and whether each is for b.
        fn sort(steps: Vec<Step>, for_b: bool, done: &mut Vec<Step>, queue: &mut VecDeque<(bool, Value)>) {
            for step in steps {
                match step {
                    Step::Send(m) => queue.push_back((for_b, m)),
                    other => done.push(other),
                }
            }
        }
        let (mut done_a, mut done_b) = (Vec::new(), Vec::new());
        let mut queue = VecDeque::new();
        sort(first, true, &mut done_a, &mut queue);
        while let Some((for_b, message)) = queue.pop_front() {
            if for_b {
                sort(b.handle(&message), false, &mut done_b, &mut queue);
            } else {
                sort(a.handle(&message), true, &mut done_a, &mut queue);
            }
        }
        (done_a, done_b)
    }

    #[test]
    fn two_devices_pair_once_both_confirm() {
        let (mut owner, first) = Pairing::new(Role::Owner);
        let (mut joiner, none) = Pairing::new(Role::Joiner);
        assert!(none.is_empty());
        let (a, b) = talk(&mut owner, &mut joiner, first);
        let (Step::Code(here), Step::Code(there)) = (&a[0], &b[0]) else {
            panic!("no code: {a:?} {b:?}");
        };
        assert_eq!(here, there);
        assert_eq!(here.len(), 7);

        // One side alone pairs nothing; the other's confirmation finishes it.
        let steps = owner.confirm();
        assert_eq!(steps, [Step::Send(json!({ "pair": "confirm" }))]);
        assert!(joiner.handle(&json!({ "pair": "confirm" })).is_empty());
        let mut steps = joiner.confirm();
        let Some(Step::Paired { key, secret }) = steps.pop() else {
            panic!("not paired: {steps:?}");
        };
        assert_eq!(steps, [Step::Send(json!({ "pair": "confirm" }))]);
        assert_eq!(key, id(&secret));
        let Some(Step::Paired {
            key: same,
            secret: also,
        }) = owner.handle(&json!({ "pair": "confirm" })).pop()
        else {
            panic!("the owner isn't paired");
        };
        assert_eq!((same, also), (key, secret));
        // Over: nothing more happens.
        assert!(owner.confirm().is_empty() && owner.cancel().is_empty());
    }

    #[test]
    fn as_the_worked_examples_say() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../../protocol/vectors/pairing.json")).expect("pairing.json");
        let hex = |field: &str| hex_bytes(vectors[field].as_str().unwrap());
        let owner_keys = PairKeys::from_private(&hex("ownerPrivate")).unwrap();
        let joiner_keys = PairKeys::from_private(&hex("joinerPrivate")).unwrap();
        let (mut owner, first) = Pairing::with(Role::Owner, owner_keys, hex("ownerNonce").try_into().unwrap());
        let (mut joiner, _) = Pairing::with(Role::Joiner, joiner_keys, hex("joinerNonce").try_into().unwrap());
        let (a, b) = talk(&mut owner, &mut joiner, first);
        let code = Step::Code(vectors["code"].as_str().unwrap().to_string());
        assert_eq!((&a[..], &b[..]), (&[code.clone()][..], &[code][..]));
        owner.confirm();
        joiner.handle(&json!({ "pair": "confirm" }));
        let Some(Step::Paired { key, secret }) = joiner.confirm().pop() else {
            panic!("not paired");
        };
        assert_eq!(key, vectors["id"].as_str().unwrap());
        assert_eq!(secret.to_vec(), hex("secret"));
    }

    fn hex_bytes(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn one_in_the_middle_cant_make_the_codes_match() {
        // The server pairs with each itself: as the joiner with the owner, as
        // the owner with the joiner.
        let (mut owner, first) = Pairing::new(Role::Owner);
        let (mut posing_joiner, _) = Pairing::new(Role::Joiner);
        let (mut posing_owner, second) = Pairing::new(Role::Owner);
        let (mut joiner, _) = Pairing::new(Role::Joiner);
        let (a, _) = talk(&mut owner, &mut posing_joiner, first);
        let (_, b) = talk(&mut posing_owner, &mut joiner, second);
        assert_ne!(a, b);
    }

    #[test]
    fn an_owner_whose_key_isnt_what_it_committed_to_is_turned_away() {
        let (mut owner, first) = Pairing::new(Role::Owner);
        let (mut joiner, _) = Pairing::new(Role::Joiner);
        let [Step::Send(commit)] = &first[..] else { panic!() };
        let [Step::Send(key)] = &joiner.handle(commit)[..] else {
            panic!()
        };
        let steps = owner.handle(key);
        let Step::Send(mut theirs) = steps[0].clone() else {
            panic!()
        };
        theirs["nonce"] = json!(URL_SAFE_NO_PAD.encode([7u8; NONCE_BYTES]));
        assert_eq!(
            joiner.handle(&theirs),
            [Step::Send(json!({ "pair": "cancel" })), Step::Ended(Ended::Failed)]
        );
        // The owner hears the cancel.
        assert_eq!(
            owner.handle(&json!({ "pair": "cancel" })),
            [Step::Ended(Ended::Cancelled)]
        );
    }

    #[test]
    fn out_of_turn_or_malformed_is_the_end_of_it() {
        let cancel_and_fail = [Step::Send(json!({ "pair": "cancel" })), Step::Ended(Ended::Failed)];
        // A key before any commitment.
        let (mut joiner, _) = Pairing::new(Role::Joiner);
        assert_eq!(
            joiner.handle(&json!({ "pair": "key", "key": "AAAA", "nonce": "AAAA" })),
            cancel_and_fail
        );
        // A confirmation before there's a code.
        let (mut owner, _) = Pairing::new(Role::Owner);
        assert_eq!(owner.handle(&json!({ "pair": "confirm" })), cancel_and_fail);
        // A key of the wrong size.
        let (mut joiner, _) = Pairing::new(Role::Joiner);
        joiner.handle(&json!({ "pair": "commit", "commit": URL_SAFE_NO_PAD.encode([0u8; 32]) }));
        let short = json!({ "pair": "key", "key": URL_SAFE_NO_PAD.encode([4u8; 33]), "nonce": URL_SAFE_NO_PAD.encode([0u8; 32]) });
        assert_eq!(joiner.handle(&short), cancel_and_fail);
        // Nothing at all, or not an object: ignored.
        let (mut owner, _) = Pairing::new(Role::Owner);
        for junk in [Value::Null, json!("commit"), json!(42)] {
            assert!(owner.handle(&junk).is_empty());
        }
        assert_eq!(owner.cancel(), [Step::Send(json!({ "pair": "cancel" }))]);
    }

    #[test]
    fn kept_pairings_and_their_secrets() {
        let secret = [9u8; 32];
        let kept = PairKey::kept(&"ab".repeat(32), Some(&secret_text(&secret)));
        assert_eq!(kept.secret, Some(secret));
        assert_eq!(PairKey::kept("k", Some("not base64!")).secret, None);
        assert_eq!(
            PairKey::kept("k", Some(&URL_SAFE_NO_PAD.encode([1u8; 31]))).secret,
            None
        );
        assert_eq!(PairKey::kept("k", None).secret, None);
        let pairs = [kept.clone(), PairKey::kept(&"cd".repeat(32), None)];
        assert_eq!(secret_for(&pairs, &[0xab; 32]), Some(secret));
        // One without a secret, and one this device doesn't have.
        assert_eq!(secret_for(&pairs, &[0xcd; 32]), None);
        assert_eq!(secret_for(&pairs, &[0xef; 32]), None);
        assert_eq!(id_bytes(&"ab".repeat(32)), Some([0xab; 32]));
        assert_eq!(id_bytes("ab"), None);
        assert_eq!(id_bytes(&"zz".repeat(32)), None);
    }
}
