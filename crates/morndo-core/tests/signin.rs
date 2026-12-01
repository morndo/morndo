mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{FeedStep, Mock, Recorder, Seen, until};
use futures_util::{SinkExt, StreamExt};
use morndo_core::{
    Backoff, ConnectionState, HubAuthError, HubClient, HubError, SessionRelayError,
    SessionRelayListener, TokenExchangeError, generate_callback_state, generate_pkce_verifier,
    hub_auth_error, pkce_s256_challenge,
};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{
    Message,
    handshake::server,
    protocol::{CloseFrame, frame::coding::CloseCode},
};
use tokio_tungstenite::{WebSocketStream, accept_hdr_async};

const DEVICE_TOKEN: &str = "fixture-device-bearer";
const EXCHANGED_TOKEN: &str = "fixture-exchange-bearer";
const LIMIT: Duration = Duration::from_secs(5);
const NO_RECONNECT: Duration = Duration::from_millis(300);

fn client(url: String) -> Arc<HubClient> {
    HubClient::with_backoff(
        url,
        None,
        Backoff {
            initial: Duration::from_millis(20),
            max: Duration::from_millis(40),
        },
    )
    .unwrap()
}

fn bearer(request: &Seen) -> Option<&str> {
    assert!(!request.target.contains(DEVICE_TOKEN));
    request.headers.get("authorization").map(String::as_str)
}

fn assert_hidden(error: &(impl std::fmt::Display + std::fmt::Debug), token: &str) {
    assert!(!error.to_string().contains(token));
    assert!(!format!("{error:?}").contains(token));
}

struct Logs(Mutex<Vec<String>>);

impl log::Log for Logs {
    fn enabled(&self, _: &log::Metadata<'_>) -> bool {
        true
    }

    fn log(&self, record: &log::Record<'_>) {
        self.0.lock().unwrap().push(record.args().to_string());
    }

    fn flush(&self) {}
}

static LOGS: Logs = Logs(Mutex::new(Vec::new()));

