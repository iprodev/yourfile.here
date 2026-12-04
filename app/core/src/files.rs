//! Files on disk: what's sent ([`DiskFiles`]), and a folder to receive into
//! ([`FolderSink`]).

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::offer::{FileEntry, MAX_FILES};
use crate::transfer::{Sink, Source};

/// Left out of a folder: files the system keeps there for itself (as the web app does with a dropped folder).
const SYSTEM_FILES: [&str; 3] = [".ds_store", "thumbs.db", "desktop.ini"];
/// Files kept open at once while sending.
const OPEN_FILES: usize = 8;

/// Files on disk to send, each with the path the receiver sees: a file picked
/// on its own is its name, a file in a picked folder is its path from the
/// folder up ("Trip/Day 1/beach.raw"), as the web app's folder picker does.
pub struct DiskFiles {
    places: Vec<Place>,
    entries: Vec<FileEntry>,
    open: Mutex<VecDeque<(usize, Arc<File>)>>,
}

/// Something picked to send.
pub enum Pick {
    /// A file, or a folder with everything in it, by its path.
    Path(PathBuf),
    /// A file that's already open, with the name it goes by: how a phone
    /// hands over what was picked from another app, which has no path.
    Open { file: File, name: String },
}

/// Where a file's bytes are read from.
enum Place {
    Path(PathBuf),
    /// Open for as long as it's being sent.
    Open(Arc<File>),
}

impl DiskFiles {
    pub fn open(paths: &[PathBuf]) -> io::Result<DiskFiles> {
        DiskFiles::pick(paths.iter().cloned().map(Pick::Path).collect())
    }

    /// What was picked, in that order. A folder is walked; an open file has
    /// to be one that can be read from anywhere in it (not a pipe).
    pub fn pick(picks: Vec<Pick>) -> io::Result<DiskFiles> {
        let mut files = DiskFiles {
            places: Vec::new(),
            entries: Vec::new(),
            open: Mutex::new(VecDeque::new()),
        };
        for pick in picks {
            match pick {
                Pick::Path(path) => {
                    let meta = fs::metadata(&path)?;
                    let name = file_name(&path)?;
                    if meta.is_dir() {
                        files.walk(&path, &name)?;
                    } else {
                        files.add(Place::Path(path), name, &meta)?;
                    }
                }
                Pick::Open { file, name } => {
                    let meta = file.metadata()?;
                    if !meta.is_file() {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "not a file that can be read in parts",
                        ));
                    }
                    files.add(Place::Open(Arc::new(file)), name, &meta)?;
                }
            }
        }
        Ok(files)
    }

    pub fn entries(&self) -> &[FileEntry] {
        &self.entries
    }

    fn walk(&mut self, dir: &Path, prefix: &str) -> io::Result<()> {
        let mut children: Vec<_> = fs::read_dir(dir)?.collect::<Result<_, _>>()?;
        children.sort_by_key(|e| e.file_name());
        for child in children {
            let name = child.file_name().to_string_lossy().into_owned();
            let path = child.path();
            // Not into a folder that's a link: it could lead back up.
            if child.file_type()?.is_dir() {
                self.walk(&path, &format!("{prefix}/{name}"))?;
                continue;
            }
            if SYSTEM_FILES.contains(&name.to_lowercase().as_str()) {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.is_file() {
                self.add(Place::Path(path), format!("{prefix}/{name}"), &meta)?;
            }
        }
        Ok(())
    }

    fn add(&mut self, place: Place, name: String, meta: &fs::Metadata) -> io::Result<()> {
        if self.entries.len() >= MAX_FILES {
            return Err(io::Error::other(format!("more than {MAX_FILES} files")));
        }
        let last_modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or_else(crate::now_ms, |d| d.as_millis() as f64);
        self.entries.push(FileEntry {
            mime: type_of(&name).to_string(),
            name,
            size: meta.len(),
            last_modified,
        });
        self.places.push(place);
        Ok(())
    }

    fn handle(&self, index: usize) -> io::Result<Arc<File>> {
        let path = match &self.places[index] {
            Place::Open(file) => return Ok(file.clone()),
            Place::Path(path) => path,
        };
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, file)) = open.iter().find(|(i, _)| *i == index) {
            return Ok(file.clone());
        }
        let file = Arc::new(File::open(path)?);
        if open.len() >= OPEN_FILES {
            open.pop_front();
        }
        open.push_back((index, file.clone()));
        Ok(file)
    }
}

