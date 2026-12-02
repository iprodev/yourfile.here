//! QUIC between two apps (docs/PROTOCOL.md, "Between two apps"): one
//! endpoint per app that both listens and connects, a self-signed certificate
//! on each side (the client's too), and frames on one stream as
//! `[u32 length][frame]`. Neither side checks the other's certificate against
//! anything: the short code made from both fingerprints does that, as in
//! nearby mode.

use std::net::{SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{Connection, Endpoint, EndpointConfig, IdleTimeout, RecvStream, SendStream, TransportConfig, VarInt};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use sha2::{Digest, Sha256};

/// The application protocol both sides name in the handshake.
pub const ALPN: &[u8] = b"yourfile/1";
/// The largest frame either side takes.
pub const MAX_FRAME: usize = 1 << 20;
/// What a frame may hold: a Chunk of this much plaintext. There's no message
/// limit on a stream, so chunks are as large as the protocol allows.
pub const MAX_MESSAGE: usize = 256 * 1024;
/// How long a connection may take.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// This app's QUIC endpoint and its certificate.
pub struct Quic {
    endpoint: Endpoint,
    fingerprint: String,
}

impl Quic {
    /// Listens on a port of its own, on every interface (IPv6 too, where there is some).
    pub fn bind() -> Result<Quic, String> {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).map_err(|e| e.to_string())?;
        let cert = rcgen::CertificateParams::new(vec!["yourfile".into()])
            .and_then(|params| params.self_signed(&key))
            .map_err(|e| e.to_string())?;
        let der: CertificateDer<'static> = cert.der().clone();
        let fingerprint = fingerprint_of(&der);
        let private = || PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der()));
        let anyone = Arc::new(AnyCertificate(provider.clone()));

        let mut server = rustls::ServerConfig::builder_with_provider(provider.clone())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| e.to_string())?
            .with_client_cert_verifier(anyone.clone())
            .with_single_cert(vec![der.clone()], private())
            .map_err(|e| e.to_string())?;
        server.alpn_protocols = vec![ALPN.to_vec()];
        let mut client = rustls::ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| e.to_string())?
            .dangerous()
            .with_custom_certificate_verifier(anyone)
            .with_client_auth_cert(vec![der], private())
            .map_err(|e| e.to_string())?;
        client.alpn_protocols = vec![ALPN.to_vec()];

        let transport = Arc::new(transport());
        let mut server =
            quinn::ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(server).map_err(|e| e.to_string())?));
        server.transport_config(transport.clone());
        let mut client =
            quinn::ClientConfig::new(Arc::new(QuicClientConfig::try_from(client).map_err(|e| e.to_string())?));
        client.transport_config(transport);

        let socket = UdpSocket::bind("[::]:0")
            .or_else(|_| UdpSocket::bind("0.0.0.0:0"))
            .map_err(|e| e.to_string())?;
        let runtime = quinn::default_runtime().ok_or("no async runtime")?;
        let mut endpoint =
            Endpoint::new(EndpointConfig::default(), Some(server), socket, runtime).map_err(|e| e.to_string())?;
        endpoint.set_default_client_config(client);
        Ok(Quic { endpoint, fingerprint })
    }

    pub fn port(&self) -> u16 {
        self.endpoint.local_addr().map(|a| a.port()).unwrap_or(0)
    }

    /// This side's certificate fingerprint, as SDP writes one.
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    /// The next connection another app makes to this one.
    pub async fn accept(&self) -> Option<quinn::Incoming> {
        self.endpoint.accept().await
    }

    /// Connects to the first of `addrs` that answers.
    pub async fn connect(&self, addrs: &[SocketAddr]) -> Result<Connection, String> {
        let mut last = String::from("no address");
        for addr in addrs {
            let connecting = match self.endpoint.connect(*addr, "yourfile") {
                Ok(connecting) => connecting,
                Err(e) => {
                    last = e.to_string();
                    continue;
                }
            };
            match tokio::time::timeout(CONNECT_TIMEOUT, connecting).await {
                Ok(Ok(connection)) => return Ok(connection),
                Ok(Err(e)) => last = e.to_string(),
                Err(_) => last = format!("{addr} didn't answer"),
            }
        }
        Err(last)
    }

    pub fn close(&self) {
        self.endpoint.close(VarInt::from_u32(0), b"");
    }
}

fn transport() -> TransportConfig {
    let mut transport = TransportConfig::default();
    // Room for a fast local network's whole round trip, and then some.
    transport.stream_receive_window(VarInt::from_u32(32 << 20));
    transport.receive_window(VarInt::from_u32(64 << 20));
    transport.send_window(64 << 20);
    transport.max_concurrent_uni_streams(VarInt::from_u32(0));
    transport.max_concurrent_bidi_streams(VarInt::from_u32(4));
    transport.max_idle_timeout(IdleTimeout::try_from(Duration::from_secs(20)).ok());
    transport.keep_alive_interval(Some(Duration::from_secs(4)));
    transport
}

/// A certificate's fingerprint, as SDP's `a=fingerprint` writes it: `sha-256 AB:CD:…`.
pub fn fingerprint_of(der: &[u8]) -> String {
    let hash = Sha256::digest(der);
    let hex: Vec<String> = hash.iter().map(|b| format!("{b:02X}")).collect();
    format!("sha-256 {}", hex.join(":"))
}

/// The other side's certificate fingerprint on a connection.
pub fn their_fingerprint(connection: &Connection) -> Option<String> {
    let identity = connection.peer_identity()?;
    let certs = identity.downcast::<Vec<CertificateDer<'static>>>().ok()?;
    certs.first().map(|cert| fingerprint_of(cert))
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
        Err(quinn::ReadExactError::FinishedEarly(0)) => return Ok(None),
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

/// Takes any certificate: the short code is what's checked (see the top).
#[derive(Debug)]
struct AnyCertificate(Arc<CryptoProvider>);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

impl ClientCertVerifier for AnyCertificate {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn two_endpoints_talk_and_see_each_others_certificates() {
        let (a, b) = (Quic::bind().unwrap(), Quic::bind().unwrap());
        assert_ne!(a.fingerprint(), b.fingerprint());
        assert!(a.fingerprint().starts_with("sha-256 ") && a.fingerprint().len() == 8 + 32 * 3 - 1);
        let addr: SocketAddr = ([127, 0, 0, 1], b.port()).into();
        let server = tokio::spawn(async move {
            let connection = b.accept().await.unwrap().await.unwrap();
            let theirs = their_fingerprint(&connection).unwrap();
            let (mut send, mut recv) = connection.accept_bi().await.unwrap();
            let got = read_frame(&mut recv).await.unwrap().unwrap();
            write_frame(&mut send, got.iter().rev().copied().collect())
                .await
                .unwrap();
            send.finish().unwrap();
            let _ = connection.closed().await;
            (theirs, b.fingerprint().to_string())
        });
        let connection = a.connect(&[addr]).await.unwrap();
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        write_frame(&mut send, vec![1, 2, 3]).await.unwrap();
        assert_eq!(read_frame(&mut recv).await.unwrap(), Some(vec![3, 2, 1]));
        assert_eq!(read_frame(&mut recv).await.unwrap(), None);
        let server_print = their_fingerprint(&connection).unwrap();
        connection.close(VarInt::from_u32(0), b"");
        let (client_print, own) = server.await.unwrap();
        assert_eq!(client_print, a.fingerprint());
        assert_eq!(server_print, own);
    }
}
