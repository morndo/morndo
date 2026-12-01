//! A record a later runtime wrote (review round 01, item 2; PLAN S30, "the session lives on under the old daemon"): an
//! event line or a checkpoint part this runtime cannot read is kept on disk and skipped, counted and logged once, and
//! the session recovers. Every name and text here is made up.

mod support;

use serde_json::json;
use session_api::{Event, SessionState};
use sessions::store::eventlog::EventLog;
use support::*;

#[test]
fn an_event_log_keeps_a_line_it_cannot_read_and_hands_out_a_notice_in_its_place() {
    let dir = scratch("eventlog-later");
    let _cleanup = Cleanup(dir.clone());
    let path = dir.join("events.jsonl");
    let lines = [
        ev(1, json!({"type": "state", "state": "starting"})),
        ev(2, json!({"type": "lane.mood", "mood": "calm"})),
        json!({"seq": 3, "at": T0, "event": {"type": "state", "state": "idle"}, "ko": {"run": 1, "offset": 120}}),
    ];
    let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
    std::fs::write(&path, &text).unwrap();
    let mut seen = Vec::new();
    let (log, recovered) = EventLog::open(&path, "s1", |envelope| seen.push(envelope.clone()))
        .expect("a line a later runtime wrote does not make the log unreadable");
    assert_eq!(
        seen.iter().map(|e| e.seq).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
    assert!(
        matches!(&seen[1].event, Event::Notice { text, .. } if text.contains("lane.mood")),
        "the unknown event is skipped, and a notice keeps its seq: {:?}",
        seen[1].event
    );
    assert!(matches!(
        seen[2].event,
        Event::State {
            state: SessionState::Idle
        }
    ));
    assert_eq!(recovered.last_seq, 3);
    assert_eq!(
        log.read_range(1, 3)
            .unwrap()
            .iter()
            .map(|e| e.seq)
            .collect::<Vec<_>>(),
        vec![1, 2, 3],
        "a replay has no gap"
    );
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        text,
        "the line is kept on disk"
    );
}

#[test]
fn a_session_with_lines_and_a_checkpoint_a_later_runtime_wrote_is_recovered() {
    let root = scratch("later");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let params = json!({"engine": "claude", "cwd": cwd});
    let user = |seq: u64, id: &str, text: &str| {
        ev(
            seq,
            json!({"type": "item.completed", "item": {"kind": "user", "itemId": id, "text": text, "by": "ada-review", "parentToolUseId": null}}),
        )
    };
    let lines_sid = "1a2b3c4d-0000-4000-8000-00000000000a";
    craft_session(
        &root,
        lines_sid,
        "claude",
        &cwd,
        params.clone(),
        &[
            ev(1, json!({"type": "state", "state": "starting"})),
            ev(2, json!({"type": "started", "pid": 4242})),
            user(3, "user:1-100", "the first note"),
            ev(4, json!({"type": "lane.mood", "mood": "calm"})),
            ev(
                5,
                json!({"type": "item.completed", "item": {"kind": "sketch", "itemId": "sketch:1", "parentToolUseId": null}}),
            ),
            ev(6, json!({"type": "state", "state": "dozing"})),
            user(7, "user:1-200", "the second note"),
            ev(8, json!({"type": "exited", "code": 0, "signal": null})),
            json!({"seq": 9, "at": T0, "event": {"type": "state", "state": "exited"}, "ko": {"run": 1, "offset": 0}}),
        ],
    );
    let checkpoint_sid = "1a2b3c4d-0000-4000-8000-00000000000b";
    let checkpoint = json!({
        "run": 1, "initWritten": true, "initId": "init-1", "ready": true, "subscriptionType": null,
        "permissionMode": "default", "currentMessage": null, "blockCounts": [], "open": [], "unsupported": [],
        "awaiting": {"mdl-1-3": {"k": "effort", "effort": "high"}},
        "running": false, "turnStarted": false, "outstanding": 0, "uuids": [], "sentUuids": [], "notedTypes": [],
        "aborted": false, "compaction": null, "started": true, "stdinClosed": true, "exited": true,
        "interrupted": false, "failed": false, "state": "exited"
    });
    craft_session(
        &root,
        checkpoint_sid,
        "claude",
        &cwd,
        params,
        &[
            ev(1, json!({"type": "state", "state": "starting"})),
            ev(2, json!({"type": "started", "pid": 4343})),
            user(3, "user:1-100", "a note kept with its checkpoint"),
            ev(4, json!({"type": "exited", "code": 0, "signal": null})),
            json!({"seq": 5, "at": T0, "event": {"type": "state", "state": "exited"}, "ko": {"run": 1, "offset": 0}, "cp": checkpoint}),
        ],
    );
    let lines_log = root.join("d/sessions").join(lines_sid).join("events.jsonl");
    let before = std::fs::read(&lines_log).unwrap();
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let listed = client.call("session.list", json!({})).unwrap()["sessions"].clone();
    let ids: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["sessionId"].as_str().unwrap())
        .collect();
    assert!(
        ids.contains(&lines_sid) && ids.contains(&checkpoint_sid),
        "both sessions live on under this runtime: {listed}"
    );
    assert_eq!(client.info(lines_sid)["state"], "exited");
    assert_eq!(
        client.user_texts(lines_sid),
        vec!["the first note", "the second note"]
    );
    assert_eq!(
        client.user_texts(checkpoint_sid),
        vec!["a note kept with its checkpoint"]
    );
    let replay = client.replay(lines_sid, 1, 9);
    assert_eq!(
        replay
            .iter()
            .map(|e| e["seq"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        (1..=9).collect::<Vec<_>>(),
        "a replay has no gap"
    );
    for seq in [4, 5, 6] {
        assert_eq!(
            replay[seq - 1]["event"]["type"],
            "notice",
            "seq {seq} is handed out as a notice"
        );
    }
    assert_eq!(
        std::fs::read(&lines_log).unwrap(),
        before,
        "the lines are kept on disk"
    );
    let errors = std::fs::read_to_string(root.join("daemon.err")).unwrap();
    let said: Vec<&str> = errors.lines().filter(|l| l.contains(lines_sid)).collect();
    assert_eq!(said.len(), 1, "logged once: {errors}");
    assert!(
        said[0].contains("3 line"),
        "the count is in the line: {}",
        said[0]
    );
    let said: Vec<&str> = errors
        .lines()
        .filter(|l| l.contains(checkpoint_sid))
        .collect();
    assert_eq!(
        said.len(),
        1,
        "the checkpoint's part is logged once: {errors}"
    );
    assert!(
        said[0].contains("awaiting"),
        "it names the part: {}",
        said[0]
    );
}
