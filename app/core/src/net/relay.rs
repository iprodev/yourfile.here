//! This device's own relay (a TURN server), as the web app has it
//! (web/src/lib/relay.ts), used one of three ways:
//!
//! - alongside: for connections that can't go directly, next to the site's
//!   relays (one on the devices' own network keeps the data there; one near
//!   them is faster than the site's).
//! - instead: the same, without the site's relays.
//! - always: everything this device sends and receives goes through it, even
//!   when a direct connection would work, so the other device never learns
//!   this one's address. Never the site's.
//!
//! Unlike the site's relays, which a connection brings in only once it needs
//! them, this one is offered from the start: it's the person's own server.
//! One for the whole process, set by whoever keeps the setting (the app).

use std::net::SocketAddr;
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::BytesMut;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::net::ice::IceServer;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayUse {
    Alongside,
    Instead,
    Always,
}

impl RelayUse {
    fn name(self) -> &'static str {
        match self {
            RelayUse::Alongside => "alongside",
            RelayUse::Instead => "instead",
            RelayUse::Always => "always",
        }
    }

    fn of(name: &str) -> RelayUse {
        match name {
            "instead" => RelayUse::Instead,
            "always" => RelayUse::Always,
            _ => RelayUse::Alongside,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnRelay {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
    pub use_: RelayUse,
}

const MAX_URLS: usize = 4;
const SETUP: &str = "relay=";

static OWN: RwLock<Option<OwnRelay>> = RwLock::new(None);
static CHANGES: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(0).0);

/// Uses this relay for every connection made from now on, or none.
pub fn set_own_relay(relay: Option<OwnRelay>) {
    *OWN.write().unwrap_or_else(|e| e.into_inner()) = relay;
    CHANGES.send_modify(|n| *n = n.wrapping_add(1));
}

/// Changes each time the relay is set: what runs for a while (nearby mode's
/// connections between apps) follows it.
pub fn changes() -> watch::Receiver<u64> {
    CHANGES.subscribe()
}

pub fn own_relay() -> Option<OwnRelay> {
    OWN.read().unwrap_or_else(|e| e.into_inner()).clone()
}

impl OwnRelay {
    /// A whole setting checked, as typed in or read from a setup link: every
    /// address a relay's, and a username and password (256 characters at most).
    pub fn new(urls: &str, username: &str, credential: &str, use_: RelayUse) -> Option<OwnRelay> {
        let urls = parse_urls(urls)?;
        let fine = |s: &str| !s.is_empty() && s.chars().count() <= 256;
        (fine(username) && fine(credential)).then(|| OwnRelay {
            urls,
            username: username.to_string(),
            credential: credential.to_string(),
            use_,
        })
    }

    pub fn server(&self) -> IceServer {
        IceServer {
            urls: self.urls.clone(),
            username: self.username.clone(),
            credential: self.credential.clone(),
        }
    }

    /// A link that sets this relay up on another device (or in the web app),
    /// once its owner says so. All of it is after the #, so it never reaches a
    /// server; it does carry the password.
    pub fn setup_link(&self, origin: &str) -> String {
        let data = json!({ "u": self.urls, "n": self.username, "p": self.credential, "m": self.use_.name() });
        format!(
            "{}/#device/{SETUP}{}",
            origin.trim_end_matches('/'),
            URL_SAFE_NO_PAD.encode(data.to_string())
        )
    }

    /// The relay a whole setup link carries, scanned or pasted: any copy of
    /// the site's will do, since it's still asked before it's used.
    pub fn from_setup_link(text: &str) -> Option<OwnRelay> {
        let text = text.trim();
        let rest = text.strip_prefix("https://").or_else(|| text.strip_prefix("http://"))?;
        let hash = &rest[rest.find('#')?..];
        let at = hash.find(SETUP)?;
        if !(hash.starts_with("#device/")) {
            return None;
        }
        // Padding, or the other base64 alphabet, from something that rewrote it.
        let packed: String = hash[at + SETUP.len()..]
            .trim_end_matches('=')
            .chars()
            .map(|c| match c {
                '+' => '-',
                '/' => '_',
                c => c,
            })
            .collect();
        let data: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(packed).ok()?).ok()?;
        let urls: Vec<&str> = data["u"].as_array()?.iter().map(Value::as_str).collect::<Option<_>>()?;
        OwnRelay::new(
            &urls.join(" "),
            data["n"].as_str()?,
            data["p"].as_str()?,
            RelayUse::of(data["m"].as_str().unwrap_or_default()),
        )
    }
}

