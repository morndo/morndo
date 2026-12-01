use std::sync::atomic::{AtomicI64, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::header::AUTHORIZATION;
use serde_json::json;
use tokio::sync::watch;
use url::Url;

use crate::auth::{Bearer, HubAuthError, TokenExchange, TokenExchangeError};
use crate::backoff::Backoff;
use crate::error::HubError;
use crate::feed::{FeedListener, Outbox, run_feed};
use crate::unavailable::{self, Attempt};
use crate::{SessionRelay, SessionRelayListener, runtime};

/// The hub's cockpit API root. Paths handed to `get` start with it.
pub(crate) const FEED_PATH: &str = "/api/cockpit/feed";

pub(crate) struct Config {
    base: Url,
    viewer: Option<String>,
    bearer: Mutex<Option<Arc<Bearer>>>,
    pub private_http: reqwest::Client,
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
            bearer: Mutex::new(None),
            private_http: http_builder()
                .redirect(reqwest::redirect::Policy::none())
                .http1_only()
                .retry(reqwest::retry::never())
                .build()
                .map_err(network)?,
        })
    }

    pub(crate) fn bearer(&self) -> Option<Arc<Bearer>> {
        self.bearer.lock().expect("device token lock").clone()
    }

    /// A URL for the hub path. The bearer identifies its own viewer and stays on this origin.
    pub(crate) fn url(&self, path: &str, private: bool) -> Result<Url, HubError> {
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
        if private && url.origin() != base.origin() {
            return Err(HubError::InvalidUrl {
                message: "authenticated requests must stay on the hub origin".into(),
            });
        }
        if private && !secure_enough(&url) {
            return Err(HubError::InvalidUrl {
                message: "this hub's address is not secure: use its https address".into(),
            });
        }
        if !private && let Some(viewer) = &self.viewer {
            url.query_pairs_mut().append_pair("as", viewer);
        }
        Ok(url)
    }
}

