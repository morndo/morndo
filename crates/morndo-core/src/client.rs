use std::sync::atomic::{AtomicI64, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;
use url::Url;

use crate::backoff::Backoff;
use crate::error::HubError;
use crate::feed::{FeedListener, Outbox, run_feed};
use crate::runtime;

/// The hub's cockpit API root. Paths handed to `get` start with it.
pub(crate) const FEED_PATH: &str = "/api/cockpit/feed";

pub(crate) struct Config {
    pub base: Url,
    pub viewer: Option<String>,
    pub backoff: Backoff,
}

impl Config {
    pub(crate) fn new(
        base_url: &str,
        viewer: Option<String>,
        backoff: Backoff,
    ) -> Result<Self, HubError> {
        let base = Url::parse(base_url).map_err(|e| HubError::InvalidUrl {
            message: e.to_string(),
        })?;
        if !matches!(base.scheme(), "http" | "https") || base.host_str().is_none() {
            return Err(HubError::InvalidUrl {
                message: "the address must start with http:// or https://".into(),
            });
        }
        Ok(Self {
            base,
            viewer,
            backoff,
        })
    }

    /// A URL on the hub for `path` (which may carry a query), with the viewer added as `as`.
    pub(crate) fn url(&self, path: &str) -> Result<Url, HubError> {
        // The hub may live under a prefix (https://host/prefix/): a path is relative to it.
        let mut base = self.base.clone();
        if !base.path().ends_with('/') {
            base.set_path(&format!("{}/", base.path()));
        }
        let mut url =
            base.join(path.trim_start_matches('/'))
                .map_err(|e| HubError::InvalidUrl {
                    message: e.to_string(),
                })?;
        if let Some(viewer) = &self.viewer {
            url.query_pairs_mut().append_pair("as", viewer);
        }
        Ok(url)
    }

    pub(crate) fn websocket_url(&self, path: &str) -> Result<Url, HubError> {
        let mut url = self.url(path)?;
        let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
        url.set_scheme(scheme).map_err(|()| HubError::InvalidUrl {
            message: "the address cannot be used for a WebSocket".into(),
        })?;
        Ok(url)
    }
}

struct Feed {
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
    outbox: Arc<Outbox>,
    upgrade_status: Arc<AtomicU16>,
}

/// The client of one hub: reads, commands and the feed.
#[derive(uniffi::Object)]
pub struct HubClient {
    config: Arc<Config>,
    http: reqwest::Client,
    feed: Mutex<Option<Feed>>,
    /// The hub's clock minus this device's, in milliseconds, from the latest answer's Date header; `NO_OFFSET` until one came.
    offset: Arc<AtomicI64>,
}

const NO_OFFSET: i64 = i64::MIN;

impl HubClient {
    /// As `new`, with a backoff of the caller's choosing (the tests use a fast one).
    pub fn with_backoff(
        base_url: String,
        viewer: Option<String>,
        backoff: Backoff,
    ) -> Result<Arc<HubClient>, HubError> {
        let config = Config::new(&base_url, viewer, backoff)?;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| HubError::Network {
                message: e.without_url().to_string(),
            })?;
        Ok(Arc::new(HubClient {
            config: Arc::new(config),
            http,
            feed: Mutex::new(None),
            offset: Arc::new(AtomicI64::new(NO_OFFSET)),
        }))
    }

    async fn read(&self, path: String, timeout: Option<Duration>) -> Result<Vec<u8>, HubError> {
        let url = self.config.url(&path)?;
        let mut request = self.http.get(url);
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        runtime()
            .spawn(HubClient::send(request, self.offset.clone()))
            .await
            .map_err(joined)?
    }

    async fn send(
        request: reqwest::RequestBuilder,
        offset: Arc<AtomicI64>,
    ) -> Result<Vec<u8>, HubError> {
        let response = request.send().await.map_err(network)?;
        if let Some(date) = response
            .headers()
            .get(reqwest::header::DATE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| httpdate::parse_http_date(v).ok())
        {
            let hub = date
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let device = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            offset.store(hub - device, Ordering::Relaxed);
        }
        let status = response.status();
        let body = response.bytes().await.map_err(network)?.to_vec();
        if status.is_success() {
            Ok(body)
        } else {
            Err(HubError::Http {
                status: status.as_u16(),
                problem: body,
            })
        }
    }
}

fn network(error: reqwest::Error) -> HubError {
    HubError::Network {
        message: error.without_url().to_string(),
    }
}

