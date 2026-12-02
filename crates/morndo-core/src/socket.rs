//! Cockpit WebSocket upgrades for the feed and relay.

use std::pin::Pin;
use std::sync::Arc;

use futures_util::{Sink, Stream};
use reqwest::header::{AUTHORIZATION, CONNECTION, HeaderMap, UPGRADE};
use tokio_tungstenite::tungstenite::{
    Error, Message,
    handshake::{client::generate_key, derive_accept_key},
    protocol::{Role, WebSocketConfig, frame::coding::CloseCode},
};
use tokio_tungstenite::{Connector, WebSocketStream, connect_async_tls_with_config};
use url::Url;

use crate::HubAuthError;
use crate::auth::{Bearer, http_auth_error};

pub(crate) const SESSION_ENDED: CloseCode = CloseCode::Library(4401);

pub(crate) trait Frames:
    Stream<Item = Result<Message, Error>> + Sink<Message, Error = Error> + Send
{
}
impl<T> Frames for T where
    T: Stream<Item = Result<Message, Error>> + Sink<Message, Error = Error> + Send
{
}
pub(crate) type Socket = Pin<Box<dyn Frames>>;

#[derive(Default)]
pub(crate) struct UpgradeFailure {
    pub status: u16,
    pub auth: Option<HubAuthError>,
}

/// `http` carries an upgrade with the bearer; `tls` is the token-less upgrade's, both with the pinned certificate check.
pub(crate) async fn connect(
    mut url: Url,
    http: &reqwest::Client,
    tls: &Arc<rustls::ClientConfig>,
    bearer: Option<&Bearer>,
    config: Option<WebSocketConfig>,
) -> Result<Socket, UpgradeFailure> {
    if let Some(bearer) = bearer {
        return connect_with_bearer(url, http, bearer, config).await;
    }

    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|()| UpgradeFailure::default())?;
    let connector = Connector::Rustls(tls.clone());
    match connect_async_tls_with_config(url.as_str(), config, false, Some(connector)).await {
        Ok((stream, _)) => Ok(Box::pin(stream)),
        Err(Error::Http(response)) => Err(UpgradeFailure {
            status: response.status().as_u16(),
            // A 401 means the hub wants a sign-in, whether or not a token was sent.
            auth: (response.status().as_u16() == 401).then_some(HubAuthError::Unauthorized),
        }),
        Err(_) => Err(UpgradeFailure::default()),
    }
}

async fn connect_with_bearer(
    url: Url,
    http: &reqwest::Client,
    bearer: &Bearer,
    config: Option<WebSocketConfig>,
) -> Result<Socket, UpgradeFailure> {
    // Tungstenite's client handshake traces the raw HTTP request, including sensitive headers.
    // Send it through reqwest, which keeps Authorization marked sensitive, then hand over the stream.
    let key = generate_key();
    let response = http
        .get(url)
        .version(reqwest::Version::HTTP_11)
        .header(AUTHORIZATION, bearer.header())
        .header(CONNECTION, "Upgrade")
        .header(UPGRADE, "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", &key)
        .send()
        .await
        .map_err(|_| UpgradeFailure::default())?;
    let status = response.status().as_u16();
    let refused = || UpgradeFailure { status, auth: None };
    if status != 101 {
        let auth = if matches!(status, 401 | 403) {
            response
                .bytes()
                .await
                .ok()
                .and_then(|body| http_auth_error(status, &body))
        } else {
            None
        };
        return Err(UpgradeFailure { status, auth });
    }
    let headers = response.headers();
    if !header_has_token(headers, CONNECTION.as_str(), "upgrade")
        || !header_has_token(headers, UPGRADE.as_str(), "websocket")
        || headers
            .get("sec-websocket-accept")
            .is_none_or(|accept| accept.as_bytes() != derive_accept_key(key.as_bytes()).as_bytes())
        || headers.contains_key("sec-websocket-extensions")
        || headers.contains_key("sec-websocket-protocol")
    {
        return Err(refused());
    }
    let upgraded = response.upgrade().await.map_err(|_| refused())?;
    Ok(Box::pin(
        WebSocketStream::from_raw_socket(upgraded, Role::Client, config).await,
    ))
}

fn header_has_token(headers: &HeaderMap, name: &str, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|part| part.trim().eq_ignore_ascii_case(token))
}
