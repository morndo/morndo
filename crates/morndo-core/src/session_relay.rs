//! Viewer-side JSON-RPC for the cockpit's session relay.

mod delivery;
mod wire;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, value::RawValue};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use tokio::time::{Instant, MissedTickBehavior};
use tokio_tungstenite::tungstenite::{Message, protocol::frame::coding::CloseCode};

use crate::client::Config;
use crate::socket::SESSION_ENDED;
use crate::{Backoff, ConnectionState, HubAuthError, HubError, runtime};

use delivery::{Delivery, Outbox};
use wire::{Fields, Wire};

const PATH: &str = "/api/cockpit/sessions";
const CALL_BOUND: usize = 64;
const CALL_BYTES: usize = 32 * 1024 * 1024;
// The daemon admits up to 256 sessions per connection.
const SUBSCRIPTION_BOUND: usize = 256;
const OFFLINE_AFTER: u32 = 3;
const SILENCE: Duration = Duration::from_secs(60);
const PING_INTERVAL: Duration = Duration::from_secs(25);
// -32053: the hub is updating and forwarded nothing. The same call is sent again in a second, for a minute at most.
const UPDATING: i32 = -32053;
const UPDATING_WAIT: Duration = Duration::from_secs(1);
const UPDATING_BUDGET: Duration = Duration::from_secs(60);
const SUBSCRIBE: &str = "session.subscribe";
const UNSUBSCRIBE: &str = "session.unsubscribe";

type Reply = Result<Vec<u8>, SessionRelayError>;

#[derive(Clone, Debug, thiserror::Error, uniffi::Error)]
pub enum SessionRelayError {
    #[error("JSON-RPC error {code}: {message}")]
    Rpc { code: i32, message: String },
    #[error("The session relay is disconnected")]
    Disconnected,
    #[error("The session relay is busy")]
    Busy,
    #[error("Invalid JSON parameters: {message}")]
    InvalidParams { message: String },
    #[error("Invalid session relay response")]
    InvalidResponse,
    #[error("The hub does not support safe retries for this call")]
    KeyedCallsUnsupported,
    #[error("A send without an idempotency key may have reached the session")]
    UnkeyedSendUncertain,
    #[error("Confirm with a fresh passkey")]
    StepUpRequired,
    #[error("The device session ended")]
    SessionEnded,
    #[error("Sign in to the hub again")]
    Unauthorized,
    #[error("The hub did not prove the identity key this Mac pinned")]
    IdentityMismatch { pinned: String, presented: String },
}

impl SessionRelayError {
    fn send_may_have_run(&self) -> bool {
        match self {
            Self::Disconnected | Self::InvalidResponse => true,
            Self::Rpc {
                code: -32000,
                message,
            } => message.contains("may have done this"),
            _ => false,
        }
    }

    fn from_auth(error: HubAuthError) -> Self {
        match error {
            HubAuthError::StepUpRequired => Self::StepUpRequired,
            HubAuthError::SessionEnded => Self::SessionEnded,
            HubAuthError::Unauthorized => Self::Unauthorized,
            HubAuthError::InvalidToken => Self::Disconnected,
            HubAuthError::IdentityMismatch { pinned, presented } => {
                Self::IdentityMismatch { pinned, presented }
            }
        }
    }

    fn auth_error(&self) -> Option<HubAuthError> {
        match self {
            Self::StepUpRequired => Some(HubAuthError::StepUpRequired),
            Self::SessionEnded => Some(HubAuthError::SessionEnded),
            Self::Unauthorized => Some(HubAuthError::Unauthorized),
            Self::IdentityMismatch { pinned, presented } => Some(HubAuthError::IdentityMismatch {
                pinned: pinned.clone(),
                presented: presented.clone(),
            }),
            _ => None,
        }
    }
}

/// Callbacks run in order on a dedicated delivery thread.
#[uniffi::export(with_foreign)]
pub trait SessionRelayListener: Send + Sync {
    /// The server notification as UTF-8 JSON. A resync signal is handled via `on_reset`.
    fn on_notification(&self, frame: Vec<u8>);
    /// Replace this session with the snapshot in the `session.subscribe` result, then apply subsequent events.
    /// Initial snapshot subscriptions also arrive here so they share the same ordering as subsequent events.
    fn on_reset(&self, session_id: String, result_json: Vec<u8>);
    fn on_state(&self, state: ConnectionState);
}

