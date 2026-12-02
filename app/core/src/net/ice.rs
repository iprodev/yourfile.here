//! The site's ICE servers (`GET /api/config`).

use std::time::{Duration, Instant};

use serde::Deserialize;
use webrtc::peer_connection::RTCIceServer;

use crate::net::p2p::P2pRelay;

/// TURN credentials expire, so a list is fetched again when it's older than this.
const FRESH_FOR: Duration = Duration::from_secs(5 * 60);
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
}

impl IceConfig {
    pub fn fresh(&self) -> bool {
        self.fetched.is_some_and(|at| at.elapsed() < FRESH_FOR)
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
}

/// The site's ICE servers. Its STUN server alone if the site can't be asked;
/// none if it says none (a copy run offline).
pub async fn fetch(origin: &str) -> IceConfig {
    let url = format!("{origin}/api/config");
    let response = tokio::task::spawn_blocking(move || -> Option<Response> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(FETCH_TIMEOUT))
            .build()
            .into();
        let mut reply = agent.get(&url).header("Cache-Control", "no-store").call().ok()?;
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
        }) => IceConfig {
            ice_servers,
            lane_servers,
            p2p_relays,
            fetched: Some(Instant::now()),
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
