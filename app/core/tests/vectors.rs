//! The core against the worked examples the web app's own code makes
//! (protocol/vectors/, from web/test/vectors.test.ts): same bytes, both ways.

use std::path::PathBuf;

use serde_json::Value;
use yourfile_core::crypto::{SecureChannel, session_key};
use yourfile_core::frame::{Ack, AckReport, decode_ack, decode_part, encode_ack, frame, part_frame};
use yourfile_core::link::{decode_link_key, encode_link_key, parse_link};
use yourfile_core::offer::{clean_file_path, decode_offer};
use yourfile_core::sas::{commit, matches, short_code};

fn vectors(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/vectors")
        .join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap()
}

fn bytes(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn u64_of(v: &Value) -> u64 {
    v.as_u64().unwrap_or_else(|| v.as_f64().unwrap() as u64)
}

#[test]
fn frames() {
    let v = vectors("frames");
    for f in v["frames"].as_array().unwrap() {
        let made = frame(f["type"].as_u64().unwrap() as u8, &bytes(&f["payload"]));
        assert_eq!(made, bytes(&f["frame"]), "{}", f["name"]);
    }
    for p in v["parts"].as_array().unwrap() {
        let seq = p["seq"].as_u64().unwrap() as u32;
        let made = part_frame(seq, &bytes(&p["data"]));
        assert_eq!(made, bytes(&p["frame"]));
        assert_eq!(decode_part(&made[1..]).unwrap(), (seq, &bytes(&p["data"])[..]));
    }
    assert!(decode_part(&[0, 0, 1]).is_err());
}

#[test]
fn acks() {
    let v = vectors("frames");
    for a in v["acks"].as_array().unwrap() {
        let ack = Ack {
            chunks: a["chunks"].as_u64().unwrap() as u32,
            bytes: u64_of(&a["bytes"]),
            report: a.get("report").map(|r| AckReport {
                arrived: u64_of(&r["arrived"]),
                channels: r["channels"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|c| (c[0].as_u64().unwrap() as u8, c[1].as_u64().unwrap() as u32))
                    .collect(),
            }),
        };
        let payload = bytes(&a["payload"]);
        assert_eq!(encode_ack(&ack), payload);
        assert_eq!(decode_ack(&payload).unwrap(), ack);
        // An older sender reads the first 12 bytes alone.
        let older = decode_ack(&payload[..12]).unwrap();
        assert_eq!((older.chunks, older.bytes, older.report), (ack.chunks, ack.bytes, None));
    }
    assert!(decode_ack(&[0; 11]).is_err());
}

#[test]
fn offers() {
    let v = vectors("offers");
    for case in v["valid"].as_array().unwrap() {
        let json = case["json"].as_str().unwrap();
        let offer = decode_offer(json.as_bytes(), 0.0).unwrap_or_else(|e| panic!("{json}: {e}"));
        let want = &case["offer"];
        let files = want["files"].as_array().unwrap();
        assert_eq!(offer.files.len(), files.len(), "{json}");
        for (got, want) in offer.files.iter().zip(files) {
            assert_eq!(got.name, want["name"].as_str().unwrap(), "{json}");
            assert_eq!(got.size, u64_of(&want["size"]), "{json}");
            assert_eq!(got.mime, want["type"].as_str().unwrap(), "{json}");
            assert_eq!(got.last_modified, want["lastModified"].as_f64().unwrap(), "{json}");
        }
        assert_eq!(
            offer.text.as_deref(),
            want.get("text").and_then(Value::as_str),
            "{json}"
        );
        // What a sender makes reads back the same.
        assert_eq!(decode_offer(&offer.encode(), 0.0).unwrap(), offer);
    }
    for json in v["invalid"].as_array().unwrap() {
        let json = json.as_str().unwrap();
        assert!(decode_offer(json.as_bytes(), 0.0).is_err(), "took {json}");
    }
    for pair in v["paths"].as_array().unwrap() {
        let (path, cleaned) = (pair[0].as_str().unwrap(), pair[1].as_str().unwrap());
        assert_eq!(clean_file_path(path), cleaned, "{path:?}");
    }
}

#[test]
fn link_and_sealed_frames() {
    let v = vectors("link");
    let link = parse_link(v["link"]["url"].as_str().unwrap()).unwrap();
    assert_eq!(link.code, v["link"]["code"].as_str().unwrap());
    assert_eq!(link.key.to_vec(), bytes(&v["link"]["key"]));
    assert_eq!(link.origin, "https://yourfile.here");
    assert_eq!(link.url(), v["link"]["url"].as_str().unwrap());
    assert_eq!(decode_link_key(&encode_link_key(&link.key)).unwrap(), link.key);
    for wrong in ["", "abc", "AAECAwQFBgcICQoLDA0O", "AAECAwQFBgcICQoLDA0ODxA"] {
        assert!(decode_link_key(wrong).is_err(), "took {wrong:?}");
    }
    for not_a_link in [
        "https://yourfile.here/a8d6w",
        "ftp://yourfile.here/a8d6w#x",
        "https://yourfile.here/ab#AAECAwQFBgcICQoLDA0ODw",
    ] {
        assert!(parse_link(not_a_link).is_err(), "took {not_a_link}");
    }

    let key = session_key(&link.key, &bytes(&v["salt"]));
    assert_eq!(key.to_vec(), bytes(&v["sessionKey"]));
    for direction in v["sealed"].as_array().unwrap() {
        let d = direction["direction"].as_u64().unwrap() as u32;
        let mut sender = SecureChannel::new(&key, d, 0);
        let mut receiver = SecureChannel::new(&key, 0, d);
        let frames = direction["frames"].as_array().unwrap();
        for f in frames {
            assert_eq!(
                sender.seal(&bytes(&f["plain"])),
                bytes(&f["sealed"]),
                "{}",
                direction["name"]
            );
            assert_eq!(receiver.open(&bytes(&f["sealed"])).unwrap(), bytes(&f["plain"]));
        }
        // Out of order, or in the other direction: it doesn't open.
        let mut fresh = SecureChannel::new(&key, 0, d);
        assert!(fresh.open(&bytes(&frames[1]["sealed"])).is_err());
        let mut other = SecureChannel::new(&key, 0, d ^ 3);
        assert!(other.open(&bytes(&frames[0]["sealed"])).is_err());
    }
}

#[test]
fn short_codes() {
    let v = vectors("sas");
    for c in v["cases"].as_array().unwrap() {
        let (n_offerer, n_answerer) = (bytes(&c["nOfferer"]), bytes(&c["nAnswerer"]));
        let nonce: [u8; 32] = n_offerer.clone().try_into().unwrap();
        assert_eq!(commit(&nonce).to_vec(), bytes(&c["commitOfferer"]));
        assert!(matches(&nonce, &commit(&nonce)));
        let code = short_code(
            c["fpOfferer"].as_str().unwrap(),
            c["fpAnswerer"].as_str().unwrap(),
            &n_offerer,
            &n_answerer,
        );
        assert_eq!(code, c["code"].as_str().unwrap());
    }
}

#[test]
fn pairing() {
    use yourfile_core::pairing::{self, PairKeys};
    let v = vectors("pairing");
    let owner = PairKeys::from_private(&bytes(&v["ownerPrivate"])).unwrap();
    let joiner = PairKeys::from_private(&bytes(&v["joinerPrivate"])).unwrap();
    assert_eq!(owner.public, bytes(&v["ownerKey"]));
    assert_eq!(joiner.public, bytes(&v["joinerKey"]));
    let (n_owner, n_joiner) = (bytes(&v["ownerNonce"]), bytes(&v["joinerNonce"]));
    assert_eq!(
        pairing::commit(&owner.public, &n_owner).to_vec(),
        bytes(&v["ownerCommit"])
    );
    assert_eq!(
        pairing::code(&owner.public, &joiner.public, &n_owner, &n_joiner),
        v["code"].as_str().unwrap()
    );
    let secret = owner
        .secret(&joiner.public, &owner.public, &joiner.public, &n_owner, &n_joiner)
        .unwrap();
    assert_eq!(
        secret,
        joiner
            .secret(&owner.public, &owner.public, &joiner.public, &n_owner, &n_joiner)
            .unwrap()
    );
    assert_eq!(secret.to_vec(), bytes(&v["secret"]));
    assert_eq!(pairing::id(&secret), v["id"].as_str().unwrap());
    let p = &v["proof"];
    let mac = pairing::proof(
        &secret,
        p["fpOfferer"].as_str().unwrap(),
        p["fpAnswerer"].as_str().unwrap(),
        &bytes(&p["nOfferer"]),
        &bytes(&p["nAnswerer"]),
    );
    assert_eq!(mac.to_vec(), bytes(&p["mac"]));
}
