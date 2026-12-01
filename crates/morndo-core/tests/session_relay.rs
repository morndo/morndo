use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use morndo_core::{
    Backoff, ConnectionState, SessionRelay, SessionRelayError, SessionRelayListener,
};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{
    Message,
    handshake::server,
    protocol::{CloseFrame, frame::coding::CloseCode},
};
use tokio_tungstenite::{WebSocketStream, accept_hdr_async};

const LIMIT: Duration = Duration::from_secs(5);
const SESSION: &str = "session-amber";
const OTHER: &str = "session-cobalt";

struct Relay(TcpListener);

impl Relay {
    async fn bind() -> Self {
        Self(TcpListener::bind("127.0.0.1:0").await.unwrap())
    }

    fn url(&self) -> String {
        format!("http://{}/example", self.0.local_addr().unwrap())
    }

    #[allow(clippy::result_large_err)] // The upgrade callback uses Tungstenite's error response type.
    async fn accept(&self) -> Socket {
        let (tcp, _) = timeout(LIMIT, self.0.accept())
            .await
            .expect("the client opens a relay connection")
            .unwrap();
        let socket = accept_hdr_async(tcp, |request: &server::Request, response| {
            assert_eq!(request.uri().path(), "/example/api/cockpit/sessions");
            assert_eq!(request.uri().query(), Some("as=viewer+%2B+guest"));
            Ok(response)
        })
        .await
        .unwrap();
        Socket(socket)
    }

    async fn initialized(&self) -> Socket {
        let mut socket = self.accept().await;
        let request = socket.request("initialize").await;
        assert!(
            request["params"]["protocolVersion"]
                .as_str()
                .unwrap()
                .starts_with("1.")
        );
        assert_eq!(request["params"]["client"]["name"], "Morndo");
        socket
            .ok(&request, json!({"protocolVersion":"1.0","idempotencyKeys":true,"server":{"name":"mock","version":"1"},"engines":[]}))
            .await;
        socket
    }
}

struct Socket(WebSocketStream<TcpStream>);

impl Socket {
    async fn request(&mut self, method: &str) -> Value {
        let message = timeout(LIMIT, self.0.next())
            .await
            .expect("the client sends a JSON-RPC request")
            .unwrap()
            .unwrap();
        let request: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(request["jsonrpc"], "2.0");
        assert_eq!(request["method"], method);
        assert!(!request["id"].is_null());
        request
    }

    async fn send(&mut self, value: Value) {
        self.0
            .send(Message::Text(value.to_string().into()))
            .await
            .unwrap();
    }

    async fn ok(&mut self, request: &Value, result: Value) {
        self.send(json!({"jsonrpc":"2.0","id":request["id"],"result":result}))
            .await;
    }

    async fn error(&mut self, request: &Value, code: i32, message: &str) {
        self.send(
            json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":code,"message":message}}),
        )
        .await;
    }

    async fn subscribe(&mut self, session: &str, from: Option<u64>, next: u64) {
        let request = self.request("session.subscribe").await;
        assert_eq!(request["params"]["sessionId"], session);
        let params = request["params"].as_object().unwrap();
        if let Some(from) = from {
            assert_eq!(params["fromSeq"], from);
            self.ok(&request, json!({"mode":"replay","nextSeq":next}))
                .await;
        } else {
            assert!(!params.contains_key("fromSeq"));
            self.ok(&request, snapshot(session, next)).await;
        }
    }

    async fn event(&mut self, session: &str, seq: u64) {
        self.send(json!({"jsonrpc":"2.0","method":"session.event","params":{
            "sessionId":session,"seq":seq,"at":"2026-01-01T00:00:00Z",
            "event":{"type":"state","state":"running"}
        }}))
        .await;
    }

    async fn close(&mut self, code: CloseCode) {
        self.0
            .close(Some(CloseFrame {
                code,
                reason: "mock restart".into(),
            }))
            .await
            .unwrap();
    }
}

fn snapshot(session: &str, next: u64) -> Value {
    json!({
        "mode":"snapshot","nextSeq":next,"snapshot":{
            "session":{
                "sessionId":session,"engine":"claude","state":"running",
                "createdAt":"2026-01-01T00:00:00.000Z","title":"Example task",
                "cwd":"/example/task","lastSeq":next - 1,"pendingActions":0
            },
            "items":[],"olderItems":false,"pendingActions":[]
        }
    })
}

enum Delivery {
    State(ConnectionState),
    Notice(Value),
    Reset(String, Value),
}

