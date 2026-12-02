use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, value::RawValue};
use tokio::sync::oneshot;
use tokio::time::{Instant, timeout};
use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};

use super::{CALL_BOUND, Cursor, Reply, SessionRelayError, delivery};
use crate::HubError;
use crate::auth::Bearer;
use crate::client::Config;
use crate::socket::{self, SESSION_ENDED, Socket};

pub(super) const REQUEST_LIMIT: usize = 16 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) struct Pending {
    pub(super) reply: Option<oneshot::Sender<Reply>>,
    pub(super) subscription: Option<(String, Cursor)>,
    deadline: Instant,
}

pub(super) struct Wire {
    socket: Socket,
    bearer: Weak<Bearer>,
    pub(super) pending: HashMap<u64, Pending>,
    pub(super) keyed_calls: bool,
    next_id: u64,
}

impl Wire {
    fn new(socket: Socket, bearer: Weak<Bearer>) -> Self {
        Self {
            socket,
            bearer,
            pending: HashMap::new(),
            keyed_calls: false,
            next_id: 1,
        }
    }

    pub(super) fn result<'a>(&self, fields: &Fields<'a>) -> Result<&'a str, SessionRelayError> {
        fields.result(self.bearer.upgrade().as_deref())
    }

    pub(super) fn has_room(&self) -> bool {
        self.pending.len() < CALL_BOUND
    }

    pub(super) fn expired(&self) -> bool {
        let now = Instant::now();
        self.pending.values().any(|request| now >= request.deadline)
    }

    pub(super) async fn request(
        &mut self,
        quoted_method: &str,
        params: &str,
        reply: Option<oneshot::Sender<Reply>>,
        subscription: Option<(String, Cursor)>,
    ) -> Result<u64, SessionRelayError> {
        let id = self.next_id;
        self.next_id += 1;
        let frame = request_frame(id, quoted_method, params);
        self.send(Message::Text(frame.into())).await?;
        self.pending.insert(
            id,
            Pending {
                reply,
                subscription,
                deadline: Instant::now() + CALL_TIMEOUT,
            },
        );
        Ok(id)
    }

    pub(super) async fn receive(&mut self) -> Result<Message, SessionRelayError> {
        self.socket
            .next()
            .await
            .and_then(Result::ok)
            .ok_or(SessionRelayError::Disconnected)
    }

    pub(super) async fn send(&mut self, message: Message) -> Result<(), SessionRelayError> {
        timeout(IO_TIMEOUT, self.socket.send(message))
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or(SessionRelayError::Disconnected)
    }

    pub(super) async fn flush(&mut self) -> Result<(), SessionRelayError> {
        timeout(IO_TIMEOUT, self.socket.flush())
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or(SessionRelayError::Disconnected)
    }
}

