//! Requests: parsing a line, finding the method, and answering.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use session_api::*;

use super::outq::OutQueue;
use super::session::{Cmd, ConnRef, SessionHandle};
use super::{Daemon, validate};

/// One client connection.
pub struct Conn {
    /// The connection's number.
    pub id: u64,
    /// Where its lines go.
    pub out: Arc<OutQueue>,
    /// The name the client gave in `initialize`.
    pub name: Mutex<String>,
    /// The sessions it subscribed to.
    pub subscribed: Mutex<HashSet<String>>,
    /// One worker per session this connection talks to, so its requests to one session keep their order while
    /// requests to different sessions never wait for each other.
    pub lanes: Mutex<std::collections::HashMap<String, tokio::sync::mpsc::UnboundedSender<Value>>>,
    /// How many requests are being handled.
    pub inflight: std::sync::atomic::AtomicUsize,
    /// Woken when `inflight` falls to zero.
    pub idle: tokio::sync::Notify,
}

/// The most sessions one connection may be working with at once.
const MAX_ACTIVE_SESSIONS: usize = 256;

impl Conn {
    fn begin(&self) {
        self.inflight
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    fn finish(&self) {
        if self
            .inflight
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            == 1
        {
            self.idle.notify_waiters();
        }
    }

    /// Waits (at most `limit`) until every request taken so far has been answered, so a client that is done
    /// sending still gets its replies.
    pub async fn wait_idle(&self, limit: std::time::Duration) {
        let end = tokio::time::Instant::now() + limit;
        while self.inflight.load(std::sync::atomic::Ordering::SeqCst) > 0 {
            let waiting = self.idle.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            if self.inflight.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                break;
            }
            if tokio::time::timeout_at(end, waiting).await.is_err() {
                break;
            }
        }
    }

    pub(super) fn reference(&self) -> ConnRef {
        ConnRef {
            id: self.id,
            out: self.out.clone(),
        }
    }

    pub(super) fn name(&self) -> String {
        self.name.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn send(&self, response: &Response) {
        self.out.push(Arc::from(
            serde_json::to_string(response).unwrap_or_default(),
        ));
    }
}

fn error(code: ErrorCode, message: impl Into<String>) -> ErrorObject {
    code.with(message)
}

fn check_key(key: Option<&str>) -> Result<(), ErrorObject> {
    validate::idempotency_key(key).map_err(|m| error(ErrorCode::InvalidParams, m))
}

fn params<T: DeserializeOwned>(value: Value) -> Result<T, ErrorObject> {
    serde_json::from_value(value)
        .map_err(|e| error(ErrorCode::InvalidParams, format!("invalid params: {e}")))
}

fn id_of(value: &Value) -> Option<RequestId> {
    match value {
        Value::String(text) => Some(RequestId::Text(text.clone())),
        Value::Number(n) => n.as_i64().map(RequestId::Number),
        _ => None,
    }
}

/// Takes one line from a client. Requests do not wait for each other: each runs on its own, except that the
/// requests of one connection to one session keep their order. Responses come in any order; ids match them.
/// `initialize` runs first and inline, because later requests name the client by it.
pub async fn submit(daemon: &Arc<Daemon>, conn: &Arc<Conn>, line: &str) {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(e) => {
            conn.send(&Response::err(
                None,
                error(
                    ErrorCode::ParseError,
                    format!("the line is not valid JSON: {e}"),
                ),
            ));
            return;
        }
    };
    if value.get("method").and_then(Value::as_str) == Some("initialize") {
        handle_value(daemon, conn, value).await;
        return;
    }
    let lane = value["params"]["sessionId"].as_str().map(str::to_owned);
    match lane {
        None => {
            conn.begin();
            let (daemon, conn) = (daemon.clone(), conn.clone());
            tokio::spawn(async move {
                handle_value(&daemon, &conn, value).await;
                conn.finish();
            });
        }
        Some(session) => {
            // a session that does not exist costs nothing that lasts: answered here, no worker, no entry
            if !daemon.exists(&session).await {
                handle_value(daemon, conn, value).await;
                return;
            }
            let mut lanes = conn.lanes.lock().unwrap_or_else(|e| e.into_inner());
            if !lanes.contains_key(&session) {
                if lanes.len() >= MAX_ACTIVE_SESSIONS {
                    drop(lanes);
                    let id = value.get("id").and_then(id_of);
                    conn.send(&Response::err(
                        id,
                        error(
                            ErrorCode::InvalidParams,
                            "too many sessions in use on one connection",
                        ),
                    ));
                    return;
                }
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
                lanes.insert(session.clone(), tx);
                let (daemon, conn, session) = (daemon.clone(), conn.clone(), session.clone());
                tokio::spawn(async move {
                    while let Some(value) = rx.recv().await {
                        handle_value(&daemon, &conn, value).await;
                        conn.finish();
                        // a worker with nothing waiting goes away, under the lock a sender takes, so no request
                        // can be queued behind its back
                        let mut lanes = conn.lanes.lock().unwrap_or_else(|e| e.into_inner());
                        if rx.is_empty() {
                            lanes.remove(&session);
                            return;
                        }
                    }
                });
            }
            if let Some(tx) = lanes.get(&session) {
                conn.begin();
                if tx.send(value).is_err() {
                    conn.finish();
                }
            }
        }
    }
}