struct Listener {
    tx: mpsc::UnboundedSender<Delivery>,
    block_next_event: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
}

impl SessionRelayListener for Listener {
    fn on_notification(&self, frame: Vec<u8>) {
        let value = serde_json::from_slice(&frame).unwrap();
        self.tx.send(Delivery::Notice(value)).ok();
        let block = self.block_next_event.lock().unwrap().take();
        if let Some(block) = block {
            block.recv_timeout(LIMIT).expect("the listener is released");
        }
    }

    fn on_reset(&self, session_id: String, result_json: Vec<u8>) {
        let result = serde_json::from_slice(&result_json).unwrap();
        self.tx.send(Delivery::Reset(session_id, result)).ok();
    }

    fn on_state(&self, state: ConnectionState) {
        self.tx.send(Delivery::State(state)).ok();
    }
}

struct Client {
    relay: Arc<SessionRelay>,
    rx: mpsc::UnboundedReceiver<Delivery>,
}

impl Client {
    fn start(url: String, backoff: Backoff) -> Self {
        Self::with_block(url, backoff, None)
    }

    fn with_block(
        url: String,
        backoff: Backoff,
        block_next_event: Option<std::sync::mpsc::Receiver<()>>,
    ) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let relay = SessionRelay::with_backoff(
            url,
            Some("viewer + guest".into()),
            Arc::new(Listener {
                tx,
                block_next_event: Mutex::new(block_next_event),
            }),
            backoff,
        )
        .unwrap();
        Self { relay, rx }
    }

    fn call(
        &self,
        method: &str,
        params: Value,
    ) -> tokio::task::JoinHandle<Result<Vec<u8>, SessionRelayError>> {
        let relay = self.relay.clone();
        let method = method.to_owned();
        tokio::spawn(async move {
            relay
                .call(method, params.to_string().into_bytes(), None)
                .await
        })
    }

    async fn next(&mut self) -> Delivery {
        timeout(LIMIT, self.rx.recv())
            .await
            .expect("the listener receives a delivery")
            .unwrap()
    }

    async fn state(&mut self, expected: ConnectionState) {
        assert!(matches!(self.next().await, Delivery::State(state) if state == expected));
    }

    async fn event(&mut self, session: &str, seq: u64) {
        let Delivery::Notice(value) = self.next().await else {
            panic!("expected an event for {session} at {seq}");
        };
        assert_eq!(value["params"]["sessionId"], session);
        assert_eq!(value["params"]["seq"], seq);
    }

    async fn reset(&mut self, session: &str, next: u64) {
        let Delivery::Reset(id, value) = self.next().await else {
            panic!("expected a fresh snapshot for {session}");
        };
        assert_eq!(id, session);
        assert_eq!(value, snapshot(session, next));
    }

    async fn subscribe(&self, socket: &mut Socket, session: &str, from: Option<u64>, next: u64) {
        let mut params = json!({"sessionId":session});
        if let Some(from) = from {
            params["fromSeq"] = json!(from);
        }
        let reply = self.call("session.subscribe", params);
        socket.subscribe(session, from, next).await;
        let bytes = timeout(LIMIT, reply).await.unwrap().unwrap().unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["nextSeq"], next);
    }
}

fn quick() -> Backoff {
    Backoff {
        initial: Duration::from_millis(20),
        max: Duration::from_millis(40),
    }
}

async fn connected(relay: &Relay) -> (Client, Socket) {
    let mut client = Client::start(relay.url(), quick());
    let socket = relay.initialized().await;
    client.state(ConnectionState::Reconnecting).await;
    client.state(ConnectionState::Connected).await;
    (client, socket)
}

#[tokio::test]
async fn an_older_relay_keeps_unkeyed_calls_but_cannot_send_a_keyed_write() {
    let relay = Relay::bind().await;
    let client = Client::start(relay.url(), quick());
    let mut socket = relay.accept().await;
    let initialize = socket.request("initialize").await;
    socket
        .ok(&initialize, json!({"protocolVersion":"1.0"}))
        .await;
    let core = client.relay.clone();
    let mut keyed = tokio::spawn(async move {
        core.call(
            "session.send".into(),
            b"{}".to_vec(),
            Some("old-hub-send".into()),
        )
        .await
    });
    tokio::select! {
        frame = socket.0.next() => panic!("a keyed write went to an older hub: {frame:?}"),
        result = &mut keyed => assert!(matches!(result.unwrap(), Err(SessionRelayError::KeyedCallsUnsupported))),
        _ = tokio::time::sleep(LIMIT) => panic!("the older relay never refused the keyed call"),
    }

    let params = json!({"sessionId":SESSION,"text":"a sample note"});
    let unkeyed = client.call("session.send", params.clone());
    let request = socket.request("session.send").await;
    assert_eq!(request["id"], 1);
    assert_eq!(request["params"], params);
    socket.ok(&request, json!({})).await;
    timeout(LIMIT, unkeyed).await.unwrap().unwrap().unwrap();
}

