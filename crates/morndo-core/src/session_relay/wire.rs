use std::collections::HashMap;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, value::RawValue};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::{Instant, timeout};
use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_with_config};
use url::Url;

use super::{CALL_BOUND, Cursor, Reply, SessionRelayError, delivery};

pub(super) const REQUEST_LIMIT: usize = 16 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub(super) struct Pending {
    pub(super) reply: Option<oneshot::Sender<Reply>>,
    pub(super) subscription: Option<(String, Cursor)>,
    deadline: Instant,
}

pub(super) struct Wire {
    socket: Socket,
    pub(super) pending: HashMap<u64, Pending>,
    next_id: u64,
}

impl Wire {
    pub(super) fn new(socket: Socket) -> Self {
        Self {
            socket,
            pending: HashMap::new(),
            next_id: 1,
        }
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

pub(super) async fn connect(url: &Url) -> Result<Socket, SessionRelayError> {
    timeout(IO_TIMEOUT, async {
        let config = WebSocketConfig::default()
            .max_message_size(Some(delivery::BYTES))
            .max_frame_size(Some(delivery::BYTES));
        let (socket, _) = connect_async_with_config(url.as_str(), Some(config), false)
            .await
            .map_err(|_| SessionRelayError::Disconnected)?;
        let mut wire = Wire::new(socket);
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
                    let result = Fields::parse(value.result()?)?;
                    if result
                        .text("protocolVersion")
                        .is_none_or(|version| version.split('.').next() != Some("1"))
                    {
                        return Err(SessionRelayError::InvalidResponse);
                    }
                    return Ok(wire.socket);
                }
                Message::Ping(_) => wire.flush().await?,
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

    pub(super) fn result(&self) -> Result<&'a str, SessionRelayError> {
        if let Some(error) = self.raw("error").filter(|error| *error != "null") {
            let error = Self::parse(error)?;
            let code = error
                .raw("code")
                .and_then(|code| serde_json::from_str::<i32>(code).ok());
            if let (Some(code), Some(message)) = (code, error.text("message")) {
                return Err(SessionRelayError::Rpc { code, message });
            }
            return Err(SessionRelayError::InvalidResponse);
        }
        self.raw("result").ok_or(SessionRelayError::InvalidResponse)
    }
}
