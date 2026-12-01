use std::collections::VecDeque;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::client::{Config, FEED_PATH};
use crate::socket::{self, SESSION_ENDED};
use crate::{HubAuthError, HubError};

/// Where a live hub connection stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ConnectionState {
    /// The connection is ready.
    Connected,
    /// The connection is opening or the core is trying again after a drop.
    Reconnecting,
    /// Several attempts failed and the core keeps trying.
    Offline,
}

/// Receives what the feed brings, one call at a time on a dedicated delivery thread. The listener can
/// wait for the app to handle a frame. The socket keeps reading into the bounded queue meanwhile.
#[uniffi::export(with_foreign)]
pub trait FeedListener: Send + Sync {
    /// One frame, as the hub sent it (UTF-8 JSON), in order.
    fn on_frame(&self, frame: Vec<u8>);
    /// The connection state or the HTTP upgrade status changed.
    fn on_state(&self, state: ConnectionState);
}

/// Tries in a row that fail before the state goes from reconnecting to offline.
const OFFLINE_AFTER: u32 = 3;
/// The hub pings every 25 seconds; a connection that has been silent for longer is dead.
const SILENCE: Duration = Duration::from_secs(60);

/// Items waiting for a listener that is slower than the hub. Past this many, they collapse into one reset.
const QUEUE_BOUND: usize = 64;
const RESET: &[u8] = br#"{"type":"feed.reset"}"#;

enum Item {
    Frame(Vec<u8>),
    State(ConnectionState),
}

/// What the feed brings, on its way to the listener: a bounded queue (ADR-0045, decision 4: backpressure lives in
/// Rust). A listener that falls behind does not make the core grow without end: the waiting frames become one
/// "read everything again" (the feed's own reset frame), and what the listener missed it reads from the hub.
pub(crate) struct Outbox {
    queue: Mutex<(VecDeque<Item>, bool)>,
    wake: Condvar,
}

impl Outbox {
    /// A queue and the thread that hands it to the listener, in order, one call at a time.
    pub(crate) fn spawn(listener: Arc<dyn FeedListener>) -> Arc<Outbox> {
        let outbox = Arc::new(Outbox {
            queue: Mutex::new((VecDeque::new(), false)),
            wake: Condvar::new(),
        });
        let reader = outbox.clone();
        std::thread::Builder::new()
            .name("morndo-core-feed".into())
            .spawn(move || {
                loop {
                    let item = {
                        let mut guard = reader.queue.lock().expect("outbox lock");
                        loop {
                            if guard.1 {
                                return;
                            }
                            if let Some(item) = guard.0.pop_front() {
                                break item;
                            }
                            guard = reader.wake.wait(guard).expect("outbox wait");
                        }
                    };
                    match item {
                        Item::Frame(frame) => listener.on_frame(frame),
                        Item::State(state) => listener.on_state(state),
                    }
                }
            })
            .expect("the feed's delivery thread starts");
        outbox
    }

    fn push(&self, item: Item) {
        let mut guard = self.queue.lock().expect("outbox lock");
        if guard.1 {
            return;
        }
        if guard.0.len() < QUEUE_BOUND {
            guard.0.push_back(item);
        } else {
            let state = match item {
                Item::State(state) => Some(state),
                Item::Frame(_) => guard.0.iter().rev().find_map(|item| match item {
                    Item::State(state) => Some(*state),
                    Item::Frame(_) => None,
                }),
            };
            guard.0.clear();
            if let Some(state) = state {
                guard.0.push_back(Item::State(state));
            }
            guard.0.push_back(Item::Frame(RESET.to_vec()));
        }
        self.wake.notify_one();
    }

    pub(crate) fn close(&self) {
        let mut guard = self.queue.lock().expect("outbox lock");
        guard.1 = true;
        guard.0.clear();
        self.wake.notify_one();
    }
}

struct Reporter {
    outbox: Arc<Outbox>,
    last: Option<(ConnectionState, u16)>,
    upgrade_status: Arc<AtomicU16>,
    auth_error: Arc<Mutex<Option<HubAuthError>>>,
}

impl Reporter {
    fn terminate(&mut self, error: HubAuthError, status: u16) {
        *self.auth_error.lock().expect("feed auth lock") = Some(error);
        self.last = None;
        self.report(ConnectionState::Offline, status);
    }