impl Source for DiskFiles {
    fn read_at(&self, index: usize, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        read_exact_at(&*self.handle(index)?, buf, offset)
    }
}

#[cfg(unix)]
fn read_exact_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, buf, offset)
}

#[cfg(windows)]
fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        match file.seek_read(buf, offset)? {
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            n => {
                buf = &mut buf[n..];
                offset += n as u64;
            }
        }
    }
    Ok(())
}

fn file_name(path: &Path) -> io::Result<String> {
    if let Some(name) = path.file_name() {
        return Ok(name.to_string_lossy().into_owned());
    }
    // A path like "." or "dir/..": the name of the folder it is.
    let full = fs::canonicalize(path)?;
    Ok(full
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into()))
}

/// The type a browser would give a file of this name; empty when it wouldn't know.
pub fn type_of(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "m4v" => "video/x-m4v",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        _ => "",
    }
}

/// What's kept free on a disk beyond what arrives: a phone or a computer
/// whose disk is full stops working well, and so does what's being saved.
pub const KEEP_FREE: u64 = 64 * 1024 * 1024;

/// The bytes free for this user on the disk a folder is on (or would be:
/// the nearest folder up that's there), if the system says.
pub fn free_space(folder: &Path) -> Option<u64> {
    let mut at = Some(folder);
    while let Some(dir) = at {
        if dir.is_dir() {
            return fs4::available_space(dir).ok();
        }
        at = dir.parent().filter(|p| !p.as_os_str().is_empty());
    }
    fs4::available_space(".").ok()
}

/// Whether `bytes` fit in a folder with [`KEEP_FREE`] to spare: if it can't
/// be told, they're taken to fit (writing fails later if they don't).
pub fn room_for(folder: &Path, bytes: u64) -> Result<(), NoRoom> {
    match free_space(folder) {
        Some(free) if free < bytes.saturating_add(KEEP_FREE) => Err(NoRoom { free, needed: bytes }),
        _ => Ok(()),
    }
}

/// Not enough room on the disk: what's free, and what it would take.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoRoom {
    pub free: u64,
    pub needed: u64,
}

/// Saves what arrives into a folder, keeping the folders it was sent in.
/// Each file is written under a temporary name (`.part` added) and gets its
/// own once it's complete; a name already taken gets a number, "a (1).jpg".
pub struct FolderSink {
    root: PathBuf,
    current: Option<Writing>,
    saved: Vec<PathBuf>,
}

struct Writing {
    part: PathBuf,
    path: PathBuf,
    out: BufWriter<File>,
}

impl FolderSink {
    pub fn new(root: impl Into<PathBuf>) -> io::Result<FolderSink> {
        let root = root.into();
        fs::create_dir_all(&root)?;
        Ok(FolderSink {
            root,
            current: None,
            saved: Vec::new(),
        })
    }

    /// The files saved so far, where they are.
    pub fn saved(&self) -> &[PathBuf] {
        &self.saved
    }

    /// A shared handle, so the files saved can be read after the sink is handed over.
    pub fn shared(self) -> SharedSink {
        SharedSink(Arc::new(Mutex::new(self)))
    }
}