/// The addresses typed in: one or more (at most 4), separated by spaces,
/// commas or lines; `turn:` is added to one without a scheme. None if any
/// isn't a relay's address.
pub fn parse_urls(text: &str) -> Option<Vec<String>> {
    let urls: Vec<String> = text
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .map(|url| {
            let lower = url.to_ascii_lowercase();
            if lower.starts_with("turn:") || lower.starts_with("turns:") {
                url.to_string()
            } else {
                format!("turn:{url}")
            }
        })
        .collect();
    (!urls.is_empty() && urls.len() <= MAX_URLS && urls.iter().all(|u| turn_url(u).is_some())).then_some(urls)
}

/// A relay address taken apart: (TLS, host, port, TCP).
fn turn_url(url: &str) -> Option<(bool, String, u16, bool)> {
    let lower = url.to_ascii_lowercase();
    let (tls, rest) = if let Some(rest) = lower.strip_prefix("turns:") {
        (true, rest)
    } else {
        (false, lower.strip_prefix("turn:")?)
    };
    let (rest, tcp) = match rest.split_once("?transport=") {
        Some((rest, "tcp")) => (rest, true),
        Some((rest, "udp")) => (rest, false),
        Some(_) => return None,
        None => (rest, tls),
    };
    let (host, port) = if let Some(inner) = rest.strip_prefix('[') {
        let (address, after) = inner.split_once(']')?;
        if address.is_empty() || !address.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
            return None;
        }
        (format!("[{address}]"), after)
    } else {
        let end = rest.find(':').unwrap_or(rest.len());
        let host = &rest[..end];
        let good = !host.is_empty()
            && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
            && !host.starts_with(['.', '-'])
            && !host.ends_with(['.', '-']);
        if !good {
            return None;
        }
        (host.to_string(), &rest[end..])
    };
    let port = match port.strip_prefix(':') {
        None if port.is_empty() => {
            if tls {
                5349
            } else {
                3478
            }
        }
        Some(digits) if (1..=5).contains(&digits.len()) && digits.chars().all(|c| c.is_ascii_digit()) => {
            match digits.parse::<u16>() {
                Ok(p) if p > 0 => p,
                _ => return None,
            }
        }
        _ => return None,
    };
    Some((tls, host, port, tcp))
}

// ---- How connections use it

/// A connection's first servers: the site's STUN, and this device's own relay
/// from the start; only the own relay when everything goes through it.
pub fn first_servers(direct: &[IceServer]) -> Vec<IceServer> {
    match own_relay() {
        Some(relay) if relay.use_ == RelayUse::Always => vec![relay.server()],
        Some(relay) => std::iter::once(relay.server()).chain(direct.iter().cloned()).collect(),
        None => direct.to_vec(),
    }
}

/// The site's relays, for a connection that needs one, unless this device
/// uses only its own.
pub fn site_relays(relays: Vec<IceServer>) -> Vec<IceServer> {
    match own_relay() {
        Some(relay) if relay.use_ != RelayUse::Alongside => Vec::new(),
        _ => relays,
    }
}

/// A transfer's extra lanes' relays: this device's own, and the site's lane
/// relay when alongside it.
pub fn lane_relays(site: &[IceServer]) -> Vec<IceServer> {
    match own_relay() {
        Some(relay) if relay.use_ == RelayUse::Alongside => {
            std::iter::once(relay.server()).chain(site.iter().cloned()).collect()
        }
        Some(relay) => vec![relay.server()],
        None => site.to_vec(),
    }
}

/// The addresses this device's own relay answers on (its hosts and what they
/// resolve to, lower case): to tell whether a connection's relay end is it.
pub async fn own_relay_hosts() -> Vec<String> {
    let Some(relay) = own_relay() else { return Vec::new() };
    let mut hosts = Vec::new();
    for (_, host, port, _) in relay.urls.iter().filter_map(|u| turn_url(u)) {
        let bare = host.trim_start_matches('[').trim_end_matches(']').to_string();
        if let Ok(Ok(found)) =
            tokio::time::timeout(Duration::from_secs(2), tokio::net::lookup_host((bare.as_str(), port))).await
        {
            hosts.extend(found.map(|a| a.ip().to_string()));
        }
        hosts.push(bare);
    }
    hosts.sort();
    hosts.dedup();
    hosts
}

/// Everything goes through this device's own relay, never directly.
pub fn always() -> bool {
    own_relay().is_some_and(|r| r.use_ == RelayUse::Always)
}

