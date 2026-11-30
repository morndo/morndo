//! The screen model's size (review round 01, item 3): the daemon refuses a terminal over 1000 columns or rows, the
//! hub's own cap, and holds a size already in a log to it when the log is replayed. Every name here is made up.

mod support;

use serde_json::json;
use support::*;

#[test]
fn a_terminal_over_1000_columns_or_rows_is_refused_on_create_and_on_resize() {
    let root = scratch("size");
    let _cleanup = Cleanup(root.clone());
    let _daemon = start(&root);
    let cwd = work(&root);
    let mut client = Client::connect(&root);
    let pty = |cols: u32, rows: u32| json!({"engine": "pty", "cwd": cwd, "pty": {"command": ["/bin/sh", "-c", "sleep 30"], "cols": cols, "rows": rows}});
    for (cols, rows) in [(1001, 24), (80, 1001)] {
        let refused = client.call("session.create", pty(cols, rows));
        assert_eq!(
            code(&refused),
            Some(-32602),
            "a {cols} x {rows} terminal is refused with invalid params: {refused:?}"
        );
    }
    assert_eq!(
        client.call("session.list", json!({})).unwrap()["sessions"],
        json!([]),
        "no session was made for a size over the cap"
    );
    let sid = client.call("session.create", pty(80, 24)).unwrap()["session"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    client.wait_state(&sid, "running", 10);
    for (cols, rows) in [(1001, 24), (80, 1001)] {
        let refused = client.call(
            "session.resize",
            json!({"sessionId": sid, "cols": cols, "rows": rows}),
        );
        assert_eq!(
            code(&refused),
            Some(-32602),
            "a resize to {cols} x {rows} is refused: {refused:?}"
        );
    }
    assert!(
        client
            .call(
                "session.resize",
                json!({"sessionId": sid, "cols": 1000, "rows": 1000})
            )
            .is_ok(),
        "the cap itself is allowed"
    );
    let _ = client.call("session.stop", json!({"sessionId": sid, "force": true}));
}

#[test]
fn an_oversized_terminal_already_in_a_log_is_clamped_when_the_log_is_replayed() {
    let root = scratch("replay-size");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let sid = "6b1f0c2a-4d3e-4f5a-8b6c-7d8e9f0a1b2c";
    craft_session(
        &root,
        sid,
        "pty",
        &cwd,
        json!({"engine": "pty", "cwd": cwd, "pty": {"command": ["/bin/sh"], "cols": 1500, "rows": 1200}}),
        &[
            ev(1, json!({"type": "resized", "cols": 1500, "rows": 1200})),
            ev(2, json!({"type": "started", "pid": 4242})),
            ev(3, json!({"type": "state", "state": "running"})),
            ev(
                4,
                json!({"type": "output", "data": "aGVsbG8gZnJvbSBhIHdpZGUgc2NyZWVu"}),
            ),
            ev(5, json!({"type": "exited", "code": 0, "signal": null})),
            ev(6, json!({"type": "state", "state": "exited"})),
        ],
    );
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let snapshot = client
        .call("session.subscribe", json!({"sessionId": sid}))
        .unwrap()["snapshot"]
        .clone();
    let screen = &snapshot["screen"];
    assert!(
        screen["cols"].as_u64().unwrap() <= 1000 && screen["rows"].as_u64().unwrap() <= 1000,
        "the replayed size is clamped to 1000 x 1000: {} x {}",
        screen["cols"],
        screen["rows"]
    );
    assert!(
        screen["text"]
            .as_str()
            .unwrap()
            .contains("hello from a wide screen")
    );
}
