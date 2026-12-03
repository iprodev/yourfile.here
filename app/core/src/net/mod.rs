//! The connection: the server's signaling socket ([`socket`]), its ICE
//! servers ([`ice`]), and a WebRTC connection that tries without the relay
//! first ([`peer`]), as the web app's `lib/signaling.ts` and `lib/rtc.ts` do.

pub mod addresses;
pub mod beacon;
pub mod ice;
pub mod lanes;
pub mod mdns;
pub mod p2p;
pub mod peer;
pub mod relay;
pub mod sending;
pub mod socket;

/// The site's address as given ("https://yourfile.here", or a copy's), without a slash at the end.
pub fn origin_of(site: &str) -> String {
    site.trim().trim_end_matches('/').to_string()
}
