//! What a transfer sends on: its main data channel and any lanes
//! (net/lanes.rs), with how much each holds. transfer/outgoing.rs decides
//! what goes on which; this hands it over.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::BytesMut;
use webrtc::data_channel::DataChannel;

use crate::codec::Codec;
use crate::transfer::Source;
use crate::transfer::outgoing::{Outgoing, Room, WATCH_EVERY};

/// While every channel is full, how often to look again: they make room as
/// they deliver, which nothing else tells.
pub const ROOM_POLL: Duration = Duration::from_millis(5);

/// What came of a step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// A frame went out.
    Sent,
    /// Nothing may go now.
    Waiting,
    /// The main channel or the files failed: the transfer has failed.
    Failed,
}

pub struct Sending {
    main: Arc<dyn DataChannel>,
    lanes: BTreeMap<u8, Arc<dyn DataChannel>>,
    max_message: usize,
    watched: Instant,
}

impl Sending {
    /// `max_message`: the largest message the other side takes.
    pub fn new(main: Arc<dyn DataChannel>, max_message: usize) -> Self {
        Sending {
            main,
            lanes: BTreeMap::new(),
            max_message,
            watched: Instant::now(),
        }
    }

    /// The open channels and how much each holds. One that can't say is
    /// closing: it gets nothing more.
    async fn rooms(&self) -> Vec<Room> {
        let mut rooms = Vec::with_capacity(1 + self.lanes.len());
        let channels = std::iter::once((0u8, &self.main)).chain(self.lanes.iter().map(|(id, dc)| (*id, dc)));
        for (id, dc) in channels {
            if let Ok(queued) = dc.outstanding_bytes().await {
                rooms.push(Room { id, queued });
            }
        }
        rooms
    }

    /// Sends the next frame the transfer hands out, if one may go.
    pub async fn step(&mut self, out: &mut Outgoing, source: &dyn Source) -> Step {
        let rooms = self.rooms().await;
        let (id, frame) = match out.next_frame(source, &rooms) {
            Ok(Some(next)) => next,
            Ok(None) => return Step::Waiting,
            Err(e) => {
                log::warn!("reading the files: {e}");
                out.fail();
                return Step::Failed;
            }
        };
        let channel = if id == 0 { Some(&self.main) } else { self.lanes.get(&id) };
        let Some(channel) = channel else {
            // Gone since: what it was given goes again on the others.
            out.remove_lane(id);
            return Step::Sent;
        };
        if let Err(e) = channel.send(BytesMut::from(&frame[..])).await {
            if id == 0 {
                log::info!("send: {e}");
                out.fail();
                return Step::Failed;
            }
            log::debug!("lane {id}: {e}");
            self.remove_lane(id, out);
        }
        Step::Sent
    }

    /// A lane is open: chunks go out on it too, sealed with `codec`. Whether
    /// the transfer takes it.
    pub async fn add_lane(
        &mut self,
        id: u8,
        dc: Arc<dyn DataChannel>,
        codec: Box<dyn Codec>,
        out: &mut Outgoing,
    ) -> bool {
        self.lanes.insert(id, dc);
        let rooms = self.rooms().await;
        let taken = out.add_lane(id, codec, self.max_message, &rooms);
        if !taken {
            self.lanes.remove(&id);
        }
        taken
    }

    /// A lane went away: what it carried goes again on the others.
    pub fn remove_lane(&mut self, id: u8, out: &mut Outgoing) {
        if self.lanes.remove(&id).is_some() {
            out.remove_lane(id);
        }
    }

    /// How many lanes carry chunks.
    pub fn lanes(&self) -> usize {
        self.lanes.len()
    }

    /// Every WATCH_EVERY or so while sending: the transfer measures the
    /// channels, and sends again what's stuck.
    pub async fn watch(&mut self, out: &mut Outgoing) {
        let now = Instant::now();
        if now.saturating_duration_since(self.watched) < WATCH_EVERY {
            return;
        }
        self.watched = now;
        let rooms = self.rooms().await;
        out.watch(now, &rooms);
    }
}
