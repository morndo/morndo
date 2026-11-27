//! A connection's outgoing queue.
//!
//! Live pushes never wait: a client that stops reading fills its own queue, and past a bound its connection
//! is closed (it reconnects with `fromSeq`) rather than stalling the session or the other clients. A replay
//! waits for room instead, so replaying a long record to a slow client does not close it.

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

/// How many ended subscriptions' tags a queue remembers.
const MAX_DEAD_TAGS: usize = 1024;

struct Inner {
    /// Tags taken back by [`OutQueue::purge`]; a late line of one is dropped.
    dead: HashSet<u64>,
    dead_order: VecDeque<u64>,
    /// No more lines will be queued; what is queued is still delivered.
    finishing: bool,
    queue: VecDeque<(u64, Arc<str>)>,
    bytes: usize,
    closed: bool,
}

/// Lines waiting to be written to one connection.
pub struct OutQueue {
    inner: Mutex<Inner>,
    ready: Notify,
    space: Notify,
    closing: Notify,
    hard_limit: usize,
    tags: AtomicU64,
}

impl OutQueue {
    /// A queue that closes itself when more than `hard_limit` bytes wait in it.
    pub fn new(hard_limit: usize) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                dead: HashSet::new(),
                dead_order: VecDeque::new(),
                finishing: false,
                queue: VecDeque::new(),
                bytes: 0,
                closed: false,
            }),
            ready: Notify::new(),
            space: Notify::new(),
            closing: Notify::new(),
            tags: AtomicU64::new(1),
            hard_limit,
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Queues a line. Returns false when the queue is closed or this push overflowed it (which closes it).
    pub fn push(&self, line: Arc<str>) -> bool {
        self.push_tagged(line, 0)
    }

    /// Queues a line marked with `tag` (a replay's number), so [`OutQueue::purge`] can take it back out.
    pub fn push_tagged(&self, line: Arc<str>, tag: u64) -> bool {
        let mut inner = self.lock();
        if inner.closed || inner.finishing {
            return false;
        }
        if tag != 0 && inner.dead.contains(&tag) {
            return true; // a late line of a subscription that was ended: dropped
        }
        if inner.bytes + line.len() > self.hard_limit {
            inner.closed = true;
            inner.queue.clear();
            inner.bytes = 0;
            drop(inner);
            self.ready.notify_one();
            self.space.notify_waiters();
            self.closing.notify_waiters();
            return false;
        }
        inner.bytes += line.len();
        inner.queue.push_back((tag, line));
        drop(inner);
        self.ready.notify_one();
        true
    }

    /// Queues a replay's line once less than `room` bytes wait in the queue; false when the queue is closed.
    pub async fn push_replay(&self, line: Arc<str>, tag: u64, room: usize) -> bool {
        loop {
            let waiting = self.space.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            {
                let inner = self.lock();
                if inner.closed {
                    return false;
                }
                if inner.bytes < room {
                    drop(inner);
                    return self.push_tagged(line, tag);
                }
            }
            waiting.await;
        }
    }

    /// A tag no other subscription on this connection has: tags are unique per connection, so ending one
    /// session's subscription never takes another session's lines.
    pub fn next_tag(&self) -> u64 {
        self.tags.fetch_add(1, Ordering::SeqCst)
    }

    /// Takes back every line queued with `tag` that has not been written yet, and drops any that arrives later.
    pub fn purge(&self, tag: u64) {
        let mut inner = self.lock();
        if inner.dead.insert(tag) {
            inner.dead_order.push_back(tag);
            // only recent tags can still have a task pushing with them
            while inner.dead_order.len() > MAX_DEAD_TAGS {
                if let Some(old) = inner.dead_order.pop_front() {
                    inner.dead.remove(&old);
                }
            }
        }
        let mut removed = 0;
        inner.queue.retain(|(t, line)| {
            if *t == tag {
                removed += line.len();
                false
            } else {
                true
            }
        });
        inner.bytes -= removed;
        drop(inner);
        self.space.notify_waiters();
    }

    /// Waits for lines and takes them all; `None` once the queue is closed.
    pub async fn pop_all(&self) -> Option<Vec<Arc<str>>> {
        loop {
            let waiting = self.ready.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            {
                let mut inner = self.lock();
                if inner.closed {
                    return None;
                }
                if inner.queue.is_empty() && inner.finishing {
                    return None;
                }
                if !inner.queue.is_empty() {
                    inner.bytes = 0;
                    let lines = inner.queue.drain(..).map(|(_, line)| line).collect();
                    drop(inner);
                    self.space.notify_waiters();
                    return Some(lines);
                }
            }
            waiting.await;
        }
    }

    /// Closes the queue; waiting lines are dropped.
    pub fn close(&self) {
        let mut inner = self.lock();
        inner.closed = true;
        inner.queue.clear();
        inner.bytes = 0;
        drop(inner);
        self.ready.notify_one();
        self.space.notify_waiters();
        self.closing.notify_waiters();
    }

    /// Resolves once the queue is closed, whether by overflow or by `close`.
    pub async fn closed(&self) {
        loop {
            let waiting = self.closing.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            if self.lock().closed {
                return;
            }
            waiting.await;
        }
    }

    /// No more lines will be queued; what is queued is still handed over, then `pop_all` ends. For a connection
    /// whose client is done sending: its answers and its last error still reach it.
    pub fn finish(&self) {
        let mut inner = self.lock();
        inner.finishing = true;
        drop(inner);
        self.ready.notify_one();
        self.space.notify_waiters();
    }

    /// How many ended subscriptions' tags are remembered.
    pub fn dead_len(&self) -> usize {
        self.lock().dead.len()
    }

    /// Whether the queue is closed.
    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }
}
