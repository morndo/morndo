//! Claude Code frames to events, the checkpoint, the answer mapping and the snapshot projection.
//! Every frame here has the shape Claude Code 2.1.332 writes; every name and value is made up.

use serde_json::{Value, json};
use session_api::*;
use sessions::engine::answer::{AnswerError, map_answer};
use sessions::engine::claude::{ClaudeEngine, Obligation, Tag};
use sessions::keeper::log::{Channel, Record};
use sessions::projection::Projection;

struct Rig {
    engine: ClaudeEngine,
    offset: u64,
}

impl Rig {
    fn new() -> Self {
        Self {
            engine: ClaudeEngine::new(1),
            offset: 0,
        }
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
    fn handshake(&mut self) -> Vec<Event> {
        self.inp(Tag::Init, json!({"type": "control_request", "request_id": "init-1", "request": {"subtype": "initialize"}}));
        self.out(json!({"type": "control_response", "response": {"subtype": "success", "request_id": "init-1", "response": {
            "account": {"email": "someone@example.test", "organization": "Example Org", "subscriptionType": "Max Plan"},
            "models": [{"value": "sonnet", "displayName": "Sonnet"}],
            "current_permission_mode": "default", "capabilities": ["cap_a"], "claude_code_version": "2.1.0-test"}}}))
    }
    fn user(&mut self, text: &str) -> Vec<Event> {
        self.inp(
            Tag::User { by: None },
            json!({"type": "user", "message": {"role": "user", "content": text}}),
        )
    }
}

fn permission_frame(id: &str) -> Value {
    json!({"type": "control_request", "request_id": id, "request": {
        "subtype": "can_use_tool", "tool_name": "Write", "display_name": "Write", "description": "notes/a.txt",
        "input": {"file_path": "/work/notes/a.txt", "content": "x"}, "tool_use_id": "toolu_1",
        "permission_suggestions": [{"type": "addRules", "rules": [{"toolName": "Write", "ruleContent": "notes/**"}], "behavior": "allow", "destination": "session"}],
        "decision_reason": "\u{1b}[1mWrites a file\u{1b}[0m", "default_to_no": true, "suppress_always_allow_rule": true}})
}

fn question_frame(id: &str) -> Value {
    json!({"type": "control_request", "request_id": id, "request": {
        "subtype": "can_use_tool", "tool_name": "AskUserQuestion", "display_name": "AskUserQuestion", "tool_use_id": "toolu_2",
        "requires_user_interaction": true,
        "input": {"questions": [
            {"question": "Which name?", "header": "Name", "options": [{"label": "alpha", "description": "first"}, {"label": "beta", "description": "second"}], "multiSelect": false},
            {"question": "Which parts?", "header": "Parts", "options": [{"label": "a", "description": "A"}, {"label": "b", "description": "B"}], "multiSelect": true}]}}})
}

fn plan_frame(id: &str) -> Value {
    json!({"type": "control_request", "request_id": id, "request": {
        "subtype": "can_use_tool", "tool_name": "ExitPlanMode", "display_name": "ExitPlanMode", "tool_use_id": "toolu_3",
        "input": {"plan": "# Plan\n\n- one"}}})
}

fn action_of(events: &[Event]) -> PendingAction {
    events
        .iter()
        .find_map(|e| {
            if let Event::ActionRequested { action } = e {
                Some(action.clone())
            } else {
                None
            }
        })
        .expect("an action.requested event")
}

fn wire(events: &[Event]) -> String {
    serde_json::to_string(events).unwrap()
}

#[test]
fn the_handshake_keeps_the_plan_and_drops_the_account() {
    let mut rig = Rig::new();
    let events = rig.handshake();
    assert_eq!(
        events,
        vec![
            Event::ClaudeReady {
                claude_code_version: Some("2.1.0-test".into()),
                capabilities: vec!["cap_a".into()],
                models: vec![ServerModel {
                    value: "sonnet".into(),
                    display_name: Some("Sonnet".into())
                }],
                subscription_type: Some("Max Plan".into()),
                permission_mode: Some("default".into()),
            },
            Event::State {
                state: SessionState::Idle
            },
        ]
    );
    let text = wire(&events);
    assert!(!text.contains("someone@example.test") && !text.contains("Example Org"));
}

#[test]
fn a_plain_turn_becomes_items_and_a_result() {
    let mut rig = Rig::new();
    rig.handshake();
    let sent = rig.user("hello");
    assert!(
        matches!(&sent[0], Event::ItemCompleted { item: Item::User { text, .. } } if text == "hello")
    );
    assert_eq!(
        sent[1],
        Event::State {
            state: SessionState::Running
        }
    );
    let init = rig.out(json!({"type": "system", "subtype": "init", "model": "m-1", "permissionMode": "default", "claude_code_version": "2.1.0-test",
        "capabilities": ["cap_a"], "tools": ["Bash", "Write"], "mcp_servers": [{"name": "docs", "status": "connected"}]}));
    assert_eq!(
        init,
        vec![Event::ClaudeInit {
            model: "m-1".into(),
            permission_mode: "default".into(),
            claude_code_version: "2.1.0-test".into(),
            capabilities: vec!["cap_a".into()],
            tools: vec!["Bash".into(), "Write".into()],
            mcp_servers: vec![McpServer {
                name: "docs".into(),
                status: "connected".into()
            }],
            subscription_type: Some("Max Plan".into()),
        }]
    );
    assert_eq!(
        rig.out(json!({"type": "system", "subtype": "status", "status": "requesting"})),
        vec![Event::ClaudeStatus {
            status: "requesting".into()
        }]
    );
    assert!(rig.out(json!({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "msg_1", "role": "assistant"}}})).is_empty());
    let started = rig.out(json!({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}}));
    assert_eq!(
        started,
        vec![Event::ItemStarted {
            item_id: "msg_1:0".into(),
            kind: ItemKind::Assistant
        }]
    );
    let delta = rig.out(json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Hel"}}}));
    assert_eq!(
        delta,
        vec![Event::ItemDelta {
            item_id: "msg_1:0".into(),
            text: "Hel".into()
        }]
    );
    let done = rig.out(json!({"type": "assistant", "message": {"id": "msg_1", "role": "assistant", "content": [{"type": "text", "text": "Hello"}]}}));
    assert_eq!(
        done,
        vec![Event::ItemCompleted {
            item: Item::Assistant {
                parent_tool_use_id: None,
                truncated: false,
                item_id: "msg_1:0".into(),
                text: "Hello".into(),
                complete: true
            }
        }]
    );
    let result = rig.out(json!({"type": "result", "subtype": "success", "is_error": false, "result": "Hello", "total_cost_usd": 0.0123, "duration_ms": 1234,
        "num_turns": 1, "usage": {"output_tokens": 42}, "permission_denials": [], "terminal_reason": "completed"}));
    assert_eq!(
        result,
        vec![
            Event::TurnCompleted {
                is_error: false,
                subtype: "success".into(),
                result: Some("Hello".into()),
                terminal_reason: Some("completed".into()),
                cost_usd: 0.0123,
                duration_ms: 1234,
                num_turns: 1,
                usage: json!({"output_tokens": 42}),
                denials: vec![],
            },
            Event::State {
                state: SessionState::Idle
            },
        ]
    );
}

