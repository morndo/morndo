use std::{fs, path::PathBuf};

use cockpit_api::{
    ApiKeyRules, BriefDecision, Command, CommandResult, DecisionOption, DecisionView, ErrorCode,
    Event, FeedEvent, GoalChange, GoalDecision, ModuleId, QueueItem, SignInState, WorkspaceView,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

#[test]
fn shared_examples() {
    let root =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/cockpit-api/examples");
    for category in ["commands", "events"] {
        for (dir, valid) in [("valid", true), ("invalid", false)] {
            let examples: Vec<_> = fs::read_dir(root.join(category).join(dir))
                .unwrap()
                .collect();
            assert!(!examples.is_empty());
            for entry in examples {
                let path = entry.unwrap().path();
                let source = fs::read_to_string(&path).unwrap();
                let accepts = if category == "commands" {
                    serde_json::from_str::<Command>(&source).is_ok()
                } else {
                    serde_json::from_str::<Event>(&source).is_ok()
                };
                assert_eq!(accepts, valid, "{}", path.display());
            }
        }
    }
}

#[test]
fn shared_sign_in_examples_round_trip() {
    let root =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/cockpit-api/examples");
    fn check<T: DeserializeOwned + Serialize>(path: PathBuf) {
        let source =
            fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let wire: Value = serde_json::from_str(&source).unwrap();
        let decoded: T = serde_json::from_value(wire.clone())
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        assert_eq!(
            serde_json::to_value(decoded).unwrap(),
            wire,
            "{}",
            path.display()
        );
    }

    for name in ["sign-in-start", "sign-in-code", "sign-in-cancel"] {
        check::<Command>(root.join(format!("commands/valid/{name}.json")));
    }
    check::<SignInState>(root.join("sign-in-states/valid/waiting.json"));
    check::<CommandResult>(root.join("command-results/valid/sign-in.json"));
    check::<Command>(root.join("commands/valid/api-key-transport.json"));
    check::<CommandResult>(root.join("command-results/valid/api-key-transport.json"));
    check::<CommandResult>(root.join("command-results/valid/api-key-accepted.json"));
    check::<ApiKeyRules>(root.join("api-key-rules/valid/rules.json"));
}

#[test]
fn decision_views_require_reader_permission() {
    let brief: Value = serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/brief.json"
    ))
    .unwrap();
    let queue: Value = serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/decisions.json"
    ))
    .unwrap();
    let decision = serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/decisions/d1.json"
    ))
    .unwrap();
    fn check<T: DeserializeOwned + Serialize>(mut value: Value) {
        for expected in [true, false] {
            value["canDecide"] = json!(expected);
            let parsed = serde_json::from_value::<T>(value.clone()).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap()["canDecide"], expected);
        }
        value["canDecide"] = Value::Null;
        assert!(serde_json::from_value::<T>(value.clone()).is_err());
        value.as_object_mut().unwrap().remove("canDecide");
        assert!(serde_json::from_value::<T>(value).is_err());
    }
    check::<BriefDecision>(brief["decisions"][0].clone());
    check::<QueueItem>(queue["items"][0].clone());
    check::<DecisionView>(decision);
}

#[test]
fn budget_and_priority_changes_round_trip_without_goal_values() {
    for source in [
        include_str!(
            "../../../packages/cockpit-api/examples/goal-changes/budget-without-goal.json"
        ),
        include_str!(
            "../../../packages/cockpit-api/examples/goal-changes/priority-without-goal.json"
        ),
    ] {
        let value: Value = serde_json::from_str(source).unwrap();
        let change: GoalChange = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(change).unwrap(), value);
    }
}

#[test]
fn installed_readers_tolerate_new_fields_and_tags() {
    let mut workspace: Value = serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/workspace.json"
    ))
    .unwrap();
    workspace["otherField"] = json!("new data");
    workspace["module"]["id"] = json!("future");
    workspace["me"]["newBadge"] = json!(true);
    let read: WorkspaceView = serde_json::from_value(workspace).unwrap();
    assert_eq!(read.module.id, ModuleId::Unknown);
    // The workspace fixture represents an installed 1.24 hub.
    assert_eq!(read.contract_version, "1.24.0");
    let feed: FeedEvent = serde_json::from_value(json!({
        "seq": 4, "at": "2026-11-16T08:45:00+01:00", "type": "future.updated",
        "futureField": "new data"
    }))
    .unwrap();
    assert_eq!(feed.event, Event::Unknown);
}

