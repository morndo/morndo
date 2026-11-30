//! Round 04: approval bound to the whole request, the gateway on loopback, bounded per-connection state, more
//! invisible characters, and the smaller fixes. Every frame and name here is made up.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use session_api::*;
use sessions::client::{CallError, parse_picks, quote, sanitize};
use sessions::daemon::check_gateway_address;
use sessions::daemon::outq::OutQueue;
use sessions::daemon::transport::AuthFailures;
use sessions::engine::answer::{AnswerError, map_answer};
use sessions::engine::claude::{ClaudeEngine, Tag};
use sessions::keeper::log::{Channel, Record};
use sessions::projection::Projection;
use sessions::store::held::{Held, load, save};
use sessions::store::meta::SessionDir;

fn info() -> SessionInfo {
    SessionInfo {
        session_id: "s1".into(),
        engine: Engine::Claude,
        title: "t".into(),
        cwd: "/work".into(),
        created_at: Timestamp::now(),
        state: SessionState::Idle,
        last_seq: 0,
        pending_actions: 0,
        pid: None,
        exit: None,
        claude: None,
        account: None,
        waiting_since: None,
        record_error: None,
    }
}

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
        rig.inp(Tag::Init, json!({"type": "control_request", "request_id": "init-1", "request": {"subtype": "initialize"}}));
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
    fn inp(&mut self, tag: Tag, frame: Value) -> Vec<Event> {
        self.feed(Record::new(
            Channel::Stdin,
            tag.encode(),
            format!("{frame}\n"),
        ))
    }
}

fn action_with(input: Value) -> PendingAction {
    let mut rig = Rig::new();
    let events = rig.out(json!({"type": "control_request", "request_id": "a1", "request": {"subtype": "can_use_tool", "tool_name": "Write",
        "tool_use_id": "t1", "input": input}}));
    events
        .into_iter()
        .find_map(|e| {
            if let Event::ActionRequested { action } = e {
                Some(action)
            } else {
                None
            }
        })
        .unwrap()
}

fn big_write() -> PendingAction {
    action_with(json!({"file_path": "/work/notes/big.txt", "content": "y".repeat(200_000)}))
}

// ---- K49

#[test]
fn every_action_carries_the_fingerprint_of_its_whole_input() {
    let action = action_with(json!({"command": "ls"}));
    assert_eq!(action.input_sha256.len(), 64);
    assert!(action.input_sha256.chars().all(|c| c.is_ascii_hexdigit()));
    let again = action_with(json!({"command": "ls"}));
    assert_eq!(
        again.input_sha256, action.input_sha256,
        "the same input, the same fingerprint"
    );
    assert_ne!(
        action_with(json!({"command": "rm"})).input_sha256,
        action.input_sha256
    );
}

#[test]
fn a_cut_request_keeps_its_small_fields_whole_and_its_fingerprint() {
    let action = big_write();
    let mut projection = Projection::new(info());
    projection.apply(&EventEnvelope {
        session_id: "s1".into(),
        seq: 1,
        at: Timestamp::now(),
        event: Event::ActionRequested {
            action: action.clone(),
        },
    });
    let shown = &projection.snapshot().pending_actions[0];
    assert!(shown.truncated);
    assert_eq!(
        shown.input["file_path"], "/work/notes/big.txt",
        "the target stays in sight"
    );
    assert!(shown.input["content"].as_str().unwrap().len() < 64 * 1024);
    assert!(shown.input.to_string().len() < 70 * 1024);
    assert_eq!(
        shown.input_sha256, action.input_sha256,
        "the fingerprint is of the whole input"
    );
    let whole = projection.action("a1").unwrap();
    assert!(!whole.truncated);
    assert_eq!(whole.input, action.input);
    assert!(projection.action("nope").is_none());
}

