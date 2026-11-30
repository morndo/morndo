mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{Mock, Recorder, until};
use morndo_core::{
    Backoff, ConnectionState, HubAuthError, HubClient, HubError, SessionRelayListener,
    TokenExchangeError,
};

const DEVICE_TOKEN: &str = "fixture-device-bearer";
const OUTSIDE: &str = "http://hub.example.test:9";

struct NoRelay;

impl SessionRelayListener for NoRelay {
    fn on_notification(&self, _: Vec<u8>) {}
    fn on_reset(&self, _: String, _: Vec<u8>) {}
    fn on_state(&self, _: ConnectionState) {}
}

fn fast() -> Backoff {
    Backoff {
        initial: Duration::from_millis(20),
        max: Duration::from_millis(40),
    }
}

#[tokio::test]
async fn no_bearer_is_attached_to_plain_http_beyond_this_mac() {
    let client = HubClient::with_backoff(OUTSIDE.into(), None, fast()).unwrap();
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();

    let read = client.get("/api/cockpit/info".into()).await.unwrap_err();
    assert!(matches!(read, HubError::InvalidUrl { .. }), "{read:?}");
    let act = client.act(b"{}".to_vec()).await.unwrap_err();
    assert!(matches!(act, HubError::InvalidUrl { .. }), "{act:?}");
    let step_up = client.start_app_step_up("fixture-state".into()).await;
    assert!(matches!(step_up, Err(HubError::InvalidUrl { .. })));
    let sign_out = client.sign_out_app().await;
    assert!(matches!(sign_out, Err(HubError::InvalidUrl { .. })));
    let exchange = client
        .exchange_app_token("code".into(), "verifier".into(), "Example Mac".into())
        .await;
    assert!(matches!(exchange, Err(TokenExchangeError::Unavailable)));
    let relay = client.open_session_relay(Arc::new(NoRelay));
    assert!(matches!(relay, Err(HubError::InvalidUrl { .. })));
}

#[tokio::test]
async fn loopback_hosts_and_https_keep_the_bearer() {
    for host in ["localhost", "127.0.0.1", "127.9.9.9", "[::1]"] {
        let client = HubClient::with_backoff(format!("http://{host}:9"), None, fast()).unwrap();
        client.set_device_token(DEVICE_TOKEN.into()).unwrap();
        // Nothing listens on port 9: a refused connection is a network error, never the plain-http refusal.
        let read = client.get("/api/cockpit/info".into()).await.unwrap_err();
        assert!(matches!(read, HubError::Network { .. }), "{host}: {read:?}");
    }
    let secure =
        HubClient::with_backoff("https://hub.example.test:9".into(), None, fast()).unwrap();
    secure.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let read = secure.get("/api/cockpit/info".into()).await.unwrap_err();
    assert!(matches!(read, HubError::Network { .. }), "{read:?}");
}

#[tokio::test]
async fn a_401_with_no_token_sent_is_unauthorized_and_is_not_retried() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/feed", 401, "not the contract's body");
    let client = HubClient::with_backoff(mock.url.clone(), None, fast()).unwrap();
    let feed = Arc::new(Recorder::default());
    client.subscribe(feed);
    until("the feed's terminal refusal", || {
        client.feed_auth_error() == Some(HubAuthError::Unauthorized)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(mock.requests().len(), 1);
}