#[test]
fn one_block_per_assistant_frame_still_numbers_blocks_in_order() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("go");
    let thinking = rig.out(json!({"type": "assistant", "message": {"id": "msg_9", "content": [{"type": "thinking", "thinking": "hmm", "signature": "x"}]}}));
    assert!(
        matches!(&thinking[0], Event::ItemCompleted { item: Item::Thinking { item_id, text, .. } } if item_id == "msg_9:0" && text == "hmm")
    );
    let tool = rig.out(json!({"type": "assistant", "message": {"id": "msg_9", "content": [{"type": "tool_use", "id": "toolu_7", "name": "Read", "input": {"file_path": "/work/a"}}]}}));
    assert_eq!(
        tool,
        vec![Event::ItemCompleted {
            item: Item::ToolUse {
                parent_tool_use_id: None,
                truncated: false,
                item_id: "msg_9:1".into(),
                tool_name: "Read".into(),
                tool_use_id: "toolu_7".into(),
                input: json!({"file_path": "/work/a"})
            }
        }]
    );
    let other = rig.out(json!({"type": "assistant", "message": {"id": "msg_10", "content": [{"type": "text", "text": "ok"}]}}));
    assert!(
        matches!(&other[0], Event::ItemCompleted { item: Item::Assistant { item_id, .. } } if item_id == "msg_10:0")
    );
}

