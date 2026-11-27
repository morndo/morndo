//! A small JSON-RPC client for the daemon's Unix socket, used by `morndo-session` and available to other
//! Rust programs.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Value, json};
use session_api::{ErrorObject, EventEnvelope, InitializeResult, PROTOCOL_VERSION};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::OwnedWriteHalf;
use tokio::sync::{mpsc, oneshot};

type Waiting = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, ErrorObject>>>>>;

/// A connection to a daemon.
pub struct Client {
    next_id: AtomicI64,
    writer: tokio::sync::Mutex<OwnedWriteHalf>,
    waiting: Waiting,
}

/// The events a connection receives for the sessions it subscribed to.
pub type Events = mpsc::UnboundedReceiver<EventEnvelope>;

/// Why a call failed.
#[derive(Debug)]
pub enum CallError {
    /// The daemon answered with an error.
    Rpc(ErrorObject),
    /// The connection broke.
    Io(std::io::Error),
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CallError::Rpc(e) => write!(f, "{} (code {})", e.message, e.code),
            CallError::Io(e) => write!(f, "connection failed: {e}"),
        }
    }
}

impl std::error::Error for CallError {}

impl Client {
    /// Connects to the daemon's socket and introduces itself as `name`.
    pub async fn connect(
        socket: &Path,
        name: &str,
    ) -> Result<(Client, Events, InitializeResult), CallError> {
        let stream = UnixStream::connect(socket).await.map_err(CallError::Io)?;
        let (reader, writer) = stream.into_split();
        let waiting: Waiting = Arc::new(Mutex::new(HashMap::new()));
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let pending = waiting.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if message["method"] == "session.event" {
                    if let Ok(envelope) =
                        serde_json::from_value::<EventEnvelope>(message["params"].clone())
                    {
                        let _ = events_tx.send(envelope);
                    }
                } else if let Some(id) = message["id"].as_i64() {
                    let waiter = pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&id);
                    if let Some(waiter) = waiter {
                        let outcome =
                            match serde_json::from_value::<ErrorObject>(message["error"].clone()) {
                                Ok(error) if !message["error"].is_null() => Err(error),
                                _ => Ok(message["result"].clone()),
                            };
                        let _ = waiter.send(outcome);
                    }
                }
            }
            // the connection is over: wake every waiter
            pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
        });
        let client = Client {
            next_id: AtomicI64::new(1),
            writer: tokio::sync::Mutex::new(writer),
            waiting,
        };
        let init = client
            .request("initialize", &json!({"protocolVersion": PROTOCOL_VERSION, "client": {"name": name, "version": crate::VERSION}}))
            .await?;
        let init =
            serde_json::from_value(init).map_err(|e| CallError::Io(std::io::Error::other(e)))?;
        Ok((client, events_rx, init))
    }

    /// Calls a method and waits for its result.
    pub async fn request<P: Serialize>(
        &self,
        method: &str,
        params: &P,
    ) -> Result<Value, CallError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.waiting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, tx);
        let line = format!(
            "{}\n",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        );
        self.writer
            .lock()
            .await
            .write_all(line.as_bytes())
            .await
            .map_err(CallError::Io)?;
        match rx.await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(error)) => Err(CallError::Rpc(error)),
            Err(_) => Err(CallError::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                "the daemon closed the connection",
            ))),
        }
    }
}