#[tokio::test]
async fn the_bearer_is_optional_and_the_transports_keep_it_out_of_trace_logs() {
    log::set_logger(&LOGS).unwrap();
    log::set_max_level(log::LevelFilter::Trace);

    let mock = Mock::start().await;
    mock.route("/api/cockpit/info", 200, "{}");
    mock.route("/api/cockpit/actions", 200, "{}");
    let client = client(mock.url.clone());
    client.get("/api/cockpit/info".into()).await.unwrap();
    client.subscribe(Arc::new(Recorder::default()));
    until("an anonymous feed upgrade", || mock.feeds().len() == 1).await;

    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    client.get("/api/cockpit/info".into()).await.unwrap();
    client
        .act_keyed(b"{}".to_vec(), "fixture-action-key".into())
        .await
        .unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("an authenticated feed connection", || {
        recorder.states().contains(&ConnectionState::Connected)
    })
    .await;

    // The authenticated feed still delivers frames.
    mock.push(r#"{"seq":1,"type":"mock"}"#);
    until("a feed frame", || recorder.frames().len() == 1).await;
    client.clear_device_token();
    client.get("/api/cockpit/info".into()).await.unwrap();
    client.close();

    let requests = mock.requests();
    let expected = format!("Bearer {DEVICE_TOKEN}");
    assert_eq!(bearer(&requests[0]), None);
    assert_eq!(bearer(&requests[1]), Some(expected.as_str()));
    assert_eq!(bearer(&requests[2]), Some(expected.as_str()));
    assert_eq!(bearer(&requests[3]), None);
    assert_eq!(requests[2].method, "POST");
    assert_eq!(requests[2].headers["idempotency-key"], "fixture-action-key");
    {
        let state = mock.state.lock().unwrap();
        assert_eq!(bearer(&state.upgrades[0]), None);
        assert_eq!(bearer(&state.upgrades[1]), Some(expected.as_str()));
    }

    mock.route("/api/cockpit/auth/token", 200, &exchange_response());
    let exchanged = client
        .exchange_app_token(
            "fixture-code".into(),
            "fixture-verifier".into(),
            "Example Mac".into(),
        )
        .await
        .unwrap();
    assert_eq!(exchanged.token(), EXCHANGED_TOKEN);

    let relay_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay_hub = HubClient::new(
        format!("http://{}", relay_listener.local_addr().unwrap()),
        None,
    )
    .unwrap();
    relay_hub.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let relay = relay_hub
        .open_session_relay(Arc::new(RelayStates::default()))
        .unwrap();
    let mut socket = relay_upgrade(&relay_listener, true).await;
    initialize(&mut socket).await;
    relay.close();
    let logs = LOGS.0.lock().unwrap();
    assert!(logs.iter().any(|line| line.contains("Client handshake")));
    assert!(
        !logs
            .iter()
            .any(|line| line.contains(DEVICE_TOKEN) || line.contains(EXCHANGED_TOKEN))
    );
}

#[tokio::test]
async fn http_auth_errors_require_the_contract_status_and_code() {
    let mock = Mock::start().await;
    let client = client(mock.url.clone());
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    for (status, code, expected) in [
        (401, "unauthorized", Some(HubAuthError::Unauthorized)),
        (403, "step_up_required", Some(HubAuthError::StepUpRequired)),
        (403, "forbidden", None),
        (401, "step_up_required", None),
        (403, "unauthorized", None),
    ] {
        let body = json!({"status":status,"code":code,"detail":DEVICE_TOKEN}).to_string();
        let error = if status == 403 {
            mock.route("/api/cockpit/actions", status, &body);
            client
                .act_keyed(b"{}".to_vec(), "fixture-action-key".into())
                .await
                .unwrap_err()
        } else {
            mock.route("/api/cockpit/info", status, &body);
            client.get("/api/cockpit/info".into()).await.unwrap_err()
        };
        assert_hidden(&error, DEVICE_TOKEN);
        let HubError::Http { status, problem } = error else {
            panic!("expected the existing HTTP error shape");
        };
        assert!(
            !String::from_utf8(problem.clone())
                .unwrap()
                .contains(DEVICE_TOKEN)
        );
        assert_eq!(hub_auth_error(status, problem), expected);
    }
}

#[tokio::test]
async fn feed_reports_4401_and_does_not_reconnect() {
    let mock = Mock::start().await;
    mock.script(vec![FeedStep::EndSession]);
    let client = client(mock.url.clone());
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("the terminal feed state", || {
        recorder.states().last() == Some(&ConnectionState::Offline)
    })
    .await;
    assert_eq!(client.feed_auth_error(), Some(HubAuthError::SessionEnded));
    tokio::time::sleep(NO_RECONNECT).await;
    assert_eq!(mock.feeds().len(), 1);
}

fn exchange_response() -> String {
    json!({"token":EXCHANGED_TOKEN,"endpointId":"fixture-endpoint","policy":{"stay":"7d","stepUp":"1h"}}).to_string()
}

#[tokio::test]
async fn exchange_returns_policy_and_a_redacted_debug_value_without_installing_the_token() {
    let mock = Mock::start().await;
    let client = client(mock.url.clone());
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let path = "/api/cockpit/auth/token";
    mock.route(path, 200, &exchange_response());
    let answer = client
        .exchange_app_token(
            "fixture-code".into(),
            "fixture-verifier".into(),
            "Example Mac".into(),
        )
        .await
        .unwrap();
    assert_eq!(answer.token(), EXCHANGED_TOKEN);
    assert_eq!(answer.endpoint_id(), "fixture-endpoint");
    assert_eq!(answer.policy().stay, "7d");
    assert_eq!(answer.policy().step_up, "1h");
    assert!(!format!("{answer:?}").contains(EXCHANGED_TOKEN));

    mock.route("/api/cockpit/info", 200, "{}");
    client.get("/api/cockpit/info".into()).await.unwrap();
    let requests = mock.requests();
    assert_eq!(requests[0].target, path);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].headers["content-type"], "application/json");
    assert!(!requests[0].headers.contains_key("cookie"));
    assert!(!requests[0].headers.contains_key("origin"));
    assert_eq!(
        serde_json::from_slice::<Value>(&requests[0].body).unwrap(),
        json!({"code":"fixture-code","codeVerifier":"fixture-verifier","deviceName":"Example Mac"})
    );
    assert_eq!(
        bearer(&requests[0]),
        Some(format!("Bearer {DEVICE_TOKEN}").as_str())
    );
    assert_eq!(
        bearer(&requests[1]),
        Some(format!("Bearer {DEVICE_TOKEN}").as_str())
    );

    for status in [400, 409, 429] {
        mock.route(path, status, &json!({"detail":EXCHANGED_TOKEN}).to_string());
        let error = client
            .exchange_app_token(
                "fixture-code".into(),
                "fixture-verifier".into(),
                "Example Mac".into(),
            )
            .await
            .unwrap_err();
        assert_hidden(&error, EXCHANGED_TOKEN);
        assert!(
            matches!(error, TokenExchangeError::Refused { status: actual } if actual == status)
        );
    }
    mock.route(path, 200, &json!({"token":EXCHANGED_TOKEN}).to_string());
    let error = client
        .exchange_app_token(
            "fixture-code".into(),
            "fixture-verifier".into(),
            "Example Mac".into(),
        )
        .await
        .unwrap_err();
    assert_hidden(&error, EXCHANGED_TOKEN);
    assert!(matches!(error, TokenExchangeError::InvalidResponse));
}

