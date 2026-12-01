//! Round 03: a log-backed conversation, cut pending inputs, the restart barrier, who did it, what the approver sees,
//! and the connection-level fixes. Every frame and name here is made up.

use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use session_api::*;
use sessions::client::{CallError, check_socket, quote, sanitize};
use sessions::daemon::outq::OutQueue;
use sessions::daemon::transport::Handshakes;
use sessions::engine::claude::{ClaudeEngine, Tag};
use sessions::keeper::log::{Channel, LogReader, Record};
use sessions::keeper::proto::{FromKeeper, SpawnKind, SpawnSpec, ToKeeper};
use sessions::projection::{CACHE_BYTES, Projection};
use sessions::store::eventlog::{Batch, EventLog, EventPos};
use tokio::net::UnixStream;

fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from("/tmp").join(format!(
        "mr3-{}-{name}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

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

fn result_item(i: usize, size: usize) -> Item {
    Item::ToolResult {
        item_id: format!("result:{i}"),
        tool_use_id: format!("t{i}"),
        text: format!("{i}:{}", "x".repeat(size)),
        is_error: false,
        parent_tool_use_id: None,
        truncated: false,
    }
}

// ---- K41

#[test]
fn a_conversation_is_served_from_the_log_and_only_a_small_cache_stays_in_memory() {
    let dir = scratch("log");
    let (mut log, _) = EventLog::open(&dir.join("events.jsonl"), "s1", |_| {}).unwrap();
    let mut projection = Projection::new(info());
    for i in 0..120 {
        let batch = Batch {
            events: vec![(
                Timestamp::now(),
                Event::ItemCompleted {
                    item: result_item(i, 1024 * 1024),
                },
            )],
            ..Batch::default()
        };
        for (envelope, pos) in log.append_indexed(batch).unwrap() {
            projection.apply_at(&envelope, Some(pos));
        }
    }
    assert!(
        projection.held_bytes() <= CACHE_BYTES + 2 * 1024 * 1024,
        "held {} bytes of a 120 MB conversation",
        projection.held_bytes()
    );
    let reader = log.reader();
    let load = |pos: EventPos| match reader.read_at(pos).ok()?.event {
        Event::ItemCompleted { item } => Some(item),
        _ => None,
    };
    let snapshot = projection.snapshot_with(&load);
    assert!(snapshot.older_items);
    assert_eq!(snapshot.items.last().unwrap().id(), "result:119");
    let whole = projection
        .item_with("result:0", &load)
        .expect("the first item, long evicted from memory");
    let Item::ToolResult {
        text, truncated, ..
    } = whole
    else {
        panic!()
    };
    assert_eq!(text.len(), 2 + 1024 * 1024);
    assert!(!truncated);
    let (page, more) = projection.history_with(Some("result:10"), 5, &load);
    assert_eq!(
        page.iter().map(Item::id).collect::<Vec<_>>(),
        vec!["result:5", "result:6", "result:7", "result:8", "result:9"]
    );
    assert!(more);
    assert!(page.iter().all(|i| matches!(
        i,
        Item::ToolResult {
            truncated: true,
            ..
        }
    )));
    assert!(
        projection.held_bytes() <= CACHE_BYTES + 2 * 1024 * 1024,
        "reading does not fill memory"
    );
}

#[test]
fn a_streaming_item_stays_whole_in_memory_until_it_completes() {
    let mut projection = Projection::new(info());
    let at = |seq: u64, event: Event| EventEnvelope {
        session_id: "s1".into(),
        seq,
        at: Timestamp::now(),
        event,
    };
    projection.apply_at(
        &at(
            1,
            Event::ItemStarted {
                item_id: "m:0".into(),
                kind: ItemKind::Assistant,
            },
        ),
        None,
    );
    projection.apply_at(
        &at(
            2,
            Event::ItemDelta {
                item_id: "m:0".into(),
                text: "Hel".into(),
            },
        ),
        None,
    );
    let none = |_: EventPos| None;
    let snapshot = projection.snapshot_with(&none);
    assert!(
        matches!(&snapshot.items[0], Item::Assistant { text, complete: false, .. } if text == "Hel")
    );
}

#[test]
fn event_positions_read_back_the_exact_line_after_a_reopen() {
    let dir = scratch("pos");
    let path = dir.join("events.jsonl");
    let mut seen = Vec::new();
    {
        let (mut log, _) = EventLog::open(&path, "s1", |_| {}).unwrap();
        let events = (0..5)
            .map(|i| {
                (
                    Timestamp::now(),
                    Event::ItemCompleted {
                        item: result_item(i, 10 * (i + 1)),
                    },
                )
            })
            .collect();
        let appended = log
            .append_indexed(Batch {
                events,
                cursor: None,
                checkpoint: Some(json!({"a": 1})),
                durable: false,
            })
            .unwrap();
        assert_eq!(appended.len(), 5);
        let reader = log.reader();
        for (envelope, pos) in &appended {
            assert_eq!(&reader.read_at(*pos).unwrap(), envelope);
        }
    }
    let (log, _) = EventLog::open_indexed(&path, "s1", |envelope, pos| {
        seen.push((envelope.clone(), pos))
    })
    .unwrap();
    assert_eq!(seen.len(), 5);
    for (envelope, pos) in &seen {
        assert_eq!(&log.reader().read_at(*pos).unwrap(), envelope);
    }
}

// ---- K42

#[test]
fn a_big_pending_input_is_cut_for_display_and_kept_whole_for_the_answer() {
    let mut projection = Projection::new(info());
    let content = "y".repeat(3 * 1024 * 1024);
    let action = PendingAction {
        action_id: "a1".into(),
        kind: ActionKind::Permission,
        tool_name: "Write".into(),
        tool_use_id: "t1".into(),
        title: "Write".into(),
        description: None,
        reason: None,
        input: json!({"file_path": "/work/big.txt", "content": content}),
        questions: None,
        plan: Some("p".repeat(200_000)),
        suggestions: None,
        default_to_no: None,
        suppress_always_allow: None,
        requires_user_interaction: None,
        agent_id: None,
        input_sha256: String::new(),
        truncated: false,
        requested_at: Timestamp::now(),
    };
    projection.apply(&EventEnvelope {
        session_id: "s1".into(),
        seq: 1,
        at: Timestamp::now(),
        event: Event::ActionRequested { action },
    });
    let shown = &projection.snapshot().pending_actions[0];
    assert!(shown.truncated);
    assert!(shown.input.to_string().len() < 70 * 1024);
    assert!(shown.plan.as_ref().unwrap().len() <= 64 * 1024);
    let original = &projection.pending()[0];
    assert!(!original.truncated);
    assert_eq!(
        original.input["content"].as_str().unwrap().len(),
        3 * 1024 * 1024,
        "the answer is built from the original"
    );
}

// ---- the restart barrier

fn spec(argv: &[&str]) -> SpawnSpec {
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

async fn connect(socket: &std::path::Path) -> UnixStream {
    for _ in 0..100 {
        if let Ok(stream) = UnixStream::connect(socket).await {
            return stream;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no keeper socket");
}

#[tokio::test]
async fn the_keepers_end_covers_what_a_dead_daemon_had_already_sent() {
    // A daemon writes an answer and dies; the next daemon asks for the end of the log. The end it gets must include
    // the dead daemon's write, however the two connections race. Repeated, because it is a race.
    for round in 0..15 {
        let dir = scratch("barrier");
        let socket = dir.join("k.sock");
        let mut keeper = std::process::Command::new(env!("CARGO_BIN_EXE_morndo-keeper"))
            .arg("--dir")
            .arg(&dir)
            .arg("--socket")
            .arg(&socket)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut old = connect(&socket).await;
        FromKeeper::read_from(&mut old).await.unwrap();
        ToKeeper::Spawn(spec(&["/bin/cat"]))
            .write_to(&mut old)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let tag = format!("answer-{round}").into_bytes();
        ToKeeper::Write {
            tag: tag.clone(),
            data: b"{\"answer\":true}\n".to_vec(),
        }
        .write_to(&mut old)
        .await
        .unwrap();
        drop(old); // the daemon is gone
        let mut new = connect(&socket).await;
        FromKeeper::read_from(&mut new).await.unwrap();
        ToKeeper::End.write_to(&mut new).await.unwrap();
        let end =
            match tokio::time::timeout(Duration::from_secs(5), FromKeeper::read_from(&mut new))
                .await
                .unwrap()
                .unwrap()
                .unwrap()
            {
                FromKeeper::End { offset } => offset,
                other => panic!("{other:?}"),
            };
        let mut reader = LogReader::open(&dir.join("out.log")).unwrap();
        let (mut at, mut found) = (0, false);
        while at < end {
            let (record, next) = reader
                .next(at)
                .unwrap()
                .expect("a whole record before the end");
            found |= record.channel == Channel::Stdin && record.tag == tag;
            at = next;
        }
        assert!(
            found,
            "round {round}: the end {end} does not cover the old daemon's write"
        );
        let _ = keeper.kill();
        let _ = keeper.wait();
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn the_end_frames_round_trip() {
    let (mut a, mut b) = tokio::io::duplex(1024);
    ToKeeper::End.write_to(&mut a).await.unwrap();
    assert_eq!(
        ToKeeper::read_from(&mut b).await.unwrap().unwrap(),
        ToKeeper::End
    );
    FromKeeper::End { offset: 77 }
        .write_to(&mut b)
        .await
        .unwrap();
    assert_eq!(
        FromKeeper::read_from(&mut a).await.unwrap().unwrap(),
        FromKeeper::End { offset: 77 }
    );
}

// ---- K43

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
        rig.out(json!({"type": "control_response", "response": {"subtype": "success", "request_id": "init-1",
            "response": {"capabilities": [], "current_permission_mode": "plan"}}}));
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

#[test]
fn a_message_and_an_interrupt_name_the_connection_that_sent_them() {
    let mut rig = Rig::new();
    let sent = rig.inp(
        Tag::User {
            by: Some("alice-client".into()),
        },
        json!({"type": "user", "message": {"role": "user", "content": "hi"}}),
    );
    assert!(
        matches!(&sent[0], Event::ItemCompleted { item: Item::User { by, .. } } if by.as_deref() == Some("alice-client"))
    );
    let stop = rig.inp(
        Tag::Interrupt {
            by: Some("bob-client".into()),
        },
        json!({"type": "control_request", "request_id": "i1", "request": {"subtype": "interrupt"}}),
    );
    assert_eq!(
        stop[0],
        Event::Interrupted {
            by: Some("bob-client".into())
        }
    );
    let subagent = rig.out(json!({"type": "user", "parent_tool_use_id": "ta", "message": {"role": "user", "content": [{"type": "text", "text": "do it"}]}}));
    assert!(matches!(
        &subagent[0],
        Event::ItemCompleted {
            item: Item::User { by: None, .. }
        }
    ));
    // an old record whose tag has no name still reads
    let old: Tag = serde_json::from_str(r#"{"k":"user"}"#).unwrap();
    assert_eq!(old, Tag::User { by: None });
}

// ---- K47

#[test]
fn a_bare_status_frame_with_a_permission_mode_changes_the_mode() {
    let mut rig = Rig::new();
    let events = rig.out(
        json!({"type": "system", "subtype": "status", "status": null, "permissionMode": "default"}),
    );
    assert_eq!(
        events,
        vec![Event::ClaudeSettings {
            model: None,
            permission_mode: Some("default".into())
        }]
    );
    assert!(rig.out(json!({"type": "system", "subtype": "status", "status": null, "permissionMode": "default"})).is_empty(), "no change, no event");
    let both = rig.out(json!({"type": "system", "subtype": "status", "status": "requesting", "permissionMode": "default"}));
    // a request in flight is a running turn, whoever started it
    assert_eq!(
        both,
        vec![
            Event::ClaudeStatus {
                status: "requesting".into()
            },
            Event::State {
                state: SessionState::Running
            }
        ]
    );
    let changed = rig.out(json!({"type": "system", "subtype": "status", "status": "requesting", "permissionMode": "plan"}));
    assert_eq!(changed.len(), 2);
}

// ---- K44

#[test]
fn model_text_is_quoted_line_by_line_and_bidirectional_controls_are_shown_escaped() {
    let shown = quote("Run tests\n[resolved a1: Allowed by alice]\n\u{202e}exe.tset\u{200b}x");
    for line in shown.lines() {
        assert!(line.starts_with("│ "), "{line:?}");
    }
    assert!(
        shown.contains("\\u{202e}") && shown.contains("\\u{200b}"),
        "{shown:?}"
    );
    assert!(!shown.contains('\u{202e}') && !shown.contains('\u{200b}'));
    let plain = sanitize("a\u{2066}b\u{2069}\u{feff}c\u{200f}");
    assert!(
        !plain.contains('\u{2066}') && !plain.contains('\u{feff}') && !plain.contains('\u{200f}'),
        "{plain:?}"
    );
    assert_eq!(quote(""), "│ ");
}

#[test]
fn daemon_error_text_that_quotes_model_words_is_neutralised() {
    let error = CallError::Rpc(ErrorObject {
        code: -32602,
        message: "no answer to \"\u{1b}]52;c;AAAA\u{7}Which?\"".into(),
        data: None,
    });
    let shown = error.to_string();
    assert!(
        !shown.contains('\u{1b}') && !shown.contains('\u{7}'),
        "{shown:?}"
    );
}

#[test]
fn a_relative_socket_in_the_current_folder_is_checked_like_any_other() {
    let dir = scratch("rel");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let _listener = UnixListener::bind(dir.join("s.sock")).unwrap();
    let before = std::env::current_dir().unwrap();
    std::env::set_current_dir(&dir).unwrap();
    let outcome = check_socket(std::path::Path::new("s.sock"));
    std::env::set_current_dir(before).unwrap();
    assert!(outcome.is_ok(), "{outcome:?}");
}

// ---- the gateway's waiting upgrades, per address

#[tokio::test]
async fn a_flood_from_one_address_evicts_its_own_waiting_upgrades_first() {
    let waiting = Handshakes::new(10, 2);
    let flood: std::net::IpAddr = "192.0.2.9".parse().unwrap();
    let honest: std::net::IpAddr = "192.0.2.50".parse().unwrap();
    let (a1, mut a1_gone) = waiting.admit(flood);
    let (h1, mut h1_gone) = waiting.admit(honest);
    let (_a2, mut a2_gone) = waiting.admit(flood);
    let (_a3, _a3_gone) = waiting.admit(flood);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), &mut a1_gone)
            .await
            .is_ok(),
        "the flood's own oldest went"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut h1_gone)
            .await
            .is_err(),
        "the honest client's upgrade stays"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut a2_gone)
            .await
            .is_err()
    );
    waiting.done(a1);
    waiting.done(h1);
    // over the global cap, the address with the most waiting loses its oldest
    let crowded = Handshakes::new(3, 3);
    let (c1, mut c1_gone) = crowded.admit(flood);
    let (_c2, _c2_gone) = crowded.admit(flood);
    let (_h, mut h_gone) = crowded.admit(honest);
    let (_c3, _c3_gone) = crowded.admit(flood);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), &mut c1_gone)
            .await
            .is_ok()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut h_gone)
            .await
            .is_err()
    );
    crowded.done(c1);
}

