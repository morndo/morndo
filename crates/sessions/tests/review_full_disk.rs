//! A record the disk does not take (review round 01, item 1): the daemon never answers Ok for events that are not on
//! disk, never loses an `action.requested` or `action.resolved`, and never leaves a torn line; it holds the batch, takes
//! nothing more from the keeper, says why in `session.list` and `session.get`, and carries on by itself once the disk
//! takes writes again. The keeper writes nothing to its child that its log did not take. The failures come through the
//! writers' test seam. Every name and text here is made up.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use session_api::{Event, SessionState, Timestamp};
use sessions::keeper::log::{Channel, LogReader, Record};
use sessions::keeper::proto::{FromKeeper, SpawnKind, SpawnSpec, ToKeeper};
use sessions::store::eventlog::{Batch, EventLog};
use support::*;

#[test]
fn an_event_log_write_that_fails_leaves_the_file_as_it_was() {
    for kind in ["enospc", "short", "sync"] {
        let dir = scratch("eventlog-fault");
        let _cleanup = Cleanup(dir.clone());
        let path = dir.join("events.jsonl");
        let (mut log, _) = EventLog::open(&path, "s1", |_| {}).unwrap();
        log.append(Batch {
            events: vec![(
                Timestamp::now(),
                Event::State {
                    state: SessionState::Starting,
                },
            )],
            ..Batch::default()
        })
        .unwrap();
        let before = std::fs::read(&path).unwrap();
        fault(&path, kind);
        let batch = || Batch {
            events: vec![(
                Timestamp::now(),
                Event::State {
                    state: SessionState::Running,
                },
            )],
            durable: true,
            ..Batch::default()
        };
        assert!(log.append(batch()).is_err(), "{kind}: the append fails");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "{kind}: nothing of the failed batch stays"
        );
        assert_eq!(log.last_seq(), 1, "{kind}: no seq was spent");
        heal(&path);
        let written = log.append(batch()).unwrap();
        assert_eq!(written[0].seq, 2, "{kind}: the seqs go on without a gap");
        drop(log);
        let mut seen = Vec::new();
        EventLog::open(&path, "s1", |e| seen.push(e.seq)).unwrap();
        assert_eq!(seen, vec![1, 2], "{kind}: the file is whole");
    }
}

/// Every line of an event log is one JSON object.
fn whole_lines(path: &Path) -> Result<usize, String> {
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    for (n, line) in text.lines().enumerate() {
        serde_json::from_str::<Value>(line).map_err(|e| format!("line {}: {e}: {line}", n + 1))?;
    }
    Ok(text.lines().count())
}

#[test]
fn a_batch_the_disk_refuses_is_held_answered_only_once_written_and_never_left_torn() {
    let root = scratch("full-disk");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({}));
    client
        .call(
            "session.send",
            json!({"sessionId": sid, "text": "SCENARIO hello"}),
        )
        .unwrap();
    client.wait_state(&sid, "idle", 20);
    let events = root.join("d/sessions").join(&sid).join("events.jsonl");
    // only the record of the second send meets the fault, so no write the session still has from the first turn can
    // reach it first: the session learns its record cannot be written from this send's own record
    fault_when(&events, "short", "SCENARIO permission");
    // the permission request this send leads to must not be lost while the disk refuses the record
    let (tx, rx) = mpsc::channel();
    {
        let root = root.clone();
        let sid = sid.clone();
        std::thread::spawn(move || {
            let mut sender = Client::connect(&root);
            let outcome = sender.call(
                "session.send",
                json!({"sessionId": sid, "text": "SCENARIO permission"}),
            );
            let _ = tx.send(outcome);
        });
    }
    let early = rx.recv_timeout(Duration::from_millis(2500));
    assert!(
        early.is_err(),
        "a send whose record is not on disk is not answered yet: {early:?}"
    );
    let info = client.info(&sid);
    let why = info["recordError"].as_str().unwrap_or_default().to_owned();
    assert!(
        !why.is_empty(),
        "session.get says the session cannot write its record and why: {info}"
    );
    let listed = client.call("session.list", json!({})).unwrap()["sessions"][0].clone();
    assert_eq!(
        listed["recordError"],
        json!(why),
        "and so does session.list"
    );
    heal(&events);
    let answered = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("the send is answered once the disk takes the record");
    assert!(answered.is_ok(), "{answered:?}");
    client.wait_state(&sid, "waiting", 10);
    let info = client.info(&sid);
    assert!(
        info.get("recordError").is_none(),
        "the session carries on by itself: {info}"
    );
    assert_eq!(info["pendingActions"], 1, "the permission request was kept");
    whole_lines(&events).expect("no torn line was left");
    // and the record holds across a daemon restart
    daemon.kill();
    drop(client);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let info = client.info(&sid);
    assert_eq!(
        info["pendingActions"], 1,
        "the recovered session still has its request: {info}"
    );
    let _ = client.call("session.stop", json!({"sessionId": sid, "force": true}));
}

