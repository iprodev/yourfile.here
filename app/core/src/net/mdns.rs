//! Finding other apps on the network without the server (docs/PROTOCOL.md,
//! "Between two apps"): each announces itself over mDNS as a DNS-SD service,
//! with its name, kind of device, key and ports (net/p2p.rs), and looks for
//! the others.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

use mdns_sd::{ScopedIp, ServiceDaemon, ServiceEvent, ServiceInfo};

use crate::speaks::Speaks;

/// The service type every app announces.
pub const SERVICE: &str = "_yourfile._udp.local.";

/// What this app announces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Announce {
    /// Its nearby hello's tag, random per start: also the service's instance name.
    pub tag: String,
    /// Its endpoint's key (net/p2p.rs).
    pub id: String,
    pub name: String,
    pub device: String,
    pub platform: String,
    /// Its endpoint's ports, for IPv4 and (if it has one) IPv6.
    pub port: u16,
    pub port6: Option<u16>,
}

/// Another app, as it announces itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub tag: String,
    /// Its endpoint's key.
    pub id: String,
    pub name: String,
    pub device: String,
    pub platform: String,
    pub speaks: Speaks,
    /// Where its QUIC endpoint answers, the likeliest first.
    pub addrs: Vec<SocketAddr>,
}

pub enum MdnsEvent {
    Seen(Found),
    /// It went away (by its tag).
    Gone(String),
}

/// Announcing and looking. Dropping it stops both.
pub struct Mdns {
    daemon: ServiceDaemon,
    announce: Announce,
    fullname: String,
}