#[test]
fn tool_results_and_interrupt_notices_come_from_user_frames() {
    let mut rig = Rig::new();
    rig.handshake();
    let result = rig.out(json!({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_7", "content": "done", "is_error": false}]}}));
    assert!(
        matches!(&result[0], Event::ItemCompleted { item: Item::ToolResult { tool_use_id, text, is_error, .. } } if tool_use_id == "toolu_7" && text == "done" && !is_error)
    );
    let blocks = rig.out(json!({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_8", "is_error": true, "content": [{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]}]}}));
    assert!(
        matches!(&blocks[0], Event::ItemCompleted { item: Item::ToolResult { text, is_error, .. } } if text == "a\nb" && *is_error)
    );
    let notice = rig.out(json!({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}}));
    assert!(
        matches!(&notice[0], Event::ItemCompleted { item: Item::Notice { text, .. } } if text == "[Request interrupted by user]")
    );
}

#[test]
fn a_permission_request_is_a_pending_action_and_the_session_waits() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("write");
    let events = rig.out(permission_frame("req-1"));
    let action = action_of(&events);
    assert_eq!(action.action_id, "req-1");
    assert_eq!(action.kind, ActionKind::Permission);
    assert_eq!(
        (
            action.tool_name.as_str(),
            action.title.as_str(),
            action.tool_use_id.as_str()
        ),
        ("Write", "Write", "toolu_1")
    );
    assert_eq!(action.description.as_deref(), Some("notes/a.txt"));
    assert_eq!(
        action.reason.as_deref(),
        Some("Writes a file"),
        "escape codes are stripped"
    );
    assert_eq!(action.default_to_no, Some(true));
    assert_eq!(action.suppress_always_allow, Some(true));
    assert_eq!(action.suggestions.as_ref().map(Vec::len), Some(1));
    assert_eq!(action.input["content"], "x");
    assert_eq!(
        events.last(),
        Some(&Event::State {
            state: SessionState::Waiting
        })
    );
    let second = rig.out(question_frame("req-2"));
    assert!(
        !second.iter().any(|e| matches!(e, Event::State { .. })),
        "already waiting"
    );
}

#[test]
fn questions_and_plans_are_read_from_the_input() {
    let mut rig = Rig::new();
    rig.handshake();
    let question = action_of(&rig.out(question_frame("req-2")));
    assert_eq!(question.kind, ActionKind::Question);
    let questions = question.questions.expect("questions");
    assert_eq!(questions.len(), 2);
    assert_eq!(questions[0].header.as_deref(), Some("Name"));
    assert!(questions[1].multi_select);
    assert_eq!(questions[0].options[1].label, "beta");
    assert_eq!(question.requires_user_interaction, Some(true));
    let plan = action_of(&rig.out(plan_frame("req-3")));
    assert_eq!(plan.kind, ActionKind::Plan);
    assert_eq!(plan.plan.as_deref(), Some("# Plan\n\n- one"));
}

#[test]
fn an_answer_the_runtime_wrote_resolves_the_action_for_everyone() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("write");
    rig.out(permission_frame("req-1"));
    let events = rig.inp(
        Tag::Answer { action_id: "req-1".into(), resolution: Resolution::Allowed, by: Some("mac".into()) },
        json!({"type": "control_response", "response": {"subtype": "success", "request_id": "req-1", "response": {"behavior": "allow"}}}),
    );
    assert_eq!(
        events[0],
        Event::ActionResolved {
            action_id: "req-1".into(),
            resolution: Resolution::Allowed,
            by: Some("mac".into())
        }
    );
    assert_eq!(
        events[1],
        Event::State {
            state: SessionState::Running
        }
    );
}

#[test]
fn a_withdrawn_request_resolves_as_withdrawn_and_an_unknown_one_is_ignored() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("write");
    rig.out(permission_frame("req-1"));
    let events = rig.out(json!({"type": "control_cancel_request", "request_id": "req-1"}));
    assert_eq!(
        events[0],
        Event::ActionResolved {
            action_id: "req-1".into(),
            resolution: Resolution::Withdrawn,
            by: None
        }
    );
    assert!(
        rig.out(json!({"type": "control_cancel_request", "request_id": "nope"}))
            .is_empty()
    );
}

#[test]
fn an_unsupported_control_request_is_noticed_and_answered_once() {
    let mut rig = Rig::new();
    rig.handshake();
    let events = rig.out(json!({"type": "control_request", "request_id": "req-9", "request": {"subtype": "elicitation", "message": "?"}}));
    assert!(
        matches!(&events[0], Event::Notice { level: NoticeLevel::Warn, text } if text.contains("elicitation"))
    );
    let owed = rig.engine.obligations();
    assert_eq!(
        owed,
        vec![Obligation::ReplyUnsupported {
            request_id: "req-9".into(),
            subtype: "elicitation".into()
        }]
    );
    let (tag, line) = owed[0].line();
    let reply: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(reply["type"], "control_response");
    assert_eq!(reply["response"]["subtype"], "error");
    assert_eq!(reply["response"]["request_id"], "req-9");
    assert!(
        reply["response"]["error"]
            .as_str()
            .unwrap()
            .contains("elicitation")
    );
    rig.feed(Record::new(Channel::Stdin, tag.encode(), line));
    assert!(
        rig.engine.obligations().is_empty(),
        "once written it is not owed again"
    );
}

#[test]
fn a_fresh_engine_owes_the_initialize_request() {
    let mut rig = Rig::new();
    let owed = rig.engine.obligations();
    assert_eq!(owed.len(), 1);
    assert!(matches!(&owed[0], Obligation::Initialize { .. }));
    let (tag, line) = owed[0].line();
    let frame: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(frame["type"], "control_request");
    assert_eq!(frame["request"]["subtype"], "initialize");
    rig.feed(Record::new(Channel::Stdin, tag.encode(), line));
    assert!(rig.engine.obligations().is_empty());
}

#[test]
fn unknown_frames_lines_that_are_not_json_and_stderr_are_notices() {
    let mut rig = Rig::new();
    rig.handshake();
    let garbage = rig.feed(Record::new(Channel::Stdout, vec![], "this is not json\n"));
    assert!(
        matches!(&garbage[0], Event::Notice { level: NoticeLevel::Warn, text } if text.contains("not JSON"))
    );
    let unknown = rig.out(json!({"type": "something_new", "payload": 1}));
    assert!(
        matches!(&unknown[0], Event::Notice { level: NoticeLevel::Info, text } if text.contains("something_new"))
    );
    let stderr = rig.feed(Record::new(
        Channel::Stderr,
        vec![],
        "a warning on stderr\n",
    ));
    assert!(
        matches!(&stderr[0], Event::Notice { level: NoticeLevel::Info, text } if text.contains("a warning on stderr"))
    );
    assert!(
        rig.out(json!({"type": "system", "subtype": "hook_started"}))
            .is_empty(),
        "known frames with no meaning for clients are quiet"
    );
}

#[test]
fn rate_limits_and_retries_are_events() {
    let mut rig = Rig::new();
    rig.handshake();
    let limit = rig.out(json!({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed_warning", "resetsAt": 1796043600, "rateLimitType": "seven_day",
        "unifiedWindows": {"seven_day": {"utilization": 0.81, "resetsAt": 1796043600, "status": "allowed_warning"}}}}));
    match &limit[0] {
        Event::ClaudeRateLimit {
            status,
            rate_limit_type,
            utilization,
            resets_at,
            windows,
        } => {
            assert_eq!(status, "allowed_warning");
            assert_eq!(rate_limit_type.as_deref(), Some("seven_day"));
            assert_eq!(*utilization, Some(0.81));
            assert_eq!(
                resets_at.as_ref().map(Timestamp::as_str),
                Some("2026-11-30T13:00:00.000Z")
            );
            assert_eq!(windows.len(), 1);
        }
        other => panic!("{other:?}"),
    }
    let retry = rig.out(json!({"type": "system", "subtype": "api_retry", "attempt": 1, "max_retries": 10, "retry_delay_ms": 500, "error_status": 529, "error": "overloaded"}));
    // a retry is a request in flight: the turn runs, whoever started it
    assert_eq!(
        retry,
        vec![
            Event::ClaudeRetry {
                attempt: 1,
                max_retries: 10,
                delay_ms: 500,
                error_status: Some(529),
                error: Some("overloaded".into())
            },
            Event::State {
                state: SessionState::Running
            }
        ]
    );
}

#[test]
fn an_exit_cancels_open_actions_and_remembers_an_unfinished_turn() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("ask");
    rig.out(question_frame("req-2"));
    let exit = rig.feed(Record::new(
        Channel::Exit,
        vec![],
        r#"{"code":3,"signal":null}"#,
    ));
    assert_eq!(
        exit[0],
        Event::ActionResolved {
            action_id: "req-2".into(),
            resolution: Resolution::Cancelled,
            by: None
        }
    );
    assert_eq!(
        exit[1],
        Event::Exited {
            code: Some(3),
            signal: None
        }
    );
    assert_eq!(
        exit[2],
        Event::State {
            state: SessionState::Exited
        }
    );
    assert!(rig.engine.turn_interrupted());

    let mut clean = Rig::new();
    clean.handshake();
    clean.user("hi");
    clean.out(json!({"type": "result", "subtype": "success", "is_error": false, "total_cost_usd": 0.0, "duration_ms": 1, "num_turns": 1, "usage": {}, "permission_denials": []}));
    clean.feed(Record::new(
        Channel::Exit,
        vec![],
        r#"{"code":0,"signal":null}"#,
    ));
    assert!(!clean.engine.turn_interrupted());
}

