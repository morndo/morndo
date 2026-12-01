//! A hub that is updating answers 503 `unavailable` (Retry-After: 1) to a write, and -32053 on the relay: the core sends
//! the same call again with the same key (at most 5 s per wait, 60 s in all), and every other answer comes back as it is.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use morndo_core::unavailable::{Attempt, resend_while_unavailable};
use morndo_core::{
    Backoff, ConnectionState, HubClient, HubError, SessionRelay, SessionRelayListener,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;

const UNAVAILABLE: &str = r#"{"type":"urn:morndo:cockpit:problem:unavailable","title":"Unavailable","status":503,"detail":"The hub is updating.","code":"unavailable","errors":[]}"#;

#[derive(Clone, Debug)]
struct Seen {
    headers: HashMap<String, String>,
}

/// A hub that answers each POST with the next scripted answer (the last one repeats).
struct Hub {
    url: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Hub {
    async fn start(script: Vec<(u16, Option<&'static str>, &'static str)>) -> Hub {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let shared = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let seen = shared.clone();
                let script = script.clone();
                tokio::spawn(async move { answer(stream, seen, script).await });
            }
        });
        Hub { url, seen }
    }

    fn keys(&self) -> Vec<String> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.headers["idempotency-key"].clone())
            .collect()
    }
}

async fn answer(
    mut stream: TcpStream,
    seen: Arc<Mutex<Vec<Seen>>>,
    script: Vec<(u16, Option<&'static str>, &'static str)>,
) {
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    let end = loop {
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            return;
        }
        head.extend_from_slice(&buf[..n]);
        if let Some(at) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break at + 4;
        }
    };
    let text = String::from_utf8_lossy(&head[..end]).to_string();
    let headers: HashMap<String, String> = text
        .lines()
        .skip(1)
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string()))
        .collect();
    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut have = head.len() - end;
    while have < length {
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        have += n;
    }
    let index = {
        let mut seen = seen.lock().unwrap();
        seen.push(Seen { headers });
        seen.len() - 1
    };
    let (status, retry_after, body) = script[index.min(script.len() - 1)];
    let retry = retry_after
        .map(|v| format!("retry-after: {v}\r\n"))
        .unwrap_or_default();
    let ctype = if status >= 400 {
        "application/problem+json"
    } else {
        "application/json"
    };
    let out = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: {ctype}\r\n{retry}content-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(out.as_bytes()).await;
}

