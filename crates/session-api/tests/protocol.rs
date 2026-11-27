//! The wire shape of the protocol types and the exported schema.

use serde_json::json;
use session_api::*;

#[test]
fn events_are_tagged_by_type_and_camel_cased() {
    let event = Event::ItemDelta {
        item_id: "msg_1:0".into(),
        text: "hi".into(),
    };
    assert_eq!(
        serde_json::to_value(&event).unwrap(),
        json!({"type": "item.delta", "itemId": "msg_1:0", "text": "hi"})
    );
    let event = Event::ClaudeRateLimit {
        status: "allowed_warning".into(),
        rate_limit_type: Some("seven_day".into()),
        utilization: Some(0.81),
        resets_at: Timestamp::from_unix(1_796_043_600.0),
        windows: vec![],
    };
    let value = serde_json::to_value(&event).unwrap();
    assert_eq!(value["type"], "claude.rateLimit");
    assert_eq!(value["rateLimitType"], "seven_day");
    assert_eq!(value["resetsAt"], "2026-11-30T13:00:00.000Z");
}

#[test]
fn answers_use_a_kind_tag() {
    let answer: Answer = serde_json::from_value(json!({"kind": "approvePlan"})).unwrap();
    assert_eq!(answer, Answer::ApprovePlan { input_sha256: None });
    let answer: Answer = serde_json::from_value(
        json!({"kind": "answers", "answers": {"Q?": ["a", "b"], "R?": "free text"}}),
    )
    .unwrap();
    match answer {
        Answer::Answers { answers } => {
            assert_eq!(
                answers["Q?"],
                AnswerValue::Many(vec!["a".into(), "b".into()])
            );
            assert_eq!(answers["R?"], AnswerValue::One("free text".into()));
        }
        other => panic!("not answers: {other:?}"),
    }
    let allow: Answer = serde_json::from_value(json!({"kind": "allow", "remember": true})).unwrap();
    assert_eq!(
        allow,
        Answer::Allow {
            updated_input: None,
            remember: Some(true),
            input_sha256: None,
        }
    );
    assert!(serde_json::from_value::<Answer>(json!({"kind": "shrug"})).is_err());
}

#[test]
fn error_codes_match_the_plan() {
    let codes = [
        (ErrorCode::ParseError, -32700),
        (ErrorCode::InvalidRequest, -32600),
        (ErrorCode::MethodNotFound, -32601),
        (ErrorCode::InvalidParams, -32602),
        (ErrorCode::UnknownSession, -32001),
        (ErrorCode::WrongEngine, -32002),
        (ErrorCode::NotRunning, -32003),
        (ErrorCode::Running, -32004),
        (ErrorCode::ActionGone, -32010),
        (ErrorCode::AnswerMismatch, -32011),
    ];
    for (code, number) in codes {
        assert_eq!(code.code(), number);
    }
}

#[test]
fn a_response_carries_a_result_or_an_error_never_both() {
    let ok = serde_json::to_value(Response::ok(Some(RequestId::Number(7)), json!({}))).unwrap();
    assert_eq!(ok, json!({"jsonrpc": "2.0", "id": 7, "result": {}}));
    let err = serde_json::to_value(Response::err(None, ErrorCode::ParseError.with("bad"))).unwrap();
    assert_eq!(
        err,
        json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "bad"}})
    );
}

#[test]
fn timestamps_are_rfc_3339_utc_with_milliseconds() {
    let at = Timestamp::from_unix(1_796_043_600.5).unwrap();
    assert_eq!(at.as_str(), "2026-11-30T13:00:00.500Z");
    assert!(at.is_valid());
    assert!(Timestamp::now().is_valid());
    assert!(Timestamp::from_unix(f64::NAN).is_none());
}

#[test]
fn the_schema_defines_the_named_types_and_the_version() {
    let schema = schema::document();
    assert_eq!(schema["x-protocol-version"], PROTOCOL_VERSION);
    let defs = schema["$defs"].as_object().unwrap();
    for name in [
        "EventEnvelope",
        "Event",
        "SessionInfo",
        "SessionSnapshot",
        "PendingAction",
        "Item",
        "CreateParams",
        "AnswerParams",
        "Answer",
        "SubscribeResult",
    ] {
        assert!(defs.contains_key(name), "missing {name}");
    }
}

#[test]
fn the_committed_schema_is_current() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("schema/session.schema.json");
    let committed = std::fs::read_to_string(path).expect("committed schema");
    let fresh = serde_json::to_string_pretty(&schema::document()).unwrap() + "\n";
    assert_eq!(committed, fresh, "run export-session-schema");
}