#[test]
fn a_checkpoint_carries_a_half_streamed_message_across_a_restart() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("go");
    rig.out(json!({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "msg_5"}}}));
    rig.out(json!({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}}));
    let saved = serde_json::to_value(rig.engine.checkpoint()).unwrap();
    let mut revived = ClaudeEngine::restore(serde_json::from_value(saved).unwrap());
    let record = Record::new(
        Channel::Stdout,
        vec![],
        format!(
            "{}\n",
            json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "x"}}})
        ),
    );
    let events = revived.feed(500, &record, &Timestamp::now());
    assert_eq!(
        events,
        vec![Event::ItemDelta {
            item_id: "msg_5:0".into(),
            text: "x".into()
        }]
    );
    assert!(
        revived.obligations().is_empty(),
        "the handshake is not owed again"
    );
}

#[test]
fn a_line_split_across_records_is_never_assumed() {
    // the keeper frames lines, so a record holds whole lines; two lines in one record are both handled
    let mut rig = Rig::new();
    rig.handshake();
    let two = format!(
        "{}\n{}\n",
        json!({"type": "system", "subtype": "status", "status": "a"}),
        json!({"type": "system", "subtype": "status", "status": "b"})
    );
    let events = rig.feed(Record::new(Channel::Stdout, vec![], two));
    assert_eq!(events.len(), 2);
}