#[tokio::test]
async fn act_keyed_sends_again_after_503_unavailable_with_the_same_key() {
    let hub = Hub::start(vec![
        (503, Some("1"), UNAVAILABLE),
        (503, Some("1"), UNAVAILABLE),
        (200, None, r#"{"ok":true,"events":[]}"#),
    ])
    .await;
    let client = HubClient::new(hub.url.clone(), None).unwrap();
    let body = client
        .act_keyed(b"{}".to_vec(), "key-0123456789abcdef".into())
        .await
        .expect("the third send is answered 200");
    assert_eq!(body, br#"{"ok":true,"events":[]}"#);
    assert_eq!(
        hub.keys(),
        [
            "key-0123456789abcdef",
            "key-0123456789abcdef",
            "key-0123456789abcdef"
        ],
        "one call, three requests, one key"
    );
}

#[tokio::test(start_paused = true)]
async fn act_keyed_gives_up_after_sixty_seconds() {
    let started = tokio::time::Instant::now();
    let sends = Arc::new(Mutex::new(0u32));
    let counted = sends.clone();
    // The core's own loop, with the clock of this test: the hub answers 503 unavailable, Retry-After 1, every time.
    let result: Result<Vec<u8>, HubError> = resend_while_unavailable(move || {
        *counted.lock().unwrap() += 1;
        std::future::ready(Attempt {
            result: Err(HubError::Http {
                status: 503,
                problem: UNAVAILABLE.as_bytes().to_vec(),
            }),
            retry_after: Some(Duration::from_secs(1)),
        })
    })
    .await;
    let elapsed = started.elapsed();
    match result {
        Err(HubError::Http { status: 503, .. }) => {}
        other => panic!("the 503 comes back, got {other:?}"),
    }
    assert!(
        elapsed >= Duration::from_secs(58) && elapsed <= Duration::from_secs(62),
        "gave up after about 60 s, not {elapsed:?}"
    );
    let sends = *sends.lock().unwrap();
    assert!((58..=63).contains(&sends), "one send a second, got {sends}");
}

#[tokio::test(start_paused = true)]
async fn a_wait_is_never_longer_than_five_seconds() {
    let started = tokio::time::Instant::now();
    let mut first = true;
    let result = resend_while_unavailable(move || {
        let attempt = if first {
            Attempt {
                result: Err(HubError::Http {
                    status: 503,
                    problem: UNAVAILABLE.as_bytes().to_vec(),
                }),
                retry_after: Some(Duration::from_secs(120)),
            }
        } else {
            Attempt {
                result: Ok(b"{}".to_vec()),
                retry_after: None,
            }
        };
        first = false;
        std::future::ready(attempt)
    })
    .await;
    assert!(result.is_ok());
    assert_eq!(started.elapsed(), Duration::from_secs(5));
}

#[tokio::test]
async fn act_keyed_does_not_resend_other_answers() {
    let internal = r#"{"type":"urn:morndo:cockpit:problem:internal","title":"Internal error","status":503,"detail":"x","code":"internal","errors":[]}"#;
    let conflict = r#"{"type":"urn:morndo:cockpit:problem:conflict","title":"Conflict","status":409,"detail":"x","code":"conflict","errors":[]}"#;
    let forbidden = r#"{"type":"urn:morndo:cockpit:problem:forbidden","title":"Forbidden","status":403,"detail":"x","code":"forbidden","errors":[]}"#;
    for (status, retry, body) in [
        (503, Some("1"), internal),
        (409, None, conflict),
        (403, None, forbidden),
    ] {
        let hub = Hub::start(vec![(status, retry, body)]).await;
        let client = HubClient::new(hub.url.clone(), None).unwrap();
        let error = client
            .act_keyed(b"{}".to_vec(), "key-0123456789abcdef".into())
            .await
            .expect_err("the answer is an error");
        assert!(matches!(error, HubError::Http { status: s, .. } if s == status));
        assert_eq!(hub.keys().len(), 1, "a {status} is sent again by nobody");
    }
}

struct Quiet;

impl SessionRelayListener for Quiet {
    fn on_notification(&self, _frame: Vec<u8>) {}
    fn on_reset(&self, _session_id: String, _result_json: Vec<u8>) {}
    fn on_state(&self, _state: ConnectionState) {}
}

#[tokio::test]
async fn relay_call_sends_minus_32053_again() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let hub = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut socket = accept_async(tcp).await.unwrap();
        let mut sent = Vec::new();
        while let Some(Ok(message)) = socket.next().await {
            let Message::Text(text) = message else {
                continue;
            };
            let request: Value = serde_json::from_str(text.as_str()).unwrap();
            let method = request["method"].as_str().unwrap().to_string();
            let reply = if method == "initialize" {
                json!({"jsonrpc":"2.0","id":request["id"],"result":{
                    "protocolVersion":"1.0","idempotencyKeys":true,
                    "server":{"name":"mock","version":"1"},"engines":[]}})
            } else {
                sent.push(request["params"].clone());
                if sent.len() == 1 {
                    json!({"jsonrpc":"2.0","id":request["id"],"error":{
                        "code":-32053,"message":"The hub is updating.","data":{"code":"unavailable"}}})
                } else {
                    json!({"jsonrpc":"2.0","id":request["id"],"result":{"ok":true}})
                }
            };
            socket
                .send(Message::Text(reply.to_string().into()))
                .await
                .unwrap();
            if sent.len() == 2 {
                break;
            }
        }
        sent
    });
    let relay = SessionRelay::with_backoff(
        url,
        None,
        Arc::new(Quiet),
        Backoff {
            initial: Duration::from_millis(50),
            max: Duration::from_millis(100),
        },
    )
    .unwrap();
    let reply = timeout(
        Duration::from_secs(10),
        relay.call(
            "session.interrupt".into(),
            br#"{"sessionId":"session-amber"}"#.to_vec(),
            Some("interrupt-0123456789".into()),
        ),
    )
    .await
    .expect("the call ends")
    .expect("the second send is answered");
    assert_eq!(
        serde_json::from_slice::<Value>(&reply).unwrap(),
        json!({"ok":true})
    );
    let sent = hub.await.unwrap();
    assert_eq!(sent.len(), 2, "one call, two sends");
    assert_eq!(sent[0], sent[1], "the same params, the same key");
    assert_eq!(sent[0]["idempotencyKey"], "interrupt-0123456789");
}