#[tokio::test]
async fn a_new_send_goes_unkeyed_to_an_older_relay() {
    let relay = Relay::bind().await;
    let client = Client::start(relay.url(), quick());
    let mut socket = relay.accept().await;
    let initialize = socket.request("initialize").await;
    socket
        .ok(&initialize, json!({"protocolVersion":"1.0"}))
        .await;
    let params = json!({"sessionId":SESSION,"text":"a sample note"});
    let send = || {
        let core = client.relay.clone();
        let bytes = params.to_string().into_bytes();
        tokio::spawn(async move { core.call_new_send(bytes, "new-note".into()).await })
    };

    let mut first = send();
    let request = tokio::select! {
        request = socket.request("session.send") => request,
        result = &mut first => panic!("a new message did not go to the older relay: {:?}", result.unwrap()),
    };
    assert_eq!(request["params"], params);
    socket.ok(&request, json!({})).await;
    timeout(LIMIT, first).await.unwrap().unwrap().unwrap();

    let maybe = send();
    let request = socket.request("session.send").await;
    socket
        .error(&request, -32000, "The session host may have done this.")
        .await;
    assert!(matches!(
        timeout(LIMIT, maybe).await.unwrap().unwrap(),
        Err(SessionRelayError::UnkeyedSendUncertain)
    ));

    let second = send();
    let request = socket.request("session.send").await;
    assert_eq!(request["params"], params);
    socket.close(CloseCode::Away).await;
    assert!(matches!(
        timeout(LIMIT, second).await.unwrap().unwrap(),
        Err(SessionRelayError::UnkeyedSendUncertain)
    ));
}

#[tokio::test]
async fn an_older_relay_reports_unsupported_even_when_all_call_slots_are_busy() {
    let relay = Relay::bind().await;
    let client = Client::start(relay.url(), quick());
    let mut socket = relay.accept().await;
    let initialize = socket.request("initialize").await;
    socket
        .ok(&initialize, json!({"protocolVersion":"1.0"}))
        .await;

    let mut pending = Vec::new();
    loop {
        assert!(
            pending.len() < 128,
            "the relay never reached its in-flight limit"
        );
        let mut read = client.call("session.get", json!({"sessionId":SESSION}));
        tokio::select! {
            result = &mut read => {
                assert!(matches!(result.unwrap(), Err(SessionRelayError::Busy)));
                break;
            }
            request = socket.request("session.get") => pending.push((read, request)),
        }
    }

    let retry = client.relay.call(
        "session.send".into(),
        br#"{"sessionId":"session-amber","text":"a sample note"}"#.to_vec(),
        Some("old-hub-send".into()),
    );
    assert!(matches!(
        timeout(LIMIT, retry).await.unwrap(),
        Err(SessionRelayError::KeyedCallsUnsupported)
    ));

    for (read, request) in pending {
        socket.ok(&request, json!({})).await;
        timeout(LIMIT, read).await.unwrap().unwrap().unwrap();
    }
}

#[tokio::test]
async fn caller_key_survives_on_the_wire_before_and_after_reconnect() {
    let relay = Relay::bind().await;
    let (client, mut socket) = connected(&relay).await;
    let key = "send note \"amber\"";
    let send = |again| {
        let relay = client.relay.clone();
        tokio::spawn(async move {
            let params = br#"{"sessionId":"session-amber","text":"a sample note"}"#.to_vec();
            if again {
                relay
                    .call("session.send".into(), params, Some(key.into()))
                    .await
            } else {
                relay.call_new_send(params, key.into()).await
            }
        })
    };
    let first = send(false);
    let request = socket.request("session.send").await;
    assert_eq!(request["params"]["idempotencyKey"], key);
    assert_eq!(request["id"], 1);
    socket.close(CloseCode::Away).await;
    assert!(matches!(
        timeout(LIMIT, first).await.unwrap().unwrap(),
        Err(SessionRelayError::Disconnected)
    ));

    // The cockpit stand-in returns the daemon's initialize response directly.
    let mut socket = relay.accept().await;
    let initialize = socket.request("initialize").await;
    socket
        .ok(
            &initialize,
            json!({"protocolVersion":"1.5.0","server":{"name":"morndo-sessiond"}}),
        )
        .await;
    let second = send(true);
    let request = socket.request("session.send").await;
    assert_eq!(request["params"]["idempotencyKey"], key);
    assert_eq!(request["id"], 1);
    socket.ok(&request, json!({"accepted":true})).await;
    let reply = timeout(LIMIT, second).await.unwrap().unwrap().unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&reply).unwrap(),
        json!({"accepted":true})
    );
}

