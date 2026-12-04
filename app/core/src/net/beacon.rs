//! Finding another app by its address (docs/PROTOCOL.md, "Between two
//! apps"), for a network where apps don't find each other by themselves:
//! one that drops multicast, so mDNS (net/mdns.rs) never gets through.
//!
//! Each app answers on a UDP port ([`PORT`], or one of the next few when
//! that's taken) with what it announces over mDNS. An app that's told an
//! address asks there, and both then know each other: the asking side from
//! the answer, the answering side from the question, which carries the
//! asker's own announcement. Either connects over QUIC as usual, with the
//! key it was given. Only addresses on a local network are answered or asked:
//! private ones, and others on one of this device's own networks.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::net::UdpSocket;
use tokio::sync::oneshot;

use crate::net::mdns::{Announce, Found};
use crate::speaks::Speaks;

/// The port an app answers on, if it's free; otherwise one of the next few.
pub const PORT: u16 = 53318;
/// How many ports, from [`PORT`] on, an app may answer on (one per app on a device).
pub const PORTS: u16 = 4;

const ASK: &str = "yourfile-who";
const ANSWER: &str = "yourfile-here";
/// The largest message either side reads.
const MAX_MESSAGE: usize = 2048;
/// How long asking takes before it gives up, and when it asks again meanwhile.
const ASK_FOR: Duration = Duration::from_millis(2500);
const ASK_AGAIN: [Duration; 2] = [Duration::from_millis(600), Duration::from_millis(1400)];
/// At most this many answers in [`WINDOW`]: it's for a person typing an
/// address, and for apps asking again now and then.
const ANSWERS: usize = 40;
const WINDOW: Duration = Duration::from_secs(10);

/// Why asking found nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FindProblem {
    /// Not something an address can be read from.
    NotAnAddress,
    /// An address, but not one on a local network.
    NotLocal,
    /// No app answered there.
    NoAnswer,
    /// This app isn't answering or asking (nearby mode isn't running, or
    /// reaches other apps only through the relay).
    Unavailable,
}

/// The questions waiting for an answer: by address, the ports asked there.
type Waiting = Arc<Mutex<HashMap<IpAddr, Vec<(Vec<u16>, oneshot::Sender<Found>)>>>>;

/// Answering on the network, and asking. Dropping it stops both.
pub struct Beacon {
    socket: Arc<UdpSocket>,
    port: u16,
    me: Arc<Mutex<Announce>>,
    waiting: Waiting,
    task: tokio::task::JoinHandle<()>,
}

impl Beacon {
    /// Starts answering as `me`. `seen` hears of each app that asks here, and
    /// of each that answers this one's questions.
    pub async fn start(me: Announce, seen: impl Fn(Found) + Send + Sync + 'static) -> Result<Beacon, String> {
        let mut bound = None;
        for port in PORT..PORT + PORTS {
            if let Ok(socket) = UdpSocket::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, port))).await {
                bound = Some((socket, port));
                break;
            }
        }
        let (socket, port) = bound.ok_or("no free port")?;
        let socket = Arc::new(socket);
        let me = Arc::new(Mutex::new(me));
        let waiting: Waiting = Arc::default();
        let task = tokio::spawn(listen(socket.clone(), me.clone(), waiting.clone(), seen));
        Ok(Beacon {
            socket,
            port,
            me,
            waiting,
            task,
        })
    }

    /// The port it answers on.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Answers with a new name from now on.
    pub fn rename(&self, name: &str) {
        self.me.lock().unwrap().name = name.to_string();
    }

    /// Asks at an address what app is there. One without a port is asked at
    /// every port an app may answer on.
    pub async fn ask(&self, at: Target) -> Result<Found, FindProblem> {
        let ports: Vec<u16> = match at.port {
            Some(port) => vec![port],
            None => (PORT..PORT + PORTS).collect(),
        };
        let (tx, rx) = oneshot::channel();
        self.waiting
            .lock()
            .unwrap()
            .entry(at.ip)
            .or_default()
            .push((ports.clone(), tx));
        let question = message(ASK, &self.me.lock().unwrap());
        let send = |socket: Arc<UdpSocket>, question: Vec<u8>, ports: Vec<u16>, ip: IpAddr| async move {
            for port in ports {
                let _ = socket.send_to(&question, SocketAddr::new(ip, port)).await;
            }
        };
        let socket = self.socket.clone();
        let again = tokio::spawn({
            let (question, ports) = (question.clone(), ports.clone());
            async move {
                for wait in ASK_AGAIN {
                    tokio::time::sleep(wait).await;
                    send(socket.clone(), question.clone(), ports.clone(), at.ip).await;
                }
            }
        });
        send(self.socket.clone(), question, ports, at.ip).await;
        let answer = tokio::time::timeout(ASK_FOR, rx).await;
        again.abort();
        if let Some(asking) = self.waiting.lock().unwrap().get_mut(&at.ip) {
            asking.retain(|(_, tx)| !tx.is_closed());
        }
        match answer {
            Ok(Ok(found)) => Ok(found),
            _ => Err(FindProblem::NoAnswer),
        }
    }
}