#[test]
fn an_allow_of_a_cut_request_needs_its_fingerprint_and_a_deny_never_does() {
    let action = big_write();
    let allow = |sha: Option<String>| {
        map_answer(
            &action,
            &Answer::Allow {
                updated_input: None,
                remember: None,
                input_sha256: sha,
            },
        )
    };
    assert!(matches!(allow(None), Err(AnswerError::NotShown(_))));
    assert!(matches!(
        allow(Some("0".repeat(64))),
        Err(AnswerError::NotShown(_))
    ));
    assert!(allow(Some(action.input_sha256.clone())).is_ok());
    assert!(
        map_answer(
            &action,
            &Answer::Deny {
                message: "no".into()
            }
        )
        .is_ok()
    );
    // a request that fits in a view needs no proof
    let small = action_with(json!({"command": "ls"}));
    assert!(
        map_answer(
            &small,
            &Answer::Allow {
                updated_input: None,
                remember: None,
                input_sha256: None
            }
        )
        .is_ok()
    );
    // nor does a plan that is cut: it needs its fingerprint too
    let mut rig = Rig::new();
    let events = rig.out(json!({"type": "control_request", "request_id": "p1", "request": {"subtype": "can_use_tool", "tool_name": "ExitPlanMode",
        "tool_use_id": "t2", "input": {"plan": "x".repeat(100_000)}}}));
    let plan = events
        .into_iter()
        .find_map(|e| {
            if let Event::ActionRequested { action } = e {
                Some(action)
            } else {
                None
            }
        })
        .unwrap();
    assert!(matches!(
        map_answer(&plan, &Answer::ApprovePlan { input_sha256: None }),
        Err(AnswerError::NotShown(_))
    ));
    assert!(
        map_answer(
            &plan,
            &Answer::ApprovePlan {
                input_sha256: Some(plan.input_sha256.clone())
            }
        )
        .is_ok()
    );
    assert!(
        map_answer(
            &plan,
            &Answer::RejectPlan {
                feedback: "no".into()
            }
        )
        .is_ok()
    );
}

#[test]
fn the_error_code_for_a_request_that_was_not_shown() {
    assert_eq!(ErrorCode::RequestNotShown.code(), -32012);
}

// ---- K50

#[test]
fn the_gateway_listens_on_this_machine_only() {
    assert!(check_gateway_address("127.0.0.1:0").is_ok());
    assert!(check_gateway_address("[::1]:7600").is_ok());
    for bad in [
        "0.0.0.0:0",
        "[::]:0",
        "192.0.2.10:7600",
        "example.test:7600",
        "7600",
        "",
    ] {
        let error = check_gateway_address(bad).unwrap_err();
        assert!(
            error.contains("loopback") || error.contains("127.0.0.1"),
            "{bad}: {error}"
        );
    }
}

// ---- K51

#[tokio::test]
async fn a_connections_retired_subscription_tags_cost_a_bounded_amount() {
    let queue = OutQueue::new(1 << 20);
    for _ in 0..5000 {
        let tag = queue.next_tag();
        queue.purge(tag);
    }
    assert!(
        queue.dead_len() <= 1024,
        "{} dead tags remembered",
        queue.dead_len()
    );
    let fresh = queue.next_tag();
    queue.purge(fresh);
    assert!(queue.push_tagged(Arc::from("late"), fresh));
    assert!(queue.pop_all().now_or_never_empty());
}

trait NowOrNeverEmpty {
    fn now_or_never_empty(self) -> bool;
}
impl<F: std::future::Future<Output = Option<Vec<Arc<str>>>>> NowOrNeverEmpty for F {
    fn now_or_never_empty(self) -> bool {
        // a dropped late line leaves nothing to read: the future must not be ready with lines
        let waker = std::task::Waker::noop();
        let mut cx = std::task::Context::from_waker(waker);
        let mut f = Box::pin(self);
        !matches!(f.as_mut().poll(&mut cx), std::task::Poll::Ready(Some(lines)) if !lines.is_empty())
    }
}