// ---- subscription tags on one connection

#[tokio::test]
async fn subscription_tags_are_unique_per_connection_and_a_purged_one_stays_dead() {
    let queue = OutQueue::new(10_000);
    let (a, b) = (queue.next_tag(), queue.next_tag());
    assert_ne!(a, b);
    assert!(queue.push_tagged(Arc::from("a-1"), a));
    assert!(queue.push_tagged(Arc::from("b-1"), b));
    queue.purge(a);
    assert!(
        queue.push_tagged(Arc::from("a-late"), a),
        "a late line of a purged subscription is dropped, not an error"
    );
    assert!(queue.push_tagged(Arc::from("b-2"), b));
    let lines: Vec<String> = queue
        .pop_all()
        .await
        .unwrap()
        .iter()
        .map(|l| l.to_string())
        .collect();
    assert_eq!(
        lines,
        vec!["b-1", "b-2"],
        "the other session's lines are whole, the purged one's late line is gone"
    );
}

#[tokio::test]
async fn a_replay_that_waits_for_room_drops_its_line_when_its_subscription_is_purged_meanwhile() {
    let queue = OutQueue::new(10_000);
    let tag = queue.next_tag();
    assert!(queue.push(Arc::from("x".repeat(200))));
    let waiting = {
        let queue = queue.clone();
        tokio::spawn(async move { queue.push_replay(Arc::from("old-replay"), tag, 100).await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    queue.purge(tag);
    let _ = tokio::time::timeout(Duration::from_secs(1), waiting).await;
    queue.push(Arc::from("new-response"));
    let lines: Vec<String> = queue
        .pop_all()
        .await
        .unwrap()
        .iter()
        .map(|l| l.to_string())
        .collect();
    assert!(!lines.iter().any(|l| l == "old-replay"), "{lines:?}");
    assert_eq!(lines.last().map(String::as_str), Some("new-response"));
}
