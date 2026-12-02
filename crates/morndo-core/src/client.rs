use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::header::AUTHORIZATION;
use rustls::client::danger::ServerCertVerifier;
use serde_json::json;
use tokio::sync::watch;
use url::Url;

use crate::auth::{Bearer, HubAuthError, TokenExchange, TokenExchangeError};
use crate::backoff::Backoff;
use crate::error::HubError;
use crate::feed::{FeedListener, Outbox, run_feed};
use crate::link::{self, LinkSignIn};
use crate::pin::{self, HubPin, IDENTITY_PATH, PinState, PinVerifier, Pinned};
use crate::unavailable::{self, Attempt};
use crate::{SessionRelay, SessionRelayListener, runtime};

/// The hub's cockpit API root. Paths handed to `get` start with it.
pub(crate) const FEED_PATH: &str = "/api/cockpit/feed";

pub(crate) struct Config {
    base: Url,
    viewer: Option<String>,
    bearer: Mutex<Option<Arc<Bearer>>>,
    /// Anonymous reads. Like every client here, its TLS is the pinned check (H50).
    pub http: reqwest::Client,
    /// Everything that carries the token, a registration or a code: no redirect, HTTP/1.1, never retried.
    pub private_http: reqwest::Client,
    /// The inner certificate check only, never with a bearer: statement recovery (H52) and vouched link sign-in (H51).
    unpinned_http: reqwest::Client,
    /// The token-less sockets' TLS, with the same pinned check.
    pub socket_tls: Arc<rustls::ClientConfig>,
    pin: Arc<PinState>,
    /// The hub proved the pinned key on this client since the pin last changed or a check failed.
    verified: AtomicBool,
    /// One identity check or statement fetch at a time.
    check: tokio::sync::Mutex<()>,
    pub backoff: Backoff,
}