fn pending(frame: Value) -> PendingAction {
    let mut rig = Rig::new();
    rig.handshake();
    action_of(&rig.out(frame))
}

fn response_of(mapped: &sessions::engine::answer::Mapped) -> Value {
    serde_json::from_str(mapped.line.trim()).unwrap()
}

#[test]
fn allow_sends_the_original_input_and_only_remembers_when_asked() {
    let mut frame = permission_frame("req-1");
    frame["request"]
        .as_object_mut()
        .unwrap()
        .remove("suppress_always_allow_rule");
    let action = pending(frame);
    let plain = map_answer(
        &action,
        &Answer::Allow {
            updated_input: None,
            remember: None,
            input_sha256: None,
        },
    )
    .unwrap();
    assert_eq!(plain.resolution, Resolution::Allowed);
    let line = response_of(&plain);
    assert_eq!(line["type"], "control_response");
    assert_eq!(line["response"]["subtype"], "success");
    assert_eq!(line["response"]["request_id"], "req-1");
    assert_eq!(line["response"]["response"]["behavior"], "allow");
    assert_eq!(line["response"]["response"]["updatedInput"], action.input);
    assert!(
        line["response"]["response"]
            .get("updatedPermissions")
            .is_none()
    );
    let remembered = map_answer(
        &action,
        &Answer::Allow {
            updated_input: Some(json!({"content": "edited"})),
            remember: Some(true),
            input_sha256: None,
        },
    )
    .unwrap();
    let line = response_of(&remembered);
    assert_eq!(
        line["response"]["response"]["updatedInput"],
        json!({"content": "edited"})
    );
    assert_eq!(
        line["response"]["response"]["updatedPermissions"],
        json!(action.suggestions.clone().unwrap())
    );
}