#[tokio::test]
async fn calls_correlate_results_and_preserve_rpc_error_codes_and_messages() {
    let relay = Relay::bind().await;
    let (client, mut socket) = connected(&relay).await;
    let first = client.call("session.get", json!({"sessionId":SESSION}));
    let get = socket.request("session.get").await;
    assert_eq!(get["params"], json!({"sessionId":SESSION}));
    let second = client.call("session.answer", json!({"sessionId":OTHER}));
    let answer = socket.request("session.answer").await;
    assert_ne!(get["id"], answer["id"]);
    socket.error(&answer, -32050, "Viewer is forbidden.").await;
    socket.ok(&get, json!({"reading":"ready"})).await;
    let error = timeout(LIMIT, second).await.unwrap().unwrap().unwrap_err();
    assert!(
        matches!(error, SessionRelayError::Rpc { code: -32050, message } if message == "Viewer is forbidden.")
    );
    let result = timeout(LIMIT, first).await.unwrap().unwrap().unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&result).unwrap(),
        json!({"reading":"ready"})
    );
}

#[tokio::test]
async fn notifications_arrive_in_wire_order_across_sessions() {
    let relay = Relay::bind().await;
    let (mut client, mut socket) = connected(&relay).await;
    client.subscribe(&mut socket, SESSION, None, 3).await;
    client.reset(SESSION, 3).await;
    client.subscribe(&mut socket, OTHER, Some(1), 1).await;
    for (session, seq) in [(SESSION, 3), (OTHER, 1), (SESSION, 4), (OTHER, 2)] {
        socket.event(session, seq).await;
    }
    for (session, seq) in [(SESSION, 3), (OTHER, 1), (SESSION, 4), (OTHER, 2)] {
        client.event(session, seq).await;
    }
}

#[tokio::test]
async fn drop_reinitializes_and_replays_each_session_from_its_next_sequence() {
    let relay = Relay::bind().await;
    let (mut client, mut first) = connected(&relay).await;
    client.subscribe(&mut first, SESSION, Some(1), 1).await;
    client.subscribe(&mut first, OTHER, Some(5), 5).await;
    first.event(SESSION, 1).await;
    first.event(OTHER, 5).await;
    client.event(SESSION, 1).await;
    client.event(OTHER, 5).await;
    drop(first);
    client.state(ConnectionState::Reconnecting).await;

    let mut second = relay.initialized().await;
    client.state(ConnectionState::Connected).await;
    // The client may resubscribe either session first.
    let mut seen = Vec::new();
    for _ in 0..2 {
        let request = second.request("session.subscribe").await;
        let session = request["params"]["sessionId"].as_str().unwrap();
        let next = if session == SESSION { 2 } else { 6 };
        assert_eq!(request["params"]["fromSeq"], next);
        second
            .ok(&request, json!({"mode":"replay","nextSeq":next}))
            .await;
        seen.push(session.to_owned());
    }
    seen.sort();
    assert_eq!(seen, [SESSION, OTHER]);
    second.event(SESSION, 1).await;
    second.event(SESSION, 2).await;
    second.event(OTHER, 6).await;
    second.event(SESSION, 3).await;
    client.event(SESSION, 2).await;
    client.event(OTHER, 6).await;
    client.event(SESSION, 3).await;
}

#[tokio::test]
async fn sequence_gap_resets_only_the_affected_session_from_a_snapshot() {
    let relay = Relay::bind().await;
    let (mut client, mut socket) = connected(&relay).await;
    client.subscribe(&mut socket, SESSION, Some(1), 1).await;
    client.subscribe(&mut socket, OTHER, Some(1), 1).await;
    socket.event(SESSION, 1).await;
    socket.event(SESSION, 3).await;
    socket.event(OTHER, 1).await;
    client.event(SESSION, 1).await;
    client.event(OTHER, 1).await;
    socket.subscribe(SESSION, None, 4).await;
    socket.event(SESSION, 3).await;
    socket.event(SESSION, 4).await;
    client.reset(SESSION, 4).await;
    client.event(SESSION, 4).await;
}

