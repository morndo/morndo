//! Round 05: a restarted session takes messages again, and frame types the runtime does not know stay quiet.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::time::Duration;

use serde_json::{Value, json};
use session_api::*;
use sessions::engine::claude::{ClaudeEngine, Tag};
use sessions::keeper::log::{Channel, Record};

struct Rig {
    engine: ClaudeEngine,
    offset: u64,
}

impl Rig {
    fn new() -> Self {
        let mut rig = Self {
            engine: ClaudeEngine::new(1),
            offset: 0,
        };
        rig.feed(Record::new(Channel::Stdin, Tag::Init.encode(), "{\"type\":\"control_request\",\"request_id\":\"init-1\",\"request\":{\"subtype\":\"initialize\"}}\n"));
        rig.out(json!({"type": "control_response", "response": {"subtype": "success", "request_id": "init-1", "response": {"capabilities": []}}}));
        rig
    }
    fn feed(&mut self, record: Record) -> Vec<Event> {
        let events = self.engine.feed(self.offset, &record, &Timestamp::now());
        self.offset += record.encode().len() as u64;
        events
    }
    fn out(&mut self, frame: Value) -> Vec<Event> {
        self.feed(Record::new(Channel::Stdout, vec![], format!("{frame}\n")))
    }
}

#[test]
fn a_frame_type_the_runtime_does_not_know_is_noted_once_and_quietly() {
    let mut rig = Rig::new();
    let first = rig.out(json!({"type": "something_new", "n": 1}));
    assert!(
        matches!(&first[0], Event::Notice { level: NoticeLevel::Info, text } if text.contains("something_new")),
        "{first:?}"
    );
    assert!(
        rig.out(json!({"type": "something_new", "n": 2})).is_empty(),
        "the same type is not noted again"
    );
    let other = rig.out(json!({"type": "another_new"}));
    assert!(matches!(
        &other[0],
        Event::Notice {
            level: NoticeLevel::Info,
            ..
        }
    ));
    // what is remembered survives a restart of the daemon
    let saved = serde_json::to_value(rig.engine.checkpoint()).unwrap();
    let mut revived = ClaudeEngine::restore(serde_json::from_value(saved).unwrap());
    let again = revived.feed(
        0,
        &Record::new(Channel::Stdout, vec![], "{\"type\":\"something_new\"}\n"),
        &Timestamp::now(),
    );
    assert!(again.is_empty());
}

#[test]
fn command_lifecycle_frames_make_no_note_at_all() {
    let mut rig = Rig::new();
    for state in ["started", "started", "completed"] {
        assert!(
            rig.out(json!({"type": "command_lifecycle", "command_uuid": "c1", "state": state}))
                .is_empty()
        );
    }
}

// ---- a restarted session goes on (against the real daemon and the scripted CLI)

struct Daemon {
    child: std::process::Child,
    dir: std::path::PathBuf,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Client {
    stream: UnixStream,
    reader: BufReader<UnixStream>,
    next: u64,
}

impl Client {
    fn connect(daemon: &Daemon, name: &str) -> Self {
        let stream = UnixStream::connect(daemon.dir.join("r/sessiond.sock")).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        let reader = BufReader::new(stream.try_clone().unwrap());
        let mut client = Self {
            stream,
            reader,
            next: 1,
        };
        client
            .call(
                "initialize",
                json!({"protocolVersion": "1.0", "client": {"name": name, "version": "1"}}),
            )
            .unwrap();
        client
    }
    /// A request and its answer; events that arrive meanwhile are skipped.
    fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next;
        self.next += 1;
        writeln!(
            self.stream,
            "{}",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        )
        .unwrap();
        loop {
            let mut line = String::new();
            self.reader.read_line(&mut line).unwrap();
            let message: Value = serde_json::from_str(&line).unwrap();
            if message["id"] == id {
                return if message.get("error").is_some() {
                    Err(message["error"].clone())
                } else {
                    Ok(message["result"].clone())
                };
            }
        }
    }
}

fn state_of(client: &mut Client, sid: &str) -> String {
    client
        .call("session.get", json!({"sessionId": sid}))
        .unwrap()["session"]["state"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn wait_state(client: &mut Client, sid: &str, want: &str) {
    for _ in 0..200 {
        if state_of(client, sid) == want {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("the session never reached {want}");
}

#[test]
fn a_session_takes_messages_again_after_a_stop_and_a_restart_from_every_connection() {
    let dir = std::path::PathBuf::from("/tmp").join(format!(
        "mr5-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(dir.join("fake")).unwrap();
    let fake = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../scripts/fixtures/fake-claude.mjs");
    let child = std::process::Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(dir.join("d"))
        .arg("--run-dir")
        .arg(dir.join("r"))
        .arg("--claude-bin")
        .arg(&fake)
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .env("FAKE_CLAUDE_LOG", dir.join("fake"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let daemon = Daemon {
        child,
        dir: dir.clone(),
    };
    for _ in 0..100 {
        if dir.join("r/sessiond.sock").exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let cwd = dir.join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    let mut first = Client::connect(&daemon, "first");
    let sid = first
        .call("session.create", json!({"engine": "claude", "cwd": cwd}))
        .unwrap()["session"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    first
        .call("session.send", json!({"sessionId": sid, "text": "hello"}))
        .unwrap();
    wait_state(&mut first, &sid, "idle");
    first
        .call("session.stop", json!({"sessionId": sid}))
        .unwrap();
    wait_state(&mut first, &sid, "exited");
    first
        .call("session.restart", json!({"sessionId": sid}))
        .unwrap();
    wait_state(&mut first, &sid, "idle");
    let mut second = Client::connect(&daemon, "second");
    let sent_first = first.call("session.send", json!({"sessionId": sid, "text": "again"}));
    assert!(
        sent_first.is_ok(),
        "the same connection after a stop and a restart: {sent_first:?}"
    );
    let sent_second = second.call(
        "session.send",
        json!({"sessionId": sid, "text": "and from another"}),
    );
    assert!(
        sent_second.is_ok(),
        "another connection after a stop and a restart: {sent_second:?}"
    );
}