#[test]
fn a_send_that_arrives_once_the_record_cannot_be_written_is_refused_with_the_reason() {
    let root = scratch("full-disk-refused");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({}));
    client
        .call(
            "session.send",
            json!({"sessionId": sid, "text": "SCENARIO hello"}),
        )
        .unwrap();
    client.wait_state(&sid, "idle", 20);
    let events = root.join("d/sessions").join(&sid).join("events.jsonl");
    fault_when(&events, "short", "SCENARIO permission");
    // this send's record meets the fault: it is held, and the session knows why
    let (tx, rx) = mpsc::channel();
    {
        let root = root.clone();
        let sid = sid.clone();
        std::thread::spawn(move || {
            let mut sender = Client::connect(&root);
            let _ = tx.send(sender.call(
                "session.send",
                json!({"sessionId": sid, "text": "SCENARIO permission"}),
            ));
        });
    }
    assert!(
        wait_until(Duration::from_secs(10), || client.info(&sid)["recordError"]
            .is_string()),
        "the session says it cannot write its record"
    );
    let before = std::fs::read(&events).unwrap();
    // a new send now is refused with the reason, and nothing is done
    let refused = client
        .call(
            "session.send",
            json!({"sessionId": sid, "text": "SCENARIO another"}),
        )
        .expect_err("a send that arrives while the record cannot be written is refused");
    let refused = refused.to_string();
    assert!(
        refused.contains("cannot write its record") && refused.contains("nothing was done"),
        "the refusal says why and that nothing was done: {refused}"
    );
    assert_eq!(
        std::fs::read(&events).unwrap(),
        before,
        "the refused send left nothing in the record"
    );
    heal(&events);
    let held = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("the held send is answered once the disk takes the record");
    assert!(held.is_ok(), "{held:?}");
    whole_lines(&events).expect("no torn line was left");
    let _ = client.call("session.stop", json!({"sessionId": sid, "force": true}));
}

