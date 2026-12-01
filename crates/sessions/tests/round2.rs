//! Round 02: turn state from the CLI's own signals, stops, item ids and nesting, compaction, bounded
//! snapshots, and the hardening items. Every frame and name here is made up.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use session_api::*;
use sessions::client::{check_socket, sanitize};
use sessions::daemon::launch::{check_claude_options, child_env, claude_args};
use sessions::daemon::outq::OutQueue;
use sessions::daemon::transport::Handshakes;
use sessions::daemon::validate;
use sessions::engine::claude::{ClaudeEngine, Tag};
use sessions::keeper::log::{Channel, Record};
use sessions::keeper::proto::ToKeeper;
use sessions::projection::{ITEM_TEXT_LIMIT, Projection, SNAPSHOT_BYTES};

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
    fn send(&mut self, uuid: &str, text: &str) -> Vec<Event> {
        self.inp(
            Tag::User { by: None },
            json!({"type": "user", "uuid": uuid, "message": {"role": "user", "content": text}}),
        )
    }
    fn result(&mut self, queued: u64, uuids: &[&str]) -> Vec<Event> {
        self.out(json!({"type": "result", "subtype": "success", "is_error": false, "total_cost_usd": 0.0, "duration_ms": 1, "num_turns": 1,
            "usage": {}, "permission_denials": [], "queued_turn_count": queued, "user_message_uuids": uuids}))
    }
    fn state(events: &[Event]) -> Option<SessionState> {
        events.iter().rev().find_map(|e| {
            if let Event::State { state } = e {
                Some(*state)
            } else {
                None
            }
        })
    }
}

fn item_ids(events: &[Event]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| {
            if let Event::ItemCompleted { item } = e {
                Some(item.id().to_owned())
            } else {
                None
            }
        })
        .collect()
}

#[test]
fn a_session_is_idle_when_the_cli_says_no_turn_runs_and_none_is_queued() {
    let mut rig = Rig::new();
    rig.send("u1", "first");
    rig.send("u2", "second");
    rig.send("u3", "third");
    // the CLI folded u2 into the running turn and merged u3 into one queued turn
    let first = rig.result(1, &["u1", "u2"]);
    assert_eq!(
        Rig::state(&first),
        None,
        "one turn is still queued: the session stays running"
    );
    assert!(rig.engine.turn_running());
    let second = rig.result(0, &["u3"]);
    assert_eq!(Rig::state(&second), Some(SessionState::Idle));
    assert!(!rig.engine.turn_running());
}

#[test]
fn two_sends_that_ran_as_one_turn_do_not_leave_the_session_running() {
    let mut rig = Rig::new();
    rig.send("u1", "a");
    rig.send("u2", "b");
    let done = rig.result(0, &["u1", "u2"]);
    assert_eq!(Rig::state(&done), Some(SessionState::Idle));
    // a result without the CLI's counters falls back to one result per send
    let mut old = Rig::new();
    old.inp(
        Tag::User { by: None },
        json!({"type": "user", "message": {"role": "user", "content": "x"}}),
    );
    let done = old.out(json!({"type": "result", "subtype": "success", "is_error": false}));
    assert_eq!(Rig::state(&done), Some(SessionState::Idle));
}

#[test]
fn only_a_turn_that_did_not_complete_is_resumed() {
    let mut finished = Rig::new();
    finished.send("u1", "a");
    finished.result(0, &["u1"]);
    finished.feed(Record::new(
        Channel::Exit,
        vec![],
        r#"{"code":0,"signal":null}"#,
    ));
    assert!(!finished.engine.turn_interrupted());

    let mut cut = Rig::new();
    cut.send("u1", "a");
    cut.out(json!({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "m1"}}}));
    cut.feed(Record::new(
        Channel::Exit,
        vec![],
        r#"{"code":3,"signal":null}"#,
    ));
    assert!(cut.engine.turn_interrupted());

    let mut aborted = Rig::new();
    aborted.send("u1", "a");
    aborted.out(json!({"type": "result", "subtype": "error_during_execution", "is_error": true, "terminal_reason": "aborted_tools",
        "queued_turn_count": 0, "user_message_uuids": ["u1"]}));
    aborted.feed(Record::new(
        Channel::Exit,
        vec![],
        r#"{"code":1,"signal":null}"#,
    ));
    assert!(
        aborted.engine.turn_interrupted(),
        "a turn a stop aborted is the one the flag resumes"
    );
}

