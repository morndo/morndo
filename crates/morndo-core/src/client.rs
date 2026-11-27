use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;
use url::Url;

use crate::backoff::Backoff;
use crate::error::HubError;
use crate::feed::{FeedListener, run_feed};
use crate::runtime;

/// The hub's cockpit API root. Paths handed to `get` start with it.
pub(crate) const FEED_PATH: &str = "/api/cockpit/feed";

pub(crate) struct Config {
    pub base: Url,
    pub viewer: Option<String>,
    pub backoff: Backoff,
}

impl Config {
    /// A URL on the hub for `path` (which may carry a query), with the viewer added as `as`.
    pub(crate) fn url(&self, path: &str) -> Result<Url, HubError> {
        let mut url = self.base.join(path).map_err(|e| HubError::InvalidUrl {
            message: e.to_string(),
        })?;
        if let Some(viewer) = &self.viewer {
            url.query_pairs_mut().append_pair("as", viewer);
        }
        Ok(url)
    }
}

struct Feed {
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

/// The client of one hub: reads, commands and the feed.
#[derive(uniffi::Object)]
pub struct HubClient {
    config: Arc<Config>,
    http: reqwest::Client,
    feed: Mutex<Option<Feed>>,
}

impl HubClient {
    /// As `new`, with a backoff of the caller's choosing (the tests use a fast one).
    pub fn with_backoff(
        base_url: String,
        viewer: Option<String>,
        backoff: Backoff,
    ) -> Result<Arc<HubClient>, HubError> {
        let base = Url::parse(&base_url).map_err(|e| HubError::InvalidUrl {
            message: e.to_string(),
        })?;
        if !matches!(base.scheme(), "http" | "https") || base.host_str().is_none() {
            return Err(HubError::InvalidUrl {
                message: "the address must start with http:// or https://".into(),
            });
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| HubError::Network {
                message: e.without_url().to_string(),
            })?;
        Ok(Arc::new(HubClient {
            config: Arc::new(Config {
                base,
                viewer,
                backoff,
            }),
            http,
            feed: Mutex::new(None),
        }))
    }

    async fn send(request: reqwest::RequestBuilder) -> Result<Vec<u8>, HubError> {
        let response = request.send().await.map_err(network)?;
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
        let url = self.config.url(&path)?;
        let request = self.http.get(url);
        runtime()
            .spawn(HubClient::send(request))
            .await
            .map_err(joined)?
    }

    /// Posts a command (the cockpit's command JSON) and returns the hub's reply. Each call carries a fresh
    /// idempotency key, so a retry by the transport cannot run a command twice.
    pub async fn act(&self, command_json: Vec<u8>) -> Result<Vec<u8>, HubError> {
        let url = self.config.url("/api/cockpit/actions")?;
        let request = self
            .http
            .post(url)
            .header("content-type", "application/json")
            .header("idempotency-key", uuid::Uuid::new_v4().to_string())
            .body(command_json);
        runtime()
            .spawn(HubClient::send(request))
            .await
            .map_err(joined)?
    }

    /// Opens the feed and keeps it open until `close`: frames reach the listener in order, with the connection's
    /// state; a dropped connection is retried with backoff and resumed after the last frame seen. A second call
    /// replaces the first.
    pub fn subscribe(&self, listener: Arc<dyn FeedListener>) {
        let (stop, rx) = watch::channel(false);
        let config = self.config.clone();
        let task = runtime().spawn(run_feed(config, listener, rx));
        if let Some(previous) = self
            .feed
            .lock()
            .expect("feed lock")
            .replace(Feed { stop, task })
        {
            previous.end();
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
    }
}

impl Drop for HubClient {
    fn drop(&mut self) {
        if let Some(feed) = self.feed.get_mut().ok().and_then(Option::take) {
            feed.end();
        }
    }
}