struct Call {
    method: String,
    quoted_method: String,
    params: Box<RawValue>,
    key: Option<CallKey>,
    reply: oneshot::Sender<Reply>,
    _permit: OwnedSemaphorePermit,
}

#[derive(Clone)]
struct CallKey {
    value: String,
    sent_unkeyed: Option<Arc<AtomicBool>>,
}

impl CallKey {
    fn for_wire(
        self,
        params: Box<RawValue>,
        supports_keys: bool,
    ) -> Result<Box<RawValue>, SessionRelayError> {
        let mut fields: BTreeMap<String, Box<RawValue>> =
            serde_json::from_str(params.get()).map_err(invalid_params)?;
        if supports_keys {
            fields.insert(
                "idempotencyKey".into(),
                serde_json::value::to_raw_value(&self.value).expect("JSON string"),
            );
        } else {
            let sent_unkeyed = self
                .sent_unkeyed
                .expect("legacy send allowed by the driver");
            sent_unkeyed.store(true, Ordering::Release);
            if fields.remove("idempotencyKey").is_none() {
                return Ok(params);
            }
        }
        serde_json::value::to_raw_value(&fields).map_err(invalid_params)
    }
}

fn invalid_params(error: serde_json::Error) -> SessionRelayError {
    SessionRelayError::InvalidParams {
        message: error.to_string(),
    }
}

/// One viewer's connection to the hub's session relay. Dropping it stops reconnects and subscriptions.
#[derive(uniffi::Object)]
pub struct SessionRelay {
    calls: mpsc::Sender<Call>,
    call_bytes: Arc<Semaphore>,
    stopped: Arc<AtomicBool>,
    auth_error: Arc<Mutex<Option<HubAuthError>>>,
    task: tokio::task::JoinHandle<()>,
}

impl SessionRelay {
    /// As `new`, with a caller-supplied backoff.
    pub fn with_backoff(
        base_url: String,
        viewer: Option<String>,
        listener: Arc<dyn SessionRelayListener>,
        backoff: Backoff,
    ) -> Result<Arc<Self>, HubError> {
        Self::open(
            Arc::new(Config::new(&base_url, viewer, backoff, None)?),
            listener,
        )
    }

    pub(crate) fn open(
        config: Arc<Config>,
        listener: Arc<dyn SessionRelayListener>,
    ) -> Result<Arc<Self>, HubError> {
        config.url(PATH, config.bearer().is_some())?;
        let (calls, rx) = mpsc::channel(CALL_BOUND);
        let stopped = Arc::new(AtomicBool::new(false));
        let auth_error = Arc::new(Mutex::new(None));
        let driver = Driver {
            outbox: Outbox::spawn(listener, stopped.clone()),
            calls: rx,
            subscriptions: BTreeMap::new(),
            state: None,
            auth_error: auth_error.clone(),
        };
        let task = runtime().spawn(driver.run(config));
        Ok(Arc::new(Self {
            calls,
            call_bytes: Arc::new(Semaphore::new(CALL_BYTES)),
            stopped,
            auth_error,
            task,
        }))
    }

    fn disconnection_error(&self) -> SessionRelayError {
        self.auth_error().map_or(
            SessionRelayError::Disconnected,
            SessionRelayError::from_auth,
        )
    }
}

#[uniffi::export]
impl SessionRelay {
    #[uniffi::constructor]
    pub fn new(
        base_url: String,
        viewer: Option<String>,
        listener: Arc<dyn SessionRelayListener>,
    ) -> Result<Arc<Self>, HubError> {
        Self::with_backoff(base_url, viewer, listener, Backoff::default())
    }

    /// Send one JSON-RPC request. The result is UTF-8 JSON, including `null` for a null result.
    /// A caller key goes in `params.idempotencyKey` and requires relay support for keyed calls.
    /// A disconnect fails unanswered calls. Only subscriptions are restored automatically.
    pub async fn call(&self, method: String, params: Vec<u8>, key: Option<String>) -> Reply {
        let key = key.map(|value| CallKey {
            value,
            sent_unkeyed: None,
        });
        self.request(method, params, key).await
    }