#[test]
fn a_stop_the_runtime_asked_for_cancels_open_actions_even_when_the_cli_withdraws_them() {
    let mut rig = Rig::new();
    rig.send("u1", "go");
    rig.out(json!({"type": "control_request", "request_id": "q1", "request": {"subtype": "can_use_tool", "tool_name": "ExitPlanMode",
        "tool_use_id": "t1", "input": {"plan": "p"}}}));
    rig.feed(Record::new(Channel::CloseStdin, b"stop".to_vec(), vec![]));
    let events = rig.out(json!({"type": "control_cancel_request", "request_id": "q1"}));
    assert_eq!(
        events[0],
        Event::ActionResolved {
            action_id: "q1".into(),
            resolution: Resolution::Cancelled,
            by: None
        }
    );
    // without a stop it is still the CLI's own withdrawal
    let mut plain = Rig::new();
    plain.out(json!({"type": "control_request", "request_id": "q2", "request": {"subtype": "can_use_tool", "tool_name": "Write", "tool_use_id": "t2", "input": {}}}));
    let events = plain.out(json!({"type": "control_cancel_request", "request_id": "q2"}));
    assert_eq!(
        events[0],
        Event::ActionResolved {
            action_id: "q2".into(),
            resolution: Resolution::Withdrawn,
            by: None
        }
    );
}

#[test]
fn interleaved_messages_get_ids_from_their_own_block_counts() {
    let mut rig = Rig::new();
    rig.send("u1", "go");
    let frame = |id: &str, parent: &str, block: Value| json!({"type": "assistant", "parent_tool_use_id": parent, "message": {"id": id, "content": [block]}});
    let mut ids = Vec::new();
    for (id, parent, block) in [
        (
            "a1",
            "ta",
            json!({"type": "thinking", "thinking": "a first"}),
        ),
        (
            "b1",
            "tb",
            json!({"type": "thinking", "thinking": "b first"}),
        ),
        (
            "a1",
            "ta",
            json!({"type": "tool_use", "id": "r1", "name": "Read", "input": {}}),
        ),
        ("b1", "tb", json!({"type": "text", "text": "done b"})),
    ] {
        ids.extend(item_ids(&rig.out(frame(id, parent, block))));
    }
    assert_eq!(ids, vec!["a1:0", "b1:0", "a1:1", "b1:1"]);
    // a subagent frame landing between two blocks of the main message does not renumber it
    let mut main = Rig::new();
    let mut got = item_ids(&main.out(json!({"type": "assistant", "parent_tool_use_id": null, "message": {"id": "m1", "content": [{"type": "thinking", "thinking": "x"}]}})));
    got.extend(item_ids(&main.out(json!({"type": "assistant", "parent_tool_use_id": "ta", "message": {"id": "s1", "content": [{"type": "text", "text": "sub"}]}}))));
    got.extend(item_ids(&main.out(json!({"type": "assistant", "parent_tool_use_id": null, "message": {"id": "m1", "content": [{"type": "text", "text": "y"}]}}))));
    assert_eq!(got, vec!["m1:0", "s1:0", "m1:1"]);
}

#[test]
fn items_name_their_parent_and_a_subagents_prompt_is_a_user_item() {
    let mut rig = Rig::new();
    let events = rig.out(json!({"type": "user", "parent_tool_use_id": "ta", "message": {"role": "user", "content": [{"type": "text", "text": "Look up the price."}]}}));
    match &events[0] {
        Event::ItemCompleted {
            item:
                Item::User {
                    by: None,
                    text,
                    parent_tool_use_id,
                    ..
                },
        } => {
            assert_eq!(text, "Look up the price.");
            assert_eq!(parent_tool_use_id.as_deref(), Some("ta"));
        }
        other => panic!("{other:?}"),
    }
    let events = rig.out(json!({"type": "user", "parent_tool_use_id": "ta", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "r1", "content": "ok"}]}}));
    assert!(
        matches!(&events[0], Event::ItemCompleted { item: Item::ToolResult { parent_tool_use_id, .. } } if parent_tool_use_id.as_deref() == Some("ta"))
    );
    let main = rig.out(json!({"type": "assistant", "parent_tool_use_id": null, "message": {"id": "m9", "content": [{"type": "text", "text": "hi"}]}}));
    assert!(matches!(
        &main[0],
        Event::ItemCompleted {
            item: Item::Assistant {
                parent_tool_use_id: None,
                ..
            }
        }
    ));
    let action = rig.out(json!({"type": "control_request", "request_id": "q1", "request": {"subtype": "can_use_tool", "tool_name": "Read",
        "tool_use_id": "t1", "input": {}, "agent_id": "agent-price"}}));
    assert!(action.iter().any(|e| matches!(e, Event::ActionRequested { action } if action.agent_id.as_deref() == Some("agent-price"))));
}