impl Drop for Beacon {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// An address someone typed: an IPv4 address, or a name, and maybe a port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub ip: IpAddr,
    pub port: Option<u16>,
}

/// Reads an address as a person may type it: "192.168.1.20", with a port
/// ("192.168.1.20:53319"), in Persian or Arabic digits, or a name on the
/// network ("desk.local"). Only one on a local network will do.
pub async fn target(text: &str) -> Result<Target, FindProblem> {
    let text: String = text
        .trim()
        .chars()
        .map(|c| match c {
            '۰'..='۹' => char::from(b'0' + (c as u32 - '۰' as u32) as u8),
            '٠'..='٩' => char::from(b'0' + (c as u32 - '٠' as u32) as u8),
            '٫' | '۔' => '.',
            _ => c,
        })
        .filter(|c| !c.is_whitespace())
        .collect();
    if text.is_empty() || text.len() > 255 {
        return Err(FindProblem::NotAnAddress);
    }
    let (host, port) = match text.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') => {
            let port: u16 = port.parse().map_err(|_| FindProblem::NotAnAddress)?;
            if port == 0 {
                return Err(FindProblem::NotAnAddress);
            }
            (host.to_string(), Some(port))
        }
        _ => (text.clone(), None),
    };
    let ip = match host.parse::<Ipv4Addr>() {
        Ok(ip) => IpAddr::V4(ip),
        Err(_) => {
            // A name: anything with a letter in it, looked up as the system does.
            let named = host.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
                && host.chars().any(|c| c.is_ascii_alphabetic());
            if !named {
                return Err(FindProblem::NotAnAddress);
            }
            let looked = tokio::time::timeout(Duration::from_secs(3), tokio::net::lookup_host((host.as_str(), PORT)))
                .await
                .map_err(|_| FindProblem::NoAnswer)?
                .map_err(|_| FindProblem::NoAnswer)?;
            looked
                .map(|a| a.ip())
                .find(IpAddr::is_ipv4)
                .ok_or(FindProblem::NoAnswer)?
        }
    };
    if !local(ip) {
        return Err(FindProblem::NotLocal);
    }
    Ok(Target { ip, port })
}

/// Whether an address is on a local network: a private one (a home or
/// office network, a hotspot, a carrier's shared range), or one on the same
/// network as one of this device's own addresses.
pub fn local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            v4.is_private() || v4.is_loopback() || v4.is_link_local() || (a == 100 && (b & 0xc0) == 64) || on_link(ip)
        }
        IpAddr::V6(_) => false,
    }
}

/// Whether an address is on the same network as one of this device's own.
fn on_link(ip: IpAddr) -> bool {
    let IpAddr::V4(ip) = ip else { return false };
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .iter()
        .any(|i| match &i.addr {
            if_addrs::IfAddr::V4(own) => {
                let mask = u32::from(own.netmask);
                mask != 0 && u32::from(own.ip) & mask == u32::from(ip) & mask
            }
            _ => false,
        })
}

/// This device's addresses that another device on its network could type:
/// its IPv4 addresses on local networks, Wi-Fi and wired first, without
/// those of mobile data, VPNs and virtual machines.
pub fn own_addresses() -> Vec<Ipv4Addr> {
    let mut found: Vec<(u8, Ipv4Addr)> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v4) => Some((i.name.to_ascii_lowercase(), v4.ip)),
            _ => None,
        })
        .filter(|(name, ip)| {
            let [a, b, ..] = ip.octets();
            let skipped = [
                "rmnet",
                "ccmni",
                "v4-",
                "pdp",
                "tun",
                "utun",
                "ppp",
                "wg",
                "docker",
                "veth",
                "br-",
                "virbr",
                "vmnet",
                "vboxnet",
                "zt",
                "tailscale",
                "llw",
                "awdl",
            ];
            (ip.is_private() || (a == 100 && (b & 0xc0) == 64)) && !skipped.iter().any(|s| name.starts_with(s))
        })
        .map(|(name, ip)| {
            let first = ["wlan", "wl", "en", "eth", "wi-fi", "wifi", "ethernet", "ap", "swlan"];
            (u8::from(!first.iter().any(|s| name.starts_with(s))), ip)
        })
        .collect();
    found.sort();
    found.dedup_by_key(|(_, ip)| *ip);
    found.into_iter().map(|(_, ip)| ip).collect()
}