fn joined(error: tokio::task::JoinError) -> HubError {
    HubError::Network {
        message: format!("the request was cancelled: {error}"),
    }
}

#[uniffi::export]
impl HubClient {
    /// A client of the hub at `base_url` (http or https). With a `viewer`, every read, command and the feed carry
    /// `?as=<viewer>`, which a hub that supports it uses to answer as that person.
    #[uniffi::constructor]
    pub fn new(base_url: String, viewer: Option<String>) -> Result<Arc<HubClient>, HubError> {
        HubClient::with_backoff(base_url, viewer, Backoff::default())
    }

    /// Reads `path` (starting with `/`, possibly with a query) and returns the body.
    pub async fn get(&self, path: String) -> Result<Vec<u8>, HubError> {
        self.read(path, None).await
    }

    /// Reads a path with a deadline shorter than the client's ordinary request timeout.
    pub async fn get_with_timeout(
        &self,
        path: String,
        timeout_millis: u64,
    ) -> Result<Vec<u8>, HubError> {
        self.read(path, Some(Duration::from_millis(timeout_millis)))
            .await
    }

    /// Posts a command (the cockpit's command JSON) and returns the hub's reply, with a fresh idempotency key.
    pub async fn act(&self, command_json: Vec<u8>) -> Result<Vec<u8>, HubError> {
        self.act_keyed(command_json, uuid::Uuid::new_v4().to_string())
            .await
    }

    /// As `act`, with the idempotency key the caller's action carries: one press is one action and keeps its key through
    /// its retries, so a command the hub already ran is not run twice.
    pub async fn act_keyed(
        &self,
        command_json: Vec<u8>,
        idempotency_key: String,
    ) -> Result<Vec<u8>, HubError> {
        let url = self.config.url("/api/cockpit/actions")?;
        let http = self.http.clone();
        let offset = self.offset.clone();
        runtime()
            .spawn(async move {
                let request = || {
                    http.post(url.clone())
                        .header("content-type", "application/json")
                        .header("idempotency-key", &idempotency_key)
                        .body(command_json.clone())
                };
                match HubClient::send(request(), offset.clone()).await {
                    Err(HubError::Network { .. }) => {
                        // An unanswered POST may already have run. The retry carries the same key.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        HubClient::send(request(), offset).await
                    }
                    answer => answer,
                }
            })
            .await
            .map_err(joined)?
    }

    /// Opens the feed and keeps it open until `close`: frames reach the listener in order, with the connection's
    /// state; a dropped connection is retried with backoff and resumed after the last frame seen. A second call
    /// replaces the first.
    pub fn subscribe(&self, listener: Arc<dyn FeedListener>) {
        let (stop, rx) = watch::channel(false);
        let config = self.config.clone();
        let outbox = Outbox::spawn(listener);
        let upgrade_status = Arc::new(AtomicU16::new(0));
        let task = runtime().spawn(run_feed(config, outbox.clone(), rx, upgrade_status.clone()));
        if let Some(previous) = self.feed.lock().expect("feed lock").replace(Feed {
            stop,
            task,
            outbox,
            upgrade_status,
        }) {
            previous.end();
        }
    }

    /// The latest feed upgrade's HTTP status, including 101 for an open feed.
    pub fn feed_upgrade_status(&self) -> Option<u16> {
        let guard = self.feed.lock().expect("feed lock");
        let status = guard.as_ref()?.upgrade_status.load(Ordering::Relaxed);
        (status != 0).then_some(status)
    }

    /// The hub's clock minus this device's, in milliseconds, as the latest answer's Date header gave it; none until an
    /// answer with one has come. A client judges undo windows and due times by the hub's clock (device time plus this).
    pub fn clock_offset_millis(&self) -> Option<i64> {
        match self.offset.load(Ordering::Relaxed) {
            NO_OFFSET => None,
            value => Some(value),
        }
    }

    /// Closes the feed. The client can be used for reads and commands afterwards, and can subscribe again.
    pub fn close(&self) {
        if let Some(feed) = self.feed.lock().expect("feed lock").take() {
            feed.end();
        }
    }
}

impl Feed {
    fn end(self) {
        let _ = self.stop.send(true);
        self.task.abort();
        self.outbox.close();
    }
}

impl Drop for HubClient {
    fn drop(&mut self) {
        if let Some(feed) = self.feed.get_mut().ok().and_then(Option::take) {
            feed.end();
        }
    }
}