/// Handles one line from a client: answers it, or reports why it cannot.
pub async fn handle_line(daemon: &Arc<Daemon>, conn: &Arc<Conn>, line: &str) {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(e) => {
            conn.send(&Response::err(
                None,
                error(
                    ErrorCode::ParseError,
                    format!("the line is not valid JSON: {e}"),
                ),
            ));
            return;
        }
    };
    handle_value(daemon, conn, value).await;
}

async fn handle_value(daemon: &Arc<Daemon>, conn: &Arc<Conn>, value: Value) {
    let Value::Object(object) = &value else {
        conn.send(&Response::err(
            None,
            error(
                ErrorCode::InvalidRequest,
                "a request is a JSON object; batches are not supported",
            ),
        ));
        return;
    };
    let id = object.get("id").and_then(id_of);
    let has_id = object.contains_key("id");
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        conn.send(&Response::err(
            id,
            error(ErrorCode::InvalidRequest, "a request needs a method"),
        ));
        return;
    };
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        conn.send(&Response::err(
            id,
            error(ErrorCode::InvalidRequest, "jsonrpc must be \"2.0\""),
        ));
        return;
    }
    let call_params = match object.get("params") {
        None | Some(Value::Null) => json!({}),
        Some(object @ Value::Object(_)) => object.clone(),
        Some(_) => {
            conn.send(&Response::err(
                id,
                error(ErrorCode::InvalidParams, "params must be an object"),
            ));
            return;
        }
    };
    let outcome = dispatch(daemon, conn, id.clone(), method, call_params).await;
    if !has_id {
        return;
    }
    match outcome {
        Ok(Some(result)) => conn.send(&Response::ok(id, result)),
        Ok(None) => {}
        Err(e) => conn.send(&Response::err(id, e)),
    }
}

fn pty_only(handle: &SessionHandle) -> Result<(), ErrorObject> {
    match handle.engine {
        Engine::Pty => Ok(()),
        Engine::Claude => Err(error(
            ErrorCode::WrongEngine,
            "this method is for terminal sessions",
        )),
    }
}

fn claude_only(handle: &SessionHandle) -> Result<(), ErrorObject> {
    match handle.engine {
        Engine::Claude => Ok(()),
        Engine::Pty => Err(error(
            ErrorCode::WrongEngine,
            "this method is for claude sessions",
        )),
    }
}

