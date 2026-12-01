//! Share links: `https://yourfile.here/<code>#<key>` (docs/PROTOCOL.md, "Two modes").

use base64::Engine;
use base64::alphabet::URL_SAFE;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};

use crate::Error;
use crate::crypto::LINK_KEY_BYTES;

/// base64url, padded or not, as the web app reads it.
const BASE64URL: GeneralPurpose = GeneralPurpose::new(
    &URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    /// The site that made it, such as "https://yourfile.here".
    pub origin: String,
    /// Lower case, 3 to 12 letters and digits.
    pub code: String,
    pub key: [u8; LINK_KEY_BYTES],
}

impl Link {
    pub fn url(&self) -> String {
        format!("{}/{}#{}", self.origin, self.code, encode_link_key(&self.key))
    }
}

pub fn encode_link_key(key: &[u8; LINK_KEY_BYTES]) -> String {
    BASE64URL.encode(key)
}

/// A link key: 16 bytes in base64url (plain base64's `+` and `/` also do, as in the web app).
pub fn decode_link_key(text: &str) -> Result<[u8; LINK_KEY_BYTES], Error> {
    let text = text.replace('+', "-").replace('/', "_");
    let bytes = BASE64URL
        .decode(text)
        .map_err(|_| Error::BadLink("key isn't base64url"))?;
    bytes.try_into().map_err(|_| Error::BadLink("key isn't 16 bytes"))
}

/// A share link, from any copy of the site: http(s), one path segment of 3 to
/// 12 letters and digits (a trailing slash is fine), and the key after `#`.
pub fn parse_link(url: &str) -> Result<Link, Error> {
    let url = url.trim();
    let (rest, key) = url.split_once('#').ok_or(Error::BadLink("no key after #"))?;
    let after_scheme = rest
        .strip_prefix("https://")
        .or_else(|| rest.strip_prefix("http://"))
        .ok_or(Error::BadLink("not http(s)"))?;
    let (host, path) = after_scheme.split_once('/').ok_or(Error::BadLink("no code"))?;
    if host.is_empty() {
        return Err(Error::BadLink("no host"));
    }
    let path = path.split('?').next().unwrap_or("");
    let code = path.strip_suffix('/').unwrap_or(path).to_ascii_lowercase();
    if !(3..=12).contains(&code.len()) || !code.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(Error::BadLink("not a link's code"));
    }
    let origin = format!("{}{}", &rest[..rest.len() - after_scheme.len()], host);
    Ok(Link {
        origin,
        code,
        key: decode_link_key(key)?,
    })
}