#[tokio::test]
async fn resync_notice_requests_a_snapshot_even_with_a_replay_cursor() {
    let relay = Relay::bind().await;
    let (mut client, mut socket) = connected(&relay).await;
    client.subscribe(&mut socket, SESSION, Some(2), 2).await;
    socket.event(SESSION, 2).await;
    client.event(SESSION, 2).await;
    socket
        .send(json!({"jsonrpc":"2.0","method":"session.resync","params":{"sessionId":SESSION,"lastSeq":23}}))
        .await;
    socket.subscribe(SESSION, None, 24).await;
    socket.event(SESSION, 24).await;
    client.reset(SESSION, 24).await;
    client.event(SESSION, 24).await;
}

#[tokio::test]
async fn close_1013_recovers_with_a_snapshot_on_the_next_connection() {
    let relay = Relay::bind().await;
    let (mut client, mut first) = connected(&relay).await;
    client.subscribe(&mut first, SESSION, Some(1), 1).await;
    first.event(SESSION, 1).await;
    client.event(SESSION, 1).await;
    first.close(CloseCode::Again).await;
    client.state(ConnectionState::Reconnecting).await;
    let mut second = relay.initialized().await;
    client.state(ConnectionState::Connected).await;
    second.subscribe(SESSION, None, 12).await;
    second.event(SESSION, 12).await;
    client.reset(SESSION, 12).await;
    client.event(SESSION, 12).await;
}

#[tokio::test]
async fn failed_initializations_report_offline_then_recover() {
    let relay = Relay::bind().await;
    let mut client = Client::start(relay.url(), quick());
    client.state(ConnectionState::Reconnecting).await;
    for _ in 0..3 {
        let mut socket = relay.accept().await;
        let request = socket.request("initialize").await;
        socket.error(&request, -32051, "No session host.").await;
    }
    client.state(ConnectionState::Offline).await;
    let _socket = relay.initialized().await;
    client.state(ConnectionState::Connected).await;
}

#[tokio::test]
async fn repeated_failures_wait_between_attempts_and_reach_the_backoff_bound() {
    let relay = Relay::bind().await;
    let initial = Duration::from_millis(80);
    let max = Duration::from_millis(100);
    let _client = Client::start(relay.url(), Backoff { initial, max });
    let mut socket = relay.accept().await;
    let mut request = socket.request("initialize").await;
    for attempt in 0..5 {
        let start = Instant::now();
        socket.error(&request, -32051, "No host.").await;
        socket = timeout(max + Duration::from_millis(100), relay.accept())
            .await
            .expect("the next upgrade stays within the retry bound plus scheduling allowance");
        let min = if attempt == 0 { initial } else { max } / 2;
        assert!(start.elapsed() >= min);
        request = socket.request("initialize").await;
    }
}

#[tokio::test]
async fn a_slow_listener_recovers_from_a_snapshot_without_an_unbounded_event_queue() {
    let relay = Relay::bind().await;
    let (release, block) = std::sync::mpsc::channel();
    let mut client = Client::with_block(relay.url(), quick(), Some(block));
    let mut socket = relay.initialized().await;
    client.state(ConnectionState::Reconnecting).await;
    client.state(ConnectionState::Connected).await;
    client.subscribe(&mut socket, SESSION, Some(1), 1).await;
    socket.event(SESSION, 1).await;
    client.event(SESSION, 1).await;
    for seq in 2..=150 {
        socket.event(SESSION, seq).await;
    }
    let request = socket.request("session.subscribe").await;
    assert_eq!(request["params"], json!({"sessionId":SESSION}));
    socket.ok(&request, snapshot(SESSION, 151)).await;
    release.send(()).unwrap();
    let mut queued = 0;
    loop {
        match client.next().await {
            Delivery::Notice(_) => queued += 1,
            Delivery::Reset(id, value) => {
                assert_eq!(id, SESSION);
                assert_eq!(value, snapshot(SESSION, 151));
                break;
            }
            Delivery::State(state) => panic!("unexpected state {state:?}"),
        }
    }
    assert!(queued <= 64, "queued {queued} events");
    socket.event(SESSION, 151).await;
    client.event(SESSION, 151).await;
}