#[test]
fn remember_is_refused_where_always_allow_is_suppressed() {
    let action = pending(permission_frame("req-1"));
    let refused = map_answer(
        &action,
        &Answer::Allow {
            updated_input: None,
            remember: Some(true),
            input_sha256: None,
        },
    );
    assert!(matches!(refused, Err(AnswerError::DoesNotFit(_))));
}

#[test]
fn deny_and_plan_answers_carry_the_persons_words() {
    let action = pending(permission_frame("req-1"));
    let denied = map_answer(
        &action,
        &Answer::Deny {
            message: "Use drafts/ instead.".into(),
        },
    )
    .unwrap();
    assert_eq!(denied.resolution, Resolution::Denied);
    let line = response_of(&denied);
    assert_eq!(
        line["response"]["response"],
        json!({"behavior": "deny", "message": "Use drafts/ instead."})
    );
    let plan = pending(plan_frame("req-3"));
    let approved = map_answer(&plan, &Answer::ApprovePlan { input_sha256: None }).unwrap();
    assert_eq!(approved.resolution, Resolution::Approved);
    assert_eq!(
        response_of(&approved)["response"]["response"],
        json!({"behavior": "allow", "updatedInput": plan.input})
    );
    let rejected = map_answer(
        &plan,
        &Answer::RejectPlan {
            feedback: "Add a test step.".into(),
        },
    )
    .unwrap();
    assert_eq!(rejected.resolution, Resolution::Rejected);
    assert_eq!(
        response_of(&rejected)["response"]["response"],
        json!({"behavior": "deny", "message": "Add a test step."})
    );
}

#[test]
fn question_answers_must_cover_every_question() {
    let action = pending(question_frame("req-2"));
    let mut answers = std::collections::BTreeMap::new();
    answers.insert(
        "Which name?".to_owned(),
        AnswerValue::One("my own name".into()),
    );
    assert!(
        matches!(
            map_answer(
                &action,
                &Answer::Answers {
                    answers: answers.clone()
                }
            ),
            Err(AnswerError::Invalid(_))
        ),
        "one question is missing"
    );
    answers.insert(
        "Which parts?".to_owned(),
        AnswerValue::Many(vec!["a".into(), "b".into()]),
    );
    let mapped = map_answer(
        &action,
        &Answer::Answers {
            answers: answers.clone(),
        },
    )
    .unwrap();
    assert_eq!(mapped.resolution, Resolution::Answered);
    let line = response_of(&mapped);
    let sent = &line["response"]["response"];
    assert_eq!(sent["behavior"], "allow");
    assert_eq!(
        sent["updatedInput"]["answers"],
        json!({"Which name?": "my own name", "Which parts?": ["a", "b"]})
    );
    assert_eq!(sent["updatedInput"]["questions"], action.input["questions"]);
    answers.insert("Not asked?".to_owned(), AnswerValue::One("x".into()));
    assert!(
        matches!(
            map_answer(&action, &Answer::Answers { answers }),
            Err(AnswerError::Invalid(_))
        ),
        "an answer to a question nobody asked"
    );
}