// ---- Checking one

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayCheck {
    /// It gave a session.
    Works,
    /// It turned down the username or password.
    Refused,
    /// It didn't answer in time.
    Unreachable,
    /// None of its addresses is one the app can use: it reaches a relay over
    /// UDP only (as the WebRTC library it's built on does), not TCP or TLS.
    NoUdp,
}

/// Whether the app can use any of these addresses: `turn:` over UDP.
pub fn usable(relay: &OwnRelay) -> bool {
    relay
        .urls
        .iter()
        .any(|url| turn_url(url).is_some_and(|(tls, _, _, tcp)| !tls && !tcp))
}

/// Asks the relay for a session, as a connection would, on each of its
/// addresses the app can use until one gives one.
pub async fn check(relay: &OwnRelay, within: Duration) -> RelayCheck {
    if !usable(relay) {
        return RelayCheck::NoUdp;
    }
    let mut refused = false;
    for url in &relay.urls {
        let Some((false, host, port, false)) = turn_url(url) else {
            continue;
        };
        let result = check_udp(&host, port, &relay.username, &relay.credential, within).await;
        match result {
            RelayCheck::Works => return RelayCheck::Works,
            RelayCheck::Refused => refused = true,
            RelayCheck::Unreachable | RelayCheck::NoUdp => {}
        }
    }
    if refused {
        RelayCheck::Refused
    } else {
        RelayCheck::Unreachable
    }
}