/// How an address is written for someone to type: without the port when it's [`PORT`].
pub fn written(ip: Ipv4Addr, port: u16) -> String {
    if port == PORT {
        ip.to_string()
    } else {
        format!("{ip}:{port}")
    }
}

fn message(kind: &str, me: &Announce) -> Vec<u8> {
    let speaks = Speaks::ours();
    let mut m = json!({
        "t": kind,
        "v": speaks.v,
        "caps": speaks.caps,
        "tag": me.tag,
        "id": me.id,
        "name": me.name,
        "device": me.device,
        "platform": me.platform,
        "port": me.port,
    });
    if let Some(port6) = me.port6 {
        m["port6"] = json!(port6);
    }
    m.to_string().into_bytes()
}

/// What another app said, as a device to show, reached at the address it
/// spoke from. `None` for anything that isn't a whole, sensible announcement.
fn found_of(value: &Value, from: SocketAddr) -> Option<Found> {
    let text = |key: &str| value[key].as_str().unwrap_or_default().to_string();
    let (tag, id) = (text("tag"), text("id"));
    let key = id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit());
    let port = value["port"]
        .as_u64()
        .filter(|p| (1..=u64::from(u16::MAX)).contains(p))? as u16;
    if tag.is_empty() || tag.len() > 64 || !key || !from.is_ipv4() {
        return None;
    }
    let v = value["v"].as_u64().filter(|v| *v >= 1).unwrap_or(1) as u32;
    let caps = value["caps"]
        .as_array()
        .map(|caps| {
            caps.iter()
                .filter_map(|c| c.as_str())
                .take(16)
                .map(|c| c.chars().take(32).collect())
                .collect()
        })
        .unwrap_or_default();
    Some(Found {
        tag,
        id: id.to_ascii_lowercase(),
        name: crate::nearby::clean_name(&text("name")),
        device: text("device").chars().take(16).collect(),
        platform: text("platform").chars().take(16).collect(),
        speaks: Speaks { v, caps },
        addrs: vec![SocketAddr::new(from.ip(), port)],
    })
}

