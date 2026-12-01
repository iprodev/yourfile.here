//! Offers (docs/PROTOCOL.md, "Offer"), and the paths a receiver uses.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Error, utf16_prefix};

pub const MAX_FILES: usize = 1000;
pub const MAX_TEXT_CHARS: usize = 20_000;
/// Folders inside folders, at most.
const MAX_DEPTH: usize = 16;
/// JavaScript's largest exact integer: sizes are whole numbers up to it.
const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileEntry {
    /// The file's name, or for a file in a folder its path there: "Photos/2026/a.jpg".
    pub name: String,
    pub size: u64,
    #[serde(rename = "type")]
    pub mime: String,
    /// Milliseconds since 1970.
    #[serde(rename = "lastModified")]
    pub last_modified: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Offer {
    pub files: Vec<FileEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

impl Offer {
    pub fn total_size(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }

    /// The Offer frame's payload.
    pub fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("an offer is plain JSON")
    }
}

/// An offer as a receiver takes it: every path cleaned, and refused when it
/// isn't one (no files and no text, too many files, a size that isn't a
/// whole number of bytes, or sizes that add up past 2^53 − 1).
pub fn decode_offer(bytes: &[u8], now_ms: f64) -> Result<Offer, Error> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| Error::BadOffer("not JSON"))?;
    let list = raw
        .get("files")
        .and_then(Value::as_array)
        .ok_or(Error::BadOffer("no files list"))?;
    if list.len() > MAX_FILES {
        return Err(Error::BadOffer("too many files"));
    }
    let mut files = Vec::with_capacity(list.len());
    let mut total: u64 = 0;
    for f in list {
        let name = f
            .get("name")
            .and_then(Value::as_str)
            .ok_or(Error::BadOffer("a file without a name"))?;
        let size = f
            .get("size")
            .and_then(safe_size)
            .ok_or(Error::BadOffer("a size that isn't whole bytes"))?;
        total = total
            .checked_add(size)
            .filter(|t| *t <= MAX_SAFE)
            .ok_or(Error::BadOffer("too large"))?;
        let mime = f
            .get("type")
            .and_then(Value::as_str)
            .map(|t| utf16_prefix(t, 128))
            .unwrap_or("");
        let last_modified = f
            .get("lastModified")
            .and_then(Value::as_f64)
            .filter(|t| t.is_finite())
            .unwrap_or(now_ms);
        files.push(FileEntry {
            name: clean_file_path(name),
            size,
            mime: mime.to_string(),
            last_modified,
        });
    }
    let text = raw
        .get("text")
        .and_then(Value::as_str)
        .map(|t| utf16_prefix(t, MAX_TEXT_CHARS).to_string());
    if files.is_empty() && text.is_none() {
        return Err(Error::BadOffer("empty"));
    }
    Ok(Offer { files, text })
}

/// A whole, non-negative number of bytes up to 2^53 − 1.
fn safe_size(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return (n <= MAX_SAFE).then_some(n);
    }
    let n = value.as_f64()?;
    (n.is_finite() && n >= 0.0 && n.fract() == 0.0 && n <= MAX_SAFE as f64).then_some(n as u64)
}

/// Keeps a received name safe to use as a single path segment.
pub fn clean_file_name(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if c <= '\u{1f}' || c == '\u{7f}' || c == '/' || c == '\\' {
                '_'
            } else {
                c
            }
        })
        .collect();
    let dotted = if !replaced.is_empty() && replaced.chars().all(|c| c == '.') {
        "_".to_string()
    } else {
        replaced
    };
    let cleaned = utf16_prefix(js_trim(&dotted), 200);
    if cleaned.is_empty() {
        "file".to_string()
    } else {
        cleaned.to_string()
    }
}

/// Keeps a received path safe: each part a safe name, no "." or ".." to climb
/// out of the folder it's saved in, no empty parts, and not too deep (the
/// first 15 folders and the name).
pub fn clean_file_path(path: &str) -> String {
    let mut parts: Vec<&str> = path
        .split('/')
        .map(js_trim)
        .filter(|p| !p.is_empty() && *p != "." && *p != "..")
        .collect();
    if parts.len() > MAX_DEPTH {
        parts.drain(MAX_DEPTH - 1..parts.len() - 1);
    }
    let cleaned = parts.into_iter().map(clean_file_name).collect::<Vec<_>>().join("/");
    if cleaned.is_empty() {
        "file".to_string()
    } else {
        cleaned
    }
}

/// JavaScript's `trim()`: white space and line ends, which Rust's `trim()` also takes, plus U+FEFF.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}