#[test]
fn a_skill_run_without_text_leaves_the_key_out() {
    let source = json!({ "type": "skill.run", "skill": "weekly-summary" });
    let command: Command = serde_json::from_value(source).unwrap();
    let sent = serde_json::to_value(&command).unwrap();
    assert!(sent.get("text").is_none(), "{sent}");
    assert_eq!(serde_json::from_value::<Command>(sent).unwrap(), command);
    let null = json!({ "type": "skill.run", "skill": "weekly-summary", "text": null });
    assert!(serde_json::from_value::<Command>(null).is_err());
}

#[test]
fn composer_inputs_reject_text_beyond_the_contract_limits() {
    use serde_json::{from_value, json};
    let long_name = "a".repeat(201);
    let commands = [
        json!({ "type": "lane.act", "laneId": "red-main", "act": long_name }),
        json!({ "type": "prefs.set", "deviceId": long_name }),
        json!({ "type": "access.set", "topicId": "web", "personId": "timo", "access": { "kind": "stages", "stages": [long_name] } }),
        json!({ "type": "recent.visit", "target": { "kind": "topic", "id": long_name } }),
        json!({ "type": "message.send", "threadId": "topic:web", "stage": long_name, "text": "Hello" }),
        json!({ "type": "since.edit", "threadId": "topic:web", "lines": ["a".repeat(4001)] }),
        json!({ "type": "since.edit", "threadId": "topic:web", "lines": vec!["line"; 13] }),
    ];
    for command in commands {
        assert!(
            from_value::<cockpit_api::Command>(command.clone()).is_err(),
            "{command}"
        );
    }
    let local = "http://127.0.0.1:1234/api/cockpit/uploads/00000000-0000-0000-0000-000000000000";
    assert!(from_value::<cockpit_api::Attachment>(json!({"name":"plan", "url": local})).is_ok());
    assert!(
        from_value::<cockpit_api::Attachment>(
            json!({"name":"plan", "url":"http://files.example.test/plan"})
        )
        .is_err()
    );
}

#[test]
fn unavailable_round_trips() {
    assert_eq!(
        serde_json::to_value(ErrorCode::Unavailable).unwrap(),
        json!("unavailable")
    );
    assert_eq!(
        serde_json::from_value::<ErrorCode>(json!("unavailable")).unwrap(),
        ErrorCode::Unavailable
    );
    assert_eq!(
        serde_json::from_value::<ErrorCode>(json!("some_later_code")).unwrap(),
        ErrorCode::Unknown
    );
}

#[test]
fn goal_decision_says_whether_this_reader_may_decide() {
    let base = json!({
        "title": "Approve the pilot", "detail": "Two weeks, one segment.", "done": null, "why": null,
        "decisionId": "d1", "laneId": null, "approveLabel": "Approve"
    });
    for expected in [true, false] {
        let mut value = base.clone();
        value["canDecide"] = json!(expected);
        let parsed = serde_json::from_value::<GoalDecision>(value).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap()["canDecide"], expected);
    }
    // A 1.6.0 writer sent no canDecide: a 1.7.0 reader takes it as 1.6.0 behaved (Approve and Undo shown; the hub
    // still refuses a decision this reader may not make), and still refuses a value that is not a boolean.
    let older = serde_json::from_value::<GoalDecision>(base.clone()).unwrap();
    assert_eq!(serde_json::to_value(older).unwrap()["canDecide"], true);
    let mut wrong = base;
    wrong["canDecide"] = Value::Null;
    assert!(serde_json::from_value::<GoalDecision>(wrong).is_err());
}

#[test]
fn an_invitation_link_is_optional_on_a_command_result() {
    let plain = json!({"receipt": null, "ok": true, "events": [], "laneId": null, "message": null});
    let parsed = serde_json::from_value::<CommandResult>(plain.clone()).unwrap();
    assert!(
        serde_json::to_value(parsed)
            .unwrap()
            .get("invitation")
            .is_none()
    );
    let mut with = plain;
    with["invitation"] = json!({
        "invitationId": "i1", "url": "https://hub.example.test/pair#token", "code": "246810",
        "expiresAt": "2026-12-02T10:00:00Z"
    });
    let parsed = serde_json::from_value::<CommandResult>(with).unwrap();
    assert_eq!(
        serde_json::to_value(parsed).unwrap()["invitation"]["code"],
        "246810"
    );
}