#[test]
fn a_compaction_is_one_item_and_command_tags_are_stripped() {
    let mut rig = Rig::new();
    assert!(rig.out(json!({"type": "system", "subtype": "compact_boundary", "compact_metadata": {"trigger": "manual", "pre_tokens": 10}})).is_empty());
    let events = rig.out(json!({"type": "user", "isSynthetic": true, "parent_tool_use_id": null, "message": {"role": "user", "content": [{"type": "text",
        "text": "This session is being continued from a previous conversation that ran out of context.\n\nSummary: a price list."}]}}));
    match &events[0] {
        Event::ItemCompleted {
            item: Item::Compaction { trigger, text, .. },
        } => {
            assert_eq!(trigger, "manual");
            assert!(text.contains("price list"));
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(events.len(), 1);
    let tagged = rig.out(json!({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "<local-command-stdout>Compacted </local-command-stdout>"}]}}));
    assert!(
        matches!(&tagged[0], Event::ItemCompleted { item: Item::Notice { text, .. } } if text == "Compacted")
    );
    let named = rig.out(json!({"type": "user", "message": {"role": "user", "content": [{"type": "text",
        "text": "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>"}]}}));
    assert!(
        matches!(&named[0], Event::ItemCompleted { item: Item::Notice { text, .. } } if text == "/compact")
    );
}

fn base_info() -> SessionInfo {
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

fn result_item(i: usize, text: String) -> Item {
    Item::ToolResult {
        item_id: format!("result:{i}"),
        tool_use_id: format!("t{i}"),
        text,
        is_error: false,
        parent_tool_use_id: None,
        truncated: false,
    }
}

fn filled(count: usize, size: usize) -> Projection {
    let mut projection = Projection::new(base_info());
    for i in 0..count {
        let envelope = EventEnvelope {
            session_id: "s1".into(),
            seq: i as u64 + 1,
            at: Timestamp::now(),
            event: Event::ItemCompleted {
                item: result_item(i, "x".repeat(size)),
            },
        };
        projection.apply(&envelope);
    }
    projection
}

#[test]
fn a_snapshot_is_bounded_cuts_big_items_and_says_older_items_exist() {
    let projection = filled(45, 1024 * 1024);
    let snapshot = projection.snapshot();
    let size = serde_json::to_string(&snapshot).unwrap().len();
    assert!(size <= SNAPSHOT_BYTES + 64 * 1024, "{size}");
    assert!(snapshot.older_items);
    assert!(!snapshot.items.is_empty());
    for item in &snapshot.items {
        let Item::ToolResult {
            text, truncated, ..
        } = item
        else {
            panic!()
        };
        assert!(text.len() <= ITEM_TEXT_LIMIT);
        assert!(*truncated);
    }
    assert_eq!(
        snapshot.items.last().unwrap().id(),
        "result:44",
        "the newest items are the ones kept"
    );
    let small = filled(3, 100).snapshot();
    assert!(!small.older_items);
    assert_eq!(small.items.len(), 3);
    assert!(matches!(
        &small.items[0],
        Item::ToolResult {
            truncated: false,
            ..
        }
    ));
}

#[test]
fn history_pages_back_oldest_first_and_item_returns_one_whole() {
    let projection = filled(45, 1024 * 1024);
    let (page, more) = projection.history(Some("result:40"), 20);
    assert_eq!(
        page.iter()
            .map(Item::id)
            .collect::<Vec<_>>()
            .first()
            .copied(),
        Some("result:20")
    );
    assert_eq!(page.last().unwrap().id(), "result:39");
    assert!(more);
    assert!(page.iter().all(|i| matches!(
        i,
        Item::ToolResult {
            truncated: true,
            ..
        }
    )));
    let (first, more) = projection.history(Some("result:5"), 20);
    assert_eq!(first.len(), 5);
    assert!(!more);
    let (tail, _) = projection.history(None, 3);
    assert_eq!(
        tail.iter().map(Item::id).collect::<Vec<_>>(),
        vec!["result:42", "result:43", "result:44"]
    );
    let whole = projection.item("result:7").unwrap();
    let Item::ToolResult {
        text, truncated, ..
    } = whole
    else {
        panic!()
    };
    assert_eq!(text.len(), 1024 * 1024);
    assert!(!truncated);
    assert!(projection.item("nope").is_none());
}

#[test]
fn a_tag_of_any_length_survives_the_log_and_the_frames() {
    let tag = vec![b'm'; 70_000];
    let record = Record::new(Channel::Stdin, tag.clone(), "data");
    assert_eq!(Record::decode(&record.encode()).unwrap().0, record);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (mut a, mut b) = tokio::io::duplex(1 << 20);
        let frame = ToKeeper::Write {
            tag: tag.clone(),
            data: b"x".to_vec(),
        };
        frame.write_to(&mut a).await.unwrap();
        assert_eq!(ToKeeper::read_from(&mut b).await.unwrap().unwrap(), frame);
    });
}

