//! Link mode for the interface: share files with a link, and receive what a
//! link offers. Each is a handle made first and then run, which gives the
//! interface a stream of what happens until it ends.
//!
//! Everything here is plain data (no enum carries fields), so the Dart side
//! is plain classes too.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use flutter_rust_bridge::frb;
use tokio::runtime::Runtime;
use tokio::sync::mpsc;
use yourfile_core::files::{DiskFiles, FolderSink, Pick, SharedSink};
use yourfile_core::link::{parse_link, Link};
use yourfile_core::offer::{FileEntry, Offer, MAX_TEXT_CHARS};
use yourfile_core::receive::{self, ReceiveError, Receiving, WaitingFor};
use yourfile_core::share::{self, PeerPhase, PeerState, ShareError, Sharing};

use crate::frb_generated::StreamSink;

/// The core's tasks run here, whatever thread the interface calls from.
pub(crate) fn runtime() -> &'static Runtime {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("yourfile-core")
            .build()
            .expect("a runtime for the core")
    })
}

/// One file of an offer: its name (or its path in a folder that was sent), size and type.
#[derive(Debug, Clone)]
pub struct OfferedFile {
    pub name: String,
    pub size: i64,
    pub mime: String,
}

impl From<&FileEntry> for OfferedFile {
    fn from(entry: &FileEntry) -> Self {
        OfferedFile {
            name: entry.name.clone(),
            size: entry.size as i64,
            mime: entry.mime.clone(),
        }
    }
}

/// Something picked to send. Either a path on this device (a file, or a
/// folder with everything in it), or, where what's picked has no path (a
/// phone's file picker, or another app sharing to this one), a file
/// descriptor already open on it (`fd` 0 or more) and the name it goes by.
/// The descriptor is the core's from here on: it closes it.
#[derive(Debug, Clone)]
pub struct SendItem {
    pub path: String,
    pub fd: i32,
    pub name: String,
}

/// Reads what's to be sent, checked: the offer, and the files it's read from.
pub(crate) fn read_items(items: Vec<SendItem>, text: Option<String>) -> Result<(Offer, DiskFiles), ShareProblem> {
    // Every descriptor is taken first, so that none is left open when
    // something else about the request is wrong.
    let picks: Vec<Option<Pick>> = items.into_iter().map(pick_of).collect();
    if picks.is_empty() && text.is_none() {
        return Err(ShareProblem::Empty);
    }
    if text.as_ref().is_some_and(|t| t.encode_utf16().count() > MAX_TEXT_CHARS) {
        return Err(ShareProblem::TextTooLong);
    }
    let picks: Vec<Pick> = picks
        .into_iter()
        .collect::<Option<_>>()
        .ok_or(ShareProblem::Unreadable)?;
    let files = DiskFiles::pick(picks).map_err(|e| {
        if e.kind() == std::io::ErrorKind::Other {
            ShareProblem::TooManyFiles
        } else {
            ShareProblem::Unreadable
        }
    })?;
    if files.entries().is_empty() && text.is_none() {
        return Err(ShareProblem::Empty);
    }
    let offer = Offer {
        files: files.entries().to_vec(),
        text,
    };
    Ok((offer, files))
}

#[cfg(unix)]
fn pick_of(item: SendItem) -> Option<Pick> {
    use std::os::fd::FromRawFd;
    if item.fd < 0 {
        return Some(Pick::Path(PathBuf::from(item.path)));
    }
    // Safe: the interface gives a descriptor it opened for this and lets go of.
    let file = unsafe { std::fs::File::from_raw_fd(item.fd) };
    Some(Pick::Open { file, name: item.name })
}

#[cfg(not(unix))]
fn pick_of(item: SendItem) -> Option<Pick> {
    (item.fd < 0).then(|| Pick::Path(PathBuf::from(item.path)))
}

// ---- Sharing

