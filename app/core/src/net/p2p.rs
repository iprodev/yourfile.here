//! Two apps' own connection (docs/PROTOCOL.md, "Between two apps"): QUIC
//! between endpoints known by their keys, with iroh. On one network they
//! reach each other at the addresses they announce (net/mdns.rs); across the
//! internet, through the site's relay for apps (`p2pRelays` in its
//! configuration) at first, while iroh punches a direct path through the
//! NATs between them, and moves the connection onto it when it can. Only the
//! site's relays are used: no one else's servers, no lookups elsewhere.
//!
//! An endpoint's key is new each time nearby mode starts. The other side's
//! is checked by the TLS handshake; the short code made from both is what the
//! people compare.

use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::Bytes;
use iroh::endpoint::{
    Connection, IdleTimeout, Incoming, PortmapperConfig, QuicTransportConfig, ReadExactError, RecvStream, SendStream,
    VarInt, presets,
};
use iroh::tls::CaTlsConfig;
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey, TransportAddr, Watcher,
};
use iroh_relay::RelayQuicConfig;
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, RootCertStore, SignatureScheme};
use serde::Deserialize;

/// The application protocol both sides name in the handshake.
pub const ALPN: &[u8] = b"yourfile/1";
/// The largest frame either side takes.
pub const MAX_FRAME: usize = 1 << 20;
/// The UDP port to listen on (0: any).
static PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

/// Listens on this UDP port from now on (0: any): for a port forward, or a benchmark.
pub fn set_port(port: u16) {
    PORT.store(port, std::sync::atomic::Ordering::Relaxed);
}

/// What a frame may hold: there's no message limit on a stream, so a chunk
/// is as large as the protocol allows.
pub const MAX_MESSAGE: usize = 256 * 1024;
/// How long a connection may take: on one network, and through the relay.
pub const NEAR_TIMEOUT: Duration = Duration::from_secs(5);
pub const FAR_TIMEOUT: Duration = Duration::from_secs(12);

/// A relay for apps, as the site's configuration gives it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct P2pRelay {
    pub url: String,
    /// Its UDP port for QUIC address discovery, if it has one.
    #[serde(rename = "quicPort", default)]
    pub quic_port: Option<u16>,
    /// Its certificate (DER, base64), when it's one the site vouches for
    /// itself rather than one from a public authority.
    #[serde(default)]
    pub cert: Option<String>,
}

impl P2pRelay {
    fn url(&self) -> Option<RelayUrl> {
        let url: RelayUrl = self.url.parse().ok()?;
        matches!(url.scheme(), "https" | "http").then_some(url)
    }

    fn cert(&self) -> Option<Vec<u8>> {
        STANDARD.decode(self.cert.as_deref()?.trim()).ok()
    }

    fn config(&self) -> Option<RelayConfig> {
        Some(RelayConfig::new(self.url()?, self.quic_port.map(RelayQuicConfig::new)))
    }
}

/// Where to reach another app: its key, and its relay and addresses, as many as are known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dial {
    pub id: String,
    pub relay: Option<String>,
    pub addrs: Vec<SocketAddr>,
}

impl Dial {
    fn addr(&self) -> Option<EndpointAddr> {
        let id: EndpointId = self.id.parse().ok()?;
        let mut addrs: BTreeSet<TransportAddr> = self.addrs.iter().map(|a| TransportAddr::Ip(*a)).collect();
        if let Some(relay) = self.relay.as_deref().and_then(|r| r.parse::<RelayUrl>().ok()) {
            addrs.insert(TransportAddr::Relay(relay));
        }
        (!addrs.is_empty()).then(|| EndpointAddr::from_parts(id, addrs))
    }

    /// Only through a relay: the other app isn't on this network.
    pub fn far(&self) -> bool {
        self.addrs.is_empty()
    }
}