#[tokio::test]
async fn purging_a_replays_lines_leaves_everything_else_in_order() {
    let queue = OutQueue::new(10_000);
    assert!(queue.push(Arc::from("live-1")));
    assert!(queue.push_tagged(Arc::from("replay-1"), 5));
    assert!(queue.push_tagged(Arc::from("other-replay"), 6));
    assert!(queue.push_tagged(Arc::from("replay-2"), 5));
    assert!(queue.push(Arc::from("live-2")));
    queue.purge(5);
    let lines: Vec<String> = queue
        .pop_all()
        .await
        .unwrap()
        .iter()
        .map(|l| l.to_string())
        .collect();
    assert_eq!(lines, vec!["live-1", "other-replay", "live-2"]);
}

#[test]
fn tool_rules_and_directories_that_start_with_a_dash_are_refused_and_flags_are_single_arguments() {
    let bad = |options: ClaudeOptions| check_claude_options(&options).is_err();
    assert!(bad(ClaudeOptions {
        allowed_tools: Some(vec!["Read".into(), "--permission-mode".into()]),
        ..Default::default()
    }));
    assert!(bad(ClaudeOptions {
        disallowed_tools: Some(vec!["-x".into()]),
        ..Default::default()
    }));
    assert!(bad(ClaudeOptions {
        add_dirs: Some(vec!["--settings=/tmp/x".into()]),
        ..Default::default()
    }));
    let fine = ClaudeOptions {
        allowed_tools: Some(vec!["Bash(git *)".into(), "Read".into()]),
        add_dirs: Some(vec!["/tmp/example".into()]),
        model: Some("sonnet".into()),
        ..Default::default()
    };
    assert!(check_claude_options(&fine).is_ok());
    let args = claude_args("sid", false, &fine);
    assert!(args.contains(&"--allowedTools=Bash(git *)".to_owned()));
    assert!(args.contains(&"--allowedTools=Read".to_owned()));
    assert!(args.contains(&"--add-dir=/tmp/example".to_owned()));
    assert!(args.contains(&"--model=sonnet".to_owned()));
    assert!(args.contains(&"--session-id=sid".to_owned()));
    assert!(
        !args
            .iter()
            .any(|a| a == "--allowedTools" || a == "--add-dir")
    );
}

#[test]
fn an_environment_value_that_is_not_utf8_is_skipped_instead_of_panicking() {
    let vars = vec![
        (OsString::from("GOOD"), OsString::from("1")),
        (
            OsString::from("BAD"),
            OsString::from_vec(vec![0x66, 0xff, 0x6f]),
        ),
        (OsString::from_vec(vec![0xfe]), OsString::from("x")),
    ];
    let mut extra = BTreeMap::new();
    extra.insert("EXTRA".to_owned(), "2".to_owned());
    let env = child_env(vars, &extra);
    assert_eq!(env.get("GOOD").map(String::as_str), Some("1"));
    assert_eq!(env.get("EXTRA").map(String::as_str), Some("2"));
    assert!(!env.contains_key("BAD") && env.len() == 2);
}

