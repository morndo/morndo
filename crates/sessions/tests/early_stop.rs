//! Interrupts at the daemon RPC, with the scripted CLI controlling when a turn starts.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};
use session_api::{Event, Item};
use sessions::client::{Client, Events};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const WAIT: Duration = Duration::from_secs(15);
const SENDER: &str = "sender-test";
const STOPPER: &str = "stopper-test";
const HELD: &str = "SCENARIO hold-start";
const NEXT: &str = "Please list the sample files.";

struct Daemon {
    child: Child,
    dir: PathBuf,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        // Removing the keeper's socket also makes its watchdog stop the CLI if the test panicked.
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct Session {
    daemon: Daemon,
    socket: PathBuf,
    id: String,
    client: Client,
    events: Events,
    seen: Vec<Event>,
}

async fn wait_for_file(path: &Path) {
    timeout(WAIT, async {
        while !path.exists() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("fixture did not create {path:?}"));
}

// The socket file appears when the daemon binds, a moment before it listens, so a connect in between is refused.
// The daemon's ready line comes once its accept loop runs; wait for that line instead of for the file.
async fn wait_for_ready(child: &mut Child) {
    let stdout = child.stdout.take().expect("the daemon's stdout");
    let mut lines = BufReader::new(stdout).lines();
    timeout(WAIT, async {
        while let Some(line) = lines.next_line().await.expect("read the daemon's stdout") {
            if serde_json::from_str::<Value>(&line).is_ok_and(|value| value["ready"] == true) {
                return;
            }
        }
        panic!("the daemon closed its stdout before it was ready");
    })
    .await
    .unwrap_or_else(|_| panic!("the daemon did not say it was ready"));
}

async fn connect(socket: &Path, name: &str) -> (Client, Events) {
    let (client, events, _) = timeout(WAIT, Client::connect(socket, name))
        .await
        .expect("daemon handshake timed out")
        .expect("daemon handshake failed");
    (client, events)
}

async fn rpc(client: &Client, method: &str, params: Value) -> Value {
    timeout(WAIT, client.request(method, &params))
        .await
        .unwrap_or_else(|_| panic!("{method} timed out"))
        .unwrap_or_else(|error| panic!("{method} failed: {error}"))
}

impl Session {
    async fn start() -> Self {
        // A short path keeps the daemon and keeper sockets within the Unix path limit on macOS.
        let dir = Path::new("/tmp").join(format!("es-{}", uuid::Uuid::new_v4().simple()));
        let work = dir.join("work");
        fs::create_dir_all(&work).unwrap();
        let fake =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fixtures/fake-claude.mjs");
        let child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
            .arg("--data-dir")
            .arg(dir.join("d"))
            .arg("--run-dir")
            .arg(dir.join("r"))
            .arg("--keeper-bin")
            .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
            .arg("--claude-bin")
            .arg(fake)
            .args(["--login-shell", "/bin/sh"])
            .env_clear()
            .env("PATH", std::env::var_os("PATH").expect("PATH for Node"))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("start the test daemon");
        let mut daemon = Daemon { child, dir };
        wait_for_ready(&mut daemon.child).await;
        let socket = daemon.dir.join("r/sessiond.sock");
        let (client, events) = connect(&socket, SENDER).await;
        let created = rpc(
            &client,
            "session.create",
            json!({"engine": "claude", "cwd": work, "env": {"FAKE_CLAUDE_LOG": daemon.dir.join("fake")}}),
        )
        .await;
        let id = created["session"]["sessionId"].as_str().unwrap().to_owned();
        rpc(
            &client,
            "session.subscribe",
            json!({"sessionId": id, "fromSeq": 1}),
        )
        .await;
        let mut session = Self {
            daemon,
            socket,
            id,
            client,
            events,
            seen: Vec::new(),
        };
        session
            .wait_for(0, "the scripted CLI handshake", |event| {
                matches!(event, Event::ClaudeReady { .. })
            })
            .await;
        session
    }

    async fn wait_for(
        &mut self,
        from: usize,
        description: &str,
        matches: impl Fn(&Event) -> bool,
    ) -> usize {
        if let Some(index) = self.seen[from..].iter().position(&matches) {
            return from + index;
        }
        timeout(WAIT, async {
            loop {
                let envelope = self
                    .events
                    .recv()
                    .await
                    .expect("daemon event stream closed");
                assert_eq!(envelope.session_id, self.id);
                let found = matches(&envelope.event);
                self.seen.push(envelope.event);
                if found {
                    return self.seen.len() - 1;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {description}"))
    }

    async fn send(&self, message: &str) {
        rpc(
            &self.client,
            "session.send",
            json!({"sessionId": self.id, "text": message}),
        )
        .await;
    }

    async fn interrupt(&self, name: &str) -> Value {
        let (client, _) = connect(&self.socket, name).await;
        rpc(&client, "session.interrupt", json!({"sessionId": self.id})).await
    }

    fn fixture_file(&self, suffix: &str) -> PathBuf {
        self.daemon
            .dir
            .join("fake")
            .join(format!("{}.{suffix}", self.id))
    }

    async fn send_held(&self) {
        self.send(HELD).await;
        wait_for_file(&self.fixture_file("held-start")).await;
    }

    async fn sync_cli(&mut self) {
        // A settings event comes from the CLI's reply. The RPC's own reply only confirms the write.
        let from = self.seen.len();
        rpc(
            &self.client,
            "session.setModel",
            json!({"sessionId": self.id, "model": "haiku"}),
        )
        .await;
        self.wait_for(from, "the scripted CLI to answer setModel", |event| {
            matches!(event, Event::ClaudeSettings { model: Some(model), .. } if model == "haiku")
        }).await;
    }

    async fn release_held(&mut self) -> usize {
        // Drain any writes already sent for the interrupts before allowing the CLI to start.
        self.sync_cli().await;
        fs::write(self.fixture_file("release-start"), "").unwrap();
        let start = self
            .wait_for(0, "the held turn to start or be withdrawn", |event| {
                matches!(event, Event::ClaudeStatus { status } if status == "requesting")
                    || turn_completed(event)
            })
            .await;
        if !turn_completed(&self.seen[start]) {
            // Once the daemon sees the start, allow any resulting interrupt to reach the CLI first.
            self.sync_cli().await;
        }
        fs::write(self.fixture_file("release-output"), "").unwrap();
        self.wait_for(0, "the held turn to finish", turn_completed)
            .await
    }

    async fn history(&self) -> Vec<Item> {
        let history = rpc(
            &self.client,
            "session.history",
            json!({"sessionId": self.id}),
        )
        .await;
        serde_json::from_value(history["items"].clone()).expect("session history items")
    }

    async fn stop(&mut self) {
        rpc(
            &self.client,
            "session.stop",
            json!({"sessionId": self.id, "force": true}),
        )
        .await;
        self.wait_for(0, "the scripted CLI to exit", |event| {
            matches!(event, Event::Exited { .. })
        })
        .await;
    }
}

fn turn_completed(event: &Event) -> bool {
    matches!(event, Event::TurnCompleted { .. })
}

fn assert_interrupted(completion: &Event, case: &str) {
    assert!(
        matches!(completion, Event::TurnCompleted { is_error: true, .. }),
        "{case}: expected an interrupted completion, but the turn ran in full: {completion:?}"
    );
}

fn interrupters(events: &[Event]) -> Vec<Option<&str>> {
    events
        .iter()
        .filter_map(|event| match event {
            Event::Interrupted { by } => Some(by.as_deref()),
            _ => None,
        })
        .collect()
}

fn assert_echo(completion: &Event, message: &str) {
    assert!(
        matches!(completion, Event::TurnCompleted { is_error: false, result: Some(text), .. }
            if text == &format!("echo: {message}")),
        "expected a successful echo of {message:?}, got {completion:?}"
    );
}

#[tokio::test]
async fn es1_es2_stop_before_start_preserves_the_send_and_ends_without_assistant_output() {
    let mut session = Session::start().await;
    session.send_held().await;
    session.interrupt(STOPPER).await;
    let done = session.release_held().await;
    let history = session.history().await;
    session.stop().await;

    assert!(
        history.iter().any(|item| matches!(item,
            Item::User { text, by: Some(by), .. } if text == HELD && by == SENDER
        )),
        "the stopped send must stay in the transcript with its sender"
    );
    assert_interrupted(&session.seen[done], "stop before start");
    assert_eq!(interrupters(&session.seen), vec![Some(STOPPER)]);
    assert!(
        !session.seen.iter().any(|event| matches!(
            event,
            Event::ItemStarted { .. }
                | Event::ItemDelta { .. }
                | Event::ItemCompleted {
                    item: Item::Assistant { .. },
                    ..
                }
        )),
        "the stopped turn emitted assistant output"
    );
}

#[tokio::test]
async fn stop_after_start_still_interrupts_a_streaming_turn() {
    let mut session = Session::start().await;
    session.send("SCENARIO count 120").await;
    session
        .wait_for(0, "assistant output from the running turn", |event| {
            matches!(event, Event::ItemDelta { .. })
        })
        .await;
    session.interrupt(STOPPER).await;
    let done = session
        .wait_for(0, "the running turn to finish", turn_completed)
        .await;
    session.stop().await;

    assert_interrupted(&session.seen[done], "stop after start");
    assert_eq!(interrupters(&session.seen), vec![Some(STOPPER)]);
}

#[tokio::test]
async fn es3_stop_when_idle_is_a_no_op() {
    let mut session = Session::start().await;
    let answer = session.interrupt(STOPPER).await;
    session.sync_cli().await;
    let after_idle_stop = session.seen.len();
    session.send(NEXT).await;
    let done = session
        .wait_for(
            after_idle_stop,
            "the first turn after the idle stop",
            turn_completed,
        )
        .await;
    session.stop().await;

    assert_eq!(
        answer,
        json!({"stopped": "nothing"}),
        "the idle interrupt answers that it stopped nothing"
    );
    assert!(
        !session.seen[..after_idle_stop].iter().any(turn_completed),
        "an idle interrupt must not end a turn"
    );
    assert_echo(&session.seen[done], NEXT);
}

#[tokio::test]
async fn es4_two_stops_before_start_interrupt_the_same_turn_once() {
    let mut session = Session::start().await;
    session.send_held().await;
    session.interrupt(STOPPER).await;
    session.interrupt("second-stopper-test").await;
    let done = session.release_held().await;
    session.stop().await;

    assert_interrupted(&session.seen[done], "two stops before start");
    assert_eq!(interrupters(&session.seen), vec![Some(STOPPER)]);
    assert_eq!(
        session
            .seen
            .iter()
            .filter(|event| turn_completed(event))
            .count(),
        1
    );
}

#[tokio::test]
async fn es4_message_after_an_early_stop_starts_a_fresh_turn() {
    let mut session = Session::start().await;
    session.send_held().await;
    session.interrupt(STOPPER).await;
    let stopped = session.release_held().await;
    session.send(NEXT).await;
    let fresh = session
        .wait_for(stopped + 1, "the fresh turn to finish", turn_completed)
        .await;
    session.stop().await;

    assert_echo(&session.seen[fresh], NEXT);
    assert_interrupted(&session.seen[stopped], "the turn before the fresh message");
    assert!(
        interrupters(&session.seen[stopped + 1..]).is_empty(),
        "the early stop affected the fresh turn"
    );
}