/// Which paths an endpoint takes to other apps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Paths {
    /// Direct ones on the network only: no relay, and nothing asked of the router.
    Network,
    /// Only through the relays, never a direct path (no addresses of its own).
    Relayed,
    /// Direct ones and the relays, and a port asked of the router (UPnP,
    /// NAT-PMP, PCP), which makes a direct path between networks likelier.
    Everywhere,
}

impl Paths {
    /// Whether it goes through the site's relays for apps.
    pub fn relay(self) -> bool {
        matches!(self, Paths::Relayed | Paths::Everywhere)
    }
}

/// This app's endpoint.
pub struct P2p {
    endpoint: Endpoint,
    /// The relays' own certificates, as the site gives them.
    pinned: Arc<RwLock<Vec<Vec<u8>>>>,
    relays: RwLock<Vec<String>>,
}

impl P2p {
    /// A new endpoint, with a new key, on every interface. `relays`: the
    /// site's relays for apps (more can come later, unless it takes only
    /// paths on the network).
    pub async fn bind(relays: &[P2pRelay], paths: Paths) -> Result<P2p, String> {
        let pinned = Arc::new(RwLock::new(Vec::new()));
        let verifier = {
            let pinned = pinned.clone();
            Arc::new(move |provider: Arc<CryptoProvider>| {
                let mut roots = RootCertStore::empty();
                roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
                let web = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
                    .build()
                    .map_err(std::io::Error::other)?;
                Ok(Arc::new(Pinned {
                    pinned: pinned.clone(),
                    web,
                    provider,
                }) as Arc<dyn ServerCertVerifier>)
            })
        };
        let usable: Vec<&P2pRelay> = relays.iter().filter(|r| r.url().is_some()).collect();
        for relay in &usable {
            if let Some(cert) = relay.cert() {
                pinned.write().unwrap().push(cert);
            }
        }
        // Custom even with none yet (not Disabled, which leaves out relays
        // altogether): the site's configuration may bring one later.
        let relay_mode = RelayMode::Custom(RelayMap::from_iter(usable.iter().filter_map(|r| r.config())));
        let mut builder = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::generate())
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(relay_mode)
            .ca_tls_config(CaTlsConfig::custom_server_cert_verifier(verifier))
            .transport_config(transport());
        if paths != Paths::Everywhere {
            builder = builder.portmapper_config(PortmapperConfig::Disabled);
        }
        if paths == Paths::Relayed {
            builder = builder.clear_ip_transports();
        } else {
            let port = PORT.load(std::sync::atomic::Ordering::Relaxed);
            if port != 0 {
                builder = builder
                    .clear_ip_transports()
                    .bind_addr(SocketAddr::from(([0, 0, 0, 0], port)))
                    .map_err(|e| e.to_string())?;
            }
        }
        let endpoint = builder.bind().await.map_err(|e| e.to_string())?;
        Ok(P2p {
            endpoint,
            pinned,
            relays: RwLock::new(usable.iter().map(|r| r.url.clone()).collect()),
        })
    }

    /// Relays the site gives now that weren't there before.
    pub async fn add_relays(&self, relays: &[P2pRelay]) {
        let mut added = false;
        for relay in relays {
            if self.relays.read().unwrap().contains(&relay.url) {
                continue;
            }
            let (Some(url), Some(config)) = (relay.url(), relay.config()) else {
                continue;
            };
            if let Some(cert) = relay.cert() {
                self.pinned.write().unwrap().push(cert);
            }
            self.endpoint.insert_relay(url, Arc::new(config)).await;
            self.relays.write().unwrap().push(relay.url.clone());
            added = true;
        }
        if added {
            // So it looks at the relays again, and makes the new one its home.
            self.endpoint.network_change().await;
        }
    }

    /// This endpoint's key, as the others know it: 64 hex digits.
    pub fn id(&self) -> String {
        self.endpoint.id().to_string()
    }

    /// The relay the others can reach it through, if there's one.
    pub fn relay(&self) -> Option<String> {
        self.relays.read().unwrap().first().cloned()
    }

    /// Its ports for IPv4 and IPv6, for announcing on the network.
    pub fn ports(&self) -> (u16, Option<u16>) {
        let sockets = self.endpoint.bound_sockets();
        let v4 = sockets.iter().find(|s| s.is_ipv4()).map(|s| s.port()).unwrap_or(0);
        let v6 = sockets.iter().find(|s| s.is_ipv6()).map(|s| s.port());
        (v4, v6)
    }

    /// The next connection another app makes to this one.
    pub async fn accept(&self) -> Option<Incoming> {
        self.endpoint.accept().await
    }

    /// Connects to another app: through the relay first when that's the way
    /// (iroh moves it onto a direct path when one opens), or straight to its
    /// addresses on this network.
    pub async fn connect(&self, to: &Dial) -> Result<Connection, String> {
        let addr = to.addr().ok_or("no way to reach it")?;
        let within = if to.far() { FAR_TIMEOUT } else { NEAR_TIMEOUT };
        match tokio::time::timeout(within, self.endpoint.connect(addr, ALPN)).await {
            Ok(Ok(connection)) => Ok(connection),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("it didn't answer".into()),
        }
    }

    pub async fn close(&self) {
        self.endpoint.close().await;
    }

    /// Calls `each` with how it stands with its relays, now and at every
    /// change, until it's closed.
    pub async fn follow_relays(&self, mut each: impl FnMut(Vec<RelayState>)) {
        let mut watcher = self.endpoint.home_relay_status();
        let mut now = watcher.get();
        loop {
            each(now.iter().map(RelayState::of).collect());
            tokio::select! {
                next = watcher.updated() => match next {
                    Ok(next) => now = next,
                    Err(_) => return,
                },
                _ = self.endpoint.closed() => return,
            }
        }
    }
}

