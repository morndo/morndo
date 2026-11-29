//! Stops at the daemon RPC after the round 03 rulings (ES1 as amended, ES5..ES10), with the scripted CLI choosing how
//! each turn starts: one start signal at a time, a held stop across a daemon restart and across the handshake, a turn
//! Claude Code resumes by itself, a second stop after one the CLI ignored, the one repeat when output still streams, a
//! busy lane, what `session.interrupt` answers, and a stop that comes while a reconnected keeper's backlog is unread.
//! Every name, path and text here is made up.

use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use session_api::{Engine, Event, Item, Timestamp};
use sessions::client::{CallError, Client, Events};
use sessions::engine::claude::{ClaudeEngine, Tag};
use sessions::keeper::log::{Channel, Record};
use sessions::keeper::proto::{FromKeeper, KEEPER_PROTOCOL, ToKeeper};
use sessions::store::eventlog::{Batch, EventLog, LogCursor};
use sessions::store::meta::{self, Meta, SessionDir};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const WAIT: Duration = Duration::from_secs(15);
const SENDER: &str = "sender-review";
const FIRST: &str = "first-stopper";
const SECOND: &str = "second-stopper";
const THIRD: &str = "third-stopper";
const LATER: &str = "Please list the sample files.";

fn private_dir(path: &Path) {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .unwrap();
}

struct Daemon {
    dir: PathBuf,
    child: Option<Child>,
}

impl Daemon {
    fn new() -> Self {
        // A short path keeps the daemon and keeper sockets within the Unix path limit on macOS.
        let dir = Path::new("/tmp").join(format!("esr-{}", uuid::Uuid::new_v4().simple()));
        private_dir(&dir.join("d"));
        private_dir(&dir.join("r"));
        fs::create_dir_all(dir.join("work")).unwrap();
        Self { dir, child: None }
    }

    fn socket(&self) -> PathBuf {
        self.dir.join("r/sessiond.sock")
    }

    async fn start(&mut self) {
        let fake =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fixtures/fake-claude.mjs");
        let child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
            .arg("--data-dir")
            .arg(self.dir.join("d"))
            .arg("--run-dir")
            .arg(self.dir.join("r"))
            .arg("--keeper-bin")
            .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
            .arg("--claude-bin")
            .arg(fake)
            .args(["--login-shell", "/bin/sh"])
            .env_clear()
            .env("PATH", std::env::var_os("PATH").expect("PATH for Node"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("start the test daemon");
        self.child = Some(child);
        wait_for_file(&self.socket()).await;
    }

    /// Kills the daemon at once. Its keepers, and the processes they hold, live on.
    async fn kill(&mut self) {
        if let Some(mut child) = self.child.take() {
            child.kill().await.expect("kill the test daemon");
        }
        // The next daemon binds the socket again; until then a client must not find the dead one's file.
        let _ = fs::remove_file(self.socket());
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.start_kill();
        }
        // Removing the keeper's socket also makes its watchdog stop the CLI if the test panicked.
        let _ = fs::remove_dir_all(&self.dir);
    }
}

async fn wait_for_file(path: &Path) {
    timeout(WAIT, async {
        while !path.exists() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("nothing created {path:?}"));
}

async fn connect(socket: &Path, name: &str) -> (Client, Events) {
    timeout(WAIT, async {
        loop {
            match Client::connect(socket, name).await {
                Ok((client, events, _)) => return (client, events),
                Err(CallError::Io(error))
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::NotFound
                    ) =>
                {
                    sleep(Duration::from_millis(10)).await
                }
                Err(error) => panic!("daemon handshake failed: {error}"),
            }
        }
    })
    .await
    .expect("the daemon took no connection")
}

async fn rpc(client: &Client, method: &str, params: Value) -> Value {
    timeout(WAIT, client.request(method, &params))
        .await
        .unwrap_or_else(|_| panic!("{method} timed out"))
        .unwrap_or_else(|error| panic!("{method} failed: {error}"))
}

struct Session {
    daemon: Daemon,
    id: String,
    client: Client,
    events: Events,
    seen: Vec<Event>,
}

impl Session {
    /// A daemon with one claude session on the scripted CLI, subscribed from its first event.
    async fn start(model: Option<&str>) -> Self {
        let mut daemon = Daemon::new();
        daemon.start().await;
        let (client, events) = connect(&daemon.socket(), SENDER).await;
        let mut params = json!({
            "engine": "claude", "cwd": daemon.dir.join("work"),
            "env": {"FAKE_CLAUDE_LOG": daemon.dir.join("fake")}
        });
        if let Some(model) = model {
            params["claude"] = json!({ "model": model });
        }
        let created = rpc(&client, "session.create", params).await;
        let id = created["session"]["sessionId"].as_str().unwrap().to_owned();
        let session = Self {
            daemon,
            id,
            client,
            events,
            seen: Vec::new(),
        };
        session.subscribe().await;
        session
    }

