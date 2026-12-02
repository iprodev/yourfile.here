//! This device's own relay (a TURN server), for the settings page: read from
//! what's typed or a setup link, checked, and used by every connection the
//! core makes from then on (yourfile_core::net::relay).

use std::time::Duration;

use flutter_rust_bridge::frb;
use yourfile_core::net::relay::{self as core, OwnRelay, RelayCheck as CoreCheck};

use crate::api::transfer::runtime;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayMode {
    /// When the devices can't connect directly: this relay first, then the site's.
    Alongside,
    /// The same, never the site's.
    Instead,
    /// Everything goes through it, even when a direct connection would work.
    Always,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelaySetting {
    pub urls: Vec<String>,
    pub username: String,
    pub password: String,
    pub mode: RelayMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayCheck {
    Works,
    /// It turned down the username or password.
    Refused,
    /// It didn't answer.
    Unreachable,
    /// None of its addresses is one the app can use (turn: over UDP).
    NoUdp,
}

impl From<RelaySetting> for OwnRelay {
    fn from(r: RelaySetting) -> Self {
        OwnRelay {
            urls: r.urls,
            username: r.username,
            credential: r.password,
            use_: match r.mode {
                RelayMode::Alongside => core::RelayUse::Alongside,
                RelayMode::Instead => core::RelayUse::Instead,
                RelayMode::Always => core::RelayUse::Always,
            },
        }
    }
}

impl From<OwnRelay> for RelaySetting {
    fn from(r: OwnRelay) -> Self {
        RelaySetting {
            urls: r.urls,
            username: r.username,
            password: r.credential,
            mode: match r.use_ {
                core::RelayUse::Alongside => RelayMode::Alongside,
                core::RelayUse::Instead => RelayMode::Instead,
                core::RelayUse::Always => RelayMode::Always,
            },
        }
    }
}

/// The addresses typed in, each with turn: if it had no scheme; None if any
/// isn't a relay's address.
#[frb(sync)]
pub fn relay_urls(text: String) -> Option<Vec<String>> {
    core::parse_urls(&text)
}

/// A whole setting from what was typed; None if something is missing or wrong.
#[frb(sync)]
pub fn relay_of(urls: String, username: String, password: String, mode: RelayMode) -> Option<RelaySetting> {
    let use_ = OwnRelay::from(RelaySetting {
        urls: Vec::new(),
        username: String::new(),
        password: String::new(),
        mode,
    })
    .use_;
    OwnRelay::new(&urls, &username, &password, use_).map(RelaySetting::from)
}

/// The relay a setup link carries (scanned or pasted), if it's one.
#[frb(sync)]
pub fn relay_from_link(text: String) -> Option<RelaySetting> {
    OwnRelay::from_setup_link(&text).map(RelaySetting::from)
}

/// A link that sets this relay up on another device, or in the web app.
#[frb(sync)]
pub fn relay_link(relay: RelaySetting, origin: String) -> String {
    OwnRelay::from(relay).setup_link(&origin)
}

/// Whether the app can use any of its addresses (turn: over UDP).
#[frb(sync)]
pub fn relay_usable(relay: RelaySetting) -> bool {
    core::usable(&relay.into())
}

/// Every connection made from now on uses this relay, or none.
#[frb(sync)]
pub fn use_relay(relay: Option<RelaySetting>) {
    core::set_own_relay(relay.map(OwnRelay::from));
}

/// Asks the relay for a session, as a connection would.
pub fn check_relay(relay: RelaySetting) -> RelayCheck {
    let relay = OwnRelay::from(relay);
    match runtime().block_on(core::check(&relay, Duration::from_secs(8))) {
        CoreCheck::Works => RelayCheck::Works,
        CoreCheck::Refused => RelayCheck::Refused,
        CoreCheck::Unreachable => RelayCheck::Unreachable,
        CoreCheck::NoUdp => RelayCheck::NoUdp,
    }
}