impl Config {
    /// `inner`: the certificate check the pin narrows (the platform's when none is given).
    pub(crate) fn new(
        base_url: &str,
        viewer: Option<String>,
        backoff: Backoff,
        inner: Option<Arc<dyn ServerCertVerifier>>,
    ) -> Result<Self, HubError> {
        let base = Url::parse(base_url).map_err(|e| HubError::InvalidUrl {
            message: e.to_string(),
        })?;
        if !matches!(base.scheme(), "http" | "https") || base.host_str().is_none() {
            return Err(HubError::InvalidUrl {
                message: "the address must start with http:// or https://".into(),
            });
        }
        let inner = match inner {
            Some(inner) => inner,
            None => pin::platform_verifier().map_err(tls)?,
        };
        let state = Arc::new(PinState::default());
        let pinned: Arc<dyn ServerCertVerifier> =
            Arc::new(PinVerifier::new(inner.clone(), state.clone()));
        let one = || {
            http_builder()
                .redirect(reqwest::redirect::Policy::none())
                .http1_only()
                .retry(reqwest::retry::never())
        };
        Ok(Self {
            base,
            viewer,
            backoff,
            bearer: Mutex::new(None),
            http: http_builder()
                .tls_backend_preconfigured(
                    pin::tls_config(pinned.clone(), &[b"h2", b"http/1.1"]).map_err(tls)?,
                )
                .build()
                .map_err(network)?,
            private_http: one()
                .tls_backend_preconfigured(
                    pin::tls_config(pinned.clone(), &[b"http/1.1"]).map_err(tls)?,
                )
                .build()
                .map_err(network)?,
            unpinned_http: one()
                .tls_backend_preconfigured(pin::tls_config(inner, &[b"http/1.1"]).map_err(tls)?)
                .build()
                .map_err(network)?,
            socket_tls: Arc::new(pin::tls_config(pinned, &[b"http/1.1"]).map_err(tls)?),
            pin: state,
            verified: AtomicBool::new(false),
            check: tokio::sync::Mutex::new(()),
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

    /// The client for a request: the private one when it carries the token.
    pub(crate) fn client(&self, private: bool) -> &reqwest::Client {
        if private {
            &self.private_http
        } else {
            &self.http
        }
    }

    /// Plain http to this Mac itself (the stand-in, a local hub, the core's tests): with no pin, nothing to check.
    fn plain_loopback(&self) -> bool {
        self.base.scheme() == "http" && secure_enough(&self.base)
    }

    /// Before the first request that carries the token, a registration or a code (H50): the hub proves its key once on
    /// this client, again after a failed check or a new pin. Always with a pin; without one, except over plain http to
    /// this Mac, and then the first key the hub proves is kept (the first sign-in's pin, or a token's from before S8).
    pub(crate) async fn ensure_identity(&self) -> Result<(), HubError> {
        if self.pin.current().is_none() && self.plain_loopback() {
            return Ok(());
        }
        let _turn = self.check.lock().await;
        if self.verified.load(Ordering::Acquire) {
            return Ok(());
        }
        self.prove_locked().await.map(|_| ())
    }

    /// Before each feed or relay connection (H50): with a pin, every time, token or not, so a hub answering another key
    /// ends the socket as a 4401 does. Without one, only for a token leaving this Mac.
    pub(crate) async fn check_before_socket(&self, has_token: bool) -> Result<(), HubError> {
        if self.pin.current().is_none() && (!has_token || self.plain_loopback()) {
            return Ok(());
        }
        let _turn = self.check.lock().await;
        self.prove_locked().await.map(|_| ())
    }

    /// One identity check, now, over the pinned connection. When the handshake refused a TLS key the statement does not
    /// list, the newest statement is fetched without the token instead (H52).
    async fn prove_locked(&self) -> Result<Pinned, HubError> {
        let mark = self.pin.refusals();
        let asked = self.ask_identity(&self.private_http).await;
        let refused = self.pin.refused_since(mark);
        match (asked, refused) {
            (Err(HubError::Network { .. }), Some(presented)) => self.rotate_locked(presented).await,
            (Ok((body, nonce)), _) => {
                let current = self.pin.current();
                match pin::check_answer(&body, &nonce, current.as_ref(), &self.base.origin()) {
                    Ok(next) => {
                        self.pin.keep(next.clone());
                        self.verified.store(true, Ordering::Release);
                        Ok(next)
                    }
                    Err(mismatch) => Err(self.stopped(mismatch.pinned, mismatch.presented)),
                }
            }
            (Err(error), _) => {
                self.verified.store(false, Ordering::Release);
                Err(error)
            }
        }
    }

    /// The pin refused the hub's TLS key `presented`: fetch the newest statement without the token, over the inner
    /// check alone, and keep it if the pinned key proves itself and signed a higher version that lists the key.
    async fn rotate_locked(&self, presented: String) -> Result<Pinned, HubError> {
        let Some(current) = self.pin.current() else {
            return Err(HubError::Network {
                message: "the hub's TLS key was refused".into(),
            });
        };
        if current.lists(&presented) {
            // Another request took the newer statement meanwhile.
            return Ok(current);
        }
        // Whatever that server answers, the key it showed is not the pinned hub's: an error status, an unreadable answer or
        // a statement that does not admit the key all stop as a mismatch, never as the answer to the original request.
        let Ok((body, nonce)) = self.ask_identity(&self.unpinned_http).await else {
            return Err(self.stopped(current.fingerprint.clone(), presented));
        };
        match pin::check_answer(&body, &nonce, Some(&current), &self.base.origin()) {
            Ok(next) if next.version > current.version && next.lists(&presented) => {
                self.pin.keep(next.clone());
                self.verified.store(true, Ordering::Release);
                Ok(next)
            }
            // The pinned key proved itself, but vouches for no such TLS key: that key is what does not match.
            Ok(_) => Err(self.stopped(current.fingerprint.clone(), presented)),
            Err(mismatch) if mismatch.presented == current.fingerprint => {
                Err(self.stopped(mismatch.pinned, presented))
            }
            Err(mismatch) => Err(self.stopped(mismatch.pinned, mismatch.presented)),
        }
    }

    /// After a link sign-in's approval (S8b, H51): the hub proves its key, over the platform's check alone, and that key
    /// must be the one the approving device vouched for. It then is this client's pin, in place of any other: a vouched
    /// key is how a Mac recovers from a changed one. Another key stops, naming both.
    pub(crate) async fn prove_vouched(
        &self,
        fingerprint: &str,
        accept: impl FnOnce() -> bool,
    ) -> Result<Option<Pinned>, HubError> {
        let _turn = self.check.lock().await;
        let (body, nonce) = self.ask_identity(&self.unpinned_http).await?;
        let current = self.pin.current();
        let same_identity = current
            .as_ref()
            .filter(|pin| pin.fingerprint == fingerprint);
        match pin::check_answer(&body, &nonce, same_identity, &self.base.origin()) {
            Ok(next) if next.fingerprint == fingerprint => {
                if !accept() {
                    return Ok(None);
                }
                // A client still holding a bearer for the previous key stays pinned to it. The caller installs
                // the new pin alongside the new token on a fresh client.
                let bearer = self.bearer.lock().expect("device token lock");
                if current.is_none() || same_identity.is_some() || bearer.is_none() {
                    self.pin.set(next.clone());
                    self.verified.store(true, Ordering::Release);
                } else {
                    self.verified.store(false, Ordering::Release);
                }
                Ok(Some(next))
            }
            Ok(next) => Err(self.stopped(fingerprint.to_string(), next.fingerprint)),
            Err(mismatch) => Err(self.stopped(fingerprint.to_string(), mismatch.presented)),
        }
    }

    /// Link requests carry only the fresh link secret. Platform TLS lets a Mac ask for a new vouch even when its
    /// old pin would refuse the handshake. The received bearer stays in memory until the vouch checks out.
    pub(crate) async fn send_link(
        &self,
        path: &str,
        body: String,
        offset: Arc<AtomicI64>,
    ) -> Result<Vec<u8>, HubError> {
        let request = self
            .unpinned_http
            .post(self.url(path, true)?)
            .header("content-type", "application/json")
            .body(body);
        HubClient::send(request, offset, None).await
    }

    fn stopped(&self, pinned: String, presented: String) -> HubError {
        self.verified.store(false, Ordering::Release);
        HubError::IdentityMismatch { pinned, presented }
    }

    /// `GET /api/cockpit/identity` with a fresh 32-byte nonce, with no token: the answer's bytes and the nonce.
    async fn ask_identity(&self, http: &reqwest::Client) -> Result<(Vec<u8>, Vec<u8>), HubError> {
        let nonce = rand::random::<[u8; 32]>();
        let mut url = self.url(IDENTITY_PATH, true)?;
        url.query_pairs_mut()
            .append_pair("nonce", &URL_SAFE_NO_PAD.encode(nonce));
        let response = http.get(url).send().await.map_err(network)?;
        let status = response.status();
        let body = response.bytes().await.map_err(network)?.to_vec();
        if !status.is_success() {
            // H52: a check that does not succeed is never the hub's answer to the request that needed it. A server at
            // the hub's address that answers it with an error status (a hub from before S8, or not a hub) did not prove
            // the pinned key, and the token was never sent: the Mac sees an identity failure, not "the hub ended this
            // session", and keeps its token.
            let pinned = self
                .pin
                .current()
                .map(|pin| pin.fingerprint)
                .unwrap_or_default();
            return Err(self.stopped(pinned, String::new()));
        }
        Ok((body, nonce.to_vec()))
    }

    /// After a send that failed to connect (`network`): if the pin refused the hub's TLS key in its handshake since
    /// `mark`, take the newest statement (H52). True: send once more. Nothing went out in the refused handshake, so the
    /// second send is the first that arrives.
    pub(crate) async fn after_refusal(&self, mark: u64, network: bool) -> Result<bool, HubError> {
        let Some(presented) = self.pin.refused_since(mark).filter(|_| network) else {
            return Ok(false);
        };
        let _turn = self.check.lock().await;
        self.rotate_locked(presented).await.map(|_| true)
    }

    /// Sends; when the pin refused the hub's TLS key in that handshake, takes the newest statement (H52) and sends once
    /// more.
    pub(crate) async fn send_pinned<T, F>(&self, send: impl Fn() -> F) -> Result<T, HubError>
    where
        F: Future<Output = Result<T, HubError>>,
    {
        let mark = self.refusals();
        let sent = send().await;
        if self.after_refusal(mark, is_network(&sent)).await? {
            return send().await;
        }
        sent
    }

    /// Whether the pin refused a TLS key since `mark` (`refusals`).
    pub(crate) fn refused_since(&self, mark: u64) -> bool {
        self.pin.refused_since(mark).is_some()
    }

    pub(crate) fn refusals(&self) -> u64 {
        self.pin.refusals()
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
        Self::open(Config::new(&base_url, viewer, backoff, None)?)
    }

    /// As `with_backoff`, with the certificate check the pin narrows instead of the platform's: a test gives one that
    /// trusts its own CA, so the pin's rules are tested on any machine.
    pub fn with_verifier(
        base_url: String,
        viewer: Option<String>,
        backoff: Backoff,
        verifier: Arc<dyn ServerCertVerifier>,
    ) -> Result<Arc<HubClient>, HubError> {
        Self::open(Config::new(&base_url, viewer, backoff, Some(verifier))?)
    }

    fn open(config: Config) -> Result<Arc<HubClient>, HubError> {
        Ok(Arc::new(HubClient {
            config: Arc::new(config),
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
        let config = self.config.clone();
        let offset = self.offset.clone();
        runtime()
            .spawn(async move {
                // A code: the hub proves its key first (H50).
                config.ensure_identity().await?;
                let send = || {
                    let request = config
                        .private_http
                        .post(url.clone())
                        .header("content-type", "application/json")
                        .body(body.to_string());
                    HubClient::exchange_once(
                        authorize(request, config.bearer().as_deref()),
                        offset.clone(),
                    )
                };
                let mark = config.refusals();
                let mut sent = send().await;
                if config.after_refusal(mark, is_network(&sent)).await? {
                    sent = send().await;
                }
                let (status, body) = sent?;
                if !status.is_success() {
                    return Err(TokenExchangeError::Refused {
                        status: status.as_u16(),
                    });
                }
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
        let config = self.config.clone();
        let offset = self.offset.clone();
        runtime()
            .spawn(async move {
                if bearer.is_some() {
                    config.ensure_identity().await?;
                }
                let send = || {
                    let request = config
                        .private_http
                        .post(url.clone())
                        .header("content-type", "application/json")
                        .body(body.to_string());
                    HubClient::send(request, offset.clone(), bearer.clone())
                };
                config.send_pinned(send).await
            })
            .await
            .map_err(joined)?
    }

    async fn read(&self, path: String, timeout: Option<Duration>) -> Result<Vec<u8>, HubError> {
        let bearer = self.config.bearer();
        let url = self.config.url(&path, bearer.is_some())?;
        let config = self.config.clone();
        let offset = self.offset.clone();
        runtime()
            .spawn(async move {
                if bearer.is_some() {
                    config.ensure_identity().await?;
                }
                let send = || {
                    let mut request = config.client(bearer.is_some()).get(url.clone());
                    if let Some(timeout) = timeout {
                        request = request.timeout(timeout);
                    }
                    HubClient::send(request, offset.clone(), bearer.clone())
                };
                config.send_pinned(send).await
            })
            .await
            .map_err(joined)?
    }

    /// One token exchange: the answer's status and bytes, or why it never came.
    async fn exchange_once(
        request: reqwest::RequestBuilder,
        offset: Arc<AtomicI64>,
    ) -> Result<(reqwest::StatusCode, Vec<u8>), HubError> {
        let response = request.send().await.map_err(network)?;
        update_clock(&response, &offset);
        let status = response.status();
        let body = response.bytes().await.map_err(network)?;
        Ok((status, body.to_vec()))
    }

    pub(crate) async fn send(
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

fn is_network<T>(result: &Result<T, HubError>) -> bool {
    matches!(result, Err(HubError::Network { .. }))
}

fn tls(error: rustls::Error) -> HubError {
    HubError::Network {
        message: format!("the TLS check could not start: {error}"),
    }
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
        let config = self.config.clone();
        let offset = self.offset.clone();
        runtime()
            .spawn(async move {
                if bearer.is_some() {
                    config.ensure_identity().await?;
                }
                let http = config.client(bearer.is_some());
                let request = || {
                    http.post(url.clone())
                        .header("content-type", "application/json")
                        .header("idempotency-key", &idempotency_key)
                        .body(command_json.clone())
                };
                // A hub that is updating answers 503 `unavailable`: nothing ran, and the same request, with the same
                // key, is sent again after its Retry-After (unavailable.rs).
                let send = || {
                    unavailable::resend_while_unavailable(|| async {
                        let mark = config.refusals();
                        let answer =
                            HubClient::send_timed(request(), offset.clone(), bearer.clone()).await;
                        // A handshake the pin refused sent nothing: send_pinned decides what comes next.
                        if matches!(answer.result, Err(HubError::Network { .. }))
                            && !config.refused_since(mark)
                        {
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
                };
                config.send_pinned(send).await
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

    /// As `exchange_app_token`, with this install's id: the app registers it with the sheet (`start_sheet`) and sends it
    /// with the exchange (ADR-0044, amended by S8), and the hub refuses a code whose registration named another install.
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

    /// Registers this Mac's sign-in before the sheet opens (S8, H53): `POST /api/cockpit/auth/sheet` with the PKCE
    /// challenge, the state, the Mac's name and its install id, with no token and no Origin, after the hub proved its
    /// key. Answers the page the sheet opens, which carries only the flow; a page that is not on the hub's own origin is
    /// refused, as for the step-up.
    pub async fn start_sheet(
        &self,
        code_challenge: String,
        state: String,
        device_name: String,
        install_id: Option<String>,
    ) -> Result<SheetPage, HubError> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Answer {
            url: String,
            expires_at: String,
        }
        let url = self.config.url("/api/cockpit/auth/sheet", true)?;
        let mut body = json!({
            "codeChallenge": code_challenge, "codeChallengeMethod": "S256", "state": state, "deviceName": device_name,
        });
        if let Some(install_id) = install_id {
            body["installId"] = json!(install_id);
        }
        let config = self.config.clone();
        let offset = self.offset.clone();
        let answer = runtime()
            .spawn(async move {
                // A registration: the hub proves its key first (H50).
                config.ensure_identity().await?;
                let send = || {
                    let request = config
                        .private_http
                        .post(url.clone())
                        .header("content-type", "application/json")
                        .body(body.to_string());
                    HubClient::send(request, offset.clone(), None)
                };
                config.send_pinned(send).await
            })
            .await
            .map_err(joined)??;
        let off_origin = || HubError::InvalidUrl {
            message: "the sign-in page is not on the hub's origin".into(),
        };
        let answer: Answer = serde_json::from_slice(&answer).map_err(|_| off_origin())?;
        let page = Url::parse(&answer.url).map_err(|_| off_origin())?;
        let hub = self.config.url("/", true)?;
        if !matches!(page.scheme(), "http" | "https") || page.origin() != hub.origin() {
            return Err(off_origin());
        }
        Ok(SheetPage {
            url: page.into(),
            expires_at: answer.expires_at,
        })
    }

    /// Starts a link sign-in (S8b): `POST /api/cockpit/auth/link` with the Mac's name and install id, no token. The
    /// answer is the code to show and the hub's approve page; the QR address adds this request's fresh key (`k=`) to
    /// its fragment, which no server sees, and a page that is not on the hub's own origin is refused.
    pub async fn start_link(
        &self,
        device_name: String,
        install_id: Option<String>,
    ) -> Result<Arc<LinkSignIn>, HubError> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Answer {
            link_id: String,
            secret: String,
            code: String,
            url: String,
            expires_at: String,
        }
        let mut body = json!({ "deviceName": device_name });
        if let Some(install_id) = install_id {
            body["installId"] = json!(install_id);
        }
        let config = self.config.clone();
        let offset = self.offset.clone();
        // Build the handle on the core's runtime, so dropping the caller during start drops the handle
        // and cancels any request the hub has already opened.
        runtime()
            .spawn(async move {
                let answer = config
                    .send_link("/api/cockpit/auth/link", body.to_string(), offset.clone())
                    .await?;
                let off_origin = || HubError::InvalidUrl {
                    message: "the approve page is not on the hub's origin".into(),
                };
                let answer: Answer = serde_json::from_slice(&answer).map_err(|_| off_origin())?;
                let mut page = Url::parse(&answer.url).map_err(|_| off_origin())?;
                let fragment = page.fragment().unwrap_or_default().to_string();
                if !matches!(page.scheme(), "http" | "https")
                    || page.origin() != config.base.origin()
                    || fragment.is_empty()
                {
                    return Err(off_origin());
                }
                let key = rand::random::<[u8; 16]>();
                page.set_fragment(Some(&format!(
                    "{fragment}&k={}",
                    URL_SAFE_NO_PAD.encode(key)
                )));
                Ok(Arc::new(LinkSignIn::new(link::Inner {
                    config,
                    offset,
                    id: answer.link_id,
                    secret: answer.secret,
                    key,
                    code: answer.code,
                    qr: page.into(),
                    expires_at: answer.expires_at,
                })))
            })
            .await
            .map_err(joined)?
    }

    /// Installs the pin the app keeps for this hub. One that does not check (its own signature, fingerprint or origin)
    /// is refused as a mismatch, and nothing is installed. The next request that carries the token checks the hub
    /// against it.
    pub fn set_hub_pin(&self, pin: HubPin) -> Result<(), HubError> {
        let checked = Pinned::from_pin(&pin, &self.config.base.origin()).map_err(|mismatch| {
            HubError::IdentityMismatch {
                pinned: mismatch.pinned,
                presented: mismatch.presented,
            }
        })?;
        self.config.pin.set(checked);
        self.config.verified.store(false, Ordering::Release);
        Ok(())
    }

    /// The pin as it stands: the one installed, with any newer statement the hub proved since, or the first key a check
    /// proved on a client that had none. The app keeps it with the token.
    pub fn hub_pin(&self) -> Option<HubPin> {
        self.config.pin.current().map(|pinned| pinned.hub_pin())
    }

    /// The hub proves its key now, over any address: against the pin, or, with none yet, against itself, and that key is
    /// then this client's pin. Every sign-in runs it before the sheet opens; it answers the pin to keep.
    pub async fn check_hub_identity(&self) -> Result<HubPin, HubError> {
        let config = self.config.clone();
        runtime()
            .spawn(async move {
                let _turn = config.check.lock().await;
                config.prove_locked().await.map(|pinned| pinned.hub_pin())
            })
            .await
            .map_err(joined)?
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
        guard
            .as_ref()?
            .auth_error
            .lock()
            .expect("feed auth lock")
            .clone()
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

/// The page a registered sheet opens: `<hub>/pair/app?flow=<id>`, and when the registration stops working.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct SheetPage {
    pub url: String,
    pub expires_at: String,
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
