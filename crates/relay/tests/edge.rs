mod common;

use std::{
    io,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering::SeqCst},
    },
};

use common::*;
use morndo_relay::{Agent, Envelope, Relay, edge};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
    task::JoinHandle,
};
use tracing::instrument::WithSubscriber;

const LEGACY: &str = "2025-03-26";
const CURRENT: &str = "2026-07-28";

struct Edge {
    _dir: tempfile::TempDir,
    database: PathBuf,
    now: Arc<AtomicI64>,
    core: Arc<Relay>,
    grok: String,
    asker: String,
    address: SocketAddr,
    stop: oneshot::Sender<()>,
    task: JoinHandle<Result<(), morndo_relay::Error>>,
    log: Captured,
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl io::Write for Captured {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Edge {
    async fn new(open: bool) -> Self {
        Self::with_settings(settings(), open).await
    }

    async fn with_settings(settings: morndo_relay::Settings, open: bool) -> Self {
        Self::with_talk(settings.clone(), Talk::with(settings, open)).await
    }

    async fn with_talk(settings: morndo_relay::Settings, t: Talk) -> Self {
        let database = t.dir.path().join("relay");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, wait) = oneshot::channel();
        let core = Arc::new(t.relay);
        let log = Captured::default();
        let writer = log.clone();
        let subscriber = edge::logging(move || writer.clone());
        let task = tokio::spawn(
            edge::serve(listener, core.clone(), settings, async {
                let _ = wait.await;
            })
            .with_subscriber(subscriber),
        );
        Self {
            _dir: t.dir,
            database,
            now: t.time,
            core,
            grok: t.grok,
            asker: t.asker,
            address,
            stop,
            task,
            log,
        }
    }

    async fn request(
        &self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &[u8],
    ) -> Reply {
        let mut sock = TcpStream::connect(self.address).await.unwrap();
        let host = headers
            .iter()
            .find(|(name, _)| *name == "Host")
            .map_or("127.0.0.1", |(_, value)| *value);
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\n",
            body.len()
        );
        for (name, value) in headers {
            if *name != "Host" {
                request.push_str(&format!("{name}: {value}\r\n"));
            }
        }
        request.push_str("\r\n");
        let mut wire = request.into_bytes();
        wire.extend(body);
        let _ = sock.write_all(&wire).await;
        receive(sock).await
    }

    async fn hub(&self, path: &str, doc: Envelope) -> Reply {
        let body = serde_json::to_vec(&json!({"document":doc.document,"signature":doc.signature}))
            .unwrap();
        self.request("POST", path, &[], &body).await
    }

    async fn advance(&self, seconds: i64) {
        let now = self.now.fetch_add(seconds, SeqCst) + seconds;
        let copy = self.hub("/v1/read", read(0, now)).await.json();
        assert_eq!(
            self.hub("/v1/lease", lease_from_row(1, latest(&copy), now, 120))
                .await
                .status,
            200
        );
    }

    async fn finish(self) -> Vec<u8> {
        self.stop.send(()).unwrap();
        self.task.await.unwrap().unwrap();
        self.log.0.lock().unwrap().clone()
    }
}

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("JSON response")
    }
}

async fn receive(mut sock: TcpStream) -> Reply {
    let mut response = Vec::new();
    sock.read_to_end(&mut response).await.unwrap();
    let boundary = response
        .windows(4)
        .position(|bytes| bytes == b"\r\n\r\n")
        .expect("HTTP response");
    let headers = std::str::from_utf8(&response[..boundary]).unwrap();
    let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
    Reply {
        status,
        body: response[boundary + 4..].to_vec(),
    }
}

struct StandIn<'a> {
    edge: &'a Edge,
    key: &'a str,
    version: &'static str,
}

impl<'a> StandIn<'a> {
    async fn connect(edge: &'a Edge, key: &'a str, version: &'static str) -> Self {
        let agent = Self { edge, key, version };
        if version == LEGACY {
            let init = agent.rpc("initialize", json!({
                "protocolVersion": version, "capabilities": {}, "clientInfo":{"name":"Pebble","version":"1"}
            })).await;
            assert_eq!(init.status, 200, "initialize");
            assert_eq!(init.json()["result"]["protocolVersion"], version);
        }
        agent
    }

    async fn rpc(&self, method: &str, mut params: Value) -> Reply {
        let auth = format!("Bearer {}", self.key);
        let mut headers = vec![
            ("Authorization", auth.as_str()),
            ("MCP-Protocol-Version", self.version),
        ];
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if self.version == CURRENT {
            params["_meta"] = json!({
                "io.modelcontextprotocol/protocolVersion": CURRENT,
                "io.modelcontextprotocol/clientInfo":{"name":"Pebble","version":"1"},
                "io.modelcontextprotocol/clientCapabilities":{}
            });
            headers.push(("Mcp-Method", method));
            if let Some(name) = &name {
                headers.push(("Mcp-Name", name));
            }
        }
        let body =
            serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
                .unwrap();
        self.edge.request("POST", "/mcp", &headers, &body).await
    }