async fn check_udp(host: &str, port: u16, username: &str, password: &str, within: Duration) -> RelayCheck {
    use rtc::sansio::Protocol;
    use rtc::shared::{TransportContext, TransportMessage, TransportProtocol};
    use rtc::turn::client::{Client, ClientConfig, Event};

    let target = format!("{host}:{port}");
    let addr = match tokio::net::lookup_host(target.trim_start_matches('[').replace("]:", ":")).await {
        Ok(mut found) => match found.next() {
            Some(addr) => addr,
            None => return RelayCheck::Unreachable,
        },
        Err(_) => match tokio::net::lookup_host(target.as_str())
            .await
            .ok()
            .and_then(|mut f| f.next())
        {
            Some(addr) => addr,
            None => return RelayCheck::Unreachable,
        },
    };
    let bind: SocketAddr = if addr.is_ipv4() {
        "0.0.0.0:0".parse().unwrap()
    } else {
        "[::]:0".parse().unwrap()
    };
    let Ok(socket) = tokio::net::UdpSocket::bind(bind).await else {
        return RelayCheck::Unreachable;
    };
    let Ok(local) = socket.local_addr() else {
        return RelayCheck::Unreachable;
    };
    let client = Client::new(ClientConfig {
        stun_serv_addr: String::new(),
        turn_serv_addr: addr.to_string(),
        local_addr: local,
        transport_protocol: TransportProtocol::UDP,
        username: username.to_string(),
        password: password.to_string(),
        realm: String::new(),
        software: String::new(),
        rto_in_ms: 0,
    });
    let Ok(mut client) = client else {
        return RelayCheck::Unreachable;
    };
    if client.allocate().is_err() {
        return RelayCheck::Unreachable;
    }
    let deadline = Instant::now() + within;
    let mut buf = vec![0u8; 2048];
    loop {
        while let Some(out) = client.poll_write() {
            let _ = socket.send_to(&out.message, out.transport.peer_addr).await;
        }
        while let Some(event) = client.poll_event() {
            match event {
                Event::AllocateResponse(..) => return RelayCheck::Works,
                Event::AllocateError(_, e) => {
                    let e = e.to_string();
                    return if e.contains("401") || e.contains("431") || e.to_lowercase().contains("unauthorized") {
                        RelayCheck::Refused
                    } else {
                        RelayCheck::Unreachable
                    };
                }
                Event::TransactionTimeout(_) => return RelayCheck::Unreachable,
                _ => {}
            }
        }
        let now = Instant::now();
        if now >= deadline {
            return RelayCheck::Unreachable;
        }
        let wake = client.poll_timeout().map_or(deadline, |at| at.min(deadline));
        let wait = wake.saturating_duration_since(now).max(Duration::from_millis(1));
        match tokio::time::timeout(wait, socket.recv_from(&mut buf)).await {
            Ok(Ok((n, from))) => {
                let _ = client.handle_read(TransportMessage {
                    now: Instant::now(),
                    transport: TransportContext {
                        local_addr: local,
                        peer_addr: from,
                        transport_protocol: TransportProtocol::UDP,
                        ecn: None,
                    },
                    message: BytesMut::from(&buf[..n]),
                });
            }
            Ok(Err(_)) => return RelayCheck::Unreachable,
            Err(_) => {
                let _ = client.handle_timeout(Instant::now());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(
            parse_urls(
                "192.168.1.10:3478, turns:relay.example.org:443?transport=tcp\nturn:[2001:db8::1]:3478?transport=udp"
            ),
            Some(vec![
                "turn:192.168.1.10:3478".to_string(),
                "turns:relay.example.org:443?transport=tcp".to_string(),
                "turn:[2001:db8::1]:3478?transport=udp".to_string(),
            ])
        );
        assert_eq!(
            turn_url("turn:relay.example"),
            Some((false, "relay.example".into(), 3478, false))
        );
        assert_eq!(
            turn_url("turns:relay.example"),
            Some((true, "relay.example".into(), 5349, true))
        );
        let only_tcp = OwnRelay::new(
            "turn:r.example?transport=tcp turns:r.example:443",
            "a",
            "b",
            RelayUse::Alongside,
        );
        assert!(!usable(&only_tcp.unwrap()));
        assert!(usable(
            &OwnRelay::new("turns:r.example:443 r.example:3478", "a", "b", RelayUse::Alongside).unwrap()
        ));
        for bad in [
            "",
            "stun:relay.example",
            "turn:-relay.example",
            "turn:relay.example:0",
            "turn:relay.example:70000",
            "turn:relay.example?transport=sctp",
            "a b c d e",
        ] {
            assert_eq!(parse_urls(bad), None, "{bad}");
        }
    }

    #[test]
    fn setup_links_as_the_web_app_makes_them() {
        let relay = OwnRelay::new("turn:192.168.1.10:3478", "me", "pässword", RelayUse::Instead).unwrap();
        let link = relay.setup_link("https://yourfile.here/");
        assert!(link.starts_with("https://yourfile.here/#device/relay="));
        assert_eq!(OwnRelay::from_setup_link(&link), Some(relay.clone()));
        // Made by the web app (web/src/lib/relay.ts, setupLink) for the same relay.
        let web = format!(
            "https://other.copy/#device/relay={}",
            URL_SAFE_NO_PAD.encode(r#"{"u":["turn:192.168.1.10:3478"],"n":"me","p":"pässword","m":"instead"}"#)
        );
        assert_eq!(OwnRelay::from_setup_link(&web), Some(relay));
        // An unknown use is "alongside"; a link without a relay, or not a link, is nothing.
        let odd = format!(
            "https://yourfile.here/#device/relay={}",
            URL_SAFE_NO_PAD.encode(r#"{"u":["turn:r.example"],"n":"a","p":"b","m":"sometimes"}"#)
        );
        assert_eq!(OwnRelay::from_setup_link(&odd).unwrap().use_, RelayUse::Alongside);
        assert_eq!(OwnRelay::from_setup_link("https://yourfile.here/#about"), None);
        assert_eq!(OwnRelay::from_setup_link("YF1|o|x"), None);
        assert!(OwnRelay::new("turn:r.example", "", "b", RelayUse::Always).is_none());
    }

    #[test]
    fn how_connections_use_it() {
        let stun = IceServer {
            urls: vec!["stun:s.example:3478".into()],
            username: String::new(),
            credential: String::new(),
        };
        let site = IceServer {
            urls: vec!["turn:t.example:3478".into()],
            username: "u".into(),
            credential: "c".into(),
        };
        set_own_relay(None);
        assert_eq!(first_servers(std::slice::from_ref(&stun)).len(), 1);
        assert_eq!(site_relays(vec![site.clone()]).len(), 1);
        assert!(!always());
        for (use_, first, sites, lanes) in [
            (RelayUse::Alongside, 2, 1, 2),
            (RelayUse::Instead, 2, 0, 1),
            (RelayUse::Always, 1, 0, 1),
        ] {
            set_own_relay(OwnRelay::new("turn:mine.example", "a", "b", use_));
            let servers = first_servers(std::slice::from_ref(&stun));
            assert_eq!(servers.len(), first, "{use_:?}");
            assert_eq!(servers[0].urls, ["turn:mine.example"]);
            assert_eq!(site_relays(vec![site.clone()]).len(), sites, "{use_:?}");
            assert_eq!(lane_relays(std::slice::from_ref(&site)).len(), lanes, "{use_:?}");
            assert_eq!(always(), use_ == RelayUse::Always);
        }
        set_own_relay(None);
    }
}