/// Polls a future the way UniFFI's Swift side does: on a plain thread, with no tokio runtime anywhere on it.
fn poll_without_runtime<T>(future: impl std::future::Future<Output = T>) -> T {
    use std::sync::Arc;
    use std::task::{Context, Poll, Wake, Waker};
    struct Unpark(std::thread::Thread);
    impl Wake for Unpark {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    assert!(
        tokio::runtime::Handle::try_current().is_err(),
        "this thread must have no tokio runtime"
    );
    let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
    let mut context = Context::from_waker(&waker);
    let mut future = std::pin::pin!(future);
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
        assert!(std::time::Instant::now() < deadline, "the call never ended");
        std::thread::park_timeout(Duration::from_millis(100));
    }
}

/// A relay that answers -32053 to the first write and succeeds the second, on its own runtime and thread.
fn updating_relay_once() -> (String, std::thread::JoinHandle<Vec<Value>>) {
    let (url_tx, url_rx) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            url_tx
                .send(format!("http://{}", listener.local_addr().unwrap()))
                .unwrap();
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(tcp).await.unwrap();
            let mut sent = Vec::new();
            while let Some(Ok(message)) = socket.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let request: Value = serde_json::from_str(text.as_str()).unwrap();
                let reply = if request["method"] == "initialize" {
                    json!({"jsonrpc":"2.0","id":request["id"],"result":{
                        "protocolVersion":"1.0","idempotencyKeys":true,
                        "server":{"name":"mock","version":"1"},"engines":[]}})
                } else {
                    sent.push(request["params"].clone());
                    if sent.len() == 1 {
                        json!({"jsonrpc":"2.0","id":request["id"],"error":{
                            "code":-32053,"message":"The hub is updating.","data":{"code":"unavailable"}}})
                    } else {
                        json!({"jsonrpc":"2.0","id":request["id"],"result":{"ok":true}})
                    }
                };
                socket
                    .send(Message::Text(reply.to_string().into()))
                    .await
                    .unwrap();
                if sent.len() == 2 {
                    break;
                }
            }
            sent
        })
    });
    (url_rx.recv().unwrap(), thread)
}

fn quiet_relay(url: String) -> Arc<SessionRelay> {
    SessionRelay::with_backoff(
        url,
        None,
        Arc::new(Quiet),
        Backoff {
            initial: Duration::from_millis(50),
            max: Duration::from_millis(100),
        },
    )
    .unwrap()
}

#[test]
fn relay_call_waits_and_sends_again_when_polled_outside_any_runtime() {
    let (url, hub) = updating_relay_once();
    let relay = quiet_relay(url);
    let reply = poll_without_runtime(relay.call(
        "session.interrupt".into(),
        br#"{"sessionId":"session-amber"}"#.to_vec(),
        Some("interrupt-0123456789".into()),
    ))
    .expect("the second send is answered");
    assert_eq!(
        serde_json::from_slice::<Value>(&reply).unwrap(),
        json!({"ok":true})
    );
    let sent = hub.join().unwrap();
    assert_eq!(sent.len(), 2, "one call, two sends");
    assert_eq!(sent[0], sent[1], "the same params, the same key");
    assert_eq!(sent[0]["idempotencyKey"], "interrupt-0123456789");
}

#[test]
fn relay_call_new_send_waits_and_sends_again_when_polled_outside_any_runtime() {
    let (url, hub) = updating_relay_once();
    let relay = quiet_relay(url);
    let reply = poll_without_runtime(relay.call_new_send(
        br#"{"sessionId":"session-amber","text":"hello"}"#.to_vec(),
        "send-0123456789abcdef".into(),
    ))
    .expect("the second send is answered");
    assert_eq!(
        serde_json::from_slice::<Value>(&reply).unwrap(),
        json!({"ok":true})
    );
    let sent = hub.join().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1], "the same params, the same key");
    assert_eq!(sent[0]["idempotencyKey"], "send-0123456789abcdef");
}

/// The hub client's exported async functions work too: their requests run on the core's runtime.
#[test]
fn hub_client_get_and_act_answer_when_polled_outside_any_runtime() {
    let server = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let hub = server.block_on(Hub::start(vec![
        (503, Some("1"), UNAVAILABLE),
        (200, None, r#"{"ok":true,"events":[]}"#),
    ]));
    let client = HubClient::new(hub.url.clone(), None).unwrap();
    let body =
        poll_without_runtime(client.act_keyed(b"{}".to_vec(), "key-0123456789abcdef".into()))
            .expect("the second send is answered 200");
    assert_eq!(body, br#"{"ok":true,"events":[]}"#);
    let body = poll_without_runtime(client.get("/api/cockpit/feed".into())).expect("a read");
    assert_eq!(body, br#"{"ok":true,"events":[]}"#);
}