    /// Send a new message. Use its key on a capable connection, or send unkeyed to an older relay.
    /// An uncertain unkeyed send has no key that can be replayed safely.
    pub async fn call_new_send(&self, params: Vec<u8>, key: String) -> Reply {
        let sent_unkeyed = Arc::new(AtomicBool::new(false));
        let key = CallKey {
            value: key,
            sent_unkeyed: Some(sent_unkeyed.clone()),
        };
        match self.request("session.send".into(), params, Some(key)).await {
            Err(error) if sent_unkeyed.load(Ordering::Acquire) && error.send_may_have_run() => {
                Err(SessionRelayError::UnkeyedSendUncertain)
            }
            reply => reply,
        }
    }

    /// The terminal authentication failure, available when the listener reports Offline.
    pub fn auth_error(&self) -> Option<HubAuthError> {
        self.auth_error.lock().expect("relay auth lock").clone()
    }

    /// Stop the connection and discard deliveries still waiting for the listener.
    pub fn close(&self) {
        self.stopped.store(true, Ordering::Release);
        self.task.abort();
    }
}

impl SessionRelay {
    /// One call, sent again with the same params and key while the hub answers -32053 (it is updating and has not
    /// forwarded it), a second apart and a minute at most.
    async fn request(&self, method: String, params: Vec<u8>, key: Option<CallKey>) -> Reply {
        let started = Instant::now();
        loop {
            let reply = self
                .request_once(method.clone(), params.clone(), key.clone())
                .await;
            match reply {
                Err(SessionRelayError::Rpc { code: UPDATING, .. })
                    if started.elapsed() + UPDATING_WAIT <= UPDATING_BUDGET
                        && !self.stopped.load(Ordering::Acquire) =>
                {
                    // Swift polls this future with no tokio runtime, so the timer runs on the core's own.
                    let _ = runtime()
                        .spawn(async { tokio::time::sleep(UPDATING_WAIT).await })
                        .await;
                }
                other => return other,
            }
        }
    }

    async fn request_once(&self, method: String, params: Vec<u8>, key: Option<CallKey>) -> Reply {
        if self.stopped.load(Ordering::Acquire) {
            return Err(SessionRelayError::Disconnected);
        }
        let quoted_method = serde_json::to_string(&method).expect("JSON string");
        // The envelope and a 20-digit id fit in 64 bytes. Budget for an escaped idempotency key and its member name.
        let key_bytes = key.as_ref().map_or(0, |key| {
            32usize.saturating_add(key.value.len().saturating_mul(6))
        });
        let size = params
            .len()
            .max(2)
            .saturating_add(quoted_method.len())
            .saturating_add(64)
            .saturating_add(key_bytes);
        if size > wire::REQUEST_LIMIT {
            return Err(SessionRelayError::InvalidParams {
                message: "the request exceeds the relay limit".into(),
            });
        }
        let permit = self
            .call_bytes
            .clone()
            .try_acquire_many_owned(size as u32)
            .map_err(|_| SessionRelayError::Busy)?;
        let params = if params.is_empty() {
            b"{}"
        } else {
            params.as_slice()
        };
        let params: Box<RawValue> = serde_json::from_slice(params).map_err(invalid_params)?;
        if key.is_some() && !params.get().starts_with('{') {
            return Err(SessionRelayError::InvalidParams {
                message: "keyed calls need an object".into(),
            });
        }
        let (reply, rx) = oneshot::channel();
        self.calls
            .try_send(Call {
                method,
                quoted_method,
                params,
                key,
                reply,
                _permit: permit,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => SessionRelayError::Busy,
                mpsc::error::TrySendError::Closed(_) => self.disconnection_error(),
            })?;
        rx.await.unwrap_or_else(|_| Err(self.disconnection_error()))
    }
}

impl Drop for SessionRelay {
    fn drop(&mut self) {
        self.close();
    }
}

#[derive(Clone, Copy)]
enum Cursor {
    Snapshot,
    /// The first sequence number the listener has not been queued to receive.
    Replay(u64),
}

enum Subscription {
    Active(u64),
    Restore(Cursor),
    Pending { id: u64, fallback: Option<Cursor> },
}