    async fn subscribe(&self) {
        rpc(
            &self.client,
            "session.subscribe",
            json!({"sessionId": self.id, "fromSeq": 1}),
        )
        .await;
    }

    async fn ready(&mut self) {
        self.wait_for(0, "the scripted CLI's handshake", |event| {
            matches!(event, Event::ClaudeReady { .. })
        })
        .await;
    }

    /// Kills the daemon, starts another on the same folders and subscribes again from the first event.
    async fn restart_daemon(&mut self) {
        self.daemon.kill().await;
        self.daemon.start().await;
        (self.client, self.events) = connect(&self.daemon.socket(), SENDER).await;
        self.seen.clear();
        self.subscribe().await;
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

    async fn send(&self, text: &str) {
        rpc(
            &self.client,
            "session.send",
            json!({"sessionId": self.id, "text": text}),
        )
        .await;
    }

    /// A stop from its own connection, so the stop names `name`.
    async fn interrupt(&self, name: &str) -> Value {
        let (client, _) = connect(&self.daemon.socket(), name).await;
        rpc(&client, "session.interrupt", json!({"sessionId": self.id})).await
    }

    async fn state(&self) -> Value {
        rpc(
            &self.client,
            "session.get",
            json!({"sessionId": self.id}),
        )
        .await["session"]["state"]
            .clone()
    }

    async fn restart(&self) -> Value {
        rpc(
            &self.client,
            "session.restart",
            json!({"sessionId": self.id}),
        )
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

    fn file(&self, suffix: &str) -> PathBuf {
        self.daemon
            .dir
            .join("fake")
            .join(format!("{}.{suffix}", self.id))
    }

    /// Opens one of the scripted CLI's gates.
    fn go(&self, gate: &str) {
        fs::write(self.file(gate), "").unwrap();
    }

    async fn wait_file(&self, suffix: &str) {
        wait_for_file(&self.file(suffix)).await;
    }

    async fn sync_cli(&mut self) {
        // A settings event comes from the CLI's reply, so whatever the daemon wrote before has reached the CLI.
        let from = self.seen.len();
        rpc(
            &self.client,
            "session.setModel",
            json!({"sessionId": self.id, "model": "haiku"}),
        )
        .await;
        self.wait_for(from, "the scripted CLI to answer setModel", |event| {
            matches!(event, Event::ClaudeSettings { model: Some(model), .. } if model == "haiku")
        })
        .await;
    }

    fn lines(&self, suffix: &str) -> Vec<Value> {
        fs::read_to_string(self.file(suffix))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    /// How many interrupts reached the CLI, every run of the session counted.
    fn interrupts_written(&self) -> usize {
        self.lines("stdin.jsonl")
            .iter()
            .filter(|frame| {
                frame["type"] == "control_request" && frame["request"]["subtype"] == "interrupt"
            })
            .count()
    }

    /// Cuts a turn off the way a lost process does: killed while it streams, so a restart resumes it.
    /// The index of the exit.
    async fn cut_off_a_turn(&mut self) -> usize {
        let from = self.seen.len();
        self.send("SCENARIO count 200").await;
        self.wait_for(from, "output from the turn to be cut off", |event| {
            matches!(event, Event::ItemDelta { .. })
        })
        .await;
        self.stop().await
    }

    /// Kills the process and waits for its exit; the index of the exit.
    async fn stop(&mut self) -> usize {
        let from = self.seen.len();
        rpc(
            &self.client,
            "session.stop",
            json!({"sessionId": self.id, "force": true}),
        )
        .await;
        self.wait_for(from, "the scripted CLI to exit", |event| {
            matches!(event, Event::Exited { .. })
        })
        .await
    }
}

fn turn_completed(event: &Event) -> bool {
    matches!(event, Event::TurnCompleted { .. })
}

/// The rate-limit frame the scripted CLI sends right after a start signal: once it is seen, so is the signal.
fn fence(event: &Event) -> bool {
    matches!(event, Event::ClaudeRateLimit { .. })
}

fn interrupted(event: &Event) -> bool {
    matches!(event, Event::Interrupted { .. })
}

fn assert_interrupted(completion: &Event, case: &str) {
    assert!(
        matches!(completion, Event::TurnCompleted { is_error: true, terminal_reason: Some(reason), .. }
            if reason == "aborted_streaming"),
        "{case}: the turn should end interrupted, but it ran on: {completion:?}"
    );
}

fn assert_echo(completion: &Event, message: &str) {
    assert!(
        matches!(completion, Event::TurnCompleted { is_error: false, result: Some(text), .. }
            if text == &format!("echo: {message}")),
        "the queued message should run in full, got {completion:?}"
    );
}

fn assistant_output(events: &[Event]) -> bool {
    events.iter().any(|event| {
        matches!(
            event,
            Event::ItemStarted { .. }
                | Event::ItemDelta { .. }
                | Event::ItemCompleted {
                    item: Item::Assistant { .. },
                    ..
                }
        )
    })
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

fn assert_stopped(answer: &Value, stopped: &str, case: &str) {
    assert_eq!(
        answer,
        &json!({ "stopped": stopped }),
        "{case}: session.interrupt should answer that it stopped {stopped:?}"
    );
}

// ---- ES5: each of Claude Code's start signals, alone, starts the turn a held stop waits for

async fn a_held_stop_fires_on(signal: &str) {
    let mut session = Session::start(None).await;
    session.ready().await;
    session
        .send(&format!("SCENARIO start-with {signal}"))
        .await;
    session.wait_file("waiting-start").await;
    let answer = session.interrupt(FIRST).await;
    session.sync_cli().await;
    let before_start = session.interrupts_written();
    session.go("go-start");
    session
        .wait_for(0, "the fence after the start signal", fence)
        .await;
    // The daemon writes the held stop when it reads the signal; a setModel sent now reaches the CLI after it.
    session.sync_cli().await;
    session.go("go-output");
    let done = session
        .wait_for(0, "the held turn to end", turn_completed)
        .await;
    session.stop().await;

    assert_eq!(
        before_start, 0,
        "{signal}: the stop must wait for the turn's start, not go to a CLI that has none"
    );
    assert_interrupted(&session.seen[done], signal);
    assert!(
        !assistant_output(&session.seen),
        "{signal}: the turn streamed before the held stop reached it"
    );
    assert_eq!(
        session.interrupts_written(),
        1,
        "{signal}: the held stop is written once"
    );
    assert_eq!(interrupters(&session.seen), vec![Some(FIRST)]);
    assert_stopped(&answer, "at-start", signal);
}

#[tokio::test]
async fn a_held_stop_fires_on_system_init_alone() {
    a_held_stop_fires_on("init").await;
}

#[tokio::test]
async fn a_held_stop_fires_on_the_requesting_status_alone() {
    a_held_stop_fires_on("requesting").await;
}

#[tokio::test]
async fn a_held_stop_fires_on_the_commands_own_lifecycle_start_alone() {
    a_held_stop_fires_on("lifecycle").await;
}

#[tokio::test]
async fn a_held_stop_fires_on_an_api_retry_alone() {
    a_held_stop_fires_on("retry").await;
}

// ---- ES5: a turn Claude Code starts by itself is running on its own word

#[tokio::test]
async fn a_turn_resumed_from_the_handshake_is_running_and_a_stop_at_once_ends_it() {
    let mut session = Session::start(None).await;
    session.ready().await;
    let cut = session.cut_off_a_turn().await;
    fs::write(session.file("resume"), "handshake").unwrap();
    let restarted = session.restart().await;
    let answer = session.interrupt(FIRST).await;
    session.sync_cli().await;
    session.go("go-resumed");
    let done = session
        .wait_for(cut + 1, "the resumed turn to end", turn_completed)
        .await;
    session.stop().await;
    let runs = session.lines("runs.jsonl");

    assert_eq!(
        runs[1]["resumeInterruptedTurn"], "1",
        "the restart asked Claude Code to resume its cut-off turn"
    );
    assert_eq!(
        restarted["session"]["state"], "running",
        "the handshake said a turn runs, so the restarted session says running"
    );
    assert_interrupted(&session.seen[done], "a turn resumed from the handshake");
    assert!(
        !assistant_output(&session.seen[cut + 1..]),
        "the resumed turn streamed before the stop ended it"
    );
    assert_eq!(interrupters(&session.seen[cut + 1..]), vec![Some(FIRST)]);
    assert_stopped(&answer, "now", "a turn resumed from the handshake");
}

async fn a_turn_the_cli_starts_itself_runs_from(signal: &str) {
    let mut session = Session::start(None).await;
    session.ready().await;
    let cut = session.cut_off_a_turn().await;
    fs::write(session.file("resume"), signal).unwrap();
    let restarted = session.restart().await;
    session
        .wait_for(
            cut + 1,
            "the fence after the CLI's own start signal",
            fence,
        )
        .await;
    let state = session.state().await;
    let answer = session.interrupt(FIRST).await;
    session.sync_cli().await;
    session.go("go-resumed");
    let done = session
        .wait_for(cut + 1, "the CLI's own turn to end", turn_completed)
        .await;
    session.stop().await;

    assert_eq!(
        restarted["session"]["state"], "idle",
        "{signal}: the handshake said idle"
    );
    assert_eq!(
        state, "running",
        "{signal}: a request in flight means a turn runs, whoever started it"
    );
    assert_interrupted(&session.seen[done], signal);
    assert!(
        !assistant_output(&session.seen[cut + 1..]),
        "{signal}: the CLI's own turn streamed before the stop ended it"
    );
    assert_eq!(interrupters(&session.seen[cut + 1..]), vec![Some(FIRST)]);
    assert_stopped(&answer, "now", signal);
}

#[tokio::test]
async fn a_turn_the_cli_starts_itself_is_running_from_its_requesting_status() {
    a_turn_the_cli_starts_itself_runs_from("requesting").await;
}

#[tokio::test]
async fn a_turn_the_cli_starts_itself_is_running_from_an_api_retry() {
    a_turn_the_cli_starts_itself_runs_from("retry").await;
}

// ---- a held stop on disk and in the handshake

#[tokio::test]
async fn a_held_stop_survives_a_daemon_restart_and_fires() {
    let mut session = Session::start(None).await;
    session.ready().await;
    session.send("SCENARIO start-with requesting").await;
    session.wait_file("waiting-start").await;
    let answer = session.interrupt(FIRST).await;
    // Killed at once: nothing but the stop was recorded after the send.
    session.restart_daemon().await;
    session.go("go-start");
    session
        .wait_for(0, "the fence after the start signal", fence)
        .await;
    session.sync_cli().await;
    session.go("go-output");
    let done = session
        .wait_for(0, "the held turn to end", turn_completed)
        .await;
    session.stop().await;

    assert_eq!(
        session.lines("runs.jsonl").len(),
        1,
        "the same CLI lived through the daemon restart"
    );
    assert_interrupted(&session.seen[done], "a held stop across a daemon restart");
    assert!(
        !assistant_output(&session.seen),
        "the turn streamed: the restarted daemon lost the held stop"
    );
    assert_eq!(session.interrupts_written(), 1);
    assert_eq!(interrupters(&session.seen), vec![Some(FIRST)]);
    assert_stopped(&answer, "at-start", "a held stop across a daemon restart");
}

#[tokio::test]
async fn a_stop_while_the_message_waits_for_the_handshake_fires_when_its_turn_starts() {
    let mut session = Session::start(Some("hold-handshake")).await;
    session.wait_file("waiting-handshake").await;
    let text = "SCENARIO start-with requesting";
    session.send(text).await;
    let answer = session.interrupt(FIRST).await;
    let sent_before = session
        .lines("stdin.jsonl")
        .iter()
        .filter(|frame| frame["type"] == "user")
        .count();
    session.go("go-handshake");
    session.wait_file("waiting-start").await;
    session.go("go-start");
    session
        .wait_for(0, "the fence after the start signal", fence)
        .await;
    session.sync_cli().await;
    session.go("go-output");
    let done = session
        .wait_for(0, "the held turn to end", turn_completed)
        .await;
    let history = session.history().await;
    session.stop().await;

    assert_eq!(
        sent_before, 0,
        "the message was still held for the handshake when the stop came"
    );
    assert_interrupted(&session.seen[done], "a stop during the handshake");
    assert!(
        !assistant_output(&session.seen),
        "the turn streamed: the stop that came during the handshake was lost"
    );
    assert!(
        history.iter().any(|item| matches!(item,
            Item::User { text: sent, by: Some(by), .. } if sent == text && by == SENDER)),
        "the stopped message stays in the transcript"
    );
    assert_eq!(interrupters(&session.seen), vec![Some(FIRST)]);
    assert_stopped(&answer, "at-start", "a stop during the handshake");
}

// ---- ES7 and ES10: after a held stop the CLI took too early

#[tokio::test]
async fn a_second_stop_is_sent_after_the_cli_ignored_the_held_one() {
    let mut session = Session::start(None).await;
    session.ready().await;
    session.send("SCENARIO deaf-start requesting").await;
    session.wait_file("waiting-start").await;
    let first = session.interrupt(FIRST).await;
    session.go("go-start");
    session.wait_file("ignored").await;
    // The daemon has read its own write of the held stop back.
    session
        .wait_for(0, "the held stop to fire", interrupted)
        .await;
    let second = session.interrupt(SECOND).await;
    session.sync_cli().await;
    session.go("go-output");
    let done = session
        .wait_for(0, "the turn to end", turn_completed)
        .await;
    session.stop().await;

    assert_interrupted(&session.seen[done], "a second stop after an ignored one");
    assert!(
        !assistant_output(&session.seen),
        "the turn streamed: the second stop was not sent"
    );
    assert_eq!(
        session.interrupts_written(),
        2,
        "the held stop and the second one"
    );
    assert_eq!(
        interrupters(&session.seen),
        vec![Some(FIRST), Some(SECOND)]
    );
    assert_stopped(&first, "at-start", "the held stop");
    assert_stopped(&second, "now", "the second stop");
}

#[tokio::test]
async fn a_held_stop_is_sent_once_more_when_output_streams_after_it() {
    let mut session = Session::start(None).await;
    session.ready().await;
    session.send("SCENARIO deaf-start requesting").await;
    session.wait_file("waiting-start").await;
    let answer = session.interrupt(FIRST).await;
    session.go("go-start");
    session.wait_file("ignored").await;
    session
        .wait_for(0, "the held stop to fire", interrupted)
        .await;
    session.go("go-output");
    let done = session
        .wait_for(0, "the turn to end", turn_completed)
        .await;
    session.stop().await;
    let ticks = session
        .seen
        .iter()
        .filter(|event| matches!(event, Event::ItemDelta { .. }))
        .count();

    assert_interrupted(&session.seen[done], "a held stop the CLI took too early");
    assert!(
        ticks < 30,
        "the repeat should stop the stream early, yet {ticks} of 30 ticks streamed"
    );
    assert_eq!(
        session.interrupts_written(),
        2,
        "the held stop and its one repeat"
    );
    assert_eq!(
        interrupters(&session.seen),
        vec![Some(FIRST)],
        "the repeat is the same stop: one interrupted event"
    );
    assert_stopped(&answer, "at-start", "a held stop the CLI took too early");
}

// ---- ES1 as amended: a busy lane, and a message sent behind a held stop

#[tokio::test]
async fn a_stop_on_a_busy_lane_stops_the_running_turn_and_the_queued_message_runs() {
    let mut session = Session::start(None).await;
    session.ready().await;
    session.send("SCENARIO count 120").await;
    session
        .wait_for(0, "output from the running turn", |event| {
            matches!(event, Event::ItemDelta { .. })
        })
        .await;
    session.send(LATER).await;
    let answer = session.interrupt(FIRST).await;
    let first = session
        .wait_for(0, "the running turn to end", turn_completed)
        .await;
    let second = session
        .wait_for(first + 1, "the queued message's turn to end", turn_completed)
        .await;
    session.stop().await;

    assert_interrupted(&session.seen[first], "the running turn of a busy lane");
    assert_echo(&session.seen[second], LATER);
    assert_eq!(
        session.interrupts_written(),
        1,
        "one interrupt, for the running turn; none is held for the queued message"
    );
    assert_eq!(interrupters(&session.seen), vec![Some(FIRST)]);
    assert_stopped(&answer, "now", "a busy lane");
}

#[tokio::test]
async fn a_message_sent_behind_a_held_stop_runs_in_full_after_the_stopped_turn() {
    let mut session = Session::start(None).await;
    session.ready().await;
    session.send("SCENARIO start-with requesting").await;
    session.wait_file("waiting-start").await;
    let answer = session.interrupt(FIRST).await;
    session.send(LATER).await;
    session.go("go-start");
    session
        .wait_for(0, "the fence after the start signal", fence)
        .await;
    session.sync_cli().await;
    session.go("go-output");
    let stopped = session
        .wait_for(0, "the held turn to end", turn_completed)
        .await;
    let later = session
        .wait_for(stopped + 1, "the queued message's turn to end", turn_completed)
        .await;
    session.stop().await;

    assert_interrupted(&session.seen[stopped], "the turn the stop was held for");
    assert_echo(&session.seen[later], LATER);
    assert_eq!(session.interrupts_written(), 1);
    assert_eq!(interrupters(&session.seen), vec![Some(FIRST)]);
    assert_stopped(&answer, "at-start", "the held stop");
}

// ---- ES8 and ES9: what the answer says, and when an interrupted event is made

#[tokio::test]
async fn the_answer_says_what_the_stop_did() {
    let mut session = Session::start(None).await;
    session.ready().await;
    let idle = session.interrupt(FIRST).await;
    session.sync_cli().await;
    let idle_writes = session.interrupts_written();
    let idle_events = interrupters(&session.seen).len();

    session.send("SCENARIO start-with requesting").await;
    session.wait_file("waiting-start").await;
    let held = session.interrupt(FIRST).await;
    let again = session.interrupt(SECOND).await;
    session.sync_cli().await;
    let held_events = interrupters(&session.seen).len();
    session.go("go-start");
    session
        .wait_for(0, "the fence after the start signal", fence)
        .await;
    session.sync_cli().await;
    session.go("go-output");
    let stopped = session
        .wait_for(0, "the held turn to end", turn_completed)
        .await;

    session.send("SCENARIO count 120").await;
    session
        .wait_for(stopped + 1, "output from the running turn", |event| {
            matches!(event, Event::ItemDelta { .. })
        })
        .await;
    let now = session.interrupt(THIRD).await;
    let done = session
        .wait_for(stopped + 1, "the running turn to end", turn_completed)
        .await;
    session.stop().await;

    assert_eq!(idle_writes, 0, "an idle stop writes nothing to the CLI");
    assert_eq!(idle_events, 0, "an idle stop leaves no interrupted event");
    assert_eq!(
        held_events, 0,
        "a held stop makes no interrupted event until it fires"
    );
    assert_interrupted(&session.seen[stopped], "the held turn");
    assert_interrupted(&session.seen[done], "the running turn");
    assert_eq!(session.interrupts_written(), 2);
    assert_eq!(
        interrupters(&session.seen),
        vec![Some(FIRST), Some(THIRD)]
    );
    assert_stopped(&idle, "nothing", "an idle stop");
    assert_stopped(&held, "at-start", "a stop before the turn starts");
    assert_stopped(&again, "at-start", "a second stop for the same pending turn");
    assert_stopped(&now, "now", "a stop of a running turn");
}

// ---- ES6: a stop waits for a reconnected keeper's backlog

async fn keeper_frame(keeper: &mut UnixStream) -> ToKeeper {
    timeout(WAIT, ToKeeper::read_from(keeper))
        .await
        .expect("the daemon wrote nothing to the keeper")
        .expect("a frame the keeper can read")
        .expect("the daemon hung up on the keeper")
}

#[tokio::test]
async fn a_stop_waits_for_a_reconnected_keepers_backlog() {
    // A daemon recorded the handshake and nothing more. Its keeper still holds a frame no daemon has read, in which
    // Claude Code started a turn. A stop that comes before that frame is read must not be answered from the record.
    let mut daemon = Daemon::new();
    let id = "5e55a3b0-0000-4000-8000-00000000b10c";
    let dir = SessionDir::new(&daemon.dir.join("d"), id);
    fs::create_dir_all(&dir.root).unwrap();
    let work = daemon.dir.join("work");
    let at = Timestamp::now();
    meta::write(
        &dir,
        &Meta {
            session_id: id.into(),
            engine: Engine::Claude,
            title: "Sample backlog".into(),
            cwd: work.to_string_lossy().into_owned(),
            created_at: at.clone(),
            params: serde_json::from_value(json!({"engine": "claude", "cwd": work})).unwrap(),
            env_names: vec![],
            account: None,
            claude_config_dir: None,
            run: 1,
            short: "bklg".into(),
        },
    )
    .unwrap();
    let mut engine = ClaudeEngine::new(1);
    let mut offset = 0;
    let mut events = Vec::new();
    for record in [
        Record::new(
            Channel::Stdin,
            Tag::Init.encode(),
            "{\"type\":\"control_request\",\"request_id\":\"init-1\",\"request\":{\"subtype\":\"initialize\"}}\n",
        ),
        Record::new(
            Channel::Stdout,
            vec![],
            "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"init-1\",\"response\":{}}}\n",
        ),
    ] {
        events.extend(engine.feed(offset, &record, &at));
        offset += record.encode().len() as u64;
    }
    assert!(!engine.turn_running(), "the record says idle");
    let (mut log, _) = EventLog::open(&dir.events(), id, |_| {}).unwrap();
    log.append(Batch {
        events: events.into_iter().map(|event| (at.clone(), event)).collect(),
        cursor: Some(LogCursor { run: 1, offset }),
        checkpoint: Some(serde_json::to_value(engine.checkpoint()).unwrap()),
        durable: true,
    })
    .unwrap();
    drop(log);

    // The keeper, played by the test: it says it holds one record more and sends it when the test says so.
    let listener = UnixListener::bind(daemon.dir.join("r/k-bklg-1.sock")).unwrap();
    daemon.start().await;
    let (mut keeper, _) = timeout(WAIT, listener.accept())
        .await
        .expect("the daemon did not reattach")
        .unwrap();
    FromKeeper::Hello {
        version: KEEPER_PROTOCOL.into(),
        spawned: true,
        pid: None,
    }
    .write_to(&mut keeper)
    .await
    .unwrap();
    assert_eq!(keeper_frame(&mut keeper).await, ToKeeper::End);
    let started = Record::new(
        Channel::Stdout,
        vec![],
        "{\"type\":\"stream_event\",\"event\":{\"type\":\"message_start\",\"message\":{\"id\":\"msg_backlog\",\"role\":\"assistant\"}},\"parent_tool_use_id\":null}\n",
    );
    let end = offset + started.encode().len() as u64;
    FromKeeper::End { offset: end }
        .write_to(&mut keeper)
        .await
        .unwrap();
    assert_eq!(
        keeper_frame(&mut keeper).await,
        ToKeeper::Subscribe { from: offset }
    );

    let (client, _) = connect(&daemon.socket(), FIRST).await;
    let stop = rpc(&client, "session.interrupt", json!({"sessionId": id}));
    tokio::pin!(stop);
    assert!(
        timeout(Duration::from_millis(500), &mut stop)
            .await
            .is_err(),
        "the stop was answered from the daemon's record before the keeper's backlog was read"
    );
    FromKeeper::Record {
        offset,
        record: started,
    }
    .write_to(&mut keeper)
    .await
    .unwrap();
    let ToKeeper::Write { tag, data } = keeper_frame(&mut keeper).await else {
        panic!("the daemon should write the stop to the turn the backlog showed");
    };
    let frame: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(frame["request"]["subtype"], "interrupt");
    // The keeper logs the write; the daemon answers once it reads its own write back.
    FromKeeper::Record {
        offset: end,
        record: Record::new(Channel::Stdin, tag, data),
    }
    .write_to(&mut keeper)
    .await
    .unwrap();
    assert_stopped(&stop.await, "now", "a stop during the backlog");
}