#[test]
fn pkce_matches_rfc7636_and_generates_fresh_unreserved_values() {
    assert_eq!(
        pkce_s256_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".into()),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
    let first = generate_pkce_verifier();
    let second = generate_pkce_verifier();
    let state = generate_callback_state();
    assert_ne!(first, second);
    assert_ne!(state, generate_callback_state());
    for value in [first, second, state] {
        assert!((43..=128).contains(&value.len()));
        assert!(
            value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
        );
    }
}

#[derive(Default)]
struct RelayStates(Mutex<Vec<ConnectionState>>);

impl SessionRelayListener for RelayStates {
    fn on_notification(&self, _: Vec<u8>) {}
    fn on_reset(&self, _: String, _: Vec<u8>) {}
    fn on_state(&self, state: ConnectionState) {
        self.0.lock().unwrap().push(state);
    }
}

#[allow(clippy::result_large_err)]
async fn relay_upgrade(listener: &TcpListener, authenticated: bool) -> WebSocketStream<TcpStream> {
    let (stream, _) = timeout(LIMIT, listener.accept()).await.unwrap().unwrap();
    timeout(
        LIMIT,
        accept_hdr_async(stream, move |request: &server::Request, response| {
            assert_eq!(request.uri().to_string(), "/api/cockpit/sessions");
            let expected = authenticated.then(|| format!("Bearer {DEVICE_TOKEN}"));
            assert_eq!(
                request
                    .headers()
                    .get("authorization")
                    .map(|v| v.to_str().unwrap()),
                expected.as_deref()
            );
            Ok(response)
        }),
    )
    .await
    .unwrap()
    .unwrap()
}

async fn rpc_request(socket: &mut WebSocketStream<TcpStream>, method: &str) -> Value {
    let message = timeout(LIMIT, socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let request: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
    assert_eq!(request["method"], method);
    request
}

async fn send(socket: &mut WebSocketStream<TcpStream>, value: Value) {
    socket.send(Message::text(value.to_string())).await.unwrap();
}

async fn initialize(socket: &mut WebSocketStream<TcpStream>) {
    let request = rpc_request(socket, "initialize").await;
    send(
        socket,
        json!({"jsonrpc":"2.0","id":request["id"],"result":{"protocolVersion":"1.0"}}),
    )
    .await;
}

async fn end_session(socket: &mut WebSocketStream<TcpStream>) {
    socket
        .close(Some(CloseFrame {
            code: CloseCode::Library(4401),
            reason: "session ended".into(),
        }))
        .await
        .unwrap();
}

#[tokio::test]
async fn relay_bearer_step_up_and_session_end_reach_the_caller() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = client(format!("http://{}", listener.local_addr().unwrap()));

    let anonymous = client
        .open_session_relay(Arc::new(RelayStates::default()))
        .unwrap();
    let anonymous_socket = relay_upgrade(&listener, false).await;
    anonymous.close();
    drop(anonymous_socket);

    let states = Arc::new(RelayStates::default());
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let relay = client.open_session_relay(states.clone()).unwrap();
    let mut socket = relay_upgrade(&listener, true).await;
    initialize(&mut socket).await;
    until("the initialized relay", || {
        states
            .0
            .lock()
            .unwrap()
            .contains(&ConnectionState::Connected)
    })
    .await;

    let call = |relay: Arc<morndo_core::SessionRelay>| {
        tokio::spawn(async move {
            relay
                .call("session.send".into(), b"{}".to_vec(), None)
                .await
        })
    };
    for (code, data, step_up) in [
        (-32052, "step_up_required", true),
        (-32052, "other", false),
        (-32051, "step_up_required", false),
    ] {
        let task = call(relay.clone());
        let request = rpc_request(&mut socket, "session.send").await;
        let message = "Confirm with a passkey";
        send(
            &mut socket,
            json!({"jsonrpc":"2.0","id":request["id"],"error":{
                "code":code,"message":message,"data":{"code":data}
            }}),
        )
        .await;
        let error = timeout(LIMIT, task).await.unwrap().unwrap().unwrap_err();
        assert_hidden(&error, DEVICE_TOKEN);
        assert_eq!(matches!(error, SessionRelayError::StepUpRequired), step_up);
    }

    let task = call(relay.clone());
    rpc_request(&mut socket, "session.send").await;
    end_session(&mut socket).await;
    let error = timeout(LIMIT, task).await.unwrap().unwrap().unwrap_err();
    assert_hidden(&error, DEVICE_TOKEN);
    assert!(matches!(error, SessionRelayError::SessionEnded));
    until("the terminal relay state", || {
        states.0.lock().unwrap().last() == Some(&ConnectionState::Offline)
    })
    .await;
    assert_eq!(relay.auth_error(), Some(HubAuthError::SessionEnded));
    assert!(matches!(
        relay.call("session.get".into(), Vec::new(), None).await,
        Err(SessionRelayError::SessionEnded)
    ));
    assert!(timeout(NO_RECONNECT, listener.accept()).await.is_err());
}

#[tokio::test]
async fn relay_4401_during_initialize_stops_without_retrying() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = client(format!("http://{}", listener.local_addr().unwrap()));
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let states = Arc::new(RelayStates::default());
    let relay = client.open_session_relay(states.clone()).unwrap();
    let mut socket = relay_upgrade(&listener, true).await;
    rpc_request(&mut socket, "initialize").await;
    end_session(&mut socket).await;
    until("the terminal relay state", || {
        states.0.lock().unwrap().last() == Some(&ConnectionState::Offline)
    })
    .await;
    assert_eq!(relay.auth_error(), Some(HubAuthError::SessionEnded));
    assert!(timeout(NO_RECONNECT, listener.accept()).await.is_err());
}