#[test]
fn an_answer_of_the_wrong_kind_does_not_fit() {
    let permission = pending(permission_frame("req-1"));
    let question = pending(question_frame("req-2"));
    let plan = pending(plan_frame("req-3"));
    assert!(matches!(
        map_answer(&permission, &Answer::ApprovePlan { input_sha256: None }),
        Err(AnswerError::DoesNotFit(_))
    ));
    assert!(matches!(
        map_answer(
            &permission,
            &Answer::Answers {
                answers: Default::default()
            }
        ),
        Err(AnswerError::DoesNotFit(_))
    ));
    assert!(matches!(
        map_answer(
            &question,
            &Answer::Allow {
                updated_input: None,
                remember: None,
                input_sha256: None,
            }
        ),
        Err(AnswerError::DoesNotFit(_))
    ));
    assert!(
        map_answer(
            &question,
            &Answer::Deny {
                message: "later".into()
            }
        )
        .is_ok()
    );
    assert!(matches!(
        map_answer(
            &plan,
            &Answer::Deny {
                message: "no".into()
            }
        ),
        Err(AnswerError::DoesNotFit(_))
    ));
    assert!(matches!(
        map_answer(
            &plan,
            &Answer::Allow {
                updated_input: None,
                remember: None,
                input_sha256: None,
            }
        ),
        Err(AnswerError::DoesNotFit(_))
    ));
}