impl Subscription {
    /// The cursor of a previously confirmed subscription, if any.
    fn confirmed(&self) -> Option<Cursor> {
        match self {
            Self::Active(next) => Some(Cursor::Replay(*next)),
            Self::Restore(cursor) => Some(*cursor),
            Self::Pending { fallback, .. } => *fallback,
        }
    }
}

struct Driver {
    outbox: Outbox,
    calls: mpsc::Receiver<Call>,
    subscriptions: BTreeMap<String, Subscription>,
    state: Option<ConnectionState>,
    auth_error: Arc<Mutex<Option<HubAuthError>>>,
}

impl Driver {
    async fn state(&mut self, state: ConnectionState) {
        if self.state != Some(state) {
            self.state = Some(state);
            self.outbox.send(Delivery::State(state)).await;
        }
    }

    async fn run(mut self, config: Arc<Config>) {
        self.state(ConnectionState::Reconnecting).await;
        let mut failures = 0u32;
        loop {
            let mut connection = wire::connect(&config, PATH).await;
            let error = match &mut connection {
                Ok(wire) => {
                    let started = Instant::now();
                    self.state(ConnectionState::Connected).await;
                    let error = self
                        .read_loop(wire)
                        .await
                        .err()
                        .unwrap_or(SessionRelayError::Disconnected);
                    // A socket that repeatedly closes just after initialize still backs off.
                    if started.elapsed() >= PING_INTERVAL {
                        failures = 0;
                    }
                    error
                }
                Err(error) => error.clone(),
            };
            if let Some(auth_error) = error.auth_error() {
                *self.auth_error.lock().expect("relay auth lock") = Some(auth_error);
                self.calls.close();
                while let Ok(call) = self.calls.try_recv() {
                    let _ = call.reply.send(Err(error.clone()));
                }
                // Pending calls observe the terminal error when the wire drops their reply senders.
                drop(connection);
                self.outbox
                    .send(Delivery::State(ConnectionState::Offline))
                    .await;
                return;
            }
            drop(connection);
            self.subscriptions.retain(|_, subscription| {
                if let Some(cursor) = subscription.confirmed() {
                    *subscription = Subscription::Restore(cursor);
                    true
                } else {
                    false
                }
            });
            failures = failures.saturating_add(1);
            self.state(if failures >= OFFLINE_AFTER {
                ConnectionState::Offline
            } else {
                ConnectionState::Reconnecting
            })
            .await;
            let retry = tokio::time::sleep(config.backoff.delay(failures - 1));
            tokio::pin!(retry);
            loop {
                tokio::select! {
                    _ = &mut retry => break,
                    call = self.calls.recv() => {
                        let Some(call) = call else { return };
                        if call.method == UNSUBSCRIBE
                            && let Ok(params) = Fields::parse(call.params.get())
                            && let Some(id) = params.text("sessionId")
                        {
                            self.subscriptions.remove(&id);
                        }
                        let _ = call.reply.send(Err(error.clone()));
                    }
                }
            }
        }
    }

