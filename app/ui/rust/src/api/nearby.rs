//! Nearby mode and Connect offline for the interface: the devices in sight,
//! sending to one and taking what one sends, with the code both screens
//! show. Each is a handle made first and then run, which gives the interface
//! a stream of what happens until it ends.
//!
//! Everything here is plain data (no enum carries fields), so the Dart side
//! is plain classes too.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use flutter_rust_bridge::frb;
use tokio::sync::mpsc;
use yourfile_core::files::{FolderSink, SharedSink};
use yourfile_core::nearby::{self as core, Me};
use yourfile_core::net::beacon::FindProblem;
use yourfile_core::offer::Offer;
use yourfile_core::offline::{self, CodeProblem, JoinError, OfflineLink};
use yourfile_core::pairing::{secret_text, PairKey};

use crate::api::transfer::{read_items, runtime, OfferedFile, SendItem, ShareProblem};
use crate::frb_generated::StreamSink;

// ---- A transfer, either way

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferPhase {
    /// Finding the other device, until both have the code.
    Connecting,
    /// Receiving: the offer is here, waiting for the person.
    Asking,
    /// Sending: the offer is there, waiting for theirs.
    Waiting,
    Moving,
    Done,
    /// The receiving side said no.
    Declined,
    /// This side stopped it.
    Stopped,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferProblem {
    /// It didn't connect, or the connection was lost.
    Failed,
    /// Something between the two devices changed what was sent.
    Tampered,
    /// Too many files for one offer.
    TooLarge,
}

/// One transfer as it stands.
#[derive(Debug, Clone)]
pub struct TransferState {
    pub sid: String,
    /// The other device's id.
    pub peer: String,
    /// This side sends.
    pub outgoing: bool,
    pub phase: TransferPhase,
    /// The code both screens show ("123 456"); empty until there is one.
    pub code: String,
    /// Bytes written (receiving) or confirmed written (sending).
    pub moved: i64,
    /// Bytes that have arrived, written or not yet.
    pub arrived: i64,
    pub total: i64,
    /// The connection dropped and is being brought back.
    pub reconnecting: bool,
    pub problem: Option<TransferProblem>,
}

impl From<core::Transfer> for TransferState {
    fn from(t: core::Transfer) -> Self {
        TransferState {
            sid: t.sid,
            peer: t.peer,
            outgoing: t.outgoing,
            phase: match t.phase {
                core::Phase::Connecting => TransferPhase::Connecting,
                core::Phase::Asking => TransferPhase::Asking,
                core::Phase::Waiting => TransferPhase::Waiting,
                core::Phase::Moving => TransferPhase::Moving,
                core::Phase::Done => TransferPhase::Done,
                core::Phase::Declined => TransferPhase::Declined,
                core::Phase::Stopped => TransferPhase::Stopped,
                core::Phase::Failed => TransferPhase::Failed,
            },
            code: t.code,
            moved: t.moved as i64,
            arrived: t.arrived as i64,
            total: t.total as i64,
            reconnecting: t.reconnecting,
            problem: t.problem.map(|p| match p {
                core::Problem::Failed => TransferProblem::Failed,
                core::Problem::Tampered => TransferProblem::Tampered,
                core::Problem::TooLarge => TransferProblem::TooLarge,
            }),
        }
    }
}

/// What a device wants to send: answer with `accept` or `decline`.
#[derive(Debug, Clone)]
pub struct TransferRequest {
    pub sid: String,
    /// The sending device's id and name.
    pub from: String,
    pub name: String,
    pub code: String,
    pub files: Vec<OfferedFile>,
    pub text: Option<String>,
    pub total: i64,
    /// It's a device this one paired with end to end, and it proved it's
    /// that device sending: the core's word (never a name, nor the server's
    /// alone), for accepting without asking.
    pub paired: bool,
}

fn request_of(sid: String, from: String, name: String, code: String, offer: Offer, paired: bool) -> TransferRequest {
    TransferRequest {
        sid,
        from,
        name,
        code,
        total: offer.total_size() as i64,
        files: offer.files.iter().map(OfferedFile::from).collect(),
        text: offer.text,
        paired,
    }
}

/// The folders transfers are being saved through, by transfer.
type Sinks = Arc<Mutex<HashMap<String, SharedSink>>>;

/// A folder to save a transfer into, kept for when it's done.
fn sink_for(sinks: &Sinks, sid: &str, folder: String) -> Option<SharedSink> {
    let sink = FolderSink::new(folder).ok()?.shared();
    sinks.lock().unwrap().insert(sid.to_string(), sink.clone());
    Some(sink)
}

/// What a transfer that arrived whole was saved as: its files' paths.
fn saved(sinks: &Sinks, transfer: &core::Transfer) -> Option<Vec<String>> {
    if !transfer.phase.finished() {
        return None;
    }
    let sink = sinks.lock().unwrap().remove(&transfer.sid)?;
    (transfer.phase == core::Phase::Done)
        .then(|| sink.saved().iter().map(|p| p.to_string_lossy().into_owned()).collect())
}

// ---- Nearby mode

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NearbyStatus {
    Connecting,
    Online,
    /// The server can't be reached; it's being tried again.
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NearbyEvent {
    /// `status`.
    Status,
    /// This device's id on the server (`text`).
    Me,
    /// The devices in sight (`devices`).
    Devices,
    /// The code to give another device to pair with this one (`text`), good for `seconds`.
    PairCode,
    /// Pairing with the device that typed this one's code, or showed the one
    /// typed here (`name`): the code both screens show, to compare (`text`;
    /// empty until there is one). Then `pair_confirm`, or `pair_cancel`.
    PairCheck,
    /// Paired: the key to keep (`text`), the other device's name (`name`), and
    /// the pairing's secret to keep with it (`secret`), when the two paired end
    /// to end; with a device too old for that, none, and what it sends asks first.
    Paired,
    /// Pairing didn't work (`text` is the server's reason).
    PairError,
    /// Pairing ended without the two being paired: `text` is `cancelled`
    /// (on the other device) or `failed` (it didn't add up, took too long, or
    /// the other device left).
    PairEnded,
    /// The room this device is in (`text`; empty for none).
    Room,
    RoomError,
    /// A device wants to send something (`request`).
    Request,
    /// A transfer as it stands (`transfer`).
    Transfer,
    /// A transfer that arrived whole (`text` is its id): where its files are (`saved`).
    Saved,
    /// Nothing more comes.
    Ended,
}

/// Another device in sight.
#[derive(Debug, Clone)]
pub struct NearbyDevice {
    pub id: String,
    pub name: String,
    /// `desktop`, `mobile` or `tablet`.
    pub device: String,
    /// `iphone ipad android mac windows linux chromeos`, or empty.
    pub platform: String,
    /// How it's seen: `network`, `paired`, `room`.
    pub via: Vec<String>,
    pub room: String,
}

/// A pairing as the app keeps it: its key, and its secret (base64url) when
/// the two devices paired end to end.
#[derive(Debug, Clone)]
pub struct KeptPairing {
    pub key: String,
    pub secret: Option<String>,
}

fn pair_keys(pairs: Vec<KeptPairing>) -> Vec<PairKey> {
    pairs
        .iter()
        .map(|p| PairKey::kept(&p.key, p.secret.as_deref()))
        .collect()
}

#[derive(Debug, Clone)]
pub struct NearbyUpdate {
    pub event: NearbyEvent,
    pub status: Option<NearbyStatus>,
    pub devices: Vec<NearbyDevice>,
    pub text: Option<String>,
    pub name: Option<String>,
    /// A pairing's secret, to keep (`Paired`).
    pub secret: Option<String>,
    pub seconds: i64,
    pub request: Option<TransferRequest>,
    pub transfer: Option<TransferState>,
    pub saved: Vec<String>,
}

impl NearbyUpdate {
    fn of(event: NearbyEvent) -> Self {
        NearbyUpdate {
            event,
            status: None,
            devices: Vec::new(),
            text: None,
            name: None,
            secret: None,
            seconds: 0,
            request: None,
            transfer: None,
            saved: Vec::new(),
        }
    }

    fn text(event: NearbyEvent, text: String) -> Self {
        NearbyUpdate {
            text: Some(text),
            ..NearbyUpdate::of(event)
        }
    }
}

/// This device among the others the site lists: on its network, paired with
/// it, or in its room.
#[frb(opaque)]
pub struct Nearby {
    site: String,
    me: Mutex<Option<Me>>,
    running: Mutex<Option<core::Nearby>>,
    sinks: Sinks,
}

impl Nearby {
    /// `device` is `desktop`, `mobile` or `tablet`; `platform` one of the
    /// protocol's (`android`, say); `pairs` the devices this one is paired
    /// with. Nothing happens until `run`.
    #[frb(sync)]
    pub fn open(site: String, name: String, device: String, platform: String, pairs: Vec<KeptPairing>) -> Nearby {
        Nearby {
            site,
            me: Mutex::new(Some(Me {
                name,
                device,
                platform,
                pairs: pair_keys(pairs),
            })),
            running: Mutex::new(None),
            sinks: Sinks::default(),
        }
    }

    /// Joins, and tells what happens until `close`. Once only.
    pub fn run(&self, updates: StreamSink<NearbyUpdate>) {
        let Some(me) = self.me.lock().unwrap().take() else {
            let _ = updates.add(NearbyUpdate::of(NearbyEvent::Ended));
            return;
        };
        let _in_runtime = runtime().enter();
        let (events, mut rx) = mpsc::unbounded_channel();
        *self.running.lock().unwrap() = Some(core::nearby(&self.site, me, events));
        let sinks = self.sinks.clone();
        runtime().spawn(async move {
            while let Some(event) = rx.recv().await {
                let mut after = None;
                let update = match event {
                    core::NearbyEvent::Status(status) => NearbyUpdate {
                        status: Some(match status {
                            core::Status::Connecting => NearbyStatus::Connecting,
                            core::Status::Online => NearbyStatus::Online,
                            core::Status::Offline => NearbyStatus::Offline,
                        }),
                        ..NearbyUpdate::of(NearbyEvent::Status)
                    },
                    core::NearbyEvent::Welcome { id } => NearbyUpdate::text(NearbyEvent::Me, id),
                    core::NearbyEvent::Peers(peers) => NearbyUpdate {
                        devices: peers
                            .into_iter()
                            .map(|p| NearbyDevice {
                                id: p.id,
                                name: p.name,
                                device: p.device,
                                platform: p.platform,
                                via: p.via,
                                room: p.room,
                            })
                            .collect(),
                        ..NearbyUpdate::of(NearbyEvent::Devices)
                    },
                    core::NearbyEvent::PairCode { code, expires_in } => NearbyUpdate {
                        seconds: expires_in as i64,
                        ..NearbyUpdate::text(NearbyEvent::PairCode, code)
                    },
                    core::NearbyEvent::PairCheck { name, code } => NearbyUpdate {
                        name: Some(name),
                        ..NearbyUpdate::text(NearbyEvent::PairCheck, code)
                    },
                    core::NearbyEvent::Paired { key, name, secret } => NearbyUpdate {
                        name: Some(name),
                        secret: secret.as_ref().map(secret_text),
                        ..NearbyUpdate::text(NearbyEvent::Paired, key)
                    },
                    core::NearbyEvent::PairError(reason) => NearbyUpdate::text(NearbyEvent::PairError, reason),
                    core::NearbyEvent::PairEnded { cancelled } => NearbyUpdate::text(
                        NearbyEvent::PairEnded,
                        if cancelled { "cancelled" } else { "failed" }.to_string(),
                    ),
                    core::NearbyEvent::Room(code) => NearbyUpdate::text(NearbyEvent::Room, code),
                    core::NearbyEvent::RoomError(reason) => NearbyUpdate::text(NearbyEvent::RoomError, reason),
                    core::NearbyEvent::Request {
                        sid,
                        from,
                        name,
                        code,
                        offer,
                        paired,
                    } => NearbyUpdate {
                        request: Some(request_of(sid, from, name, code, offer, paired)),
                        ..NearbyUpdate::of(NearbyEvent::Request)
                    },
                    // For checking the relay for apps (the command-line tool); nothing to show.
                    core::NearbyEvent::RelayForApps(_) => continue,
                    core::NearbyEvent::Transfer(transfer) => {
                        after = saved(&sinks, &transfer).map(|paths| NearbyUpdate {
                            saved: paths,
                            ..NearbyUpdate::text(NearbyEvent::Saved, transfer.sid.clone())
                        });
                        NearbyUpdate {
                            transfer: Some(transfer.into()),
                            ..NearbyUpdate::of(NearbyEvent::Transfer)
                        }
                    }
                };
                if updates.add(update).is_err() {
                    return;
                }
                if let Some(after) = after {
                    let _ = updates.add(after);
                }
            }
            let _ = updates.add(NearbyUpdate::of(NearbyEvent::Ended));
        });
    }

    /// Offers files (and a message) to a device; gives the transfer's id.
    pub fn send(&self, to: String, items: Vec<SendItem>, text: Option<String>) -> Result<String, ShareProblem> {
        let (offer, files) = read_items(items, text)?;
        let running = self.running.lock().unwrap();
        let Some(nearby) = running.as_ref() else {
            return Err(ShareProblem::Unreadable);
        };
        Ok(nearby.send(&to, offer, Arc::new(files)))
    }

    /// Takes what a request offers into `folder`. False (and the request is
    /// declined) if nothing can be saved there.
    #[frb(sync)]
    pub fn accept(&self, sid: String, folder: String) -> bool {
        let running = self.running.lock().unwrap();
        let Some(nearby) = running.as_ref() else { return false };
        match sink_for(&self.sinks, &sid, folder) {
            Some(sink) => {
                nearby.accept(&sid, Box::new(sink));
                true
            }
            None => {
                nearby.decline(&sid);
                false
            }
        }
    }

    #[frb(sync)]
    pub fn decline(&self, sid: String) {
        self.with(|n| n.decline(&sid));
    }

    /// Stops a transfer, either way, wherever it is.
    #[frb(sync)]
    pub fn cancel(&self, sid: String) {
        self.with(|n| n.cancel(&sid));
    }

    #[frb(sync)]
    pub fn rename(&self, name: String) {
        self.with(|n| n.rename(&name));
    }

    /// Asks for a code another device can pair with.
    #[frb(sync)]
    pub fn pair_start(&self) {
        self.with(|n| n.pair_start());
    }

    /// Stops pairing: the code this device shows, or comparing codes with
    /// another device (which is told).
    #[frb(sync)]
    pub fn pair_cancel(&self) {
        self.with(|n| n.pair_cancel());
    }

    /// Pairs with the device showing this code.
    #[frb(sync)]
    pub fn pair_join(&self, code: String) {
        self.with(|n| n.pair_join(&code));
    }

    /// The other device shows the same code as this one (`PairCheck`).
    #[frb(sync)]
    pub fn pair_confirm(&self) {
        self.with(|n| n.pair_confirm());
    }

    /// The devices this one is paired with, after one was added or forgotten.
    #[frb(sync)]
    pub fn set_pairs(&self, pairs: Vec<KeptPairing>) {
        self.with(|n| n.set_pairs(pair_keys(pairs)));
    }

    #[frb(sync)]
    pub fn room_create(&self) {
        self.with(|n| n.room_create());
    }

    #[frb(sync)]
    pub fn room_join(&self, code: String) {
        self.with(|n| n.room_join(&code));
    }

    #[frb(sync)]
    pub fn room_leave(&self) {
        self.with(|n| n.room_leave());
    }

    /// Finds another device's app at an address someone typed (192.168.1.20,
    /// say): gives its name, and it's shown with the others while it answers.
    pub fn find_at(&self, address: String) -> Result<String, AddressProblem> {
        let found = {
            let running = self.running.lock().unwrap();
            let Some(nearby) = running.as_ref() else {
                return Err(AddressProblem::Unavailable);
            };
            nearby.find_at(&address)
        };
        runtime().block_on(found).map_err(AddressProblem::from)
    }

    /// The addresses found before, to keep asking at (in place of the ones before).
    #[frb(sync)]
    pub fn ask_at(&self, addresses: Vec<String>) {
        self.with(|n| n.ask_at(addresses));
    }

    /// This device's addresses, as someone would type them on another device
    /// to find this one; none while it can't be found that way.
    #[frb(sync)]
    pub fn addresses(&self) -> Vec<String> {
        let running = self.running.lock().unwrap();
        running.as_ref().map(|n| n.addresses()).unwrap_or_default()
    }

    /// Leaves. Transfers under way are stopped.
    #[frb(sync)]
    pub fn close(&self) {
        self.running.lock().unwrap().take();
    }

    fn with(&self, f: impl FnOnce(&core::Nearby)) {
        if let Some(nearby) = self.running.lock().unwrap().as_ref() {
            f(nearby);
        }
    }
}

/// Why no device was found at an address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressProblem {
    /// What was typed isn't an address.
    NotAnAddress,
    /// The address isn't on this network: only those are asked.
    NotLocal,
    /// Nothing answered there: the device is off, doesn't have the app open,
    /// or the network keeps the two apart.
    NoAnswer,
    /// Finding by address isn't on here (only through the relay, say).
    Unavailable,
}

impl From<FindProblem> for AddressProblem {
    fn from(problem: FindProblem) -> Self {
        match problem {
            FindProblem::NotAnAddress => AddressProblem::NotAnAddress,
            FindProblem::NotLocal => AddressProblem::NotLocal,
            FindProblem::NoAnswer => AddressProblem::NoAnswer,
            FindProblem::Unavailable => AddressProblem::Unavailable,
        }
    }
}

// ---- Connect offline

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfflineCodeKind {
    Invite,
    Answer,
}

/// Which of Connect offline's two codes a text is, if it's one at all.
#[frb(sync)]
pub fn offline_code_kind(text: String) -> Option<OfflineCodeKind> {
    offline::code_kind(&text).map(|kind| match kind {
        offline::CodeKind::Invite => OfflineCodeKind::Invite,
        offline::CodeKind::Answer => OfflineCodeKind::Answer,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfflineProblem {
    /// Not one of these codes, or not a whole one.
    NotOurs,
    /// An invitation where an answer was wanted.
    IsInvite,
    /// An answer where an invitation was wanted.
    IsAnswer,
    /// A connection couldn't be started on this device.
    Failed,
}

impl From<CodeProblem> for OfflineProblem {
    fn from(problem: CodeProblem) -> Self {
        match problem {
            CodeProblem::NotOurs => OfflineProblem::NotOurs,
            CodeProblem::IsInvite => OfflineProblem::IsInvite,
            CodeProblem::IsAnswer => OfflineProblem::IsAnswer,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfflineEvent {
    /// The two are connected.
    Open,
    /// Who's on the other side (`name`, `device`, `platform`).
    Hello,
    /// The other device wants to send something (`request`).
    Request,
    /// A transfer as it stands (`transfer`).
    Transfer,
    /// A transfer that arrived whole (`text` is its id): where its files are (`saved`).
    Saved,
    /// The connection is over: it never formed, it broke, or either side left.
    Closed,
}

#[derive(Debug, Clone)]
pub struct OfflineUpdate {
    pub event: OfflineEvent,
    pub name: Option<String>,
    pub device: Option<String>,
    pub platform: Option<String>,
    pub request: Option<TransferRequest>,
    pub transfer: Option<TransferState>,
    pub text: Option<String>,
    pub saved: Vec<String>,
}

impl OfflineUpdate {
    fn of(event: OfflineEvent) -> Self {
        OfflineUpdate {
            event,
            name: None,
            device: None,
            platform: None,
            request: None,
            transfer: None,
            text: None,
            saved: Vec::new(),
        }
    }
}

/// A connection to one other device, made with no server by the codes the
/// two show each other.
#[frb(opaque)]
pub struct Offline {
    link: Mutex<Option<OfflineLink>>,
    code: String,
    events: Mutex<Option<mpsc::UnboundedReceiver<offline::OfflineEvent>>>,
    sinks: Sinks,
}

impl Offline {
    /// Starts a connection: `code` is then the invitation to show the other
    /// device, and `answer` takes what it shows back.
    pub fn invite(name: String, device: String, platform: String) -> Result<Offline, OfflineProblem> {
        let (events, rx) = mpsc::unbounded_channel();
        let me = Me {
            name,
            device,
            platform,
            pairs: Vec::new(),
        };
        let (link, code) = runtime()
            .block_on(OfflineLink::invite(me, events))
            .map_err(|_| OfflineProblem::Failed)?;
        Ok(Offline::made(link, code, rx))
    }

    /// Joins the device that showed `invitation`: `code` is then the answer
    /// to show it.
    pub fn join(invitation: String, name: String, device: String, platform: String) -> Result<Offline, OfflineProblem> {
        let (events, rx) = mpsc::unbounded_channel();
        let me = Me {
            name,
            device,
            platform,
            pairs: Vec::new(),
        };
        let (link, code) = runtime()
            .block_on(OfflineLink::join(&invitation, me, events))
            .map_err(|e| match e {
                JoinError::Code(problem) => problem.into(),
                JoinError::Failed(_) => OfflineProblem::Failed,
            })?;
        Ok(Offline::made(link, code, rx))
    }

    fn made(link: OfflineLink, code: String, events: mpsc::UnboundedReceiver<offline::OfflineEvent>) -> Offline {
        Offline {
            link: Mutex::new(Some(link)),
            code,
            events: Mutex::new(Some(events)),
            sinks: Sinks::default(),
        }
    }

    /// The code to show the other device: the invitation, or the answer to theirs.
    #[frb(sync)]
    pub fn code(&self) -> String {
        self.code.clone()
    }

    /// The inviting side reads the other device's answer. What's wrong with it, if anything.
    #[frb(sync)]
    pub fn answer(&self, code: String) -> Option<OfflineProblem> {
        match self.link.lock().unwrap().as_ref() {
            Some(link) => link.answer(&code).err().map(OfflineProblem::from),
            None => Some(OfflineProblem::Failed),
        }
    }

    /// Tells what happens until the connection is over. Once only.
    pub fn run(&self, updates: StreamSink<OfflineUpdate>) {
        let Some(mut rx) = self.events.lock().unwrap().take() else {
            let _ = updates.add(OfflineUpdate::of(OfflineEvent::Closed));
            return;
        };
        let sinks = self.sinks.clone();
        runtime().spawn(async move {
            while let Some(event) = rx.recv().await {
                let mut after = None;
                let update = match event {
                    offline::OfflineEvent::Open => OfflineUpdate::of(OfflineEvent::Open),
                    offline::OfflineEvent::Hello { name, device, platform } => OfflineUpdate {
                        name: Some(name),
                        device: Some(device),
                        platform: Some(platform),
                        ..OfflineUpdate::of(OfflineEvent::Hello)
                    },
                    offline::OfflineEvent::Request { sid, name, code, offer } => OfflineUpdate {
                        request: Some(request_of(sid, String::new(), name, code, offer, false)),
                        ..OfflineUpdate::of(OfflineEvent::Request)
                    },
                    offline::OfflineEvent::Transfer(transfer) => {
                        after = saved(&sinks, &transfer).map(|paths| OfflineUpdate {
                            text: Some(transfer.sid.clone()),
                            saved: paths,
                            ..OfflineUpdate::of(OfflineEvent::Saved)
                        });
                        OfflineUpdate {
                            transfer: Some(transfer.into()),
                            ..OfflineUpdate::of(OfflineEvent::Transfer)
                        }
                    }
                    offline::OfflineEvent::Closed => {
                        let _ = updates.add(OfflineUpdate::of(OfflineEvent::Closed));
                        return;
                    }
                };
                if updates.add(update).is_err() {
                    return;
                }
                if let Some(after) = after {
                    let _ = updates.add(after);
                }
            }
            let _ = updates.add(OfflineUpdate::of(OfflineEvent::Closed));
        });
    }

    /// Offers files (and a message) to the other device; gives the transfer's id.
    pub fn send(&self, items: Vec<SendItem>, text: Option<String>) -> Result<String, ShareProblem> {
        let (offer, files) = read_items(items, text)?;
        match self.link.lock().unwrap().as_ref() {
            Some(link) => Ok(link.send(offer, Arc::new(files))),
            None => Err(ShareProblem::Unreadable),
        }
    }

    /// Takes what a request offers into `folder`. False (and the request is
    /// declined) if nothing can be saved there.
    #[frb(sync)]
    pub fn accept(&self, sid: String, folder: String) -> bool {
        let link = self.link.lock().unwrap();
        let Some(link) = link.as_ref() else { return false };
        match sink_for(&self.sinks, &sid, folder) {
            Some(sink) => {
                link.accept(&sid, Box::new(sink));
                true
            }
            None => {
                link.decline(&sid);
                false
            }
        }
    }

    #[frb(sync)]
    pub fn decline(&self, sid: String) {
        if let Some(link) = self.link.lock().unwrap().as_ref() {
            link.decline(&sid);
        }
    }

    #[frb(sync)]
    pub fn cancel(&self, sid: String) {
        if let Some(link) = self.link.lock().unwrap().as_ref() {
            link.cancel(&sid);
        }
    }

    /// Leaves. Transfers under way are stopped.
    #[frb(sync)]
    pub fn close(&self) {
        self.link.lock().unwrap().take();
    }
}
