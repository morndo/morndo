//! A connection's outgoing queue.
//!
//! Live pushes never wait: a client that stops reading fills its own queue, and past a bound its connection
//! is closed (it reconnects with `fromSeq`) rather than stalling the session or the other clients. A replay
//! waits for room instead, so replaying a long record to a slow client does not close it.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

struct Inner {
    queue: VecDeque<Arc<str>>,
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
}

impl OutQueue {
    /// A queue that closes itself when more than `hard_limit` bytes wait in it.
    pub fn new(hard_limit: usize) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                queue: VecDeque::new(),
                bytes: 0,
                closed: false,
            }),
            ready: Notify::new(),
            space: Notify::new(),
            closing: Notify::new(),
            hard_limit,
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Queues a line. Returns false when the queue is closed or this push overflowed it (which closes it).
    pub fn push(&self, line: Arc<str>) -> bool {
        let mut inner = self.lock();
        if inner.closed {
            return false;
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
        inner.queue.push_back(line);
        drop(inner);
        self.ready.notify_one();
        true
    }

    /// Queues a line once there is room (a quarter of the bound); false when the queue is closed.
    pub async fn push_wait(&self, line: Arc<str>) -> bool {
        loop {
            let waiting = self.space.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            {
                let inner = self.lock();
                if inner.closed {
                    return false;
                }
                if inner.bytes < self.hard_limit / 4 {
                    drop(inner);
                    return self.push(line);
                }
            }
            waiting.await;
        }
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
                if !inner.queue.is_empty() {
                    inner.bytes = 0;
                    let lines = inner.queue.drain(..).collect();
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

    /// Whether the queue is closed.
    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }
}