fn base_info() -> SessionInfo {
    SessionInfo {
        session_id: "s1".into(),
        engine: Engine::Claude,
        title: "demo".into(),
        cwd: "/work".into(),
        created_at: Timestamp::now(),
        state: SessionState::Starting,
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

fn envelope(seq: u64, event: Event) -> EventEnvelope {
    EventEnvelope {
        session_id: "s1".into(),
        seq,
        at: Timestamp::now(),
        event,
    }
}

#[test]
fn the_projection_folds_events_into_a_snapshot() {
    let mut projection = Projection::new(base_info());
    let events = vec![
        Event::Started { pid: 4242 },
        Event::State {
            state: SessionState::Idle,
        },
        Event::ItemCompleted {
            item: Item::User {
                by: None,
                manager_receipt_tag: None,
                parent_tool_use_id: None,
                truncated: false,
                item_id: "user:1-0".into(),
                text: "hi".into(),
            },
        },
        Event::ItemStarted {
            item_id: "m:0".into(),
            kind: ItemKind::Assistant,
        },
        Event::ItemDelta {
            item_id: "m:0".into(),
            text: "Hel".into(),
        },
    ];
    for (i, event) in events.into_iter().enumerate() {
        projection.apply(&envelope(i as u64 + 1, event));
    }
    let mid = projection.snapshot();
    assert_eq!(mid.session.last_seq, 5);
    assert_eq!(mid.session.pid, Some(4242));
    assert_eq!(mid.items.len(), 2);
    assert_eq!(
        mid.items[1],
        Item::Assistant {
            parent_tool_use_id: None,
            truncated: false,
            item_id: "m:0".into(),
            text: "Hel".into(),
            complete: false
        }
    );
    projection.apply(&envelope(
        6,
        Event::ItemCompleted {
            item: Item::Assistant {
                parent_tool_use_id: None,
                truncated: false,
                item_id: "m:0".into(),
                text: "Hello".into(),
                complete: true,
            },
        },
    ));
    assert_eq!(
        projection.snapshot().items[1],
        Item::Assistant {
            parent_tool_use_id: None,
            truncated: false,
            item_id: "m:0".into(),
            text: "Hello".into(),
            complete: true
        }
    );
    assert_eq!(
        projection.snapshot().items.len(),
        2,
        "a completed item replaces its streamed self"
    );
}

#[test]
fn the_projection_tracks_open_actions_and_the_exit() {
    let mut projection = Projection::new(base_info());
    let mut rig = Rig::new();
    rig.handshake();
    let requested = rig.out(permission_frame("req-1"));
    let action = action_of(&requested);
    projection.apply(&envelope(
        1,
        Event::ActionRequested {
            action: action.clone(),
        },
    ));
    projection.apply(&envelope(
        2,
        Event::State {
            state: SessionState::Waiting,
        },
    ));
    assert_eq!(projection.info().pending_actions, 1);
    assert_eq!(projection.snapshot().pending_actions, vec![action]);
    projection.apply(&envelope(
        3,
        Event::ActionResolved {
            action_id: "req-1".into(),
            resolution: Resolution::Denied,
            by: None,
        },
    ));
    assert_eq!(projection.info().pending_actions, 0);
    projection.apply(&envelope(
        4,
        Event::Exited {
            code: None,
            signal: Some("SIGKILL".into()),
        },
    ));
    projection.apply(&envelope(
        5,
        Event::State {
            state: SessionState::Exited,
        },
    ));
    let info = projection.info();
    assert_eq!(info.state, SessionState::Exited);
    assert_eq!(
        info.exit.as_ref().and_then(|e| e.signal.as_deref()),
        Some("SIGKILL")
    );
    assert_eq!(info.pid, None);
}

#[test]
fn the_projection_follows_model_and_permission_mode() {
    let mut projection = Projection::new(base_info());
    projection.apply(&envelope(
        1,
        Event::ClaudeInit {
            model: "m-1".into(),
            permission_mode: "plan".into(),
            claude_code_version: "x".into(),
            capabilities: vec![],
            tools: vec![],
            mcp_servers: vec![],
            subscription_type: None,
        },
    ));
    assert_eq!(
        projection.info().claude,
        Some(ClaudeInfo {
            model: Some("m-1".into()),
            permission_mode: Some("plan".into())
        })
    );
    projection.apply(&envelope(
        2,
        Event::ClaudeSettings {
            model: Some("m-2".into()),
            permission_mode: None,
        },
    ));
    assert_eq!(
        projection.info().claude,
        Some(ClaudeInfo {
            model: Some("m-2".into()),
            permission_mode: Some("plan".into())
        })
    );
}

#[test]
fn a_result_while_a_request_is_open_cancels_it() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("ask");
    rig.out(question_frame("req-2"));
    let events = rig.out(json!({"type": "result", "subtype": "success", "is_error": false, "result": "done",
        "total_cost_usd": 0.0, "duration_ms": 1, "num_turns": 1, "usage": {}, "permission_denials": [],
        "queued_turn_count": 0, "user_message_uuids": []}));
    assert!(
        events.iter().any(|event| matches!(
            event,
            Event::ActionResolved { action_id, resolution: Resolution::Cancelled, by: None } if action_id == "req-2"
        )),
        "a turn that ends cancels the open request: {events:?}"
    );
    assert!(rig.engine.checkpoint().open.is_empty());
    assert_eq!(
        events.iter().rev().find_map(|event| match event {
            Event::State { state } => Some(*state),
            _ => None,
        }),
        Some(SessionState::Idle)
    );
}

#[test]
fn an_interrupt_while_a_request_is_open_cancels_it() {
    let mut rig = Rig::new();
    rig.handshake();
    rig.user("write");
    rig.out(permission_frame("req-1"));
    let events = rig.inp(
        Tag::Interrupt { by: Some("mac".into()) },
        json!({"type": "control_request", "request_id": "int-1", "request": {"subtype": "interrupt"}}),
    );
    assert!(
        events.iter().any(|event| matches!(
            event,
            Event::ActionResolved { action_id, resolution: Resolution::Cancelled, by: None } if action_id == "req-1"
        )),
        "an interrupt cancels the open request: {events:?}"
    );
    assert!(rig.engine.checkpoint().open.is_empty());
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Interrupted { by: Some(name) } if name == "mac"))
    );
}
