//! The site's ICE servers (`GET /api/config`).

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::Deserialize;
use webrtc::peer_connection::RTCIceServer;

use crate::net::p2p::P2pRelay;

/// TURN credentials expire, so a list is fetched again when it's older than this.
const FRESH_FOR: Duration = Duration::from_secs(5 * 60);
/// A list without the relay from a site that has one (the site turned this
/// network down for now, say) is asked for again after this, rather than
/// leaving connections that need the relay without it for five minutes.
pub const FRESH_WITHOUT_RELAY: Duration = Duration::from_secs(15);
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
/// Only Cloudflare's STUN server, the one the privacy page names: when the site doesn't say.
const FALLBACK_STUN: &str = "stun:stun.cloudflare.com:3478";

#[derive(Debug, Clone, Deserialize)]
pub struct IceServer {
    #[serde(deserialize_with = "one_or_many")]
    pub urls: Vec<String>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub credential: String,
}

impl IceServer {
    /// A TURN server: a relay, which the connection only brings in when it must.
    pub fn is_relay(&self) -> bool {
        self.urls.iter().any(|u| {
            let u = u.to_ascii_lowercase();
            u.starts_with("turn:") || u.starts_with("turns:")
        })
    }

    /// As WebRTC takes it, without the addresses it can't use; None if none are left.
    pub fn to_rtc(&self) -> Option<RTCIceServer> {
        let urls: Vec<String> = self
            .urls
            .iter()
            .filter(|url| {
                RTCIceServer {
                    urls: vec![(*url).clone()],
                    username: self.username.clone(),
                    credential: self.credential.clone(),
                }
                .urls()
                .is_ok()
            })
            .cloned()
            .collect();
        (!urls.is_empty()).then(|| RTCIceServer {
            urls,
            username: self.username.clone(),
            credential: self.credential.clone(),
        })
    }
}

fn one_or_many<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Urls {
        One(String),
        Many(Vec<String>),
    }
    Ok(match Urls::deserialize(d)? {
        Urls::One(url) => vec![url],
        Urls::Many(urls) => urls,
    })
}

#[derive(Debug, Clone, Default)]
pub struct IceConfig {
    /// STUN, and the site's relay.
    pub ice_servers: Vec<IceServer>,
    /// The relay only a transfer's extra lanes use.
    pub lane_servers: Vec<IceServer>,
    /// The relays for two apps' own connections (net/p2p.rs).
    pub p2p_relays: Vec<P2pRelay>,
    pub fetched: Option<Instant>,
    /// The site it came from, and whether it was asked for naming a session
    /// (without one, it has no relay).
    pub origin: String,
    pub named: bool,
    /// The site has a relay, though this list may have no credentials for it.
    pub has_relay: bool,
}

impl IceConfig {
    /// Recent enough to use: and if it came without the relay because no
    /// session was open yet, none is open now either.
    pub fn fresh(&self) -> bool {
        let keep = if self.has_relay && self.relays().is_empty() {
            FRESH_WITHOUT_RELAY
        } else {
            FRESH_FOR
        };
        self.fetched.is_some_and(|at| at.elapsed() < keep) && (self.named || named(&self.origin).is_empty())
    }

    pub fn direct(&self) -> Vec<IceServer> {
        self.ice_servers.iter().filter(|s| !s.is_relay()).cloned().collect()
    }

    pub fn relays(&self) -> Vec<IceServer> {
        self.ice_servers.iter().filter(|s| s.is_relay()).cloned().collect()
    }
}

#[derive(Deserialize)]
struct Response {
    #[serde(rename = "iceServers")]
    ice_servers: Option<Vec<IceServer>>,
    #[serde(rename = "laneServers", default)]
    lane_servers: Vec<IceServer>,
    #[serde(rename = "p2pRelays", default)]
    p2p_relays: Vec<P2pRelay>,
    #[serde(default)]
    relay: bool,
}

/// The sessions this app has open with each site: a link it shares or
/// receives, nearby mode. The relay's credentials go only to a device in one
/// (docs/PROTOCOL.md, "Relays"), so every request for them names them as the
/// server gave them: `nearby <id> <token>`, `sender <code> <token>`,
/// `receiver <code> <peer> <token>`.
static SESSIONS: Mutex<Vec<OpenSession>> = Mutex::new(Vec::new());
static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

struct OpenSession {
    id: u64,
    origin: String,
    name: String,
}

/// A session the server opened, named in this app's requests for the relay
/// until it's dropped.
#[must_use]
#[derive(Debug)]
pub struct Session {
    id: u64,
}

impl Drop for Session {
    fn drop(&mut self) {
        let mut sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        sessions.retain(|s| s.id != self.id);
    }
}

/// Names a session with this site, as the server gave it, until the session is dropped.
pub fn open_session(origin: &str, name: String) -> Session {
    let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
    let mut sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    sessions.push(OpenSession {
        id,
        origin: origin.to_string(),
        name,
    });
    Session { id }
}