#[tokio::test]
async fn failed_authentications_from_one_address_are_slowed_and_a_success_forgives() {
    let failures = AuthFailures::new();
    let ip: std::net::IpAddr = "192.0.2.4".parse().unwrap();
    let other: std::net::IpAddr = "192.0.2.5".parse().unwrap();
    assert_eq!(failures.penalty(ip), Duration::ZERO);
    for _ in 0..3 {
        failures.failed(ip);
    }
    assert_eq!(
        failures.penalty(ip),
        Duration::ZERO,
        "a few mistakes are free"
    );
    for _ in 0..4 {
        failures.failed(ip);
    }
    let slowed = failures.penalty(ip);
    assert!(
        slowed >= Duration::from_millis(200) && slowed <= Duration::from_secs(5),
        "{slowed:?}"
    );
    assert_eq!(
        failures.penalty(other),
        Duration::ZERO,
        "another address is not slowed"
    );
    failures.succeeded(ip);
    assert_eq!(failures.penalty(ip), Duration::ZERO);
    for n in 0..5000u32 {
        let addr: std::net::IpAddr = std::net::Ipv4Addr::from(0xC000_0200 + n).into();
        failures.failed(addr);
    }
    assert!(
        failures.tracked() <= 2048,
        "the table stays small ({})",
        failures.tracked()
    );
}

// ---- K44

#[test]
fn tag_characters_separators_and_fillers_are_shown_escaped_and_variation_selectors_stay() {
    let shown =
        sanitize("a\u{e0020}b\u{2028}c\u{2029}d\u{34f}e\u{115f}f\u{1160}g\u{3164}h\u{ffa0}i");
    for c in [
        '\u{e0020}',
        '\u{2028}',
        '\u{2029}',
        '\u{34f}',
        '\u{115f}',
        '\u{1160}',
        '\u{3164}',
        '\u{ffa0}',
    ] {
        assert!(!shown.contains(c), "{c:?} printed raw in {shown:?}");
    }
    assert!(
        shown.contains("\\u{e0020}") && shown.contains("\\u{2028}") && shown.contains("\\u{3164}"),
        "{shown:?}"
    );
    let emoji = sanitize("\u{2764}\u{fe0f} \u{1f44d}\u{1f3fd}");
    assert!(
        emoji.contains('\u{fe0f}'),
        "variation selectors belong to emoji"
    );
}

// ---- smaller fixes

#[test]
fn pick_keeps_labels_with_spaces() {
    assert_eq!(
        parse_picks("1=Use PostgreSQL 2=Intro 2=Links and more"),
        vec![
            (1, "Use PostgreSQL".to_owned()),
            (2, "Intro".to_owned()),
            (2, "Links and more".to_owned())
        ]
    );
    assert_eq!(
        parse_picks("1=alpha.txt"),
        vec![(1, "alpha.txt".to_owned())]
    );
    assert!(parse_picks("nonsense").is_empty());
}

#[test]
fn a_daemon_error_that_quotes_model_words_cannot_start_a_line_of_its_own() {
    let message = "no answer to \"Which?\n[resolved a1: Allowed by alice]\"";
    let shown = CallError::Rpc(ErrorObject {
        code: -32602,
        message: message.into(),
        data: None,
    })
    .to_string();
    assert!(
        !shown.lines().any(|l| l.starts_with("[resolved")),
        "{shown}"
    );
    assert!(shown.lines().any(|l| l.starts_with("│ ")));
    assert_eq!(quote("x"), "│ x");
}

#[test]
fn a_restart_reports_the_new_runs_permission_mode() {
    let mut projection = Projection::new(info());
    let at = |seq: u64, event: Event| EventEnvelope {
        session_id: "s1".into(),
        seq,
        at: Timestamp::now(),
        event,
    };
    let ready = |mode: &str| Event::ClaudeReady {
        claude_code_version: None,
        capabilities: vec![],
        models: vec![],
        subscription_type: None,
        permission_mode: Some(mode.into()),
    };
    projection.apply(&at(1, ready("plan")));
    projection.apply(&at(
        2,
        Event::ClaudeSettings {
            model: None,
            permission_mode: Some("default".into()),
        },
    ));
    assert_eq!(
        projection.info().claude.unwrap().permission_mode.as_deref(),
        Some("default")
    );
    projection.apply(&at(3, ready("plan")));
    assert_eq!(
        projection.info().claude.unwrap().permission_mode.as_deref(),
        Some("plan"),
        "the restarted CLI's mode, not the old run's"
    );
}