impl Sink for FolderSink {
    fn start_file(&mut self, _index: usize, entry: &FileEntry) -> io::Result<()> {
        // The path was cleaned when the offer came (offer::clean_file_path):
        // no empty, "." or ".." parts. This also keeps it to names every system takes.
        let parts: Vec<String> = entry.name.split('/').map(portable_name).collect();
        let (base, folders) = parts.split_last().expect("split gives at least one part");
        let mut dir = self.root.clone();
        for folder in folders {
            dir.push(folder);
        }
        fs::create_dir_all(&dir)?;
        for n in 0..1000 {
            let path = dir.join(if n == 0 { base.clone() } else { with_suffix(base, n) });
            let part = with_extension(&path, "part");
            if path.exists() {
                continue;
            }
            match OpenOptions::new().write(true).create_new(true).open(&part) {
                Ok(file) => {
                    self.current = Some(Writing {
                        part,
                        path,
                        out: BufWriter::with_capacity(1 << 20, file),
                    });
                    return Ok(());
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(io::Error::other("no free file name"))
    }

    fn write(&mut self, data: &[u8]) -> io::Result<()> {
        match self.current.as_mut() {
            Some(w) => w.out.write_all(data),
            None => Err(io::Error::other("no file open")),
        }
    }

    fn end_file(&mut self) -> io::Result<()> {
        let Some(mut w) = self.current.take() else {
            return Err(io::Error::other("no file open"));
        };
        w.out.flush()?;
        drop(w.out);
        fs::rename(&w.part, &w.path)?;
        self.saved.push(w.path);
        Ok(())
    }

    fn finish(&mut self) -> io::Result<()> {
        Ok(())
    }

    fn abort(&mut self) {
        if let Some(w) = self.current.take() {
            drop(w.out);
            let _ = fs::remove_file(&w.part);
        }
    }
}

/// A [`FolderSink`] that can be looked at while a transfer has it.
#[derive(Clone)]
pub struct SharedSink(pub Arc<Mutex<FolderSink>>);

impl SharedSink {
    pub fn saved(&self) -> Vec<PathBuf> {
        self.lock().saved.clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, FolderSink> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Sink for SharedSink {
    fn start_file(&mut self, index: usize, entry: &FileEntry) -> io::Result<()> {
        self.lock().start_file(index, entry)
    }
    fn write(&mut self, data: &[u8]) -> io::Result<()> {
        self.lock().write(data)
    }
    fn end_file(&mut self) -> io::Result<()> {
        self.lock().end_file()
    }
    fn finish(&mut self) -> io::Result<()> {
        self.lock().finish()
    }
    fn abort(&mut self) {
        self.lock().abort()
    }
}

/// "a.txt" → "a.txt.part".
fn with_extension(path: &Path, ext: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".");
    name.push(ext);
    path.with_file_name(name)
}

/// "photo.jpg", 2 → "photo (2).jpg", as the web app numbers names.
pub fn with_suffix(name: &str, n: usize) -> String {
    match name.rfind('.') {
        Some(dot) if dot > 0 => format!("{} ({n}){}", &name[..dot], &name[dot..]),
        _ => format!("{name} ({n})"),
    }
}

/// A name every system takes (the web app's `portableName`): no characters
/// Windows refuses or controls, no dots or spaces at the ends, none of the
/// names Windows keeps for devices, and no file types it would run.
pub fn portable_name(name: &str) -> String {
    let replaced: String = name
        .chars()
        .filter_map(|c| match c {
            '\u{200c}' => Some(' '),
            '"' | '*' | '/' | ':' | '<' | '>' | '?' | '\\' | '|' => Some('_'),
            c if c.is_control() || is_format(c) => None,
            c => Some(c),
        })
        .collect();
    let trimmed = replaced.trim_matches(|c: char| c.is_whitespace() || c == '.' || c == '~');
    let mut out = trimmed.to_string();
    let lower = out.to_lowercase();
    let class_id = lower.rfind(".{").is_some_and(|at| {
        let rest = &lower[at + 2..];
        rest.ends_with('}') && !rest[..rest.len() - 1].contains('}')
    });
    if class_id || [".lnk", ".scf", ".url"].iter().any(|ext| lower.ends_with(ext)) {
        out.push('_');
    }
    let stem = lower.split('.').next().unwrap_or("");
    let device = matches!(stem, "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    if device {
        out.insert(0, '_');
    }
    if out.is_empty() { "file".into() } else { out }
}

/// Unicode's "format" characters (Cf): invisible marks such as a direction override.
fn is_format(c: char) -> bool {
    matches!(c,
        '\u{00ad}' | '\u{0600}'..='\u{0605}' | '\u{061c}' | '\u{06dd}' | '\u{070f}' | '\u{0890}'..='\u{0891}'
        | '\u{08e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}'
        | '\u{2066}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}'
        | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}'
        | '\u{e0020}'..='\u{e007f}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_on_the_disk() {
        let dir = std::env::temp_dir();
        let free = free_space(&dir).expect("the system says what's free");
        assert!(free > 0);
        // A folder not made yet: the disk of the nearest one that is.
        let later = dir.join("yourfile-not-yet").join("deeper");
        let there = free_space(&later).expect("the disk of a folder up");
        // The same disk (what else is written meanwhile aside).
        assert!(there.abs_diff(free) < KEEP_FREE);
        assert!(room_for(&dir, 1).is_ok() || free < KEEP_FREE);
        let too_much = room_for(&later, u64::MAX).unwrap_err();
        assert_eq!(too_much.needed, u64::MAX);
        assert!(too_much.free > 0);
    }

    #[test]
    fn a_file_already_open() {
        let root = std::env::temp_dir().join(format!("yourfile-open-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), b"0123456789").unwrap();
        fs::write(root.join("b.bin"), b"abcdef").unwrap();
        let open = File::open(root.join("a.txt")).unwrap();
        // The path can go: the file is read through what's open.
        fs::remove_file(root.join("a.txt")).unwrap();
        let files = DiskFiles::pick(vec![
            Pick::Open {
                file: open,
                name: "Holiday.txt".into(),
            },
            Pick::Path(root.join("b.bin")),
        ])
        .unwrap();
        let names: Vec<_> = files.entries().iter().map(|e| (e.name.as_str(), e.size)).collect();
        assert_eq!(names, [("Holiday.txt", 10), ("b.bin", 6)]);
        assert_eq!(files.entries()[0].mime, "text/plain");
        let mut buf = [0u8; 4];
        files.read_at(0, 3, &mut buf).unwrap();
        assert_eq!(&buf, b"3456");
        files.read_at(1, 2, &mut buf).unwrap();
        assert_eq!(&buf, b"cdef");
        // A folder isn't a file that's open.
        let dir = File::open(&root).unwrap();
        assert!(
            DiskFiles::pick(vec![Pick::Open {
                file: dir,
                name: "x".into()
            }])
            .is_err()
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn portable_names() {
        assert_eq!(portable_name("a:b?.txt"), "a_b_.txt");
        assert_eq!(portable_name("  .hidden. "), "hidden");
        assert_eq!(portable_name("con.txt"), "_con.txt");
        assert_eq!(portable_name("COM1"), "_COM1");
        assert_eq!(portable_name("comet.txt"), "comet.txt");
        assert_eq!(portable_name("x.lnk"), "x.lnk_");
        assert_eq!(portable_name("می\u{200c}خواهم"), "می خواهم");
        assert_eq!(portable_name("a\u{202e}b"), "ab");
        assert_eq!(portable_name("..."), "file");
    }

    #[test]
    fn suffixes() {
        assert_eq!(with_suffix("photo.jpg", 2), "photo (2).jpg");
        assert_eq!(with_suffix(".env", 1), ".env (1)");
        assert_eq!(with_suffix("notes", 3), "notes (3)");
    }

    #[test]
    fn folders_and_taken_names() {
        let root = std::env::temp_dir().join(format!("yourfile-sink-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let entry = |name: &str| FileEntry {
            name: name.into(),
            size: 2,
            mime: String::new(),
            last_modified: 0.0,
        };
        let mut sink = FolderSink::new(&root).unwrap();
        for name in ["Trip/Day 1/a.txt", "Trip/Day 1/a.txt", "b.txt"] {
            sink.start_file(0, &entry(name)).unwrap();
            sink.write(b"hi").unwrap();
            sink.end_file().unwrap();
        }
        sink.start_file(0, &entry("c.txt")).unwrap();
        sink.write(b"h").unwrap();
        sink.abort();
        let saved: Vec<_> = sink
            .saved()
            .iter()
            .map(|p| p.strip_prefix(&root).unwrap().to_owned())
            .collect();
        assert_eq!(
            saved,
            [
                PathBuf::from("Trip/Day 1/a.txt"),
                PathBuf::from("Trip/Day 1/a (1).txt"),
                PathBuf::from("b.txt")
            ]
        );
        assert!(!root.join("c.txt").exists() && !root.join("c.txt.part").exists());
        fs::remove_dir_all(&root).unwrap();
    }
}