fn request_frame(id: u64, quoted_method: &str, params: &str) -> String {
    format!(r#"{{"jsonrpc":"2.0","method":{quoted_method},"id":{id},"params":{params}}}"#)
}

pub(super) async fn connect(hub: &Config, path: &str) -> Result<Wire, SessionRelayError> {
    let bearer = hub.bearer();
    let url = hub
        .url(path, bearer.is_some())
        .map_err(|_| SessionRelayError::Disconnected)?;
    timeout(IO_TIMEOUT, async {
        // The hub proves its key before each connection (H50): another key ends the relay as a 4401 does.
        hub.check_before_socket(bearer.is_some())
            .await
            .map_err(|error| match error {
                HubError::IdentityMismatch { pinned, presented } => {
                    SessionRelayError::IdentityMismatch { pinned, presented }
                }
                _ => SessionRelayError::Disconnected,
            })?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(delivery::BYTES))
            .max_frame_size(Some(delivery::BYTES));
        let socket = socket::connect(
            url,
            &hub.private_http,
            &hub.socket_tls,
            bearer.as_deref(),
            Some(config),
        )
        .await
        .map_err(|failure| {
            failure.auth.map_or(
                SessionRelayError::Disconnected,
                SessionRelayError::from_auth,
            )
        })?;
        let mut wire = Wire::new(
            socket,
            bearer.as_ref().map_or_else(Weak::new, Arc::downgrade),
        );
        // The daemon negotiates by major version. The relay supplies the viewer's identity upstream.
        let params = json!({
            "protocolVersion":"1.0", "client":{"name":"Morndo","version":env!("CARGO_PKG_VERSION")}
        });
        let initialize = request_frame(0, r#""initialize""#, &params.to_string());
        wire.send(Message::Text(initialize.into())).await?;
        loop {
            match wire.receive().await? {
                Message::Text(text) => {
                    let value = Fields::parse(text.as_str())?;
                    if value.text("jsonrpc").as_deref() != Some("2.0")
                        || value.number("id") != Some(0)
                    {
                        return Err(SessionRelayError::InvalidResponse);
                    }
                    let result = Fields::parse(wire.result(&value)?)?;
                    let version = result.text("protocolVersion").unwrap_or_default();
                    let mut version = version.split('.');
                    if version.next() != Some("1") {
                        return Err(SessionRelayError::InvalidResponse);
                    }
                    // The stand-in forwards the daemon's initialize response and request params directly.
                    let daemon_keys = version
                        .next()
                        .and_then(|minor| minor.parse::<u64>().ok())
                        .is_some_and(|minor| minor >= 5)
                        && result
                            .raw("server")
                            .and_then(|server| Fields::parse(server).ok())
                            .and_then(|server| server.text("name"))
                            .as_deref()
                            == Some("morndo-sessiond");
                    wire.keyed_calls = result.raw("idempotencyKeys") == Some("true") || daemon_keys;
                    return Ok(wire);
                }
                Message::Ping(_) => wire.flush().await?,
                Message::Close(Some(frame)) if frame.code == SESSION_ENDED => {
                    return Err(SessionRelayError::SessionEnded);
                }
                Message::Close(_) => return Err(SessionRelayError::Disconnected),
                _ => {}
            }
        }
    })
    .await
    .map_err(|_| SessionRelayError::Disconnected)?
}

/// Inspect envelopes without decoding or reserializing their opaque payloads.
pub(super) struct Fields<'a>(HashMap<String, &'a RawValue>);

impl<'a> Fields<'a> {
    pub(super) fn parse(json: &'a str) -> Result<Self, SessionRelayError> {
        serde_json::from_str(json)
            .map(Self)
            .map_err(|_| SessionRelayError::InvalidResponse)
    }

    pub(super) fn raw(&self, key: &str) -> Option<&'a str> {
        self.0.get(key).map(|value| value.get())
    }

    pub(super) fn text(&self, key: &str) -> Option<String> {
        serde_json::from_str(self.raw(key)?).ok()
    }

    pub(super) fn number(&self, key: &str) -> Option<u64> {
        serde_json::from_str(self.raw(key)?).ok()
    }

    fn result(&self, bearer: Option<&Bearer>) -> Result<&'a str, SessionRelayError> {
        if let Some(error) = self.raw("error").filter(|error| *error != "null") {
            let error = Self::parse(error)?;
            let code = error
                .raw("code")
                .and_then(|code| serde_json::from_str::<i32>(code).ok());
            if let (Some(code), Some(mut message)) = (code, error.text("message")) {
                if code == -32052
                    && let Some(data) = error.raw("data").and_then(|data| Self::parse(data).ok())
                    && data.text("code").as_deref() == Some("step_up_required")
                {
                    return Err(SessionRelayError::StepUpRequired);
                }
                if let Some(bearer) = bearer {
                    message = bearer.redact_message(&message);
                }
                return Err(SessionRelayError::Rpc { code, message });
            }
            return Err(SessionRelayError::InvalidResponse);
        }
        self.raw("result").ok_or(SessionRelayError::InvalidResponse)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_relay_rpc_error_hides_an_echoed_bearer() {
        let token = "fixture-echo-bearer";
        let bearer = Bearer::new(token).unwrap();
        let frame =
            json!({"error":{"code":-32051,"message":format!("denied {token}")}}).to_string();
        let error = Fields::parse(&frame)
            .unwrap()
            .result(Some(&bearer))
            .unwrap_err();
        assert!(
            matches!(&error, SessionRelayError::Rpc { code: -32051, message } if message == "denied [redacted]")
        );
        assert!(!error.to_string().contains(token));
        assert!(!format!("{error:?}").contains(token));
    }
}