#[tokio::test]
async fn an_authenticated_read_cannot_send_the_bearer_to_another_origin() {
    let hub = Mock::start().await;
    let other = Mock::start().await;
    let client = client(hub.url);
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let error = client
        .get(format!("{}/api/cockpit/info", other.url))
        .await
        .unwrap_err();
    assert!(matches!(error, HubError::InvalidUrl { .. }));
    assert_hidden(&error, DEVICE_TOKEN);
    assert!(other.requests().is_empty());
}

#[tokio::test]
async fn revoked_bearers_get_a_typed_refusal_on_both_upgrades() {
    let mock = Mock::start().await;
    let problem = r#"{"status":401,"code":"unauthorized"}"#;
    mock.route("/api/cockpit/feed", 401, problem);
    mock.route("/api/cockpit/sessions", 401, problem);
    let client = client(mock.url.clone());
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let relay_states = Arc::new(RelayStates::default());
    let relay = client.open_session_relay(relay_states.clone()).unwrap();
    let feed = Arc::new(Recorder::default());
    client.subscribe(feed.clone());
    until("both sockets report the refusal", || {
        feed.states().last() == Some(&ConnectionState::Offline)
            && relay_states.0.lock().unwrap().last() == Some(&ConnectionState::Offline)
    })
    .await;
    assert_eq!(client.feed_upgrade_status(), Some(401));
    assert_eq!(client.feed_auth_error(), Some(HubAuthError::Unauthorized));
    assert_eq!(relay.auth_error(), Some(HubAuthError::Unauthorized));
    tokio::time::sleep(NO_RECONNECT).await;
    assert_eq!(mock.requests().len(), 2);
}