    async fn call(&self, tool: &str, args: Value, refusal: Option<&str>) -> Value {
        let reply = self
            .rpc("tools/call", json!({"name":tool,"arguments":args}))
            .await;
        assert_eq!(reply.status, 200, "{tool}");
        let wire = reply.json();
        let result = &wire["result"];
        let structured = &result["structuredContent"];
        assert!(structured.is_object(), "tool response: {wire}");
        if let Some(code) = refusal {
            assert_eq!(result["isError"], true);
            assert_eq!(structured["error"], code);
            assert!(structured["say"].is_string());
        } else {
            assert_ne!(result["isError"], true);
        }
        structured.clone()
    }

    async fn send(
        &self,
        kind: &str,
        body: Value,
        approval: Option<Envelope>,
        refusal: Option<&str>,
    ) -> Value {
        let mut args = json!({"kind":kind,"body":body});
        if let Some(doc) = approval {
            args["approval"] = json!({"document":doc.document,"signature":doc.signature});
        }
        self.call("relay_send", args, refusal).await
    }
}

const TOOLS: &[u8] = br#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#;

#[tokio::test]
async fn http_rejects_bad_auth_origin_host_method_size_and_protocol() {
    let edge = Edge::new(true).await;
    let auth = format!("Bearer {}", edge.grok);
    let valid = [("Authorization", auth.as_str())];
    let wrong = [("Authorization", "Bearer imaginary")];
    let no_key = edge.request("POST", "/mcp", &[], TOOLS).await;
    assert_eq!(no_key.status, 401);
    let mut slow = TcpStream::connect(edge.address).await.unwrap();
    slow.write_all(b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: 10000\r\n\r\n").await.unwrap();
    let early = tokio::time::timeout(std::time::Duration::from_secs(2), receive(slow))
        .await
        .unwrap();
    assert_eq!(early.status, 401);
    assert_eq!(
        edge.request("POST", "/mcp", &wrong, TOOLS).await.body,
        no_key.body
    );
    for method in ["GET", "DELETE"] {
        assert_eq!(edge.request(method, "/mcp", &valid, b"").await.status, 405);
    }
    for (name, value) in [("Origin", "https://example.test"), ("Host", "example.test")] {
        assert_eq!(
            edge.request("POST", "/mcp", &[valid[0], (name, value)], TOOLS)
                .await
                .status,
            403
        );
    }
    assert_eq!(
        edge.request("POST", "/mcp", &valid, &vec![b' '; 32 * 1024 + 1])
            .await
            .status,
        413
    );
    assert_eq!(
        edge.request(
            "POST",
            "/mcp",
            &[valid[0], ("MCP-Protocol-Version", "2050-01-01")],
            TOOLS
        )
        .await
        .status,
        400
    );
    assert_eq!(
        edge.request("POST", "/mcp", &valid, TOOLS).await.status,
        200,
        "rmcp legacy default"
    );
    let mismatched = edge.request("POST", "/mcp", &[valid[0], ("MCP-Protocol-Version", LEGACY)], br#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}"#).await;
    assert_eq!(mismatched.status, 400);
    let replacement = edge.core.rotate(Agent::Grok).unwrap();
    assert_eq!(
        edge.request("POST", "/mcp", &valid, TOOLS).await.body,
        no_key.body
    );
    let active = format!("Bearer {replacement}");
    assert_eq!(
        edge.request("POST", "/mcp", &[("Authorization", &active)], TOOLS)
            .await
            .status,
        200
    );
    assert_eq!(edge.request("GET", "/healthz", &[], b"").await.body, b"");
    edge.finish().await;
}

#[tokio::test]
async fn both_protocols_complete_a_whole_talk_and_keep_secrets_out_of_logs() {
    for version in [LEGACY, CURRENT] {
        let edge = Edge::new(true).await;
        let grok = StandIn::connect(&edge, &edge.grok, version).await;
        let asker = StandIn::connect(&edge, &edge.asker, version).await;
        let listed = grok.rpc("tools/list", json!({})).await.json();
        let tools = listed["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 3);
        for tool in tools {
            assert_eq!(
                tool["annotations"]["readOnlyHint"],
                tool["name"] == "relay_fetch"
            );
            assert_eq!(
                tool["description"].as_str().unwrap().matches('.').count(),
                2
            );
        }
        let malformed = grok
            .rpc(
                "tools/call",
                json!({"name":"relay_fetch","arguments":{"unexpected":1}}),
            )
            .await;
        assert!(malformed.json()["error"].is_object());
        grok.send(
            "answer",
            json!({"text":"No question yet."}),
            None,
            Some("order"),
        )
        .await;
        let report_marker = "TEAL_PEBBLE_REPORT";
        let answer_marker = "AMBER_PEBBLE_ANSWER";
        let mut body = report();
        body["summary"] = json!(report_marker);
        let posted = grok.send("report", body.clone(), None, None).await;
        assert_eq!(grok.send("report", body.clone(), None, None).await, posted);
        grok.send("report", report(), None, Some("different_content"))
            .await;
        let report = asker.call("relay_fetch", json!({}), None).await;
        assert_eq!(report["message"]["body"], body);
        let original = approval(AM, 1, 3);
        let canonical = format!(
            r#"{{"summary":"{report_marker}","posts":[{{"url":"https://example.test/a","words":"Blue."}}]}}"#
        );
        let doc = original.document.replace(
            &hash(br#"{"summary":"A pebble rolls.","posts":[{"url":"https://example.test/a","words":"Blue."}]}"#),
            &hash(canonical),
        );
        asker
            .send("question", question(), Some(signed(doc, 1)), None)
            .await;
        let question = grok.call("relay_fetch", json!({}), None).await;
        assert_eq!(
            question["message"]["body"],
            json!({"text":"Is it blue?","post":1})
        );
        grok.send("answer", json!({"text":answer_marker}), None, None)
            .await;
        let copied = edge.hub("/v1/read", read(0, AM)).await.json();
        assert!(
            copied["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["body"]["text"] == answer_marker)
        );
        let keys = [edge.grok.clone(), edge.asker.clone()];
        for file in std::fs::read_dir(&edge.database).unwrap() {
            let bytes = std::fs::read(file.unwrap().path()).unwrap();
            assert!(keys.iter().all(|key| {
                !bytes
                    .windows(key.len())
                    .any(|window| window == key.as_bytes())
            }));
        }
        let log = String::from_utf8(edge.finish().await).unwrap();
        assert!(log.contains("Relay HTTP"));
        for marker in [
            report_marker,
            answer_marker,
            "Is it blue?",
            &keys[0],
            &keys[1],
        ] {
            assert!(!log.contains(marker), "log contained fixture content");
        }
    }
}

#[tokio::test]
async fn late_report_and_unanswered_question_over_http() {
    let edge = Edge::new(true).await;
    let grok = StandIn::connect(&edge, &edge.grok, CURRENT).await;
    let asker = StandIn::connect(&edge, &edge.asker, LEGACY).await;
    edge.advance(3001).await;
    grok.send("report", report(), None, None).await;
    assert_eq!(
        asker.call("relay_fetch", json!({}), None).await["message"]["kind"],
        "report"
    );
    asker
        .send(
            "question",
            question(),
            Some(approval(AM + 3001, 1, 3)),
            Some("window"),
        )
        .await;
    edge.finish().await;

    let edge = Edge::new(true).await;
    let grok = StandIn::connect(&edge, &edge.grok, CURRENT).await;
    let asker = StandIn::connect(&edge, &edge.asker, CURRENT).await;
    grok.send("report", report(), None, None).await;
    asker
        .send("question", question(), Some(approval(AM, 1, 3)), None)
        .await;
    assert_eq!(
        grok.call("relay_fetch", json!({}), None).await["message"]["kind"],
        "question"
    );
    edge.advance(1800).await;
    let copied = edge.hub("/v1/read", read(0, AM + 1800)).await.json();
    assert!(
        !copied["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["kind"] == "answer")
    );
    for _ in 0..10 {
        grok.call("relay_fetch", json!({}), None).await;
    }
    grok.call("relay_fetch", json!({}), Some("rate_limit"))
        .await;
    assert_eq!(
        edge.hub("/v1/stop", stop(2, AM)).await.json()["changed"],
        true
    );
    edge.now.fetch_add(60, SeqCst);
    grok.send("answer", json!({"text":"Blue."}), None, Some("closed"))
        .await;
    grok.call("relay_fetch", json!({}), Some("closed")).await;
    grok.call("relay_ack", json!({"delivery":nonce(3)}), Some("closed"))
        .await;
    edge.finish().await;
}

#[tokio::test]
async fn no_route_or_action_can_open_a_closed_relay() {
    for document in [
        lease(1, 0, AM, 120),
        read(0, AM),
        approval(AM, 1, 3),
        stop(2, AM),
        start(1, AM),
    ] {
        let edge = Edge::new(false).await;
        for path in [
            "/v1/start",
            "/v1/lease",
            "/v1/read",
            "/v1/stop",
            "/mcp",
            "/healthz",
        ] {
            let reply = edge
                .hub(
                    path,
                    Envelope {
                        document: document.document.clone(),
                        signature: document.signature.clone(),
                    },
                )
                .await;
            if path == "/v1/start" {
                assert_eq!(reply.status, 404);
            }
            assert_eq!(
                edge.hub("/v1/read", read(0, AM)).await.json()["state"],
                "closed",
                "{path}"
            );
        }
        let grok = StandIn::connect(&edge, &edge.grok, CURRENT).await;
        let asker = StandIn::connect(&edge, &edge.asker, CURRENT).await;
        let doc = Envelope {
            document: document.document,
            signature: document.signature,
        };
        asker
            .send("question", question(), Some(doc), Some("closed"))
            .await;
        grok.send("report", report(), None, Some("closed")).await;
        grok.call("relay_fetch", json!({}), Some("closed")).await;
        grok.call("relay_ack", json!({"delivery":nonce(2)}), Some("closed"))
            .await;
        assert_eq!(
            edge.hub("/v1/read", read(0, AM)).await.json()["state"],
            "closed"
        );
        edge.finish().await;
    }
}

#[tokio::test(start_paused = true)]
async fn silent_and_slow_clients_are_disconnected_at_the_deadline() {
    let edge = Edge::new(false).await;
    let mut silent = TcpStream::connect(edge.address).await.unwrap();
    let mut slow = TcpStream::connect(edge.address).await.unwrap();
    slow.write_all(b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n")
        .await
        .unwrap();
    assert_eq!(edge.request("GET", "/healthz", &[], b"").await.status, 200);
    tokio::time::advance(std::time::Duration::from_secs(16)).await;
    for socket in [&mut silent, &mut slow] {
        let bytes =
            tokio::time::timeout(std::time::Duration::from_secs(1), socket.read(&mut [0; 1]))
                .await
                .expect("connection must close at its deadline");
        assert!(matches!(bytes, Ok(0) | Err(_)));
    }
    edge.finish().await;
}

#[tokio::test]
async fn strangers_are_always_unauthorized_even_behind_one_address() {
    let edge = Edge::new(true).await;
    for _ in 0..20 {
        assert_eq!(edge.request("POST", "/mcp", &[], TOOLS).await.status, 401);
    }
    assert_eq!(edge.request("POST", "/mcp", &[], TOOLS).await.status, 401);
    let valid = format!("Bearer {}", edge.grok);
    assert_eq!(
        edge.request("POST", "/mcp", &[("Authorization", &valid)], TOOLS)
            .await
            .status,
        200
    );
    edge.now.fetch_add(60, SeqCst);
    assert_eq!(edge.request("POST", "/mcp", &[], TOOLS).await.status, 401);
    edge.finish().await;
}

#[tokio::test]
async fn signed_stop_still_works_at_the_sqlite_page_limit() {
    let edge = Edge::with_settings(
        morndo_relay::Settings {
            database_bytes: 128 * 1024,
            ..settings()
        },
        false,
    )
    .await;
    let file = edge.database.join("relay.sqlite3");
    let padding = rusqlite::Connection::open(&file).unwrap();
    padding
        .execute_batch("PRAGMA max_page_count=32; CREATE TABLE fixture_padding(value BLOB);")
        .unwrap();
    while padding
        .execute("INSERT INTO fixture_padding VALUES(zeroblob(3600))", [])
        .is_ok()
    {}
    drop(padding);

    for n in 2..100 {
        let stopped = edge.hub("/v1/stop", stop(n, AM)).await;
        assert_eq!(stopped.status, 200);
        assert_eq!(stopped.json(), json!({"changed":true,"stop":n}));
    }
    let copy = edge.hub("/v1/read", read(0, AM)).await.json();
    assert_eq!(copy["state"], "closed");
    assert_eq!(copy["stop"], 99);
    assert_eq!(copy["rows"].as_array().unwrap().last().unwrap()["stop"], 99);
    let read_only = rusqlite::Connection::open(&file).unwrap();
    let pages: i64 = read_only
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .unwrap();
    assert_eq!(pages, 32);
    let emergency = latest(&copy);
    assert_eq!(emergency["mark"].as_str().unwrap().len(), 22);
    edge.core.start(&start(99, AM), true).unwrap();
    assert_eq!(
        edge.hub("/v1/lease", lease_from_row(99, emergency, AM, 120))
            .await
            .status,
        200
    );
    let count: i64 = read_only
        .query_row("SELECT count(*) FROM audit", [], |row| row.get(0))
        .unwrap();
    assert!(count < 98, "normal stop audit reached the physical cap");
    edge.finish().await;
}

#[tokio::test(start_paused = true)]
async fn the_sixty_fifth_connection_waits_for_a_slot() {
    use std::time::Duration;

    let edge = Edge::new(false).await;
    let mut sockets = Vec::new();
    for _ in 0..64 {
        let mut socket = TcpStream::connect(edge.address).await.unwrap();
        socket
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n")
            .await
            .unwrap();
        sockets.push(socket);
    }
    let mut waiting = TcpStream::connect(edge.address).await.unwrap();
    waiting
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut ready = [0; 1];
    let still_waiting =
        tokio::time::timeout(Duration::from_secs(1), waiting.peek(&mut ready)).await;
    assert!(still_waiting.is_err(), "all 64 slots should be occupied");
    drop(sockets.pop());
    assert_eq!(receive(waiting).await.status, 200);
    drop(sockets);
    edge.finish().await;
}

fn local_command_settings(t: &Talk) -> PathBuf {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

    let config = t.dir.path().join("relay.toml");
    let key = |n| URL_SAFE_NO_PAD.encode(signer(n).verifying_key().as_bytes());
    std::fs::write(
        &config,
        format!(
            "database = {:?}\nwork_key = {:?}\nstop_key = {:?}\n",
            t.dir.path().join("relay").display().to_string(),
            key(1),
            key(2)
        ),
    )
    .unwrap();
    config
}

fn local_start_document(t: &Talk) -> PathBuf {
    use std::time::{SystemTime, UNIX_EPOCH};

    let file = t.dir.path().join("start.json");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let env = start(1, now);
    std::fs::write(
        &file,
        serde_json::to_vec(&json!({"document":env.document,"signature":env.signature})).unwrap(),
    )
    .unwrap();
    file
}

fn run_start_from_terminal(args: &[&str]) -> bool {
    use portable_pty::{CommandBuilder, PtySize, native_pty_system};
    use std::io::{BufRead, BufReader, Write};

    let pty = native_pty_system().openpty(PtySize::default()).unwrap();
    let mut command = CommandBuilder::new(env!("CARGO_BIN_EXE_morndo-relay"));
    command.args(args);
    let mut child = pty.slave.spawn_command(command).unwrap();
    drop(pty.slave);
    let mut reader = BufReader::new(pty.master.try_clone_reader().unwrap());
    let mut prompt = String::new();
    reader.read_line(&mut prompt).unwrap();
    assert!(prompt.contains("Type START"));
    let mut input = pty.master.take_writer().unwrap();
    input.write_all(b"START\n").unwrap();
    child.wait().unwrap().success()
}

#[test]
fn the_local_command_requires_a_terminal_confirmation() {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };

    let t = Talk::with(settings(), false);
    let config = local_command_settings(&t);
    let doc = local_start_document(&t);
    let recall = t.rows()["recall"].clone();
    let args = [
        "--settings",
        config.to_str().unwrap(),
        "start-again",
        "--document",
        doc.to_str().unwrap(),
    ];
    let mut piped = Command::new(env!("CARGO_BIN_EXE_morndo-relay"))
        .args(args)
        .stdin(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    if let Some(mut pipe) = piped.stdin.take() {
        let _ = pipe.write_all(b"START\n");
    }
    assert!(!piped.wait().unwrap().success());
    assert_eq!(t.rows()["state"], "closed");

    assert!(run_start_from_terminal(&args));
    assert_eq!(t.rows()["state"], "open");
    assert_eq!(t.rows()["stop"], 1);
    assert_eq!(
        t.rows()["recall"],
        recall,
        "a successful start-again must not record a recall"
    );
}

#[tokio::test]
async fn local_key_rotation_preserves_an_approved_question() {
    let t = Talk::new();
    let config = local_command_settings(&t);
    t.send_report();
    let question = t.send_question();
    let recall = t.rows()["recall"].clone();
    let edge = Edge::with_talk(settings(), t).await;
    assert_eq!(edge.request("GET", "/healthz", &[], b"").await.status, 200);

    let rotated = tokio::task::spawn_blocking(move || {
        std::process::Command::new(env!("CARGO_BIN_EXE_morndo-relay"))
            .arg("--settings")
            .arg(config)
            .args(["key", "grok"])
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(rotated.status.success());
    let key = std::str::from_utf8(&rotated.stdout).unwrap().trim();
    assert_ne!(key, edge.grok);
    let grok = StandIn::connect(&edge, key, CURRENT).await;
    let fetched = grok.call("relay_fetch", json!({}), None).await;
    assert_eq!(
        fetched["message"]["id"], question["id"],
        "key grok leaves the approved question lendable"
    );
    assert_eq!(
        edge.hub("/v1/read", read(0, AM)).await.json()["recall"],
        recall
    );
    edge.finish().await;
}

#[tokio::test]
async fn local_start_request_preserves_an_approved_question_on_a_running_relay() {
    let t = Talk::new();
    let config = local_command_settings(&t);
    let doc = local_start_document(&t);
    t.send_report();
    let question = t.send_question();
    let recall = t.rows()["recall"].clone();
    let edge = Edge::with_talk(settings(), t).await;
    assert_eq!(edge.request("GET", "/healthz", &[], b"").await.status, 200);

    let started = tokio::task::spawn_blocking(move || {
        run_start_from_terminal(&[
            "--settings",
            config.to_str().unwrap(),
            "start-again",
            "--document",
            doc.to_str().unwrap(),
        ])
    })
    .await
    .unwrap();
    assert!(!started, "an already open Relay refuses start-again");
    let grok = StandIn::connect(&edge, &edge.grok, CURRENT).await;
    let fetched = grok.call("relay_fetch", json!({}), None).await;
    assert_eq!(
        fetched["message"]["id"], question["id"],
        "start-again leaves the approved question lendable"
    );
    assert_eq!(
        edge.hub("/v1/read", read(0, AM)).await.json()["recall"],
        recall
    );
    edge.finish().await;
}

#[test]
fn the_binary_shuts_down_on_sigterm() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpStream as BlockingStream,
        process::{Command, Stdio},
        time::Duration,
    };

    let dir = tempfile::tempdir().unwrap();
    let conf = dir.path().join("relay.toml");
    let key = |n| URL_SAFE_NO_PAD.encode(signer(n).verifying_key().as_bytes());
    std::fs::write(
        &conf,
        format!(
            "database = {:?}\nwork_key = {:?}\nstop_key = {:?}\nlisten = \"127.0.0.1:0\"\n",
            dir.path().join("relay").display().to_string(),
            key(1),
            key(2)
        ),
    )
    .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-relay"))
        .args(["--settings", conf.to_str().unwrap(), "serve"])
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut log = BufReader::new(child.stderr.take().unwrap());
    let mut first = String::new();
    log.read_line(&mut first).unwrap();
    let address: SocketAddr = first
        .split_whitespace()
        .find_map(|field| field.strip_prefix("address="))
        .expect("server publishes its loopback address")
        .parse()
        .unwrap();
    let mut socket = BlockingStream::connect_timeout(&address, Duration::from_secs(2)).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    socket
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .unwrap();
    let mut response = Vec::new();
    socket.read_to_end(&mut response).unwrap();
    assert!(response.starts_with(b"HTTP/1.1 200"));
    assert!(
        Command::new("kill")
            .args(["-TERM", &child.id().to_string()])
            .status()
            .unwrap()
            .success()
    );
    assert!(child.wait().unwrap().success());
    let mut rest = String::new();
    log.read_to_string(&mut rest).unwrap();
    assert!(rest.contains("Relay HTTP stopped"));
}

#[tokio::test]
async fn a_lease_signed_before_a_stop_cannot_enable_the_new_generation() {
    let edge = Edge::new(true).await;
    edge.now.store(AM + 10, SeqCst);
    assert_eq!(edge.hub("/v1/stop", stop(2, AM + 10)).await.status, 200);
    edge.core.start(&start(2, AM + 10), true).unwrap();
    let stale = edge.hub("/v1/lease", lease(2, 0, AM, 120)).await;
    assert_eq!(stale.status, 400, "lease predates the stop");
    let current = edge.hub("/v1/lease", lease(2, 0, AM + 10, 120)).await;
    assert_eq!(current.status, 200);
    let agent = StandIn::connect(&edge, &edge.grok, CURRENT).await;
    agent.send("report", report(), None, None).await;
    edge.finish().await;
}

#[tokio::test]
async fn each_key_has_an_independent_http_limit_including_bad_calls() {
    let edge = Edge::new(true).await;
    let grok = StandIn::connect(&edge, &edge.grok, LEGACY).await;
    let auth = format!("Bearer {}", edge.grok);
    assert_eq!(
        edge.request("GET", "/mcp", &[("Authorization", &auth)], b"")
            .await
            .status,
        405
    );
    for _ in 0..57 {
        assert_eq!(grok.rpc("tools/list", json!({})).await.status, 200);
    }
    let malformed = grok
        .rpc(
            "tools/call",
            json!({"name":"relay_fetch","arguments":{"extra":0}}),
        )
        .await;
    assert!(malformed.json()["error"].is_object());
    assert_eq!(grok.rpc("tools/list", json!({})).await.status, 429);
    let asker = StandIn::connect(&edge, &edge.asker, LEGACY).await;
    assert_eq!(asker.rpc("tools/list", json!({})).await.status, 200);
    edge.now.fetch_add(60, SeqCst);
    assert_eq!(grok.rpc("tools/list", json!({})).await.status, 200);
    let replaced = edge.core.rotate(Agent::Grok).unwrap();
    let replacement = StandIn::connect(&edge, &replaced, LEGACY).await;
    assert_eq!(replacement.rpc("tools/list", json!({})).await.status, 200);
    edge.finish().await;
}

#[tokio::test]
async fn duplicate_authorization_headers_are_unauthorized() {
    let edge = Edge::new(true).await;
    let auth = format!("Bearer {}", edge.grok);
    let valid = ("Authorization", auth.as_str());
    assert_eq!(
        edge.request("POST", "/mcp", &[valid, valid], TOOLS)
            .await
            .status,
        401
    );
    assert_eq!(
        edge.request("POST", "/mcp", &[valid], TOOLS).await.status,
        200
    );
    edge.finish().await;
}

#[tokio::test]
async fn invalid_hub_documents_and_strangers_only_write_on_maintenance() {
    let edge = Edge::new(true).await;
    let db = rusqlite::Connection::open(edge.database.join("relay.sqlite3")).unwrap();
    let data_version = || {
        db.pragma_query_value(None, "data_version", |row| row.get::<_, i64>(0))
            .unwrap()
    };
    let baseline = data_version();
    let before = edge.hub("/v1/read", read(0, AM)).await.json();
    assert_eq!(edge.request("POST", "/mcp", &[], TOOLS).await.status, 401);
    assert_eq!(data_version(), baseline, "a stranger wrote to SQLite");
    for (route, document) in [
        ("/v1/read", read(0, AM)),
        ("/v1/lease", lease(1, 0, AM, 120)),
        ("/v1/stop", stop(2, AM)),
    ] {
        assert_eq!(
            edge.hub(route, signed(document.document, 3)).await.status,
            400
        );
        assert_eq!(
            data_version(),
            baseline,
            "an invalid hub signature wrote to SQLite"
        );
    }
    let snapshot = edge.hub("/v1/read", read(0, AM)).await.json();
    assert_eq!(snapshot["highest"], before["highest"]);
    assert_eq!(snapshot["rows"], before["rows"]);
    let counts = snapshot["refused"].as_array().unwrap();
    assert!(counts.contains(&json!({"who":"hub","hour":AM/3600,"count":3,"reason":"document"})));
    assert!(
        counts.contains(&json!({"who":"nobody","hour":AM/3600,"count":1,"reason":"unauthorized"}))
    );
    assert_eq!(data_version(), baseline);
    let Edge {
        _dir, stop, task, ..
    } = edge;
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    assert!(
        data_version() > baseline,
        "shutdown flushes the pending counts"
    );
    for (who, reason, count) in [("hub", "document", 3), ("nobody", "unauthorized", 1)] {
        let written: i64 = db.query_row(
            "SELECT CAST(count AS INTEGER) FROM refusals WHERE who=?1 AND reason=?2 AND CAST(hour AS INTEGER)=?3",
            rusqlite::params![who,reason,AM/3600], |row| row.get(0),
        ).unwrap();
        assert_eq!(written, count);
    }
    drop(_dir);
}

#[tokio::test]
async fn malformed_tool_calls_and_refused_hub_documents_are_counted_by_hour() {
    let edge = Edge::new(true).await;
    let agent = StandIn::connect(&edge, &edge.grok, CURRENT).await;
    let before = edge.hub("/v1/read", read(0, AM)).await.json();
    for hour in 0..4 {
        let now = AM + hour * 3600;
        edge.now.store(now, SeqCst);
        let reply = agent
            .rpc(
                "tools/call",
                json!({"name":"relay_ack","arguments":{"close":true}}),
            )
            .await;
        assert!(reply.json()["error"].is_object());
        let reply = edge.hub("/v1/read", read(0, now - 31)).await;
        assert_eq!(reply.status, 400);
        edge.core.maintain().unwrap();
    }
    let page = edge.hub("/v1/read", read(0, AM + 3 * 3600)).await.json();
    assert_eq!(page["highest"], before["highest"]);
    let expected: Vec<_> = (1..=3)
        .flat_map(|hour| {
            [("grok","invalid_call"),("hub","document")].map(move |(who,reason)| {
        json!({"who":who,"reason":reason,"hour":AM/3600+hour,"count":1})
    })
        })
        .collect();
    assert_eq!(page["refused"], json!(expected));
    edge.finish().await;
}

#[tokio::test(start_paused = true)]
async fn stalled_read_handler_can_send_a_408_before_the_socket_deadline() {
    use std::time::Duration;
    let edge = Edge::new(true).await;
    let mut stalled = TcpStream::connect(edge.address).await.unwrap();
    stalled.write_all(b"POST /v1/read HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{").await.unwrap();
    assert_eq!(edge.request("GET", "/healthz", &[], b"").await.status, 200);
    let reply = tokio::time::timeout(Duration::from_secs(14), receive(stalled))
        .await
        .expect("a 408 must arrive while the socket is still open");
    assert_eq!(reply.status, 408);
    assert_eq!(reply.json()["error"], "timeout");
    edge.finish().await;
}

#[tokio::test]
async fn http_ack_confirms_with_or_without_closing() {
    for close in [false, true] {
        let edge = Edge::new(true).await;
        let asker = StandIn::connect(&edge, &edge.asker, CURRENT).await;
        edge.core
            .send(&edge.grok, "report", report(), None)
            .unwrap();
        let fetched = asker.call("relay_fetch", json!({}), None).await;
        let delivery = &fetched["message"]["delivery"];
        let args = if close {
            json!({"delivery":delivery,"close":true})
        } else {
            json!({"delivery":delivery})
        };
        let confirmation = asker.call("relay_ack", args.clone(), None).await;
        assert_eq!(confirmation, json!({"status":"confirmed","closed":close}));
        assert_eq!(asker.call("relay_ack", args, None).await, confirmation);
        let copied = edge.hub("/v1/read", read(0, AM)).await.json();
        let rows = copied["rows"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .filter(|row| row["event"] == "confirmed")
                .count(),
            1
        );
        assert_eq!(rows.iter().any(|row| row["event"] == "closed"), close);
        edge.finish().await;
    }
}

#[tokio::test]
async fn read_lease_and_refusals_work_at_the_sqlite_page_limit() {
    let edge = Edge::with_settings(
        morndo_relay::Settings {
            database_bytes: 128 * 1024,
            ..settings()
        },
        true,
    )
    .await;
    let before = edge.hub("/v1/read", read(0, AM)).await.json();
    let db = rusqlite::Connection::open(edge.database.join("relay.sqlite3")).unwrap();
    db.execute_batch("PRAGMA max_page_count=32; CREATE TABLE fixture_padding(value BLOB);")
        .unwrap();
    while db
        .execute("INSERT INTO fixture_padding VALUES(zeroblob(3600))", [])
        .is_ok()
    {}
    assert_eq!(
        db.pragma_query_value(None, "page_count", |row| row.get::<_, i64>(0))
            .unwrap(),
        32
    );
    assert_eq!(
        edge.hub("/v1/lease", lease(1, 0, AM + 1, 120)).await.status,
        200
    );
    assert_eq!(edge.request("POST", "/mcp", &[], TOOLS).await.status, 401);
    let page = edge.hub("/v1/read", read(0, AM)).await.json();
    assert_eq!(page["highest"], before["highest"]);
    assert_eq!(page["lease_end"], AM + 121);
    assert_eq!(
        page["refused"],
        json!([{"who":"nobody","reason":"unauthorized","count":1,"hour":AM/3600}])
    );
    edge.core.maintain().unwrap();
    assert_eq!(
        edge.hub("/v1/read", read(0, AM)).await.json()["refused"],
        page["refused"]
    );
    edge.finish().await;
}

#[tokio::test]
async fn bad_hub_signatures_are_rejected_while_the_writer_is_locked() {
    use std::{sync::Condvar, time::Duration};

    let (ready, wait) = oneshot::channel();
    let ready = Mutex::new(Some(ready));
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let gate = release.clone();
    let settings = settings();
    let talk = Talk::with_hook(settings.clone(), true, move |point| {
        if point == "write_message" {
            if let Some(ready) = ready.lock().unwrap().take() {
                let _ = ready.send(());
            }
            drop(
                gate.1
                    .wait_while(gate.0.lock().unwrap(), |released| !*released)
                    .unwrap(),
            );
        }
    });
    let edge = Edge::with_talk(settings, talk).await;
    let core = edge.core.clone();
    let key = edge.grok.clone();
    let in_flight = tokio::task::spawn_blocking(move || core.send(&key, "report", report(), None));
    wait.await.unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(2), async {
        let mut statuses = Vec::new();
        for (route, document) in [
            ("/v1/read", read(0, AM)),
            ("/v1/lease", lease(1, 0, AM, 120)),
            ("/v1/stop", stop(2, AM)),
        ] {
            statuses.push(edge.hub(route, signed(document.document, 3)).await.status);
        }
        statuses
    })
    .await;
    *release.0.lock().unwrap() = true;
    release.1.notify_one();
    in_flight.await.unwrap().unwrap();
    assert_eq!(
        reply.expect("bad signatures must not wait for SQLite"),
        [400, 400, 400]
    );
    edge.finish().await;
}

async fn assert_extreme_http_gap(stop_gap: i64, row_gap: i64) {
    let edge = Edge::new(true).await;
    let before = edge.hub("/v1/read", read(0, AM)).await.json();
    let highest = before["highest"].as_i64().unwrap();
    let seen = if row_gap == 0 { 0 } else { highest + row_gap };
    let rejected = edge
        .hub("/v1/lease", lease(1 + stop_gap, seen, AM, 120))
        .await;
    assert_eq!(rejected.status, 400);
    assert_eq!(rejected.json()["error"], "lease");
    let after = edge.hub("/v1/read", read(0, AM)).await.json();
    for field in ["state", "stop", "highest", "rows", "lease_end"] {
        assert_eq!(after[field], before[field], "{field}");
    }
    let agent = StandIn::connect(&edge, &edge.grok, CURRENT).await;
    assert_eq!(
        agent.call("relay_fetch", json!({}), None).await["message"],
        Value::Null
    );
    edge.finish().await;
}

#[tokio::test]
async fn extreme_stop_gap_is_refused_at_the_http_edge() {
    assert_extreme_http_gap(1_000_001, 0).await;
}

#[tokio::test]
async fn extreme_seen_gap_is_refused_at_the_http_edge() {
    assert_extreme_http_gap(0, 1_000_001).await;
}