/// How an endpoint stands with one of its relays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayState {
    pub url: String,
    pub online: bool,
    /// Why the relay turned this app away (not one the site knows, say).
    pub denied: Option<String>,
    /// Why it couldn't reach the relay, the last time it tried.
    pub error: Option<String>,
}

impl RelayState {
    fn of(status: &iroh::endpoint::RelayStatus) -> RelayState {
        RelayState {
            url: status.url().to_string(),
            online: status.is_connected(),
            denied: status.auth_denied_reason().map(str::to_string),
            error: status.last_error().map(|e| e.to_string()),
        }
    }
}

fn transport() -> QuicTransportConfig {
    QuicTransportConfig::builder()
        // BBR: it keeps a lossy, distant path full where loss-based control backs off.
        .congestion_controller_factory(Arc::new(noq_proto::congestion::Bbr3Config::default()))
        // Room for a fast path's whole round trip, and then some.
        .stream_receive_window(VarInt::from_u32(32 << 20))
        .receive_window(VarInt::from_u32(64 << 20))
        .send_window(64 << 20)
        .max_concurrent_uni_streams(VarInt::from_u32(0))
        .max_concurrent_bidi_streams(VarInt::from_u32(4))
        .max_idle_timeout(IdleTimeout::try_from(Duration::from_secs(30)).ok())
        .keep_alive_interval(Duration::from_secs(5))
        .build()
}

/// The other side's key, as the others know it.
pub fn their_id(connection: &Connection) -> String {
    connection.remote_id().to_string()
}

/// Whether the connection goes through a relay now, rather than straight
/// between the two.
pub fn relayed(connection: &Connection) -> bool {
    connection
        .paths()
        .iter()
        .find(|p| p.is_selected())
        .is_some_and(|p| p.is_relay())
}

/// Sends one frame.
pub async fn write_frame(send: &mut SendStream, frame: Vec<u8>) -> Result<(), String> {
    let length = Bytes::copy_from_slice(&(frame.len() as u32).to_be_bytes());
    send.write_all_chunks(&mut [length, Bytes::from(frame)])
        .await
        .map_err(|e| e.to_string())
}