    fn report(&mut self, state: ConnectionState, status: u16) {
        self.upgrade_status.store(status, Ordering::Relaxed);
        if self.last != Some((state, status)) {
            self.last = Some((state, status));
            self.outbox.push(Item::State(state));
        }
    }
}

/// The feed's URL and where to resume.
fn feed_url(config: &Config, after: Option<u64>, authenticated: bool) -> Option<Url> {
    let mut url = config.url(FEED_PATH, authenticated).ok()?;
    if let Some(after) = after {
        url.query_pairs_mut()
            .append_pair("after", &after.to_string());
    }
    Some(url)
}

/// What the core reads from a frame: its sequence number, or that it is the reset signal.
enum Header {
    Seq(u64),
    Reset,
    Other,
}

fn header(text: &str) -> Header {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return Header::Other;
    };
    match value.get("seq").and_then(serde_json::Value::as_u64) {
        Some(seq) => Header::Seq(seq),
        None if value.get("type").and_then(serde_json::Value::as_str) == Some("feed.reset") => {
            Header::Reset
        }
        None => Header::Other,
    }
}

pub(crate) async fn run_feed(
    config: Arc<Config>,
    outbox: Arc<Outbox>,
    mut stop: watch::Receiver<bool>,
    upgrade_status: Arc<AtomicU16>,
    auth_error: Arc<Mutex<Option<HubAuthError>>>,
) {
    let mut reporter = Reporter {
        outbox,
        last: None,
        upgrade_status,
        auth_error,
    };
    reporter.report(ConnectionState::Reconnecting, 0);
    let mut cursor: Option<u64> = None;
    let mut failures: u32 = 0;
    loop {
        if *stop.borrow() {
            return;
        }
        let bearer = config.bearer();
        let Some(url) = feed_url(&config, cursor, bearer.is_some()) else {
            return;
        };
        // The hub proves its key before each connection (H50). Another key ends the feed as a 4401 does; a hub that
        // cannot be asked is one more failed try.
        let checked = tokio::select! {
            _ = stop.changed() => return,
            checked = config.check_before_socket(bearer.is_some()) => checked,
        };
        if let Err(HubError::IdentityMismatch { pinned, presented }) = checked {
            reporter.terminate(HubAuthError::IdentityMismatch { pinned, presented }, 0);
            return;
        }
        let connected = match checked {
            Ok(()) => {
                let connecting = socket::connect(
                    url,
                    &config.private_http,
                    &config.socket_tls,
                    bearer.as_deref(),
                    None,
                );
                Some(tokio::select! {
                    _ = stop.changed() => return,
                    result = tokio::time::timeout(Duration::from_secs(10), connecting) => result,
                })
            }
            Err(_) => None,
        };
        drop(bearer);
        let mut status = 0;
        if let Some(Ok(Err(failure))) = &connected {
            status = failure.status;
            if let Some(error) = failure.auth.clone() {
                reporter.terminate(error, status);
                return;
            }
        }
        if let Some(Ok(Ok(mut socket))) = connected {
            failures = 0;
            reporter.report(ConnectionState::Connected, 101);
            loop {
                let next = tokio::select! {
                    _ = stop.changed() => return,
                    next = tokio::time::timeout(SILENCE, socket.next()) => next,
                };
                match next {
                    Ok(Some(Ok(Message::Text(text)))) => {
                        match header(text.as_str()) {
                            Header::Seq(seq) => cursor = Some(seq),
                            Header::Reset => cursor = None,
                            Header::Other => {}
                        }
                        reporter.outbox.push(Item::Frame(text.as_bytes().to_vec()));
                    }
                    Ok(Some(Ok(Message::Close(Some(frame))))) if frame.code == SESSION_ENDED => {
                        reporter.terminate(HubAuthError::SessionEnded, 101);
                        return;
                    }
                    Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) | Err(_) => break,
                    Ok(Some(Ok(_))) => {}
                }
            }
        }
        failures += 1;
        reporter.report(
            if failures >= OFFLINE_AFTER {
                ConnectionState::Offline
            } else {
                ConnectionState::Reconnecting
            },
            status,
        );
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(config.backoff.delay(failures - 1)) => {}
        }
    }
}