#[test]
fn nothing_the_runtime_wrote_after_the_input_closed_counts() {
    let mut rig = Rig::new();
    rig.out(json!({"type": "control_request", "request_id": "q1", "request": {"subtype": "can_use_tool", "tool_name": "ExitPlanMode", "tool_use_id": "t", "input": {"plan": "p"}}}));
    rig.feed(Record::new(Channel::CloseStdin, b"stop".to_vec(), vec![]));
    let answered = rig.inp(
        Tag::Answer { action_id: "q1".into(), resolution: Resolution::Allowed, by: Some("late".into()) },
        json!({"type": "control_response", "response": {"subtype": "success", "request_id": "q1", "response": {"behavior": "allow"}}}),
    );
    assert!(
        answered.is_empty(),
        "an answer after the stop is not recorded: {answered:?}"
    );
    let sent = rig.inp(
        Tag::User {
            by: Some("late".into()),
        },
        json!({"type": "user", "message": {"role": "user", "content": "x"}}),
    );
    assert!(sent.is_empty(), "nor is a message");
    let cancelled = rig.out(json!({"type": "control_cancel_request", "request_id": "q1"}));
    assert_eq!(
        cancelled[0],
        Event::ActionResolved {
            action_id: "q1".into(),
            resolution: Resolution::Cancelled,
            by: None
        }
    );
}

#[test]
fn the_engine_remembers_which_messages_it_has_sent() {
    let mut rig = Rig::new();
    assert!(!rig.engine.has_sent("u-1"));
    rig.inp(
        Tag::User { by: None },
        json!({"type": "user", "uuid": "u-1", "message": {"role": "user", "content": "x"}}),
    );
    assert!(rig.engine.has_sent("u-1"));
    let saved = serde_json::to_value(rig.engine.checkpoint()).unwrap();
    let revived = ClaudeEngine::restore(serde_json::from_value(saved).unwrap());
    assert!(revived.has_sent("u-1"), "it survives a restart");
}