/// The newest of the sessions open with this site, as many as the server looks at.
fn named(origin: &str) -> String {
    let sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .iter()
        .rev()
        .filter(|s| s.origin == origin)
        .take(4)
        .map(|s| s.name.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

/// The site's ICE servers. Its STUN server alone if the site can't be asked;
/// none if it says none (a copy run offline).
pub async fn fetch(origin: &str) -> IceConfig {
    let url = format!("{origin}/api/config");
    let named = named(origin);
    let session = named.clone();
    let response = tokio::task::spawn_blocking(move || -> Option<Response> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(FETCH_TIMEOUT))
            .build()
            .into();
        let mut request = agent.get(&url).header("Cache-Control", "no-store");
        if !session.is_empty() {
            request = request.header("X-Yourfile-Session", &session);
        }
        let mut reply = request.call().ok()?;
        let body = reply.body_mut().read_to_string().ok()?;
        serde_json::from_str(&body).ok()
    })
    .await
    .ok()
    .flatten();
    match response {
        Some(Response {
            ice_servers: Some(ice_servers),
            lane_servers,
            p2p_relays,
            relay,
        }) => IceConfig {
            has_relay: relay || ice_servers.iter().any(IceServer::is_relay),
            ice_servers,
            lane_servers,
            p2p_relays,
            fetched: Some(Instant::now()),
            origin: origin.to_string(),
            named: !named.is_empty(),
        },
        _ => IceConfig {
            ice_servers: vec![IceServer {
                urls: vec![FALLBACK_STUN.into()],
                username: String::new(),
                credential: String::new(),
            }],
            lane_servers: Vec::new(),
            p2p_relays: Vec::new(),
            fetched: None,
            origin: origin.to_string(),
            named: false,
            has_relay: false,
        },
    }
}

/// As WebRTC takes them.
pub fn to_rtc(servers: &[IceServer]) -> Vec<RTCIceServer> {
    servers.iter().filter_map(IceServer::to_rtc).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_name_the_sessions_open_with_that_site() {
        let site = "https://sessions.example";
        assert_eq!(named(site), "");
        let nearby = open_session(site, "nearby abc tok".into());
        let elsewhere = open_session("https://other.example", "nearby def tok".into());
        let link = open_session(site, "sender k9x4 tok2".into());
        assert_eq!(named(site), "sender k9x4 tok2, nearby abc tok");
        drop(link);
        assert_eq!(named(site), "nearby abc tok");
        // A list asked for before a session was open isn't fresh once there's one.
        let early = IceConfig {
            fetched: Some(Instant::now()),
            origin: site.into(),
            ..IceConfig::default()
        };
        assert!(!early.fresh());
        drop(nearby);
        assert!(early.fresh());
        drop(elsewhere);
    }

    #[test]
    fn a_list_without_the_relay_from_a_site_with_one_is_kept_only_briefly() {
        let site = "https://brief.example";
        let turn = IceServer {
            urls: vec!["turn:turn.example:3478".into()],
            username: "u".into(),
            credential: "c".into(),
        };
        let stun = IceServer {
            urls: vec!["stun:stun.example:3478".into()],
            username: String::new(),
            credential: String::new(),
        };
        let at = |ago: Duration, servers: Vec<IceServer>, has_relay: bool| IceConfig {
            ice_servers: servers,
            fetched: Instant::now().checked_sub(ago),
            origin: site.into(),
            has_relay,
            ..IceConfig::default()
        };
        let a_while = FRESH_WITHOUT_RELAY + Duration::from_secs(5);
        // With the relay, or from a site without one: five minutes.
        assert!(at(a_while, vec![stun.clone(), turn], true).fresh());
        assert!(at(a_while, vec![stun.clone()], false).fresh());
        // Without it, from a site that has one: asked for again soon.
        assert!(at(Duration::from_secs(1), vec![stun.clone()], true).fresh());
        assert!(!at(a_while, vec![stun], true).fresh());
    }

    #[test]
    fn reads_the_sites_config() {
        let r: Response = serde_json::from_str(
            r#"{"iceServers":[{"urls":"stun:stun.example:3478"},{"urls":["turn:t.example:3478?transport=udp","turn:t.example:3478?transport=tcp"],"username":"u","credential":"c"}],"laneServers":[{"urls":["turn:t.example:3479"],"username":"u","credential":"c"}]}"#,
        )
        .unwrap();
        let servers = r.ice_servers.unwrap();
        assert!(!servers[0].is_relay() && servers[1].is_relay());
        assert_eq!(servers[1].to_rtc().unwrap().urls.len(), 2);
        assert_eq!(r.lane_servers.len(), 1);
        // A TURN server without credentials is no use.
        let bare = IceServer {
            urls: vec!["turn:t.example".into()],
            username: String::new(),
            credential: String::new(),
        };
        assert!(bare.to_rtc().is_none());
    }
}
