use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

use super::{ConnectionState, SessionRelayListener};

// Bound the number of waiting callbacks and their combined JSON size.
const COUNT: usize = 64;
pub(super) const BYTES: usize = 32 * 1024 * 1024;

pub(super) enum Delivery {
    Notice(Vec<u8>),
    Reset(String, Vec<u8>),
    State(ConnectionState),
}

impl Delivery {
    fn bytes(&self) -> u32 {
        match self {
            Self::Notice(json) | Self::Reset(_, json) => json.len() as u32,
            Self::State(_) => 0,
        }
    }
}

pub(super) struct Outbox {
    queue: mpsc::Sender<(Delivery, OwnedSemaphorePermit)>,
    bytes: Arc<Semaphore>,
}

impl Outbox {
    pub(super) fn spawn(listener: Arc<dyn SessionRelayListener>, stopped: Arc<AtomicBool>) -> Self {
        let (queue, mut reader) = mpsc::channel::<(Delivery, OwnedSemaphorePermit)>(COUNT);
        std::thread::Builder::new()
            .name("morndo-core-sessions".into())
            .spawn(move || {
                while let Some((item, _permit)) = reader.blocking_recv() {
                    if stopped.load(Ordering::Acquire) {
                        return;
                    }
                    match item {
                        Delivery::Notice(bytes) => listener.on_notification(bytes),
                        Delivery::Reset(id, bytes) => listener.on_reset(id, bytes),
                        Delivery::State(state) => listener.on_state(state),
                    }
                }
            })
            .expect("the session relay's delivery thread starts");
        Self {
            queue,
            bytes: Arc::new(Semaphore::new(BYTES)),
        }
    }

    /// Events can be replaced by a snapshot if they fall behind.
    pub(super) fn event(&self, frame: &[u8]) -> bool {
        let Ok(slot) = self.queue.try_reserve() else {
            return false;
        };
        let Ok(permit) = self
            .bytes
            .clone()
            .try_acquire_many_owned(frame.len() as u32)
        else {
            return false;
        };
        slot.send((Delivery::Notice(frame.to_vec()), permit));
        true
    }

    /// State transitions, snapshots and non-event notifications retain their place in the queue.
    pub(super) async fn send(&self, item: Delivery) {
        if let Ok(permit) = self.bytes.clone().acquire_many_owned(item.bytes()).await {
            let _ = self.queue.send((item, permit)).await;
        }
    }
}