// A CLI that records EOF and SIGTERM but keeps running until SIGKILL. A gated handshake can
// also emit a diagnostic before answering, so the daemon's event log can stall before the reply.
fn diagnostic_claude(root: &Path) -> PathBuf {
    let path = root.join("fake-claude.mjs");
    std::fs::write(
        &path,
        r#"#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
const root = process.env.FAKE_CLAUDE_LOG;
const mark = (name, value = "") => writeFileSync(root + "/" + name, value);
process.on("SIGTERM", () => mark("term"));
setInterval(() => {}, 1000);
const input = createInterface({ input: process.stdin });
input.on("close", () => mark("eof"));
input.on("line", async line => {
    appendFileSync(root + "/stdin", line + "\n");
    const msg = JSON.parse(line);
    if (msg.request?.subtype !== "initialize") return;
    mark("initialize");
    if (process.argv.includes("--model=hold-handshake")) {
        while (!existsSync(root + "/diagnose")) await sleep(10);
        console.error("scripted handshake diagnostic");
        while (!existsSync(root + "/ready")) await sleep(10);
    }
    console.log(JSON.stringify({ type: "control_response", response: {
        subtype: "success", request_id: msg.request_id, response: {
            session_state: "idle", current_permission_mode: "default", models: [],
        },
    } }));
    mark("answered");
});
mark("pid", String(process.pid));
"#,
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[test]
fn graceful_stop_cancels_a_keeper_write_while_the_log_refuses_it() {
    stop_with_held_write(false);
}

#[test]
fn forced_stop_cancels_a_keeper_write_while_the_log_refuses_it() {
    stop_with_held_write(true);
}

#[test]
fn forced_stop_cancels_a_held_terminal_resize() {
    stop_with_held_resize(true);
}

#[test]
fn graceful_stop_cancels_a_held_terminal_resize() {
    stop_with_held_resize(false);
}

fn stop_with_held_resize(force: bool) {
    let root = scratch(if force { "resize-kill" } else { "resize-stop" });
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let child = r#"
        trap 'printf hup > hup' HUP
        trap 'printf term > term' TERM
        while :; do stty size > size-next && mv size-next size; sleep 0.05; done
    "#;
    let made = client
        .call(
            "session.create",
            json!({
                "engine": "pty", "cwd": cwd,
                "pty": {"command": ["/bin/sh", "-c", child, cwd], "cols": 80, "rows": 24}
            }),
        )
        .unwrap();
    let sid = made["session"]["sessionId"].as_str().unwrap();
    client.wait_state(sid, "running", 10);
    let size = || std::fs::read_to_string(cwd.join("size")).unwrap_or_default();
    assert!(wait_until(Duration::from_secs(5), || size().trim() == "24 80"));
    let run = root.join("d/sessions").join(sid).join("run-1");
    let log = run.join("out.log");
    let pid = client.info(sid)["pid"].as_u64().unwrap() as libc::pid_t;
    fault(&log, "enospc");
    client
        .call(
            "session.resize",
            json!({"sessionId": sid, "cols": 120, "rows": 40}),
        )
        .unwrap();
    assert!(
        wait_until(Duration::from_secs(5), || {
            std::fs::read_to_string(run.join("keeper.err"))
                .unwrap_or_default()
                .contains("cannot write the log")
        }),
        "the resize record is waiting for the keeper log"
    );
    let stopped = Instant::now();
    client
        .call("session.stop", json!({"sessionId": sid, "force": force}))
        .unwrap();
    if !force {
        assert!(
            wait_until(Duration::from_secs(3), || cwd.join("hup").exists()),
            "graceful stop did not send SIGHUP with the resize held; terminal size was {}",
            size().trim()
        );
        assert!(
            wait_until(
                Duration::from_secs(13).saturating_sub(stopped.elapsed()),
                || cwd.join("term").exists()
            ),
            "graceful stop did not send SIGTERM with the resize held"
        );
        assert!(stopped.elapsed() >= Duration::from_secs(9));
    }
    let limit = Duration::from_secs(if force { 3 } else { 18 });
    assert!(
        wait_until(limit.saturating_sub(stopped.elapsed()), || {
            // SAFETY: this PID came from the child this test started; signal zero only checks whether it exists.
            unsafe { libc::kill(pid, 0) == -1 }
        }),
        "the child is still alive after session.stop (force={force}); terminal size was {}",
        size().trim()
    );
    assert!(force || stopped.elapsed() >= Duration::from_secs(14));
    assert_eq!(
        size().trim(),
        "24 80",
        "the held resize never reached the PTY"
    );
    heal(&log);
    client.wait_state(sid, "exited", 10);
    assert_eq!(client.info(sid)["exit"]["signal"], "SIGKILL");
    assert!(
        !keeper_records(&log)
            .1
            .iter()
            .any(|r| r.channel == Channel::Resize)
    );
}

fn stop_with_held_write(force: bool) {
    let root = scratch(if force { "disk-kill" } else { "disk-stop" });
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start_with(&root, &diagnostic_claude(&root));
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({}));
    client.wait_state(&sid, "idle", 10);
    let run = root.join("d/sessions").join(&sid).join("run-1");
    let log = run.join("out.log");
    let fake = root.join("fake");
    let pid: libc::pid_t = std::fs::read_to_string(fake.join("pid"))
        .unwrap()
        .parse()
        .unwrap();
    fault(&log, "enospc");
    let (tx, rx) = mpsc::channel();
    let sender = {
        let (root, sid) = (root.clone(), sid.clone());
        std::thread::spawn(move || {
            let _ = tx.send(Client::connect(&root).call(
                "session.send",
                json!({"sessionId": sid, "text": "held manuscript"}),
            ));
        })
    };
    assert!(
        wait_until(Duration::from_secs(5), || {
            std::fs::read_to_string(run.join("keeper.err"))
                .unwrap_or_default()
                .contains("cannot write the log")
        }),
        "the write is waiting in the keeper"
    );
    let stopped = Instant::now();
    client
        .call("session.stop", json!({"sessionId": sid, "force": force}))
        .unwrap();
    if !force {
        assert!(
            wait_until(Duration::from_secs(3), || fake.join("eof").exists()),
            "graceful stop did not close stdin while the log was refusing writes"
        );
        assert!(
            wait_until(Duration::from_secs(10), || fake.join("term").exists()),
            "graceful stop did not send SIGTERM"
        );
        let elapsed = stopped.elapsed();
        assert!(
            (Duration::from_secs(9)..Duration::from_secs(13)).contains(&elapsed),
            "SIGTERM arrived after {elapsed:?}"
        );
    }
    let limit = if force {
        Duration::from_secs(3)
    } else {
        Duration::from_secs(18)
    };
    assert!(
        wait_until(limit.saturating_sub(stopped.elapsed()), || {
            // SAFETY: this PID came from the child this test started; signal zero only checks whether it exists.
            unsafe { libc::kill(pid, 0) == -1 }
        }),
        "the child is still alive after session.stop (force={force})"
    );
    assert!(
        force || stopped.elapsed() >= Duration::from_secs(14),
        "SIGKILL followed SIGTERM too early"
    );
    heal(&log);
    assert!(
        rx.recv_timeout(Duration::from_secs(10)).unwrap().is_err(),
        "the sender must not receive success"
    );
    sender.join().unwrap();
    client.wait_state(&sid, "exited", 10);
    assert_eq!(client.info(&sid)["exit"]["signal"], "SIGKILL");
    assert!(
        !std::fs::read_to_string(fake.join("stdin"))
            .unwrap()
            .contains("held manuscript")
    );
    assert!(!keeper_records(&log).1.iter().any(|r| {
        r.channel == Channel::Stdin
            && r.data
                .windows(b"held manuscript".len())
                .any(|s| s == b"held manuscript")
    }));
}

#[test]
fn a_record_hold_does_not_spend_the_handshake_deadline() {
    let root = scratch("disk-handshake");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start_with(&root, &diagnostic_claude(&root));
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({"claude": {"model": "hold-handshake"}}));
    let fake = root.join("fake");
    assert!(wait_until(Duration::from_secs(5), || fake
        .join("initialize")
        .exists()));
    let send =
        json!({"sessionId": sid, "text": "early manuscript", "idempotencyKey": "send:early"});
    assert_eq!(client.call("session.send", send.clone()), Ok(json!({})));
    let events = root.join("d/sessions").join(&sid).join("events.jsonl");
    fault(&events, "enospc");
    std::fs::write(fake.join("diagnose"), "").unwrap();
    assert!(
        wait_until(Duration::from_secs(5), || client.info(&sid)["recordError"]
            .is_string()),
        "the daemon stops reading its keeper before the handshake reply"
    );
    std::fs::write(fake.join("ready"), "").unwrap();
    assert!(wait_until(Duration::from_secs(5), || fake
        .join("answered")
        .exists()));
    std::thread::sleep(Duration::from_secs(31));
    heal(&events);
    assert!(wait_until(Duration::from_secs(10), || {
        client.info(&sid).get("recordError").is_none()
    }));
    let delivered = wait_until(Duration::from_secs(6), || {
        std::fs::read_to_string(fake.join("stdin"))
            .unwrap()
            .contains("early manuscript")
    });
    assert_eq!(client.call("session.send", send), Ok(json!({})));
    assert!(
        delivered,
        "the held send should reach the child as soon as the disk recovers"
    );
    assert_eq!(
        std::fs::read_to_string(fake.join("stdin"))
            .unwrap()
            .matches("early manuscript")
            .count(),
        1
    );
    client
        .call("session.stop", json!({"sessionId": sid, "force": true}))
        .unwrap();
}

