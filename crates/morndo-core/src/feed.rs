use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::client::{Config, FEED_PATH};

/// Where the feed's connection stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ConnectionState {
    /// The feed is open.
    Connected,
    /// The feed was lost or not yet open; the core is trying again.
    Reconnecting,
    /// The hub has not answered several tries in a row; the core keeps trying.
    Offline,
}

/// Receives what the feed brings. Called from the core's own threads: it must not block.
#[uniffi::export(with_foreign)]
pub trait FeedListener: Send + Sync {
    /// One frame, as the hub sent it (UTF-8 JSON), in order.
    fn on_frame(&self, frame: Vec<u8>);
    /// The connection's state changed.
    fn on_state(&self, state: ConnectionState);
}

/// Tries in a row that fail before the state goes from reconnecting to offline.
const OFFLINE_AFTER: u32 = 3;
/// The hub pings every 25 seconds; a connection that has been silent for longer is dead.
const SILENCE: Duration = Duration::from_secs(60);

/// Frames waiting for a listener that is slower than the hub. Past this many, they collapse into one reset.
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
        if let Item::Frame(_) = item {
            let waiting = guard
                .0
                .iter()
                .filter(|i| matches!(i, Item::Frame(_)))
                .count();
            if waiting >= QUEUE_BOUND {
                guard.0.retain(|i| matches!(i, Item::State(_)));
                guard.0.push_back(Item::Frame(RESET.to_vec()));
                self.wake.notify_one();
                return;
            }
        }
        guard.0.push_back(item);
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
    last: Option<ConnectionState>,
}

impl Reporter {
    fn report(&mut self, state: ConnectionState) {
        if self.last != Some(state) {
            self.last = Some(state);
            self.outbox.push(Item::State(state));
        }
    }
}

/// The feed's URL: `ws` or `wss`, the viewer, and where to resume.
fn feed_url(config: &Config, after: Option<u64>) -> Option<Url> {
    let mut url = config.url(FEED_PATH).ok()?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme).ok()?;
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
) {
    let mut reporter = Reporter { outbox, last: None };
    reporter.report(ConnectionState::Reconnecting);
    let mut cursor: Option<u64> = None;
    let mut failures: u32 = 0;
    loop {
        if *stop.borrow() {
            return;
        }
        let Some(url) = feed_url(&config, cursor) else {
            return;
        };
        let connecting = tokio_tungstenite::connect_async(url.as_str());
        let connected = tokio::select! {
            _ = stop.changed() => return,
            result = tokio::time::timeout(Duration::from_secs(10), connecting) => result,
        };
        if let Ok(Ok((mut socket, _))) = connected {
            failures = 0;
            reporter.report(ConnectionState::Connected);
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
                    Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) | Err(_) => break,
                    Ok(Some(Ok(_))) => {}
                }
            }
        }
        failures += 1;
        reporter.report(if failures >= OFFLINE_AFTER {
            ConnectionState::Offline
        } else {
            ConnectionState::Reconnecting
        });
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(config.backoff.delay(failures - 1)) => {}
        }
    }
}