/// The next frame, or None once the other side has finished its stream.
pub async fn read_frame(recv: &mut RecvStream) -> Result<Option<Vec<u8>>, String> {
    let mut length = [0u8; 4];
    match recv.read_exact(&mut length).await {
        Ok(()) => {}
        Err(ReadExactError::FinishedEarly(0)) => return Ok(None),
        Err(e) => return Err(e.to_string()),
    }
    let length = u32::from_be_bytes(length) as usize;
    if length > MAX_FRAME {
        return Err(format!("a frame of {length} bytes"));
    }
    let mut frame = vec![0u8; length];
    recv.read_exact(&mut frame).await.map_err(|e| e.to_string())?;
    Ok(Some(frame))
}

/// A relay's certificate is checked against the one the site gives for it,
/// when it gives one; otherwise as any website's.
#[derive(Debug)]
struct Pinned {
    pinned: Arc<RwLock<Vec<Vec<u8>>>>,
    web: Arc<WebPkiServerVerifier>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if self.pinned.read().unwrap().iter().any(|c| c[..] == end_entity[..]) {
            return Ok(ServerCertVerified::assertion());
        }
        self.web
            .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relays_from_the_site() {
        let relays: Vec<P2pRelay> = serde_json::from_str(
            r#"[{"url":"https://turn.example:3341","quicPort":7842,"cert":"AQID"},{"url":"nonsense"},{"url":"ftp://x.example"}]"#,
        )
        .unwrap();
        assert_eq!(relays[0].quic_port, Some(7842));
        assert_eq!(relays[0].cert(), Some(vec![1, 2, 3]));
        assert!(relays[0].config().is_some());
        assert!(relays[1].url().is_none() && relays[2].url().is_none());
    }

    #[test]
    fn ways_to_dial() {
        let id = SecretKey::generate().public().to_string();
        let near = Dial {
            id: id.clone(),
            relay: None,
            addrs: vec![([192, 168, 1, 9], 4433).into()],
        };
        assert!(!near.far() && near.addr().is_some());
        let far = Dial {
            id,
            relay: Some("https://turn.example:3341".into()),
            addrs: vec![],
        };
        assert!(far.far() && far.addr().unwrap().addrs.iter().all(|a| a.is_relay()));
        let nowhere = Dial {
            id: "not a key".into(),
            relay: None,
            addrs: vec![([192, 168, 1, 9], 4433).into()],
        };
        assert!(nowhere.addr().is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn two_endpoints_on_one_network() {
        let bind = || P2p::bind(&[], Paths::Network);
        let (a, b) = (bind().await.unwrap(), bind().await.unwrap());
        assert_ne!(a.id(), b.id());
        assert_eq!(a.id().len(), 64);
        let to = Dial {
            id: b.id(),
            relay: None,
            addrs: vec![([127, 0, 0, 1], b.ports().0).into()],
        };
        let server = tokio::spawn(async move {
            let connection = b.accept().await.unwrap().await.unwrap();
            let theirs = their_id(&connection);
            let (mut send, mut recv) = connection.accept_bi().await.unwrap();
            let got = read_frame(&mut recv).await.unwrap().unwrap();
            write_frame(&mut send, got.iter().rev().copied().collect())
                .await
                .unwrap();
            send.finish().unwrap();
            let _ = connection.closed().await;
            theirs
        });
        let connection = a.connect(&to).await.unwrap();
        assert!(!relayed(&connection));
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        write_frame(&mut send, vec![1, 2, 3]).await.unwrap();
        assert_eq!(read_frame(&mut recv).await.unwrap(), Some(vec![3, 2, 1]));
        assert_eq!(read_frame(&mut recv).await.unwrap(), None);
        assert_eq!(their_id(&connection), to.id);
        connection.close(VarInt::from_u32(0), b"");
        assert_eq!(server.await.unwrap(), a.id());
    }
}