/// The bearer travels over https, or over plain http only to this Mac itself (the stand-in, a local hub).
fn secure_enough(url: &Url) -> bool {
    match url.host() {
        _ if url.scheme() == "https" => true,
        Some(url::Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

struct Feed {
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
    outbox: Arc<Outbox>,
    upgrade_status: Arc<AtomicU16>,
    auth_error: Arc<Mutex<Option<HubAuthError>>>,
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
        let http = http_builder().build().map_err(network)?;
        Ok(Arc::new(HubClient {
            config: Arc::new(config),
            http,
            feed: Mutex::new(None),
            offset: Arc::new(AtomicI64::new(NO_OFFSET)),
        }))
    }

    async fn exchange(
        &self,
        body: serde_json::Value,
    ) -> Result<Arc<TokenExchange>, TokenExchangeError> {
        let url = self
            .config
            .url("/api/cockpit/auth/token", true)
            .map_err(|_| TokenExchangeError::Unavailable)?;
        let request = self
            .config
            .private_http
            .post(url)
            .header("content-type", "application/json")
            .body(body.to_string());
        let request = authorize(request, self.config.bearer().as_deref());
        let offset = self.offset.clone();
        runtime()
            .spawn(async move {
                let response = request
                    .send()
                    .await
                    .map_err(|_| TokenExchangeError::Unavailable)?;
                update_clock(&response, &offset);
                let status = response.status();
                if !status.is_success() {
                    return Err(TokenExchangeError::Refused {
                        status: status.as_u16(),
                    });
                }
                let body = response
                    .bytes()
                    .await
                    .map_err(|_| TokenExchangeError::Unavailable)?;
                TokenExchange::decode(&body)
            })
            .await
            .map_err(|_| TokenExchangeError::Unavailable)?
    }

    /// A JSON POST to a sign-in route, with the bearer and on the hub's origin only; never retried (each one is a new
    /// step-up or the same sign-out).
    async fn post_private(&self, path: &str, body: serde_json::Value) -> Result<Vec<u8>, HubError> {
        let bearer = self.config.bearer();
        let url = self.config.url(path, true)?;
        let request = self
            .config
            .private_http
            .post(url)
            .header("content-type", "application/json")
            .body(body.to_string());
        runtime()
            .spawn(HubClient::send(request, self.offset.clone(), bearer))
            .await
            .map_err(joined)?
    }

    async fn read(&self, path: String, timeout: Option<Duration>) -> Result<Vec<u8>, HubError> {
        let bearer = self.config.bearer();
        let url = self.config.url(&path, bearer.is_some())?;
        let mut request = self.http(bearer.as_deref()).get(url);
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        runtime()
            .spawn(HubClient::send(request, self.offset.clone(), bearer))
            .await
            .map_err(joined)?
    }

    fn http(&self, bearer: Option<&Bearer>) -> &reqwest::Client {
        if bearer.is_some() {
            &self.config.private_http
        } else {
            &self.http
        }
    }

    async fn send(
        request: reqwest::RequestBuilder,
        offset: Arc<AtomicI64>,
        bearer: Option<Arc<Bearer>>,
    ) -> Result<Vec<u8>, HubError> {
        HubClient::send_timed(request, offset, bearer).await.result
    }

    /// As `send`, with the Retry-After of the answer.
    async fn send_timed(
        request: reqwest::RequestBuilder,
        offset: Arc<AtomicI64>,
        bearer: Option<Arc<Bearer>>,
    ) -> Attempt<Vec<u8>> {
        let sent = authorize(request, bearer.as_deref()).send().await;
        let response = match sent {
            Ok(response) => response,
            Err(error) => {
                return Attempt {
                    result: Err(network(error)),
                    retry_after: None,
                };
            }
        };
        update_clock(&response, &offset);
        let status = response.status();
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(unavailable::retry_after);
        let body = match response.bytes().await {
            Ok(body) => body.to_vec(),
            Err(error) => {
                return Attempt {
                    result: Err(network(error)),
                    retry_after: None,
                };
            }
        };
        let result = if status.is_success() {
            Ok(body)
        } else {
            let problem = match bearer {
                Some(bearer) => bearer.redact_problem(body),
                None => body,
            };
            Err(HubError::Http {
                status: status.as_u16(),
                problem,
            })
        };
        Attempt {
            result,
            retry_after,
        }
    }
}

fn http_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
}

fn authorize(request: reqwest::RequestBuilder, bearer: Option<&Bearer>) -> reqwest::RequestBuilder {
    match bearer {
        Some(bearer) => request.header(AUTHORIZATION, bearer.header()),
        None => request,
    }
}

fn update_clock(response: &reqwest::Response, offset: &AtomicI64) {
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
    /// A client of the hub at `base_url` (http or https). Anonymous requests carry `?as=<viewer>`
    /// when supplied, which a hub that supports it uses to answer as that person.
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
        let bearer = self.config.bearer();
        let url = self.config.url("/api/cockpit/actions", bearer.is_some())?;
        let http = self.http(bearer.as_deref()).clone();
        let config = self.config.clone();
        let offset = self.offset.clone();
        runtime()
            .spawn(async move {
                let request = || {
                    http.post(url.clone())
                        .header("content-type", "application/json")
                        .header("idempotency-key", &idempotency_key)
                        .body(command_json.clone())
                };
                // A hub that is updating answers 503 `unavailable`: nothing ran, and the same request, with the same
                // key, is sent again after its Retry-After (unavailable.rs).
                unavailable::resend_while_unavailable(|| async {
                    let answer =
                        HubClient::send_timed(request(), offset.clone(), bearer.clone()).await;
                    if matches!(answer.result, Err(HubError::Network { .. })) {
                        // An unanswered POST may already have run. The retry carries the same key.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        if config.bearer() == bearer {
                            return HubClient::send_timed(
                                request(),
                                offset.clone(),
                                bearer.clone(),
                            )
                            .await;
                        }
                    }
                    answer
                })
                .await
            })
            .await
            .map_err(joined)?
    }

    /// Installs the bearer in memory. Future requests and upgrades use it.
    pub fn set_device_token(&self, token: String) -> Result<(), HubAuthError> {
        let bearer = Bearer::new(&token)?;
        *self.config.bearer.lock().expect("device token lock") = Some(Arc::new(bearer));
        Ok(())
    }

    /// Clears the bearer for future requests and upgrades. The app owns the lifetime of open sockets.
    pub fn clear_device_token(&self) {
        self.config.bearer.lock().expect("device token lock").take();
    }

    /// Exchanges a one-time code exactly once and leaves the client's current token as it was.
    pub async fn exchange_app_token(
        &self,
        code: String,
        code_verifier: String,
        device_name: String,
    ) -> Result<Arc<TokenExchange>, TokenExchangeError> {
        self.exchange(json!({"code":code,"codeVerifier":code_verifier,"deviceName":device_name}))
            .await
    }

    /// As `exchange_app_token`, with this install's id: the app sends it on the sheet's query and with the exchange
    /// (ADR-0044), and the hub refuses a code whose sheet named another install.
    pub async fn exchange_app_token_for_install(
        &self,
        code: String,
        code_verifier: String,
        device_name: String,
        install_id: String,
    ) -> Result<Arc<TokenExchange>, TokenExchangeError> {
        self.exchange(json!({
            "code":code,"codeVerifier":code_verifier,"deviceName":device_name,"installId":install_id
        }))
        .await
    }

    /// Asks the hub for a step-up of this device session (`POST /api/cockpit/auth/step-up` with the bearer) and answers
    /// the page the sheet opens. A page that is not on the hub's own origin is refused: the sheet opens nothing else.
    pub async fn start_app_step_up(&self, state: String) -> Result<String, HubError> {
        #[derive(serde::Deserialize)]
        struct Page {
            url: String,
        }
        let body = self
            .post_private("/api/cockpit/auth/step-up", json!({ "state": state }))
            .await?;
        let off_origin = || HubError::InvalidUrl {
            message: "the step-up page is not on the hub's origin".into(),
        };
        let page: Page = serde_json::from_slice(&body).map_err(|_| off_origin())?;
        let url = Url::parse(&page.url).map_err(|_| off_origin())?;
        let hub = self.config.url("/", true)?;
        if !matches!(url.scheme(), "http" | "https") || url.origin() != hub.origin() {
            return Err(off_origin());
        }
        Ok(url.into())
    }

    /// Ends this device session on the hub (`POST /api/cockpit/auth/sign-out` with the bearer). The token stays installed
    /// until `clear_device_token`; the app forgets it either way.
    pub async fn sign_out_app(&self) -> Result<(), HubError> {
        self.post_private("/api/cockpit/auth/sign-out", json!({}))
            .await
            .map(|_| ())
    }

    /// Opens a relay using this client's hub, backoff and device token.
    pub fn open_session_relay(
        &self,
        listener: Arc<dyn SessionRelayListener>,
    ) -> Result<Arc<SessionRelay>, HubError> {
        SessionRelay::open(self.config.clone(), listener)
    }

    /// Opens the feed and keeps it open until `close`: frames reach the listener in order, with the connection's
    /// state; a dropped connection is retried with backoff and resumed after the last frame seen. A second call
    /// replaces the first.
    pub fn subscribe(&self, listener: Arc<dyn FeedListener>) {
        let (stop, rx) = watch::channel(false);
        let config = self.config.clone();
        let outbox = Outbox::spawn(listener);
        let upgrade_status = Arc::new(AtomicU16::new(0));
        let auth_error = Arc::new(Mutex::new(None));
        let previous = {
            let mut feed = self.feed.lock().expect("feed lock");
            let task = runtime().spawn(run_feed(
                config,
                outbox.clone(),
                rx,
                upgrade_status.clone(),
                auth_error.clone(),
            ));
            feed.replace(Feed {
                stop,
                task,
                outbox,
                upgrade_status,
                auth_error,
            })
        };
        if let Some(previous) = previous {
            previous.end();
        }
    }

    /// The feed's terminal authentication failure, available when its listener reports Offline.
    pub fn feed_auth_error(&self) -> Option<HubAuthError> {
        let guard = self.feed.lock().expect("feed lock");
        *guard.as_ref()?.auth_error.lock().expect("feed auth lock")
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