/// Why a share couldn't be made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareProblem {
    /// Nothing to send.
    Empty,
    /// More files than one transfer takes.
    TooManyFiles,
    /// The message is longer than one may be.
    TextTooLong,
    /// A file couldn't be read.
    Unreadable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareEvent {
    /// The link is ready (`link`).
    Link,
    /// The connection to the server dropped; the link waits for it.
    Reconnecting,
    /// It's back.
    Reconnected,
    /// Someone who opened the link, as they are now (`recipient`).
    Recipient,
    /// The link stopped working (`failure`, and for a refusal the server's `reason`).
    Failed,
    /// Nothing more comes: it was stopped, or it failed.
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecipientPhase {
    Connecting,
    /// Connected; waiting for them to accept.
    Waiting,
    Sending,
    Delivered,
    Failed,
    /// They went away, or declined.
    Left,
}

#[derive(Debug, Clone)]
pub struct Recipient {
    pub id: String,
    pub phase: RecipientPhase,
    /// Bytes they've written.
    pub confirmed: i64,
    /// Bytes that have reached them, written or not yet: for their speed.
    pub arrived: i64,
    pub total: i64,
    /// The connection to them dropped and is being brought back.
    pub reconnecting: bool,
}

impl From<PeerState> for Recipient {
    fn from(peer: PeerState) -> Self {
        Recipient {
            id: peer.id,
            phase: match peer.phase {
                PeerPhase::Connecting => RecipientPhase::Connecting,
                PeerPhase::Waiting => RecipientPhase::Waiting,
                PeerPhase::Sending => RecipientPhase::Sending,
                PeerPhase::Delivered => RecipientPhase::Delivered,
                PeerPhase::Failed => RecipientPhase::Failed,
                PeerPhase::Left => RecipientPhase::Left,
            },
            confirmed: peer.confirmed as i64,
            arrived: peer.arrived as i64,
            total: peer.total as i64,
            reconnecting: peer.reconnecting,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareFailure {
    /// The connection to the server was down too long, and the link with it.
    Gone,
    /// The connection to the server dropped before there was a link.
    Lost,
    /// The server wouldn't make a link (`reason` says why, in its words).
    Refused,
}

#[derive(Debug, Clone)]
pub struct ShareUpdate {
    pub event: ShareEvent,
    pub link: Option<String>,
    pub recipient: Option<Recipient>,
    pub failure: Option<ShareFailure>,
    pub reason: Option<String>,
}

impl ShareUpdate {
    fn of(event: ShareEvent) -> Self {
        ShareUpdate {
            event,
            link: None,
            recipient: None,
            failure: None,
            reason: None,
        }
    }
}

/// Files and folders (and a message) to share with a link.
#[frb(opaque)]
pub struct Share {
    site: String,
    offer: Offer,
    files: Mutex<Option<DiskFiles>>,
    sharing: Mutex<Option<Sharing>>,
}

impl Share {
    /// Reads what's to be sent. Nothing goes anywhere until `run`.
    pub fn open(site: String, items: Vec<SendItem>, text: Option<String>) -> Result<Share, ShareProblem> {
        let (offer, files) = read_items(items, text)?;
        Ok(Share {
            site,
            offer,
            files: Mutex::new(Some(files)),
            sharing: Mutex::new(None),
        })
    }

    /// What's offered, as whoever opens the link will see it.
    #[frb(sync)]
    pub fn files(&self) -> Vec<OfferedFile> {
        self.offer.files.iter().map(OfferedFile::from).collect()
    }

    #[frb(sync)]
    pub fn total_size(&self) -> i64 {
        self.offer.total_size() as i64
    }

    /// Makes the link and serves it to everyone who opens it, until `stop`.
    /// Once only.
    pub fn run(&self, updates: StreamSink<ShareUpdate>) {
        let Some(files) = self.files.lock().unwrap().take() else {
            let _ = updates.add(ShareUpdate::of(ShareEvent::Ended));
            return;
        };
        let _in_runtime = runtime().enter();
        let (events, mut rx) = mpsc::unbounded_channel();
        let sharing = share::share(&self.site, self.offer.clone(), Arc::new(files), events);
        *self.sharing.lock().unwrap() = Some(sharing);
        runtime().spawn(async move {
            while let Some(event) = rx.recv().await {
                let update = match event {
                    share::ShareEvent::Link(url) => ShareUpdate {
                        link: Some(url),
                        ..ShareUpdate::of(ShareEvent::Link)
                    },
                    share::ShareEvent::Reconnecting(true) => ShareUpdate::of(ShareEvent::Reconnecting),
                    share::ShareEvent::Reconnecting(false) => ShareUpdate::of(ShareEvent::Reconnected),
                    share::ShareEvent::Peer(peer) => ShareUpdate {
                        recipient: Some(peer.into()),
                        ..ShareUpdate::of(ShareEvent::Recipient)
                    },
                    share::ShareEvent::Failed(error) => {
                        let (failure, reason) = match error {
                            ShareError::Gone => (ShareFailure::Gone, None),
                            ShareError::Lost => (ShareFailure::Lost, None),
                            ShareError::Refused(reason) => (ShareFailure::Refused, Some(reason)),
                        };
                        ShareUpdate {
                            failure: Some(failure),
                            reason,
                            ..ShareUpdate::of(ShareEvent::Failed)
                        }
                    }
                };
                if updates.add(update).is_err() {
                    return;
                }
            }
            let _ = updates.add(ShareUpdate::of(ShareEvent::Ended));
        });
    }

    /// Ends the link at once, and every transfer on it.
    #[frb(sync)]
    pub fn stop(&self) {
        if let Some(sharing) = self.sharing.lock().unwrap().as_ref() {
            sharing.stop();
        }
    }
}

// ---- Receiving

/// What's wrong with a text that should be a link.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkProblem {
    /// Not a yourfile.here link at all.
    NotALink,
    /// The part after the # is missing.
    MissingKey,
    /// The part after the # is wrong or cut off.
    BadKey,
}

fn read_link(text: &str) -> Result<Link, LinkProblem> {
    let text = text.trim();
    parse_link(text).map_err(|_| {
        let Some((rest, key)) = text.split_once('#') else {
            // A link without its key still looks like one.
            return if parse_link(&format!("{text}#AAAAAAAAAAAAAAAAAAAAAA")).is_ok() {
                LinkProblem::MissingKey
            } else {
                LinkProblem::NotALink
            };
        };
        if key.is_empty() && parse_link(&format!("{rest}#AAAAAAAAAAAAAAAAAAAAAA")).is_ok() {
            LinkProblem::MissingKey
        } else if parse_link(&format!("{rest}#AAAAAAAAAAAAAAAAAAAAAA")).is_ok() {
            LinkProblem::BadKey
        } else {
            LinkProblem::NotALink
        }
    })
}

/// Whether a text (pasted, or on the clipboard) is a link to receive with; None if it is.
#[frb(sync)]
pub fn link_problem(text: String) -> Option<LinkProblem> {
    read_link(&text).err()
}

/// Whether `bytes` fit on the disk `folder` is on, with some to spare (the
/// core's `room_for`): asked before saving what's offered. True when it
/// can't be told.
#[frb(sync)]
pub fn has_room(folder: String, bytes: i64) -> bool {
    yourfile_core::files::room_for(std::path::Path::new(&folder), bytes.max(0) as u64).is_ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiveEvent {
    /// Waiting for something before it can go on (`waiting_for`).
    Waiting,
    /// No longer waiting.
    Going,
    /// What the sender offers (`files`, `text`, `total`): accept it or decline.
    /// A message alone has arrived with this, and Done follows.
    Offer,
    Progress,
    /// The connection to the sender dropped and is being brought back.
    Reconnecting,
    Reconnected,
    /// Everything has arrived (`saved`: where each file is).
    Done,
    Failed,
    /// Nothing more comes.
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitingOn {
    /// The sender's connection to the server dropped, or the server has just restarted.
    Sender,
    /// This device's connection to the server is down.
    Connection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiveFailure {
    /// No such link, or it ended.
    Gone,
    /// The link has as many people as it takes.
    Full,
    /// Too many wrong links from this network for now.
    Limited,
    /// The link's key doesn't match its files.
    BadKey,
    /// The sender left in the middle.
    Interrupted,
    /// Couldn't connect to the sender, or the connection broke.
    Failed,
    /// The folder to save into can't be written to.
    Folder,
}

#[derive(Debug, Clone)]
pub struct ReceiveUpdate {
    pub event: ReceiveEvent,
    pub waiting_for: Option<WaitingOn>,
    pub files: Vec<OfferedFile>,
    pub text: Option<String>,
    /// Bytes written, in order.
    pub written: i64,
    /// Bytes that have arrived: for the speed.
    pub arrived: i64,
    pub total: i64,
    pub saved: Vec<String>,
    pub failure: Option<ReceiveFailure>,
}

impl ReceiveUpdate {
    fn of(event: ReceiveEvent) -> Self {
        ReceiveUpdate {
            event,
            waiting_for: None,
            files: Vec::new(),
            text: None,
            written: 0,
            arrived: 0,
            total: 0,
            saved: Vec::new(),
            failure: None,
        }
    }
}

/// A link being received.
#[frb(opaque)]
pub struct Receive {
    link: Mutex<Option<Link>>,
    receiving: Mutex<Option<Receiving>>,
    /// Where it's being saved, once accepted.
    sink: Arc<Mutex<Option<SharedSink>>>,
    updates: Mutex<Option<StreamSink<ReceiveUpdate>>>,
}

impl Receive {
    #[frb(sync)]
    pub fn open(link: String) -> Result<Receive, LinkProblem> {
        Ok(Receive {
            link: Mutex::new(Some(read_link(&link)?)),
            receiving: Mutex::new(None),
            sink: Arc::new(Mutex::new(None)),
            updates: Mutex::new(None),
        })
    }

    /// Joins the link and finds its sender. Once only.
    pub fn run(&self, updates: StreamSink<ReceiveUpdate>) {
        let Some(link) = self.link.lock().unwrap().take() else {
            let _ = updates.add(ReceiveUpdate::of(ReceiveEvent::Ended));
            return;
        };
        *self.updates.lock().unwrap() = Some(updates.clone());
        let _in_runtime = runtime().enter();
        let (events, mut rx) = mpsc::unbounded_channel();
        *self.receiving.lock().unwrap() = Some(receive::receive(link, events));
        let sink = self.sink.clone();
        runtime().spawn(async move {
            while let Some(event) = rx.recv().await {
                let update = match event {
                    receive::ReceiveEvent::Waiting(None) => ReceiveUpdate::of(ReceiveEvent::Going),
                    receive::ReceiveEvent::Waiting(Some(what)) => ReceiveUpdate {
                        waiting_for: Some(match what {
                            WaitingFor::Sender => WaitingOn::Sender,
                            WaitingFor::Connection => WaitingOn::Connection,
                        }),
                        ..ReceiveUpdate::of(ReceiveEvent::Waiting)
                    },
                    receive::ReceiveEvent::Offer(offer) => ReceiveUpdate {
                        total: offer.total_size() as i64,
                        files: offer.files.iter().map(OfferedFile::from).collect(),
                        text: offer.text,
                        ..ReceiveUpdate::of(ReceiveEvent::Offer)
                    },
                    receive::ReceiveEvent::Progress {
                        written,
                        arrived,
                        total,
                    } => ReceiveUpdate {
                        written: written as i64,
                        arrived: arrived as i64,
                        total: total as i64,
                        ..ReceiveUpdate::of(ReceiveEvent::Progress)
                    },
                    receive::ReceiveEvent::Reconnecting(true) => ReceiveUpdate::of(ReceiveEvent::Reconnecting),
                    receive::ReceiveEvent::Reconnecting(false) => ReceiveUpdate::of(ReceiveEvent::Reconnected),
                    receive::ReceiveEvent::Lanes(_) => continue,
                    receive::ReceiveEvent::Done => ReceiveUpdate {
                        saved: sink
                            .lock()
                            .unwrap()
                            .as_ref()
                            .map(|s| s.saved().iter().map(|p| p.to_string_lossy().into_owned()).collect())
                            .unwrap_or_default(),
                        ..ReceiveUpdate::of(ReceiveEvent::Done)
                    },
                    receive::ReceiveEvent::Failed(error) => ReceiveUpdate {
                        failure: Some(match error {
                            ReceiveError::Gone => ReceiveFailure::Gone,
                            ReceiveError::Full => ReceiveFailure::Full,
                            ReceiveError::Limited => ReceiveFailure::Limited,
                            ReceiveError::BadKey => ReceiveFailure::BadKey,
                            ReceiveError::Interrupted => ReceiveFailure::Interrupted,
                            ReceiveError::Failed => ReceiveFailure::Failed,
                        }),
                        ..ReceiveUpdate::of(ReceiveEvent::Failed)
                    },
                };
                if updates.add(update).is_err() {
                    return;
                }
            }
            let _ = updates.add(ReceiveUpdate::of(ReceiveEvent::Ended));
        });
    }

    /// Takes what was offered, saving it into `folder` (made if it isn't
    /// there), with the folders it was sent in.
    #[frb(sync)]
    pub fn accept(&self, folder: String) {
        let Some(receiving) = &*self.receiving.lock().unwrap() else {
            return;
        };
        match FolderSink::new(folder) {
            Ok(sink) => {
                let sink = sink.shared();
                *self.sink.lock().unwrap() = Some(sink.clone());
                receiving.accept(Box::new(sink));
            }
            Err(_) => {
                receiving.cancel();
                if let Some(updates) = &*self.updates.lock().unwrap() {
                    let _ = updates.add(ReceiveUpdate {
                        failure: Some(ReceiveFailure::Folder),
                        ..ReceiveUpdate::of(ReceiveEvent::Failed)
                    });
                }
            }
        }
    }

    #[frb(sync)]
    pub fn decline(&self) {
        if let Some(receiving) = &*self.receiving.lock().unwrap() {
            receiving.decline();
        }
    }

    /// Stops here; what's half written goes.
    #[frb(sync)]
    pub fn cancel(&self) {
        if let Some(receiving) = &*self.receiving.lock().unwrap() {
            receiving.cancel();
        }
    }
}