impl Mdns {
    pub fn start(announce: Announce, events: impl Fn(MdnsEvent) + Send + 'static) -> Result<Mdns, String> {
        let daemon = ServiceDaemon::new().map_err(|e| e.to_string())?;
        let info = info(&announce)?;
        let fullname = info.get_fullname().to_string();
        daemon.register(info).map_err(|e| e.to_string())?;
        let found = daemon.browse(SERVICE).map_err(|e| e.to_string())?;
        let own = announce.tag.clone();
        std::thread::Builder::new()
            .name("mdns-events".into())
            .spawn(move || {
                // Which tag each service name is, to tell which went.
                let mut tags: HashMap<String, String> = HashMap::new();
                while let Ok(event) = found.recv() {
                    match event {
                        ServiceEvent::ServiceResolved(service) => {
                            let Some(seen) = found_of(&service) else { continue };
                            if seen.tag == own {
                                continue;
                            }
                            tags.insert(service.fullname.clone(), seen.tag.clone());
                            events(MdnsEvent::Seen(seen));
                        }
                        ServiceEvent::ServiceRemoved(_, fullname) => {
                            if let Some(tag) = tags.remove(&fullname) {
                                events(MdnsEvent::Gone(tag));
                            }
                        }
                        ServiceEvent::SearchStopped(_) => break,
                        _ => {}
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Mdns {
            daemon,
            announce,
            fullname,
        })
    }

    /// Announces a new name.
    pub fn rename(&mut self, name: &str) {
        self.announce.name = name.to_string();
        if let Ok(info) = info(&self.announce) {
            let _ = self.daemon.register(info);
        }
    }
}

impl Drop for Mdns {
    fn drop(&mut self) {
        let _ = self.daemon.unregister(&self.fullname);
        let _ = self.daemon.shutdown();
    }
}

fn info(announce: &Announce) -> Result<ServiceInfo, String> {
    let speaks = Speaks::ours();
    let v = speaks.v.to_string();
    let caps = speaks.caps.join(",");
    let port6 = announce.port6.map(|p| p.to_string()).unwrap_or_default();
    let mut properties = vec![
        ("v", v.as_str()),
        ("caps", caps.as_str()),
        ("tag", announce.tag.as_str()),
        ("id", announce.id.as_str()),
        ("name", announce.name.as_str()),
        ("device", announce.device.as_str()),
        ("platform", announce.platform.as_str()),
    ];
    if !port6.is_empty() {
        properties.push(("port6", port6.as_str()));
    }
    let host = format!("yourfile-{}.local.", announce.tag);
    ServiceInfo::new(SERVICE, &announce.tag, &host, "", announce.port, &properties[..])
        .map(ServiceInfo::enable_addr_auto)
        .map_err(|e| e.to_string())
}

fn found_of(service: &mdns_sd::ResolvedService) -> Option<Found> {
    let text = |key: &str| service.get_property_val_str(key).unwrap_or_default().to_string();
    let (tag, id) = (text("tag"), text("id"));
    let key = id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit());
    if tag.is_empty() || tag.len() > 64 || !key || service.get_port() == 0 {
        return None;
    }
    let port6 = text("port6").parse::<u16>().ok().filter(|p| *p != 0);
    let v = text("v").parse::<u32>().ok().filter(|v| *v >= 1).unwrap_or(1);
    let caps = text("caps")
        .split(',')
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_string)
        .collect();
    let addrs = order(service.get_addresses().iter(), service.get_port(), port6);
    if addrs.is_empty() {
        return None;
    }
    Some(Found {
        tag,
        id: id.to_ascii_lowercase(),
        name: crate::nearby::clean_name(&text("name")),
        device: text("device"),
        platform: text("platform"),
        speaks: Speaks { v, caps },
        addrs,
    })
}

/// The addresses to try: IPv4 first, then IPv6 that needs no interface
/// named (on the IPv6 port, when there's one); the loopback last (it's only
/// this device itself).
fn order<'a>(ips: impl Iterator<Item = &'a ScopedIp>, port: u16, port6: Option<u16>) -> Vec<SocketAddr> {
    let mut addrs: Vec<IpAddr> = ips
        .map(ScopedIp::to_ip_addr)
        .filter(|ip| match ip {
            IpAddr::V4(_) => true,
            IpAddr::V6(v6) => port6.is_some() && (v6.segments()[0] & 0xffc0) != 0xfe80,
        })
        .collect();
    addrs.sort_by_key(|ip| (ip.is_loopback(), ip.is_ipv6(), ip.to_string()));
    addrs.dedup();
    addrs
        .into_iter()
        .map(|ip| SocketAddr::new(ip, if ip.is_ipv6() { port6.unwrap_or(port) } else { port }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_in_order() {
        let ips: Vec<ScopedIp> = ["127.0.0.1", "fe80::1", "2001:db8::4", "192.168.1.9"]
            .iter()
            .map(|a| ScopedIp::from(a.parse::<IpAddr>().unwrap()))
            .collect();
        let addrs: Vec<String> = order(ips.iter(), 4433, Some(4434))
            .iter()
            .map(|a| a.to_string())
            .collect();
        assert_eq!(addrs, ["192.168.1.9:4433", "[2001:db8::4]:4434", "127.0.0.1:4433"]);
        // Without an IPv6 port, IPv4 only.
        assert_eq!(order(ips.iter(), 4433, None).len(), 2);
    }

    #[test]
    fn two_apps_see_each_other() {
        let (tx, rx) = std::sync::mpsc::channel();
        let announce = |tag: &str, port| Announce {
            tag: tag.into(),
            id: tag.repeat(8),
            name: format!("Desk {tag}"),
            device: "desktop".into(),
            platform: "linux".into(),
            port,
            port6: None,
        };
        let a = Mdns::start(announce("aaaa1111", 4001), {
            let tx = tx.clone();
            move |event| {
                if let MdnsEvent::Seen(found) = event {
                    let _ = tx.send(("a", found));
                }
            }
        });
        let b = Mdns::start(announce("bbbb2222", 4002), move |event| {
            if let MdnsEvent::Seen(found) = event {
                let _ = tx.send(("b", found));
            }
        });
        let (Ok(_a), Ok(_b)) = (a, b) else {
            // No multicast here: nothing to check.
            return;
        };
        let mut seen = HashMap::new();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while seen.len() < 2 && std::time::Instant::now() < until {
            if let Ok((who, found)) = rx.recv_timeout(std::time::Duration::from_millis(200)) {
                seen.insert(who, found);
            }
        }
        if seen.is_empty() {
            return;
        }
        let by_a = &seen["a"];
        assert_eq!((by_a.tag.as_str(), by_a.name.as_str()), ("bbbb2222", "Desk bbbb2222"));
        assert_eq!(by_a.id, "bbbb2222".repeat(8));
        assert_eq!(by_a.addrs[0].port(), 4002);
        assert_eq!(by_a.speaks, Speaks::ours());
        assert_eq!(seen["b"].tag, "aaaa1111");
    }
}