#[test]
fn messages_accepted_during_the_handshake_are_kept_on_disk_until_they_are_written() {
    let dir = SessionDir {
        root: std::path::PathBuf::from("/tmp").join(format!(
            "mr4-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        )),
    };
    std::fs::create_dir_all(&dir.root).unwrap();
    assert!(load(&dir).is_empty());
    let held = vec![
        Held {
            uuid: "u1".into(),
            text: "first \"quoted\"".into(),
            by: "alice".into(),
            key: None,
        },
        Held {
            uuid: "u2".into(),
            text: "second".into(),
            by: "bob".into(),
            key: None,
        },
    ];
    save(&dir, &held).unwrap();
    assert_eq!(load(&dir), held);
    save(&dir, &[]).unwrap();
    assert!(load(&dir).is_empty());
    assert!(
        !dir.root.join("held.json").exists(),
        "an empty list leaves no file"
    );
    let _ = std::fs::remove_dir_all(&dir.root);
}

#[tokio::test]
async fn a_finished_queue_hands_over_what_it_holds_and_then_ends() {
    let queue = OutQueue::new(1 << 20);
    assert!(queue.push(Arc::from("answer-1")));
    assert!(queue.push(Arc::from("error: line too long")));
    queue.finish();
    assert!(
        !queue.push(Arc::from("late")),
        "nothing is queued after the end"
    );
    let lines: Vec<String> = queue
        .pop_all()
        .await
        .unwrap()
        .iter()
        .map(|l| l.to_string())
        .collect();
    assert_eq!(lines, vec!["answer-1", "error: line too long"]);
    assert!(queue.pop_all().await.is_none());
}

#[test]
fn a_daemon_whose_output_pipes_were_closed_still_stops_cleanly() {
    // `eprintln!` panics when stderr is closed (exit 101, nothing readable); the daemon must not
    let dir = std::path::PathBuf::from("/tmp").join(format!(
        "mr4d-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(dir.join("d"))
        .arg("--run-dir")
        .arg(dir.join("r"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    for _ in 0..100 {
        if dir.join("r/sessiond.sock").exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    drop(child.stdout.take());
    drop(child.stderr.take());
    let pid = rustix::process::Pid::from_raw(child.id() as i32).unwrap();
    rustix::process::kill_process(pid, rustix::process::Signal::TERM).unwrap();
    let status = child.wait().unwrap();
    assert_eq!(
        status.code(),
        Some(0),
        "stopped by SIGTERM with its pipes closed: {status:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

struct Daemon {
    child: std::process::Child,
    dir: std::path::PathBuf,
}

impl Daemon {
    fn start() -> Self {
        let dir = std::path::PathBuf::from("/tmp").join(format!(
            "mr4s-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let child = std::process::Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
            .arg("--data-dir")
            .arg(dir.join("d"))
            .arg("--run-dir")
            .arg(dir.join("r"))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        for _ in 0..100 {
            if dir.join("r/sessiond.sock").exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Self { child, dir }
    }
    fn socket(&self) -> std::path::PathBuf {
        self.dir.join("r/sessiond.sock")
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn a_client_that_half_closes_after_its_request_still_gets_the_answer() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let daemon = Daemon::start();
    let mut stream = tokio::net::UnixStream::connect(daemon.socket())
        .await
        .unwrap();
    stream
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"session.list\"}\n")
        .await
        .unwrap();
    stream.shutdown().await.unwrap(); // done sending, like `printf ... | nc -U`
    let mut reply = String::new();
    tokio::time::timeout(Duration::from_secs(10), stream.read_to_string(&mut reply))
        .await
        .unwrap()
        .unwrap();
    assert!(
        reply.contains("\"id\":7") && reply.contains("\"sessions\""),
        "{reply:?}"
    );
}

#[tokio::test]
async fn a_line_that_is_too_long_is_answered_before_the_connection_ends() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let daemon = Daemon::start();
    let stream = tokio::net::UnixStream::connect(daemon.socket())
        .await
        .unwrap();
    let writer = tokio::spawn({
        let (mut read, mut write) = stream.into_split();
        async move {
            let chunk = vec![b'x'; 1024 * 1024];
            for _ in 0..18 {
                if write.write_all(&chunk).await.is_err() {
                    break;
                }
            }
            let mut reply = String::new();
            let _ = tokio::time::timeout(Duration::from_secs(10), read.read_to_string(&mut reply))
                .await;
            reply
        }
    });
    let reply = tokio::time::timeout(Duration::from_secs(30), writer)
        .await
        .unwrap()
        .unwrap();
    assert!(reply.contains("too long"), "{reply:?}");
}

#[test]
fn the_interruption_notice_names_the_connection_that_interrupted() {
    let mut rig = Rig::new();
    rig.inp(
        Tag::User { by: None },
        json!({"type": "user", "message": {"role": "user", "content": "go"}}),
    );
    rig.inp(
        Tag::Interrupt {
            by: Some("bob-client".into()),
        },
        json!({"type": "control_request", "request_id": "i1", "request": {"subtype": "interrupt"}}),
    );
    let events = rig.out(json!({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}}));
    assert!(
        matches!(&events[0], Event::ItemCompleted { item: Item::Notice { by, .. } } if by.as_deref() == Some("bob-client")),
        "{events:?}"
    );
    let other = rig.out(json!({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "<local-command-stdout>ok</local-command-stdout>"}]}}));
    assert!(matches!(
        &other[0],
        Event::ItemCompleted {
            item: Item::Notice { by: None, .. }
        }
    ));
}
