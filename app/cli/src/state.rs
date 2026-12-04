//! What the app keeps between runs in a terminal: the devices it's paired
//! with, each pairing's key, its secret (when the two paired end to end) and
//! the other device's name. A JSON file (given with --state or
//! YOURFILE_STATE, else in the person's settings folder), readable by its
//! owner alone where the system has owners.

use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use yourfile_core::pairing::PairKey;

/// A device this one is paired with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pairing {
    pub key: String,
    pub name: String,
    /// The secret only the two devices know (base64url), when they paired
    /// end to end; none for a pairing made with an older version, whose files
    /// ask first.
    pub secret: Option<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct State {
    pub pairings: Vec<Pairing>,
}

impl State {
    /// What's kept at `path`; nothing yet if there's no file.
    pub fn load(path: &Path) -> std::io::Result<State> {
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(State::default()),
            Err(e) => return Err(e),
        };
        let value: Value =
            serde_json::from_str(&text).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let pairings = value["pairings"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|p| {
                        let key = p["key"].as_str().filter(|k| !k.is_empty())?;
                        Some(Pairing {
                            key: key.to_string(),
                            name: p["name"].as_str().unwrap_or_default().to_string(),
                            secret: p["secret"].as_str().map(str::to_string),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(State { pairings })
    }

    /// Keeps it at `path`: written beside it first, then put in its place,
    /// so a run that stops halfway leaves the old one.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(folder) = path.parent()
            && !folder.as_os_str().is_empty()
        {
            std::fs::create_dir_all(folder)?;
        }
        let pairings: Vec<Value> = self
            .pairings
            .iter()
            .map(|p| match &p.secret {
                Some(secret) => json!({"key": p.key, "name": p.name, "secret": secret}),
                None => json!({"key": p.key, "name": p.name}),
            })
            .collect();
        let mut text = serde_json::to_string_pretty(&json!({ "pairings": pairings }))?;
        text.push('\n');
        let mut beside = path.as_os_str().to_owned();
        beside.push(".new");
        let beside = PathBuf::from(beside);
        write_private(&beside, text.as_bytes())?;
        std::fs::rename(&beside, path)
    }

    /// Paired with one more device (or again, under a new name). Paired end
    /// to end (with a secret), it takes the place of one paired the old way
    /// with a device of that name.
    pub fn add(&mut self, key: String, name: String, secret: Option<String>) {
        let end_to_end = secret.is_some();
        self.pairings
            .retain(|p| p.key != key && !(end_to_end && p.secret.is_none() && p.name == name));
        self.pairings.push(Pairing { key, name, secret });
    }

    /// Forgets the pairings with the device of this name (any case), or every
    /// one for "all"; says how many went.
    pub fn forget(&mut self, which: &str) -> usize {
        let before = self.pairings.len();
        if which.eq_ignore_ascii_case("all") {
            self.pairings.clear();
        } else {
            self.pairings.retain(|p| !p.name.eq_ignore_ascii_case(which.trim()));
        }
        before - self.pairings.len()
    }

    /// The keys, in the order they're kept.
    #[cfg(test)]
    pub fn keys(&self) -> Vec<String> {
        self.pairings.iter().map(|p| p.key.clone()).collect()
    }

    /// The pairings as the core takes them: each key, and its secret.
    pub fn pairs(&self) -> Vec<PairKey> {
        self.pairings
            .iter()
            .map(|p| PairKey::kept(&p.key, p.secret.as_deref()))
            .collect()
    }
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::File::create(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Where it's kept when --state doesn't say: YOURFILE_STATE, else
/// yourfile.here/cli.json in the person's settings folder (%APPDATA% on
/// Windows, ~/Library/Application Support on macOS, $XDG_CONFIG_HOME or
/// ~/.config elsewhere). None where there's no such folder.
pub fn default_path() -> Option<PathBuf> {
    default_path_with(std::env::consts::OS, |key| std::env::var_os(key))
}

fn default_path_with(os: &str, var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let var = |key: &str| var(key).filter(|value| !value.is_empty()).map(PathBuf::from);
    if let Some(path) = var("YOURFILE_STATE") {
        return Some(path);
    }
    let base = match os {
        "windows" => var("APPDATA"),
        "macos" => var("HOME").map(|home| home.join("Library").join("Application Support")),
        _ => var("XDG_CONFIG_HOME").or_else(|| var("HOME").map(|home| home.join(".config"))),
    };
    base.map(|base| base.join("yourfile.here").join("cli.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("yourfile-state-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn nothing_kept_until_there_is_a_file() {
        let path = scratch("none").join("cli.json");
        assert_eq!(State::load(&path).unwrap(), State::default());
    }

    #[test]
    fn pairings_are_kept_and_forgotten() {
        let dir = scratch("kept");
        let path = dir.join("settings").join("cli.json");
        let mut state = State::default();
        state.add("k1".into(), "Phone".into(), None);
        state.add("k2".into(), "Laptop".into(), Some("c2VjcmV0".into()));
        // Paired again: one pairing, under the newer name.
        state.add("k1".into(), "My Phone".into(), None);
        state.save(&path).unwrap();
        let back = State::load(&path).unwrap();
        assert_eq!(back.keys(), ["k2", "k1"]);
        assert_eq!(back.pairings[1].name, "My Phone");
        assert_eq!(back.pairings[0].secret.as_deref(), Some("c2VjcmV0"));
        assert_eq!(back.pairings[1].secret, None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "readable by its owner alone");
        }
        assert!(!dir.join("settings").join("cli.json.new").exists());

        let mut state = back;
        assert_eq!(state.forget("nobody"), 0);
        assert_eq!(state.forget(" my phone "), 1);
        assert_eq!(state.keys(), ["k2"]);
        state.add("k3".into(), "Tablet".into(), None);
        assert_eq!(state.forget("ALL"), 2);
        assert!(state.pairings.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn paired_again_end_to_end_takes_the_old_pairings_place() {
        let secret = |n: u8| yourfile_core::pairing::secret_text(&[n; 32]);
        let mut state = State::default();
        state.add("old".into(), "Phone".into(), None);
        state.add("other".into(), "Laptop".into(), None);
        state.add("new".into(), "Phone".into(), Some(secret(1)));
        assert_eq!(state.keys(), ["other", "new"]);
        // One made end to end stays, whatever comes after.
        state.add("newer".into(), "Phone".into(), Some(secret(2)));
        assert_eq!(state.keys(), ["other", "new", "newer"]);
        // As the core takes them: a secret that isn't one is none.
        state.add("odd".into(), "Tablet".into(), Some("c2VjcmV0".into()));
        let pairs = state.pairs();
        let secrets: Vec<_> = pairs.iter().map(|p| p.secret).collect();
        assert_eq!(secrets, [None, Some([1; 32]), Some([2; 32]), None]);
    }

    #[test]
    fn a_broken_file_says_so() {
        let dir = scratch("broken");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cli.json");
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(State::load(&path).unwrap_err().kind(), std::io::ErrorKind::InvalidData);
        // Pairings without a key are left out.
        std::fs::write(
            &path,
            r#"{"pairings":[{"key":"","name":"x"},{"name":"y"},{"key":"k","name":"z"}]}"#,
        )
        .unwrap();
        assert_eq!(State::load(&path).unwrap().keys(), ["k"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn where_it_is_kept_by_default() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |key: &str| pairs.iter().find(|(k, _)| *k == key).map(|(_, v)| OsString::from(v))
        };
        let given = env(&[("YOURFILE_STATE", "/srv/state.json"), ("HOME", "/home/a")]);
        assert_eq!(default_path_with("linux", given), Some("/srv/state.json".into()));
        let xdg = env(&[("XDG_CONFIG_HOME", "/home/a/.cfg"), ("HOME", "/home/a")]);
        assert_eq!(
            default_path_with("linux", xdg),
            Some("/home/a/.cfg/yourfile.here/cli.json".into())
        );
        let home = env(&[("XDG_CONFIG_HOME", ""), ("HOME", "/home/a")]);
        assert_eq!(
            default_path_with("freebsd", home),
            Some("/home/a/.config/yourfile.here/cli.json".into())
        );
        let mac = env(&[("HOME", "/Users/a")]);
        assert_eq!(
            default_path_with("macos", mac),
            Some(PathBuf::from(
                "/Users/a/Library/Application Support/yourfile.here/cli.json"
            ))
        );
        let windows = env(&[("APPDATA", r"C:\Users\a\AppData\Roaming")]);
        assert_eq!(
            default_path_with("windows", windows),
            Some(
                PathBuf::from(r"C:\Users\a\AppData\Roaming")
                    .join("yourfile.here")
                    .join("cli.json")
            )
        );
        assert_eq!(default_path_with("linux", env(&[])), None);
    }
}
