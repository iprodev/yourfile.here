//! Keeping this device's own addresses from a device that isn't on its
//! network (docs/PROTOCOL.md, "The connection"): it couldn't use them, and
//! it has no business knowing them.

use serde_json::{Value, json};

/// A candidate line without this device's own address: `None` for a host
/// candidate that shows it (a `.local` name doesn't), and a server-reflexive
/// one with the local address it came from blanked.
fn scrubbed(line: &str) -> Option<String> {
    let body = line.strip_prefix("a=").unwrap_or(line);
    let fields: Vec<&str> = body.split(' ').collect();
    // candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> …
    if !body.to_ascii_lowercase().starts_with("candidate:") || fields.len() < 8 || fields[6] != "typ" {
        return Some(line.to_string());
    }
    let address = fields[4];
    match fields[7].to_ascii_lowercase().as_str() {
        "host" => address.ends_with(".local").then(|| line.to_string()),
        "srflx" => {
            let blank = if address.contains(':') { "::" } else { "0.0.0.0" };
            let mut out: Vec<String> = Vec::with_capacity(fields.len());
            let mut i = 0;
            while i < fields.len() {
                if fields[i] == "raddr" && i + 3 < fields.len() && fields[i + 2] == "rport" {
                    out.extend([
                        "raddr".to_string(),
                        blank.to_string(),
                        "rport".to_string(),
                        "0".to_string(),
                    ]);
                    i += 4;
                } else {
                    out.push(fields[i].to_string());
                    i += 1;
                }
            }
            let prefix = if line.starts_with("a=") { "a=" } else { "" };
            Some(format!("{prefix}{}", out.join(" ")))
        }
        _ => Some(line.to_string()),
    }
}

/// The signal without this device's own addresses. `None` when nothing is
/// left to send (a host candidate on its own).
pub fn without_own_addresses(mut data: Value) -> Option<Value> {
    if let Some(candidate) = data.get("candidate") {
        let Some(line) = candidate["candidate"].as_str().filter(|l| !l.is_empty()) else {
            return Some(data);
        };
        let line = scrubbed(line)?;
        data["candidate"]["candidate"] = json!(line);
        return Some(data);
    }
    if let Some(sdp) = data["sdp"]["sdp"].as_str() {
        let kept: Vec<String> = sdp
            .split("\r\n")
            .filter_map(|line| {
                if line.starts_with("a=candidate:") {
                    scrubbed(line)
                } else {
                    Some(line.to_string())
                }
            })
            .collect();
        data["sdp"]["sdp"] = json!(kept.join("\r\n"));
    }
    Some(data)
}

/// The DTLS certificate fingerprint a session description names, as SDP
/// writes it and the short code uses it: "sha-256 AB:CD:…".
pub fn fingerprint_of(sdp: &str) -> Option<String> {
    let line = sdp
        .lines()
        .find(|l| l.to_ascii_lowercase().starts_with("a=fingerprint:"))?;
    let (hash, value) = line["a=fingerprint:".len()..].trim().split_once(' ')?;
    Some(format!("{} {}", hash.to_lowercase(), value.trim().to_uppercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_addresses_stay_home() {
        let host = "candidate:1 1 udp 2130706431 192.168.1.20 50000 typ host";
        let local = "candidate:1 1 udp 2130706431 3f2a9c1e-aaaa.local 50000 typ host";
        let srflx =
            "candidate:2 1 udp 1694498815 203.0.113.7 50001 typ srflx raddr 192.168.1.20 rport 50000 generation 0";
        let srflx6 = "candidate:2 1 udp 1694498815 2001:db8::7 50001 typ srflx raddr fd00::20 rport 50000";
        let relay = "candidate:3 1 udp 41885439 198.51.100.9 49170 typ relay raddr 203.0.113.7 rport 50001";
        assert_eq!(scrubbed(host), None);
        assert_eq!(scrubbed(local).as_deref(), Some(local));
        assert_eq!(
            scrubbed(srflx).unwrap(),
            "candidate:2 1 udp 1694498815 203.0.113.7 50001 typ srflx raddr 0.0.0.0 rport 0 generation 0"
        );
        assert!(scrubbed(srflx6).unwrap().ends_with("typ srflx raddr :: rport 0"));
        assert_eq!(scrubbed(relay).as_deref(), Some(relay));

        assert_eq!(
            without_own_addresses(json!({ "candidate": { "candidate": host, "sdpMLineIndex": 0 } })),
            None
        );
        assert_eq!(
            without_own_addresses(json!({ "candidate": null })),
            Some(json!({ "candidate": null }))
        );
        let sdp = format!("v=0\r\na=ice-ufrag:x\r\na={host}\r\na={srflx}\r\na=end-of-candidates\r\n");
        let out = without_own_addresses(json!({ "sdp": { "type": "offer", "sdp": sdp }, "v": 1 })).unwrap();
        let kept = out["sdp"]["sdp"].as_str().unwrap();
        assert!(!kept.contains("192.168.1.20") && kept.contains("raddr 0.0.0.0 rport 0"));
        assert!(kept.starts_with("v=0\r\na=ice-ufrag:x\r\n") && kept.ends_with("a=end-of-candidates\r\n"));
        assert_eq!(out["v"], 1);
    }

    #[test]
    fn fingerprints() {
        let sdp = "v=0\r\na=setup:actpass\r\na=fingerprint:SHA-256 ab:cd:0f\r\n";
        assert_eq!(fingerprint_of(sdp).as_deref(), Some("sha-256 AB:CD:0F"));
        assert_eq!(fingerprint_of("v=0\r\n"), None);
    }
}