#[test]
fn models_and_permission_modes_are_validated() {
    assert!(validate::model("sonnet").is_ok());
    assert!(validate::model(&"m".repeat(200)).is_ok());
    assert!(validate::model(&"m".repeat(201)).is_err());
    assert!(validate::model("a\nb").is_err());
    assert!(validate::model("  ").is_err());
    for mode in [
        "default",
        "acceptEdits",
        "auto",
        "bypassPermissions",
        "manual",
        "dontAsk",
        "plan",
    ] {
        assert!(validate::permission_mode(mode).is_ok(), "{mode}");
    }
    assert!(validate::permission_mode("everything").is_err());
}

#[test]
fn timestamps_have_a_fixed_three_digit_fraction_so_text_order_is_time_order() {
    let whole = Timestamp::from_unix(1_796_043_600.0).unwrap();
    let half = Timestamp::from_unix(1_796_043_600.5).unwrap();
    let ms = Timestamp::from_unix(1_796_043_600.123).unwrap();
    assert_eq!(whole.as_str(), "2026-11-30T13:00:00.000Z");
    assert_eq!(half.as_str(), "2026-11-30T13:00:00.500Z");
    let mut sorted = vec![half.clone(), ms.clone(), whole.clone()];
    sorted.sort();
    assert_eq!(sorted, vec![whole, ms, half]);
    assert_eq!(
        Timestamp::from_millis(1_796_043_600_001).unwrap().as_str(),
        "2026-11-30T13:00:00.001Z"
    );
}

#[test]
fn a_token_file_others_can_read_is_refused() {
    let dir = std::env::temp_dir().join(format!(
        "mt-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("token");
    std::fs::write(&file, "0123456789abcdef0123").unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
    let error = sessions::daemon::read_token(&file).unwrap_err().to_string();
    assert!(error.contains("mode"), "{error}");
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        sessions::daemon::read_token(&file).unwrap(),
        "0123456789abcdef0123"
    );
    std::fs::write(&file, "short").unwrap();
    assert!(sessions::daemon::read_token(&file).is_err());
}

#[tokio::test]
async fn the_oldest_connection_waiting_for_its_upgrade_gives_way_to_a_new_one() {
    let waiting = Handshakes::new(2, 2);
    let ip: std::net::IpAddr = "192.0.2.1".parse().unwrap();
    let (first, mut first_cancel) = waiting.admit(ip);
    let (second, mut second_cancel) = waiting.admit(ip);
    let (third, mut third_cancel) = waiting.admit(ip);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), &mut first_cancel)
            .await
            .is_ok(),
        "the oldest was told to go"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut second_cancel)
            .await
            .is_err()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut third_cancel)
            .await
            .is_err()
    );
    waiting.done(second);
    waiting.done(third);
    waiting.done(first);
    assert_eq!(waiting.len(), 0);
}

#[test]
fn text_for_a_person_has_its_escape_codes_neutralised() {
    let shown =
        sanitize("ok \u{1b}[31mred\u{1b}[0m \u{1b}]52;c;AAAA\u{7} line\nnext\ttab \u{9b}x 漢字");
    assert!(
        !shown.contains('\u{1b}') && !shown.contains('\u{7}') && !shown.contains('\u{9b}'),
        "{shown:?}"
    );
    assert!(
        shown.contains('\n')
            && shown.contains('\t')
            && shown.contains("漢字")
            && shown.contains("red")
    );
}

#[test]
fn a_socket_in_a_directory_others_can_write_is_refused() {
    use std::os::unix::net::UnixListener;
    let dir = PathBufExt::fresh("sock");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let socket = dir.join("s.sock");
    let _listener = UnixListener::bind(&socket).unwrap();
    assert!(check_socket(&socket).is_ok());
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();
    let error = check_socket(&socket).unwrap_err();
    assert!(
        error.contains("mode") || error.contains("writable"),
        "{error}"
    );
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let plain = dir.join("plain");
    std::fs::write(&plain, "x").unwrap();
    assert!(
        check_socket(&plain).is_err(),
        "a regular file is not a socket"
    );
}

struct PathBufExt;
impl PathBufExt {
    fn fresh(name: &str) -> std::path::PathBuf {
        let dir = std::path::PathBuf::from("/tmp").join(format!(
            "mr2-{}-{name}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