fn keeper_spec(argv: &[&str]) -> SpawnSpec {
    SpawnSpec {
        kind: SpawnKind::Pipe,
        argv: argv.iter().map(|s| s.to_string()).collect(),
        cwd: "/tmp".into(),
        env: Default::default(),
        cols: 0,
        rows: 0,
        line_framing: true,
        scrub: vec![],
    }
}

/// Reads records from the start of a keeper log; the offset where reading stopped and what was read.
fn keeper_records(path: &Path) -> (u64, Vec<Record>) {
    let mut reader = LogReader::open(path).unwrap();
    let mut at = 0;
    let mut records = Vec::new();
    while let Some((record, next)) = reader.next(at).unwrap() {
        records.push(record);
        at = next;
    }
    (at, records)
}

#[tokio::test]
async fn a_keeper_writes_nothing_to_its_child_that_its_log_did_not_take() {
    let dir = scratch("keeper-fault");
    let _cleanup = Cleanup(dir.clone());
    let socket = dir.join("k.sock");
    let mut keeper = Command::new(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--dir")
        .arg(&dir)
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stream = None;
    for _ in 0..100 {
        if let Ok(s) = tokio::net::UnixStream::connect(&socket).await {
            stream = Some(s);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mut stream = stream.expect("the keeper listens");
    assert!(matches!(
        FromKeeper::read_from(&mut stream).await.unwrap(),
        Some(FromKeeper::Hello { .. })
    ));
    let got = dir.join("got");
    let command = format!("exec cat > '{}'", got.display());
    ToKeeper::Spawn(keeper_spec(&["/bin/sh", "-c", &command]))
        .write_to(&mut stream)
        .await
        .unwrap();
    let log = dir.join("out.log");
    assert!(
        wait_until(Duration::from_secs(5), || keeper_records(&log)
            .1
            .iter()
            .any(|r| r.channel == Channel::Start)),
        "the child started"
    );
    fault(&log, "short");
    ToKeeper::Write {
        tag: b"{\"k\":\"user\"}".to_vec(),
        data: b"first line\n".to_vec(),
    }
    .write_to(&mut stream)
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let early = std::fs::read_to_string(&got).unwrap_or_default();
    let length = std::fs::metadata(&log).unwrap().len();
    let (end, _) = keeper_records(&log);
    heal(&log);
    assert_eq!(
        early, "",
        "nothing reached the child while its record was not logged"
    );
    assert_eq!(end, length, "no torn record is left in the keeper's log");
    assert!(
        wait_until(Duration::from_secs(10), || std::fs::read_to_string(&got)
            .unwrap_or_default()
            == "first line\n"),
        "the write reaches the child once it is logged"
    );
    let (end, records) = keeper_records(&log);
    assert_eq!(
        end,
        std::fs::metadata(&log).unwrap().len(),
        "the log reads whole to its end"
    );
    let stdin: Vec<_> = records
        .iter()
        .filter(|r| r.channel == Channel::Stdin)
        .collect();
    assert_eq!(stdin.len(), 1, "logged once");
    assert_eq!(stdin[0].data, b"first line\n");
    ToKeeper::Stop {
        force: true,
        term_after_ms: 0,
        kill_after_ms: 0,
    }
    .write_to(&mut stream)
    .await
    .unwrap();
    let _ = keeper.kill();
    let _ = keeper.wait();
}