    async fn read_loop(&mut self, wire: &mut Wire) -> Result<(), SessionRelayError> {
        let mut last_input = Instant::now();
        let mut ping = last_input + PING_INTERVAL;
        let mut clock = tokio::time::interval(Duration::from_secs(1));
        clock.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            if wire.has_room()
                && let Some((id, cursor)) =
                    self.subscriptions.iter().find_map(|(id, sub)| match sub {
                        Subscription::Restore(cursor) => Some((id.clone(), *cursor)),
                        _ => None,
                    })
            {
                let mut params = json!({"sessionId": id});
                if let Cursor::Replay(from) = cursor {
                    params["fromSeq"] = json!(from);
                }
                self.subscribe(wire, id, cursor, &params.to_string(), None)
                    .await?;
            }
            tokio::select! {
                input = wire.receive() => {
                    last_input = Instant::now();
                    match input? {
                        Message::Text(text) => self.frame(wire, text.as_str()).await?,
                        Message::Close(close) => {
                            let code = close.map(|frame| frame.code);
                            if code == Some(SESSION_ENDED) {
                                return Err(SessionRelayError::SessionEnded);
                            }
                            if code == Some(CloseCode::Again) {
                                for sub in self.subscriptions.values_mut() {
                                    if sub.confirmed().is_some() {
                                        *sub = Subscription::Restore(Cursor::Snapshot);
                                    }
                                }
                            }
                            return Ok(());
                        }
                        Message::Ping(_) => wire.flush().await?,
                        _ => {}
                    }
                }
                call = self.calls.recv() => {
                    let Some(call) = call else { return Ok(()) };
                    self.send_call(wire, call).await?;
                }
                _ = clock.tick() => {
                    if wire.expired() || last_input.elapsed() >= SILENCE {
                        return Err(SessionRelayError::Disconnected);
                    }
                    if Instant::now() >= ping {
                        wire.send(Message::Ping(Vec::new().into())).await?;
                        ping = Instant::now() + PING_INTERVAL;
                    }
                }
            }
        }
    }

    async fn send_call(&mut self, wire: &mut Wire, call: Call) -> Result<(), SessionRelayError> {
        if call.reply.is_closed() {
            return Ok(());
        }
        if !wire.keyed_calls
            && call
                .key
                .as_ref()
                .is_some_and(|key| key.sent_unkeyed.is_none())
        {
            let _ = call
                .reply
                .send(Err(SessionRelayError::KeyedCallsUnsupported));
            return Ok(());
        }
        if !wire.has_room() {
            let _ = call.reply.send(Err(SessionRelayError::Busy));
            return Ok(());
        }
        let params = if let Some(key) = call.key {
            match key.for_wire(call.params, wire.keyed_calls) {
                Ok(params) => params,
                Err(error) => {
                    let _ = call.reply.send(Err(error));
                    return Ok(());
                }
            }
        } else {
            call.params
        };
        if matches!(call.method.as_str(), SUBSCRIBE | UNSUBSCRIBE)
            && let Ok(fields) = Fields::parse(params.get())
            && let Some(id) = fields.text("sessionId").filter(|id| !id.is_empty())
        {
            match call.method.as_str() {
                SUBSCRIBE => {
                    if matches!(
                        self.subscriptions.get(&id),
                        Some(Subscription::Pending { .. })
                    ) || (!self.subscriptions.contains_key(&id)
                        && self.subscriptions.len() >= SUBSCRIPTION_BOUND)
                    {
                        let _ = call.reply.send(Err(SessionRelayError::Busy));
                        return Ok(());
                    }
                    return self
                        .subscribe(
                            wire,
                            id,
                            fields
                                .number("fromSeq")
                                .map_or(Cursor::Snapshot, |n| Cursor::Replay(n.max(1))),
                            params.get(),
                            Some(call.reply),
                        )
                        .await;
                }
                UNSUBSCRIBE => {
                    self.subscriptions.remove(&id);
                }
                _ => {}
            }
        }
        wire.request(&call.quoted_method, params.get(), Some(call.reply), None)
            .await?;
        Ok(())
    }

    async fn subscribe(
        &mut self,
        wire: &mut Wire,
        session_id: String,
        next: Cursor,
        params: &str,
        reply: Option<oneshot::Sender<Reply>>,
    ) -> Result<(), SessionRelayError> {
        let fallback = self
            .subscriptions
            .get(&session_id)
            .and_then(Subscription::confirmed);
        let id = wire
            .request(
                r#""session.subscribe""#,
                params,
                reply,
                Some((session_id.clone(), next)),
            )
            .await?;
        self.subscriptions
            .insert(session_id, Subscription::Pending { id, fallback });
        Ok(())
    }

    async fn frame(&mut self, wire: &mut Wire, frame: &str) -> Result<(), SessionRelayError> {
        let value = Fields::parse(frame)?;
        if value.text("jsonrpc").as_deref() != Some("2.0") {
            return Err(SessionRelayError::InvalidResponse);
        }
        if let Some(method) = value.text("method") {
            self.notice(&method, value.raw("params"), frame.as_bytes())
                .await;
        } else if let Some(id) = value.number("id")
            && let Some(pending) = wire.pending.remove(&id)
        {
            let mut result = wire.result(&value);
            if let Some((session, cursor)) = pending.subscription
                && matches!(self.subscriptions.get(&session), Some(Subscription::Pending { id: current, .. }) if *current == id)
            {
                let recovery = self
                    .subscribed(session, cursor, &result, pending.reply.is_none())
                    .await;
                if let Err(error) = recovery {
                    if pending.reply.is_none() {
                        return Err(error);
                    }
                    result = Err(error);
                }
            }
            if let Some(reply) = pending.reply {
                let _ = reply.send(result.map(|value| value.as_bytes().to_vec()));
            }
        }
        Ok(())
    }

    async fn subscribed(
        &mut self,
        session: String,
        requested: Cursor,
        result: &Result<&str, SessionRelayError>,
        restoring: bool,
    ) -> Result<(), SessionRelayError> {
        let value = match result {
            Ok(value) => value,
            Err(error) => {
                if restoring
                    && matches!(
                        error,
                        SessionRelayError::Rpc { code: -32051, .. }
                            | SessionRelayError::InvalidResponse
                    )
                {
                    return Err(error.clone());
                }
                self.subscriptions.remove(&session);
                if restoring && let SessionRelayError::Rpc { code, message } = error {
                    let reason = if *code == -32050 {
                        "forbidden"
                    } else {
                        "subscribeFailed"
                    };
                    let notice = json!({"jsonrpc":"2.0","method":"session.unsubscribed","params":{
                        "sessionId":session,"reason":reason,"error":{"code":code,"message":message}
                    }});
                    self.outbox
                        .send(Delivery::Notice(notice.to_string().into_bytes()))
                        .await;
                }
                return Ok(());
            }
        };
        let fields = Fields::parse(value).ok();
        let mode = fields.as_ref().and_then(|fields| fields.text("mode"));
        let next = fields
            .as_ref()
            .and_then(|fields| fields.number("nextSeq"))
            .filter(|n| *n > 0);
        let snapshot = fields.as_ref().and_then(|fields| fields.raw("snapshot"));
        match (mode.as_deref(), next) {
            (Some("snapshot"), Some(next))
                if snapshot.is_some_and(|snapshot| snapshot.starts_with('{')) =>
            {
                self.outbox
                    .send(Delivery::Reset(session.clone(), value.as_bytes().to_vec()))
                    .await;
                self.subscriptions
                    .insert(session, Subscription::Active(next));
            }
            (Some("replay"), Some(next)) if matches!(requested, Cursor::Replay(from) if from == next) =>
            {
                self.subscriptions
                    .insert(session, Subscription::Active(next));
            }
            (Some("replay"), _) if restoring && matches!(requested, Cursor::Replay(_)) => {
                self.subscriptions
                    .insert(session, Subscription::Restore(Cursor::Snapshot));
            }
            _ if restoring => return Err(SessionRelayError::InvalidResponse),
            _ => {
                self.subscriptions.remove(&session);
                return Err(SessionRelayError::InvalidResponse);
            }
        }
        Ok(())
    }

    async fn notice(&mut self, method: &str, params: Option<&str>, frame: &[u8]) {
        let params = params.and_then(|params| Fields::parse(params).ok());
        let session = params.as_ref().and_then(|params| params.text("sessionId"));
        match method {
            "session.event" => {
                let Some(sub) = session
                    .as_deref()
                    .and_then(|id| self.subscriptions.get_mut(id))
                else {
                    return;
                };
                let Subscription::Active(next) = *sub else {
                    return;
                };
                match params.and_then(|params| params.number("seq")) {
                    Some(seq) if seq < next => {}
                    Some(seq) if seq == next && self.outbox.event(frame) => {
                        *sub = seq.checked_add(1).map_or(
                            Subscription::Restore(Cursor::Snapshot),
                            Subscription::Active,
                        );
                    }
                    _ => *sub = Subscription::Restore(Cursor::Snapshot),
                }
            }
            "session.resync" => {
                if let Some(sub @ Subscription::Active(_)) = session
                    .as_deref()
                    .and_then(|id| self.subscriptions.get_mut(id))
                {
                    *sub = Subscription::Restore(Cursor::Snapshot);
                }
            }
            "session.unsubscribed" => {
                if let Some(id) = session {
                    self.subscriptions.remove(&id);
                }
                self.outbox.send(Delivery::Notice(frame.to_vec())).await;
            }
            _ => self.outbox.send(Delivery::Notice(frame.to_vec())).await,
        }
    }
}