#[test]
fn an_answer_explanation_round_trips_and_can_be_absent() {
    let old = json!({"key": "wait", "label": "Wait", "recommended": true});
    let option: DecisionOption = serde_json::from_value(old.clone()).unwrap();
    assert_eq!(serde_json::to_value(option).unwrap(), old);

    let mut explained = old;
    explained["detail"] = json!("The workshop stays as it is.");
    let option: DecisionOption = serde_json::from_value(explained.clone()).unwrap();
    assert_eq!(serde_json::to_value(option).unwrap(), explained);
}

#[test]
fn a_decision_from_before_1_15_reads_with_no_options_and_nothing_to_take_back() {
    let mut value: Value = serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/decisions/d1.json"
    ))
    .unwrap();
    let object = value.as_object_mut().unwrap();
    object.remove("options");
    object.remove("canUndo");
    let read: DecisionView = serde_json::from_value(value).unwrap();
    assert!(read.options.is_empty());
    assert!(!read.can_undo);
}

#[test]
fn a_decision_from_1_15_has_no_filed_sections() {
    let mut old: Value = serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/decisions/d1.json"
    ))
    .unwrap();
    old.as_object_mut().unwrap().remove("sections");
    old.as_object_mut().unwrap().remove("blocks");
    old.as_object_mut().unwrap().remove("contextKind");
    let view: DecisionView = serde_json::from_value(old).unwrap();
    assert!(view.sections.is_empty());
    assert!(view.blocks.is_empty());
    assert_eq!(view.context_kind, cockpit_api::DecisionContextKind::Screen);
}

#[test]
fn an_unknown_context_kind_cannot_opt_in_to_markdown() {
    let kind: cockpit_api::DecisionContextKind = serde_json::from_value(json!("future")).unwrap();
    assert_eq!(kind, cockpit_api::DecisionContextKind::Unknown);
}

#[test]
fn unknown_blocks_and_sides_leave_the_rest_readable() {
    let extra = json!({"kind": "later", "value": 7});
    let block: cockpit_api::DecisionBlock = serde_json::from_value(extra.clone()).unwrap();
    let side: cockpit_api::DecisionSide = serde_json::from_value(extra).unwrap();
    assert_eq!(block, cockpit_api::DecisionBlock::Unknown);
    assert_eq!(side, cockpit_api::DecisionSide::Unknown);
}

#[test]
fn comparison_figures_round_trip() {
    for sample in [
        json!({"kind":"text", "text":"Ready"}),
        json!({"kind":"text", "text":"Ready", "figure":{"value":"30", "note":"Trial"}}),
        json!({"kind":"picture", "id":"dot", "caption":"Status", "alt":"One dot", "width":1, "height":1, "figure":{"value":"20"}}),
    ] {
        let side: cockpit_api::DecisionSide = serde_json::from_value(sample.clone()).unwrap();
        assert_eq!(serde_json::to_value(side).unwrap(), sample);
    }
}

#[test]
fn words_from_1_16_and_both_picture_positions_decode() {
    let mut old: Value = serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/decisions/d1.json"
    ))
    .unwrap();
    let text = json!({"kind": "text", "text": "Ready"});
    old["blocks"] = json!([{"kind": "comparison", "today": text, "after": text}]);
    let read: DecisionView = serde_json::from_value(old).unwrap();
    assert_eq!(read.blocks.len(), 1);
    let sample = json!({"kind":"picture", "id":"sample", "caption":"Fewer steps", "alt":"One step", "width":400, "height":200});
    let block: cockpit_api::DecisionBlock = serde_json::from_value(sample.clone()).unwrap();
    let side: cockpit_api::DecisionSide = serde_json::from_value(sample.clone()).unwrap();
    assert_eq!(serde_json::to_value(block).unwrap(), sample);
    assert_eq!(serde_json::to_value(side).unwrap(), sample);
}
