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
            // an error can quote what the model wrote (a question's text): it is shown neutralised
            // an error can quote words the model wrote (a question): shown quoted, so none of it can start a line
            // that passes for the CLI's own
            CallError::Rpc(e) => write!(
                f,
                "the daemon refused (code {}):\n{}",
                e.code,
                quote(&e.message)
            ),
            CallError::Io(e) => write!(f, "connection failed: {}", sanitize(&e.to_string())),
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

/// `text` made safe to show on a terminal: escape sequences and other control characters (newlines and tabs
/// excepted) are replaced by visible placeholders, and bidirectional and zero-width controls, which are not
/// "control" characters but can reorder or hide text, are shown as their escapes (`\u{202e}`). Text a model chose
/// cannot move the cursor, rewrite a line, set a title, write the clipboard or reverse what follows it.
pub fn sanitize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\n' | '\t' => out.push(c),
            '\u{1b}' => out.push('\u{241b}'),
            c if (c as u32) < 0x20 => {
                out.push(char::from_u32(0x2400 + c as u32).unwrap_or('\u{fffd}'))
            }
            '\u{7f}' => out.push('\u{2421}'),
            c if c.is_control() => out.push('\u{fffd}'),
            '\u{ad}'
            | '\u{34f}'
            | '\u{61c}'
            | '\u{115f}'
            | '\u{1160}'
            | '\u{180e}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206f}'
            | '\u{3164}'
            | '\u{feff}'
            | '\u{ffa0}'
            | '\u{e0000}'..='\u{e007f}' => out.push_str(&format!("\\u{{{:04x}}}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// `text` as a block of model words: sanitized, with every line prefixed `│ `, so no line of it can pass for a line
/// the CLI itself prints (those never start with the prefix).
pub fn quote(text: &str) -> String {
    sanitize(text)
        .split('\n')
        .map(|line| format!("│ {line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Refuses a socket another user could have put there: it must be a socket owned by the caller, in a directory the
/// caller owns that group and others cannot write to.
pub fn check_socket(socket: &Path) -> Result<(), String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let me = rustix::process::geteuid().as_raw();
    let meta = std::fs::symlink_metadata(socket)
        .map_err(|e| format!("cannot look at {}: {e}", socket.display()))?;
    if !meta.file_type().is_socket() {
        return Err(format!("{} is not a socket", socket.display()));
    }
    if meta.uid() != me {
        return Err(format!(
            "the socket {} is owned by another user",
            socket.display()
        ));
    }
    // a bare file name is in the current folder
    let dir = match socket.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    let dir_meta =
        std::fs::metadata(dir).map_err(|e| format!("cannot look at {}: {e}", dir.display()))?;
    if dir_meta.uid() != me {
        return Err(format!(
            "the directory {} is owned by another user",
            dir.display()
        ));
    }
    let mode = dir_meta.mode() & 0o777;
    if mode & 0o022 != 0 {
        return Err(format!(
            "the directory {} has mode {mode:o}: others could replace the socket; it must not be writable by group or others",
            dir.display()
        ));
    }
    Ok(())
}

/// Where the daemon's socket is by default: `$MORNDO_SESSIOND_SOCKET`, else `sessiond.sock` in a private per-user
/// folder (`$XDG_RUNTIME_DIR` on Linux, the per-user `$TMPDIR` on macOS, `/tmp/morndo-<uid>` otherwise).
/// The folder is checked by [`check_socket`] before anything is sent to it.
pub fn default_socket() -> std::path::PathBuf {
    // a variable that is set but empty is not set
    let var = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
    if let Some(path) = var("MORNDO_SESSIOND_SOCKET") {
        return path.into();
    }
    let run = match (var("XDG_RUNTIME_DIR"), var("TMPDIR")) {
        (Some(dir), _) => std::path::PathBuf::from(dir).join("morndo-sessions"),
        (None, Some(dir)) if cfg!(target_os = "macos") => {
            std::path::PathBuf::from(dir).join("morndo-sessions")
        }
        _ => std::path::PathBuf::from(format!(
            "/tmp/morndo-{}",
            rustix::process::getuid().as_raw()
        )),
    };
    run.join("sessiond.sock")
}

/// Where the daemon keeps its sessions when it is not told: `~/.local/share/morndo-sessions`.
pub fn default_data_dir() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("HOME").filter(|value| !value.is_empty())?;
    Some(std::path::PathBuf::from(home).join(".local/share/morndo-sessions"))
}

/// The answers of a `:pick` line: `N=label` entries, where a label runs (spaces included) up to the next `M=` word.
/// Repeat a number for several choices of a multi-select question. Returns `(question number, label)` pairs.
pub fn parse_picks(rest: &str) -> Vec<(usize, String)> {
    let mut picks: Vec<(usize, String)> = Vec::new();
    for word in rest.split_whitespace() {
        let starts_pick = word
            .split_once('=')
            .and_then(|(n, label)| Some((n.parse::<usize>().ok()?, label)));
        match (starts_pick, picks.last_mut()) {
            (Some((n, label)), _) => picks.push((n, label.to_owned())),
            (None, Some((_, label))) => {
                label.push(' ');
                label.push_str(word);
            }
            (None, None) => {}
        }
    }
    picks.retain(|(_, label)| !label.is_empty());
    picks
}