async fn listen(
    socket: Arc<UdpSocket>,
    me: Arc<Mutex<Announce>>,
    waiting: Waiting,
    seen: impl Fn(Found) + Send + Sync,
) {
    let mut buffer = vec![0u8; MAX_MESSAGE];
    let mut answered: Vec<Instant> = Vec::new();
    loop {
        let Ok((len, from)) = socket.recv_from(&mut buffer).await else {
            // A send that failed shows up here on some systems: keep listening.
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        if !local(from.ip()) {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(&buffer[..len]) else {
            continue;
        };
        let own = me.lock().unwrap().tag.clone();
        let Some(found) = found_of(&value, from) else { continue };
        if found.tag == own {
            continue;
        }
        match value["t"].as_str() {
            Some(ASK) => {
                let now = Instant::now();
                answered.retain(|at| now.duration_since(*at) < WINDOW);
                if answered.len() >= ANSWERS {
                    continue;
                }
                answered.push(now);
                let answer = message(ANSWER, &me.lock().unwrap());
                let _ = socket.send_to(&answer, from).await;
                seen(found);
            }
            Some(ANSWER) => {
                // Only to a question this app asked there, at that port.
                let answered: Vec<oneshot::Sender<Found>> = {
                    let mut waiting = waiting.lock().unwrap();
                    let Some(asking) = waiting.get_mut(&from.ip()) else {
                        continue;
                    };
                    let (to, rest): (Vec<_>, Vec<_>) =
                        asking.drain(..).partition(|(ports, _)| ports.contains(&from.port()));
                    *asking = rest;
                    if asking.is_empty() {
                        waiting.remove(&from.ip());
                    }
                    to.into_iter().map(|(_, tx)| tx).collect()
                };
                if answered.is_empty() {
                    continue;
                }
                for tx in answered {
                    let _ = tx.send(found.clone());
                }
                seen(found);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn me(tag: &str, port: u16) -> Announce {
        Announce {
            tag: tag.into(),
            id: tag.repeat(64 / tag.len()),
            name: format!("Desk {tag}"),
            device: "desktop".into(),
            platform: "linux".into(),
            port,
            port6: None,
        }
    }

    #[tokio::test]
    async fn two_apps_find_each_other_by_address() {
        let (tx_a, mut seen_a) = tokio::sync::mpsc::unbounded_channel();
        let (tx_b, mut seen_b) = tokio::sync::mpsc::unbounded_channel();
        let a = Beacon::start(me("aaaa", 4001), move |f| {
            let _ = tx_a.send(f);
        })
        .await
        .unwrap();
        let b = Beacon::start(me("bbbb", 4002), move |f| {
            let _ = tx_b.send(f);
        })
        .await
        .unwrap();
        // Two apps on one device: the second answers on the next port.
        assert_ne!(a.port(), b.port());
        assert!((PORT..PORT + PORTS).contains(&a.port()) && (PORT..PORT + PORTS).contains(&b.port()));

        // Typed without a port: every port an app may answer on is asked.
        let at = target("127.0.0.1").await.unwrap();
        let other = a.ask(at).await.unwrap();
        // Its own question, to its own port, it doesn't answer.
        assert_eq!((other.tag.as_str(), other.name.as_str()), ("bbbb", "Desk bbbb"));
        assert_eq!(other.id, "bbbb".repeat(16));
        assert_eq!(other.addrs, [SocketAddr::from(([127, 0, 0, 1], 4002))]);
        assert_eq!(other.speaks, Speaks::ours());
        // The one asked heard of the one asking, with its port.
        let asker = seen_b.recv().await.unwrap();
        assert_eq!((asker.tag.as_str(), asker.addrs[0].port()), ("aaaa", 4001));
        // And the asking side was told too.
        assert_eq!(seen_a.recv().await.unwrap().tag, "bbbb");

        // A new name is what's answered from then on.
        b.rename("Kitchen");
        let renamed = a
            .ask(Target {
                ip: at.ip,
                port: Some(b.port()),
            })
            .await
            .unwrap();
        assert_eq!(renamed.name, "Kitchen");

        // Nobody there.
        let nobody = a
            .ask(Target {
                ip: at.ip,
                port: Some(PORT + PORTS + 7),
            })
            .await;
        assert_eq!(nobody.unwrap_err(), FindProblem::NoAnswer);
    }

    #[tokio::test]
    async fn addresses_as_people_type_them() {
        let ip = |s: &str| IpAddr::from(s.parse::<Ipv4Addr>().unwrap());
        assert_eq!(
            target(" 192.168.1.20 ").await,
            Ok(Target {
                ip: ip("192.168.1.20"),
                port: None
            })
        );
        assert_eq!(
            target("192.168.1.20:53319").await,
            Ok(Target {
                ip: ip("192.168.1.20"),
                port: Some(53319)
            })
        );
        assert_eq!(
            target("۱۹۲.۱۶۸.۱.۲۰").await,
            Ok(Target {
                ip: ip("192.168.1.20"),
                port: None
            })
        );
        assert_eq!(
            target("١٠٫٠٫٠٫٧").await,
            Ok(Target {
                ip: ip("10.0.0.7"),
                port: None
            })
        );
        assert_eq!(target("172.20.10.2").await.unwrap().ip, ip("172.20.10.2"));
        assert_eq!(target("8.8.8.8").await, Err(FindProblem::NotLocal));
        assert_eq!(target("").await, Err(FindProblem::NotAnAddress));
        assert_eq!(target("192.168.1.20:0").await, Err(FindProblem::NotAnAddress));
        assert_eq!(target("192.168.1.20:port").await, Err(FindProblem::NotAnAddress));
        assert_eq!(target("not an address!").await, Err(FindProblem::NotAnAddress));
        assert_eq!(target("fe80::1").await, Err(FindProblem::NotAnAddress));
        assert_eq!(target("localhost").await.map(|t| t.ip.is_loopback()), Ok(true));
    }

    #[test]
    fn written_for_typing() {
        let ip: Ipv4Addr = "192.168.1.20".parse().unwrap();
        assert_eq!(written(ip, PORT), "192.168.1.20");
        assert_eq!(written(ip, PORT + 1), "192.168.1.20:53319");
    }

    #[test]
    fn only_whole_announcements() {
        let from = SocketAddr::from(([192, 168, 1, 5], 50000));
        let good =
            json!({"t": ASK, "tag": "t1", "id": "ab".repeat(32), "name": "A", "port": 4433, "v": 1, "caps": ["quic"]});
        let found = found_of(&good, from).unwrap();
        assert_eq!(found.addrs, [SocketAddr::from(([192, 168, 1, 5], 4433))]);
        assert!(found.speaks.can("quic"));
        let mut bad = good.clone();
        bad["id"] = json!("not a key");
        assert!(found_of(&bad, from).is_none());
        let mut bad = good.clone();
        bad["port"] = json!(0);
        assert!(found_of(&bad, from).is_none());
        let mut bad = good;
        bad["tag"] = json!("");
        assert!(found_of(&bad, from).is_none());
    }
}