async fn dispatch(
    daemon: &Arc<Daemon>,
    conn: &Arc<Conn>,
    id: Option<RequestId>,
    method: &str,
    value: Value,
) -> Result<Option<Value>, ErrorObject> {
    let ok = |value: Value| Ok(Some(value));
    match method {
        "initialize" => {
            let p: InitializeParams = params(value)?;
            if p.protocol_version.split('.').next() != PROTOCOL_VERSION.split('.').next() {
                return Err(error(
                    ErrorCode::InvalidParams,
                    format!(
                        "this server speaks protocol {PROTOCOL_VERSION}; major versions must match"
                    ),
                ));
            }
            *conn.name.lock().unwrap_or_else(|e| e.into_inner()) =
                p.client.name.chars().take(80).collect();
            ok(to_value(&InitializeResult {
                protocol_version: PROTOCOL_VERSION.to_owned(),
                server: ServerInfo {
                    name: "morndo-sessiond".into(),
                    version: crate::VERSION.to_owned(),
                },
                engines: vec!["claude".into(), "pty".into()],
            }))
        }
        "engine.status" => {
            let p: EngineStatusParams = params(value)?;
            ok(to_value(&EngineStatusResult {
                readiness: daemon.engine_status(&p.engine).await,
            }))
        }
        "session.list" => ok(to_value(&ListResult {
            sessions: daemon.list().await,
        })),
        "session.get" => {
            let p: SessionParams = params(value)?;
            ok(to_value(&SessionResult {
                session: daemon.get(&p.session_id).await?.info(),
            }))
        }
        "session.create" => {
            let p: CreateParams = params(value)?;
            check_key(p.idempotency_key.as_deref())?;
            ok(to_value(&SessionResult {
                session: daemon.create(p).await?,
            }))
        }
        "session.subscribe" => {
            let p: SubscribeParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            conn.subscribed
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(p.session_id.clone());
            handle
                .tx
                .send(Cmd::Subscribe {
                    conn: conn.reference(),
                    id,
                    from_seq: p.from_seq,
                })
                .map_err(|_| error(ErrorCode::UnknownSession, "the session is gone"))?;
            Ok(None)
        }
        "session.unsubscribe" => {
            let p: SessionParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            conn.subscribed
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&p.session_id);
            let _ = handle.tx.send(Cmd::Unsubscribe { conn_id: conn.id });
            ok(json!({}))
        }
        "session.send" => {
            let p: SendParams = params(value)?;
            check_key(p.idempotency_key.as_deref())?;
            let handle = daemon.get(&p.session_id).await?;
            claude_only(&handle)?;
            if p.text.trim().is_empty() {
                return Err(error(ErrorCode::InvalidParams, "a message needs text"));
            }
            let by = conn.name();
            handle
                .call(|reply| Cmd::Send {
                    text: p.text,
                    by,
                    key: p.idempotency_key,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.answer" => {
            let p: AnswerParams = params(value)?;
            check_key(p.idempotency_key.as_deref())?;
            let handle = daemon.get(&p.session_id).await?;
            claude_only(&handle)?;
            let by = conn.name();
            handle
                .call(|reply| Cmd::Answer {
                    params: p,
                    by,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.interrupt" => {
            let p: InterruptParams = params(value)?;
            check_key(p.idempotency_key.as_deref())?;
            let handle = daemon.get(&p.session_id).await?;
            claude_only(&handle)?;
            let by = conn.name();
            handle
                .call(|reply| Cmd::Interrupt {
                    by,
                    key: p.idempotency_key,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.setModel" => {
            let p: SetModelParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            claude_only(&handle)?;
            validate::model(&p.model).map_err(|m| error(ErrorCode::InvalidParams, m))?;
            handle
                .call(|reply| Cmd::SetModel {
                    model: p.model,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.setPermissionMode" => {
            let p: SetPermissionModeParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            claude_only(&handle)?;
            validate::permission_mode(&p.mode).map_err(|m| error(ErrorCode::InvalidParams, m))?;
            handle
                .call(|reply| Cmd::SetPermissionMode {
                    mode: p.mode,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.input" => {
            let p: InputParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            pty_only(&handle)?;
            let data = base64::engine::general_purpose::STANDARD
                .decode(p.data.as_bytes())
                .map_err(|_| error(ErrorCode::InvalidParams, "data is not base64"))?;
            if data.len() > 1024 * 1024 {
                return Err(error(
                    ErrorCode::InvalidParams,
                    "input is limited to 1 MiB at a time",
                ));
            }
            handle
                .call(|reply| Cmd::Input { data, reply })
                .await
                .map(Some)
        }
        "session.resize" => {
            let p: ResizeParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            pty_only(&handle)?;
            if p.cols == 0 || p.rows == 0 {
                return Err(error(
                    ErrorCode::InvalidParams,
                    "a terminal needs at least one column and one row",
                ));
            }
            if !crate::screen::size_fits(p.cols, p.rows) {
                return Err(error(ErrorCode::InvalidParams, super::too_big()));
            }
            handle
                .call(|reply| Cmd::Resize {
                    cols: p.cols,
                    rows: p.rows,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.stop" => {
            let p: StopParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            handle
                .call(|reply| Cmd::Stop {
                    force: p.force.unwrap_or(false),
                    reason: p.reason.filter(|text| !text.is_empty()),
                    reply,
                })
                .await
                .map(Some)
        }
        "session.restart" => {
            let p: RestartParams = params(value)?;
            check_key(p.idempotency_key.as_deref())?;
            let handle = daemon.get(&p.session_id).await?;
            handle
                .call(|reply| Cmd::Restart {
                    env: p.env,
                    key: p.idempotency_key,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.action" => {
            let p: ActionParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            claude_only(&handle)?;
            handle
                .call(|reply| Cmd::Action {
                    action_id: p.action_id,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.history" => {
            let p: HistoryParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            // A terminal session's log holds the same notices, including why an old keeper was ended.
            let limit = p.limit.unwrap_or(50).clamp(1, 200) as usize;
            handle
                .call(|reply| Cmd::History {
                    before: p.before,
                    limit,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.item" => {
            let p: ItemParams = params(value)?;
            let handle = daemon.get(&p.session_id).await?;
            claude_only(&handle)?;
            handle
                .call(|reply| Cmd::Item {
                    item_id: p.item_id,
                    reply,
                })
                .await
                .map(Some)
        }
        "session.remove" => {
            let p: SessionParams = params(value)?;
            daemon.remove(&p.session_id).await?;
            ok(json!({}))
        }
        other => Err(error(
            ErrorCode::MethodNotFound,
            format!("there is no method {other}"),
        )),
    }
}

fn to_value<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}
