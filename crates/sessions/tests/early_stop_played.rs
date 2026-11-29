//! Stops against a keeper the test plays, and the CLI behind it, so every frame and its order is the test's choice: a
//! stop that waits for a reconnected keeper's backlog while a message comes after it, a request in flight outside any
//! turn, and a held stop whose turn never starts. Every name, path and text here is made up.

use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use session_api::{Engine, Event, SessionState, Timestamp};
use sessions::client::{CallError, Client, Events};
use sessions::engine::claude::{ClaudeEngine, Tag};
use sessions::keeper::log::{Channel, Record};
use sessions::keeper::proto::{FromKeeper, KEEPER_PROTOCOL, ToKeeper};
use sessions::store::eventlog::{Batch, EventLog, LogCursor};
use sessions::store::meta::{self, Meta, SessionDir};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::{Child, Command};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

const WAIT: Duration = Duration::from_secs(15);
const SENDER: &str = "sender-played";
const OTHER: &str = "other-sender-played";
const FIRST: &str = "first-stopper";
const SECOND: &str = "second-stopper";
const ID: &str = "5e55a3b0-0000-4000-8000-0000000071a5";
const SHORT: &str = "plyd";

struct Daemon {
    dir: PathBuf,
    child: Option<Child>,
}

impl Daemon {
    fn new() -> Self {
        // A short path keeps the daemon and keeper sockets within the Unix path limit on macOS.
        let dir = Path::new("/tmp").join(format!("esp-{}", uuid::Uuid::new_v4().simple()));
        for sub in ["d", "r"] {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir.join(sub))
                .unwrap();
        }
        fs::create_dir_all(dir.join("work")).unwrap();
        Self { dir, child: None }
    }

    fn socket(&self) -> PathBuf {
        self.dir.join("r/sessiond.sock")
    }

    async fn start(&mut self) {
        // The session is recovered, never started, so no agent is ever run.
        let child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
            .arg("--data-dir")
            .arg(self.dir.join("d"))
            .arg("--run-dir")
            .arg(self.dir.join("r"))
            .arg("--keeper-bin")
            .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
            .arg("--claude-bin")
            .arg("/bin/false")
            .args(["--login-shell", "/bin/sh"])
            .env_clear()
            .env("PATH", std::env::var_os("PATH").expect("PATH"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("start the test daemon");
        self.child = Some(child);
        timeout(WAIT, async {
            while !self.socket().exists() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the daemon's socket came up");
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.start_kill();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

async fn connect(socket: &Path, name: &str) -> (Client, Events) {
    timeout(WAIT, async {
        loop {
            match Client::connect(socket, name).await {
                Ok((client, events, _)) => return (client, events),
                Err(CallError::Io(_)) => sleep(Duration::from_millis(10)).await,
                Err(error) => panic!("daemon handshake failed: {error}"),
            }
        }
    })
    .await
    .expect("the daemon took no connection")
}

async fn keeper_frame(keeper: &mut UnixStream) -> ToKeeper {
    timeout(WAIT, ToKeeper::read_from(keeper))
        .await
        .expect("the daemon wrote nothing to the keeper")
        .expect("a frame the keeper can read")
        .expect("the daemon hung up on the keeper")
}

/// A call from its own connection, running on its own, so the test can see whether it is answered yet.
fn call(socket: &Path, name: &str, method: &str, params: Value) -> JoinHandle<Value> {
    let socket = socket.to_owned();
    let (name, method) = (name.to_owned(), method.to_owned());
    tokio::spawn(async move {
        let (client, _) = connect(&socket, &name).await;
        timeout(WAIT, client.request(&method, &params))
            .await
            .unwrap_or_else(|_| panic!("{method} was not answered"))
            .unwrap_or_else(|error| panic!("{method} failed: {error}"))
    })
}

async fn answer(call: &mut JoinHandle<Value>) -> Value {
    timeout(WAIT, call)
        .await
        .expect("the call was answered")
        .expect("the call's task")
}

/// A session a daemon recovered after a restart, linked to a keeper the test plays.
struct Played {
    daemon: Daemon,
    _listener: UnixListener,
    keeper: UnixStream,
    /// Where the next record goes in the keeper's log.
    end: u64,
    /// The record the keeper logged while no daemon read it, held back until `read_backlog`.
    backlog: Option<Record>,
    client: Client,
    events: Events,
    seen: Vec<Event>,
}

impl Played {
    /// `ready`: the daemon's record holds the agent's handshake. `backlog`: one record the keeper holds that the record
    /// does not, sent only when the test says so.
    async fn start(ready: bool, backlog: Option<Record>) -> Self {
        let mut daemon = Daemon::new();
        let dir = SessionDir::new(&daemon.dir.join("d"), ID);
        fs::create_dir_all(&dir.root).unwrap();
        let work = daemon.dir.join("work");
        let at = Timestamp::now();
        meta::write(
            &dir,
            &Meta {
                session_id: ID.into(),
                engine: Engine::Claude,
                title: "Sample played session".into(),
                cwd: work.to_string_lossy().into_owned(),
                created_at: at.clone(),
                params: serde_json::from_value(json!({"engine": "claude", "cwd": work})).unwrap(),
                env_names: vec![],
                account: None,
                claude_config_dir: None,
                run: 1,
                short: SHORT.into(),
            },
        )
        .unwrap();
        let mut records = vec![Record::new(
            Channel::Stdin,
            Tag::Init.encode(),
            "{\"type\":\"control_request\",\"request_id\":\"init-1\",\"request\":{\"subtype\":\"initialize\"}}\n",
        )];
        if ready {
            records.push(handshake());
        }
        let mut engine = ClaudeEngine::new(1);
        let mut offset = 0;
        let mut events = Vec::new();
        for record in &records {
            events.extend(engine.feed(offset, record, &at));
            offset += record.encode().len() as u64;
        }
        let (mut log, _) = EventLog::open(&dir.events(), ID, |_| {}).unwrap();
        log.append(Batch {
            events: events
                .into_iter()
                .map(|event| (at.clone(), event))
                .collect(),
            cursor: Some(LogCursor { run: 1, offset }),
            checkpoint: Some(serde_json::to_value(engine.checkpoint()).unwrap()),
            durable: true,
        })
        .unwrap();
        drop(log);

        let listener = UnixListener::bind(daemon.dir.join(format!("r/k-{SHORT}-1.sock"))).unwrap();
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
        let held = backlog.as_ref().map_or(0, |r| r.encode().len() as u64);
        FromKeeper::End {
            offset: offset + held,
        }
        .write_to(&mut keeper)
        .await
        .unwrap();
        assert_eq!(
            keeper_frame(&mut keeper).await,
            ToKeeper::Subscribe { from: offset }
        );
        let (client, events) = connect(&daemon.socket(), SENDER).await;
        let played = Self {
            daemon,
            _listener: listener,
            keeper,
            end: offset,
            backlog,
            client,
            events,
            seen: Vec::new(),
        };
        // A snapshot, then live events only: what the record already holds is not seen again.
        rpc(
            &played.client,
            "session.subscribe",
            json!({ "sessionId": ID }),
        )
        .await;
        played
    }

    fn socket(&self) -> PathBuf {
        self.daemon.socket()
    }

    async fn read_backlog(&mut self) {
        let record = self.backlog.take().expect("a backlog to read");
        self.record(record).await;
    }

    async fn record(&mut self, record: Record) {
        let length = record.encode().len() as u64;
        FromKeeper::Record {
            offset: self.end,
            record,
        }
        .write_to(&mut self.keeper)
        .await
        .unwrap();
        self.end += length;
    }

    /// A frame the CLI prints.
    async fn prints(&mut self, frame: Value) {
        self.record(Record::new(Channel::Stdout, vec![], format!("{frame}\n")))
            .await;
    }

    /// The next write the daemon makes to the CLI. The keeper logs it, as a keeper does before the CLI reads it.
    async fn write(&mut self) -> (Tag, Value) {
        match keeper_frame(&mut self.keeper).await {
            ToKeeper::Write { tag, data } => {
                let decoded: Tag = serde_json::from_slice(&tag).unwrap();
                let frame: Value = serde_json::from_slice(&data).unwrap();
                self.record(Record::new(Channel::Stdin, tag, data)).await;
                (decoded, frame)
            }
            other => panic!("the daemon sent the keeper {other:?}"),
        }
    }

    /// The first write the daemon makes to the CLI after this point, before a setModel sent now: anything the daemon
    /// already owed the CLI comes first.
    async fn owed_write(&mut self) -> (Tag, Value) {
        let mut set = call(
            &self.socket(),
            "sync-played",
            "session.setModel",
            json!({"sessionId": ID, "model": "haiku"}),
        );
        let first = self.write().await;
        if !matches!(first.0, Tag::SetModel { .. }) {
            let (then, _) = self.write().await;
            assert!(matches!(then, Tag::SetModel { .. }), "{then:?}");
        }
        answer(&mut set).await;
        first
    }

    async fn wait_for(&mut self, description: &str, matches: impl Fn(&Event) -> bool) {
        if self.seen.iter().any(&matches) {
            return;
        }
        timeout(WAIT, async {
            loop {
                let envelope = self.events.recv().await.expect("event stream closed");
                let found = matches(&envelope.event);
                self.seen.push(envelope.event);
                if found {
                    return;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {description}"))
    }

    async fn state(&self) -> Value {
        rpc(&self.client, "session.get", json!({"sessionId": ID})).await["session"]["state"].clone()
    }

    /// The CLI runs a turn to its end: what it says when it is done.
    async fn ends_turn(&mut self, consumed: &[&str], queued: u32, aborted: bool) {
        self.prints(json!({"type": "result", "subtype": if aborted { "error_during_execution" } else { "success" },
            "is_error": aborted, "result": if aborted { Value::Null } else { json!("done") },
            "terminal_reason": if aborted { "aborted_streaming" } else { "completed" },
            "total_cost_usd": 0.001, "duration_ms": 100, "num_turns": 1, "usage": {},
            "user_message_uuids": consumed, "queued_turn_count": queued}))
            .await;
    }
}

async fn rpc(client: &Client, method: &str, params: Value) -> Value {
    timeout(WAIT, client.request(method, &params))
        .await
        .unwrap_or_else(|_| panic!("{method} timed out"))
        .unwrap_or_else(|error| panic!("{method} failed: {error}"))
}

fn handshake() -> Record {
    Record::new(
        Channel::Stdout,
        vec![],
        "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"init-1\",\"response\":{}}}\n",
    )
}

/// A frame of an idle CLI.
fn idle() -> Record {
    Record::new(Channel::Stdout, vec![], "{\"type\":\"keep_alive\"}\n")
}

fn requesting() -> Value {
    json!({"type": "system", "subtype": "status", "status": "requesting"})
}

fn uuid_of(frame: &Value) -> String {
    frame["uuid"].as_str().expect("a message's uuid").to_owned()
}

fn stopped(answer: &Value) -> &Value {
    &answer["stopped"]
}

fn is_interrupt(tag: &Tag) -> bool {
    matches!(tag, Tag::Interrupt { .. })
}

/// Who an interrupt names, when the write is one.
fn interrupt_by(tag: &Tag) -> Option<Option<String>> {
    match tag {
        Tag::Interrupt { by } => Some(by.clone()),
        _ => None,
    }
}

// ---- the round 04 review's finding: a stop that waits for the backlog, and a message sent after it

/// A stop comes while the backlog is unread and nothing is pending; then a message. `ready` says whether the agent's
/// handshake is over, so the message goes to the CLI at once or waits for the handshake.
async fn a_stop_then_a_message_during_the_backlog(ready: bool) -> (Value, Tag) {
    let mut played = Played::start(ready, Some(idle())).await;
    let mut stop = call(
        &played.socket(),
        FIRST,
        "session.interrupt",
        json!({"sessionId": ID}),
    );
    assert!(
        timeout(Duration::from_millis(500), &mut stop)
            .await
            .is_err(),
        "the stop waits for the backlog"
    );
    let mut send = call(
        &played.socket(),
        SENDER,
        "session.send",
        json!({"sessionId": ID, "text": "Please list the sample files."}),
    );
    // Long enough for the message to reach the daemon before the backlog does. A message held for the handshake may be
    // answered in that time; it is not asked for twice.
    let early = timeout(Duration::from_millis(300), &mut send).await.ok();
    played.read_backlog().await;
    let stopped = answer(&mut stop).await;
    if !ready {
        played.record(handshake()).await;
    }
    let (tag, _) = played.write().await;
    assert!(matches!(tag, Tag::User { .. }), "{tag:?}");
    if early.is_none() {
        answer(&mut send).await;
    }
    // The message's turn starts.
    played.prints(requesting()).await;
    let (owed, _) = played.owed_write().await;
    (stopped, owed)
}

#[tokio::test]
async fn a_stop_that_waited_for_the_backlog_leaves_a_message_sent_after_it_alone() {
    let (answer, owed) = a_stop_then_a_message_during_the_backlog(true).await;

    assert_eq!(
        (answer, interrupt_by(&owed)),
        (json!({"stopped": "nothing"}), None),
        "the stop came before the message, with nothing pending: it stops nothing, and the message's turn gets no \
         interrupt when it starts (the answer, then who the first write at that start names, if an interrupt)"
    );
}

#[tokio::test]
async fn a_stop_that_waited_for_the_backlog_leaves_a_message_held_for_the_handshake_alone() {
    let (answer, owed) = a_stop_then_a_message_during_the_backlog(false).await;

    assert_eq!(
        (answer, interrupt_by(&owed)),
        (json!({"stopped": "nothing"}), None),
        "the stop came before the message, with nothing pending: it stops nothing, and the message's turn gets no \
         interrupt when it starts (the answer, then who the first write at that start names, if an interrupt)"
    );
}

// ---- the round 04 security review's first point: a request in flight outside any turn (current behaviour, ES5)

async fn a_request_in_flight_outside_any_turn(frame: Value) {
    let mut played = Played::start(true, None).await;
    // No message was sent; the CLI says a request is in flight.
    played.prints(frame).await;
    played
        .wait_for("the session to say running", |event| {
            matches!(
                event,
                Event::State {
                    state: SessionState::Running
                }
            )
        })
        .await;
    let mut first = call(
        &played.socket(),
        FIRST,
        "session.interrupt",
        json!({"sessionId": ID}),
    );
    let (tag, interrupt) = played.write().await;
    let first = answer(&mut first).await;
    // The CLI, idle in fact, answers the stop and does nothing else.
    played
        .prints(
            json!({"type": "control_response", "response": {"subtype": "success",
        "request_id": interrupt["request_id"], "response": {"still_queued": []}}}),
        )
        .await;
    played
        .prints(json!({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed"}}))
        .await;
    played
        .wait_for("the CLI's answer to be read", |event| {
            matches!(event, Event::ClaudeRateLimit { .. })
        })
        .await;
    let after_stop = played.state().await;
    // A message, and a stop right after it.
    let mut send = call(
        &played.socket(),
        SENDER,
        "session.send",
        json!({"sessionId": ID, "text": "Please list the sample files."}),
    );
    let (_, message) = played.write().await;
    answer(&mut send).await;
    let mut second = call(
        &played.socket(),
        SECOND,
        "session.interrupt",
        json!({"sessionId": ID}),
    );
    let (second_tag, _) = played.write().await;
    let second = answer(&mut second).await;
    // The message's turn runs and ends.
    played.prints(requesting()).await;
    played.ends_turn(&[&uuid_of(&message)], 0, false).await;
    played
        .wait_for("the turn to end", |event| {
            matches!(event, Event::TurnCompleted { .. })
        })
        .await;
    let after_turn = played.state().await;

    assert!(is_interrupt(&tag), "{tag:?}");
    assert_eq!(stopped(&first), "now", "the agent's word: a turn runs");
    assert_eq!(after_stop, "running", "nothing but a result ends that turn");
    assert!(is_interrupt(&second_tag), "{second_tag:?}");
    assert_eq!(
        stopped(&second),
        "now",
        "a stop right after the message goes at once, to the turn the agent said runs"
    );
    assert_eq!(after_turn, "idle", "the next result ends it");
}

#[tokio::test]
async fn a_requesting_status_outside_any_turn_reads_as_a_running_turn_until_a_result() {
    a_request_in_flight_outside_any_turn(requesting()).await;
}

#[tokio::test]
async fn an_api_retry_outside_any_turn_reads_as_a_running_turn_until_a_result() {
    a_request_in_flight_outside_any_turn(
        json!({"type": "system", "subtype": "api_retry", "attempt": 1,
        "max_retries": 10, "retry_delay_ms": 500, "error_status": 529, "error": "overloaded"}),
    )
    .await;
}

// ---- the round 04 security review's second point: a held stop whose turn never starts

#[tokio::test]
async fn a_stop_while_the_cli_reports_a_queued_turn_that_is_none_of_ours_stops_nothing() {
    let mut played = Played::start(true, None).await;
    let mut send = call(
        &played.socket(),
        SENDER,
        "session.send",
        json!({"sessionId": ID, "text": "Please list the sample files."}),
    );
    let (_, first) = played.write().await;
    answer(&mut send).await;
    played.prints(requesting()).await;
    // The turn ends having taken the message, and the CLI says one more turn waits; no message of ours does.
    played.ends_turn(&[&uuid_of(&first)], 1, false).await;
    played
        .wait_for("the turn to end", |event| {
            matches!(event, Event::TurnCompleted { .. })
        })
        .await;
    let mut stop = call(
        &played.socket(),
        FIRST,
        "session.interrupt",
        json!({"sessionId": ID}),
    );
    let answered = answer(&mut stop).await;
    // Later another client sends a message, and its turn starts.
    let mut later = call(
        &played.socket(),
        OTHER,
        "session.send",
        json!({"sessionId": ID, "text": "Please count the sample files."}),
    );
    let (tag, _) = played.write().await;
    assert!(matches!(tag, Tag::User { .. }), "{tag:?}");
    answer(&mut later).await;
    played.prints(requesting()).await;
    let (owed, _) = played.owed_write().await;

    assert_eq!(
        (answered, interrupt_by(&owed)),
        (json!({"stopped": "nothing"}), None),
        "no message was pending and no turn had started: the stop stops nothing, and the later message's turn gets \
         no interrupt when it starts (the answer, then who the first write at that start names, if an interrupt)"
    );
}

#[tokio::test]
async fn a_held_stop_lives_through_a_later_message_and_fires_on_the_first_turn_that_starts() {
    let mut played = Played::start(true, None).await;
    let mut send = call(
        &played.socket(),
        SENDER,
        "session.send",
        json!({"sessionId": ID, "text": "Please list the sample files."}),
    );
    let (_, first) = played.write().await;
    answer(&mut send).await;
    // The CLI took the message and has not started its turn.
    let mut stop = call(
        &played.socket(),
        FIRST,
        "session.interrupt",
        json!({"sessionId": ID}),
    );
    let held = answer(&mut stop).await;
    let mut later = call(
        &played.socket(),
        OTHER,
        "session.send",
        json!({"sessionId": ID, "text": "Please count the sample files."}),
    );
    let (_, second) = played.write().await;
    answer(&mut later).await;
    // A turn starts: the CLI runs its messages in order, so it is the first message's turn.
    played.prints(requesting()).await;
    let (fired, interrupt) = played.write().await;
    played
        .prints(
            json!({"type": "control_response", "response": {"subtype": "success",
        "request_id": interrupt["request_id"], "response": {"still_queued": [uuid_of(&second)]}}}),
        )
        .await;
    played.ends_turn(&[&uuid_of(&first)], 1, true).await;
    // The later message's turn starts and runs.
    played.prints(requesting()).await;
    let (owed, _) = played.owed_write().await;
    played.ends_turn(&[&uuid_of(&second)], 0, false).await;
    played
        .wait_for("the session to be idle", |event| {
            matches!(
                event,
                Event::State {
                    state: SessionState::Idle
                }
            )
        })
        .await;
    let interrupted: Vec<Option<String>> = played
        .seen
        .iter()
        .filter_map(|event| match event {
            Event::Interrupted { by } => Some(by.clone()),
            _ => None,
        })
        .collect();

    assert_eq!(stopped(&held), "at-start");
    assert!(
        matches!(&fired, Tag::Interrupt { by: Some(by) } if by == FIRST),
        "the held stop fires when the first turn starts: {fired:?}"
    );
    assert!(
        !is_interrupt(&owed),
        "the later message's turn, after the stopped one ended, was interrupted: {owed:?}"
    );
    assert_eq!(interrupted, vec![Some(FIRST.to_owned())]);
}
