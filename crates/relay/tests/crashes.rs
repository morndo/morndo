mod common;

use std::{
    fs,
    io::Write,
    os::unix::process::ExitStatusExt,
    path::Path,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering::SeqCst},
    },
};

use common::*;
use morndo_relay::{Agent, Relay};
use serde_json::{Value, json};

fn perform(core: &Relay, request: &Value) {
    let key = request["key"].as_str().unwrap();
    let delivery = request["delivery"].as_str().unwrap();
    match request["case"].as_str().unwrap() {
        "question" => {
            core.send(
                key,
                "question",
                common::question(),
                Some(&approval(AM, 1, 3)),
            )
            .unwrap();
        }
        "answer" => {
            core.send(key, "answer", json!({"text":"Blue."}), None)
                .unwrap();
        }
        "fetch" => {
            core.fetch(key).unwrap();
        }
        "ack" => {
            core.ack(key, delivery, false).unwrap();
        }
        "ack_close" => {
            core.ack(key, delivery, true).unwrap();
        }
        "rotate" => {
            core.rotate(Agent::Grok).unwrap();
        }
        "stop" | "stop_before_fetch" | "stop_after_lending" => {
            core.stop(&common::stop(2, AM)).unwrap();
        }
        "lease" => {
            core.lease(&common::lease(1, 0, AM + 1, 120)).unwrap();
        }
        "old_copy" => {
            assert_eq!(
                core.lease(&common::lease(3, 10, AM, 120))
                    .unwrap_err()
                    .code(),
                "old_state"
            );
        }
        other => panic!("unknown crash fixture {other}"),
    }
}

#[test]
fn crash_child() {
    let Some(point) = std::env::var_os("RELAY_TEST_POINT") else {
        return;
    };
    let path = std::env::var_os("RELAY_TEST_STORE").unwrap();
    let request: Value = serde_json::from_reader(std::io::stdin()).unwrap();
    let core = relay_local(
        path.as_ref(),
        crash_settings(request["page_limit"].as_bool().unwrap()),
        &Arc::new(AtomicI64::new(AM)),
        0,
        move |stage| {
            if stage == point {
                let _ = Command::new("kill")
                    .args(["-KILL", &std::process::id().to_string()])
                    .status();
            }
        },
    );
    perform(&core, &request);
}

fn snapshot(path: &Path) -> Vec<Vec<Vec<rusqlite::types::Value>>> {
    let db = rusqlite::Connection::open(path.join("relay.sqlite3")).unwrap();
    [
        "state",
        "keys",
        "calls",
        "messages",
        "deliveries",
        "closed_talks",
        "nonces",
        "audit",
        "sqlite_sequence",
    ]
    .into_iter()
    .map(|table| {
        let mut query = db
            .prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))
            .unwrap();
        let columns = query.column_count();
        query
            .query_map([], |row| (0..columns).map(|col| row.get(col)).collect())
            .unwrap()
            .map(Result::unwrap)
            .collect()
    })
    .collect()
}

fn crash_settings(page_limit: bool) -> morndo_relay::Settings {
    if page_limit {
        morndo_relay::Settings {
            database_bytes: 128 * 1024,
            ..settings()
        }
    } else {
        settings()
    }
}

fn run_crashes(case: &str, points: &[&str], page_limit: bool) {
    let settings = crash_settings(page_limit);
    let t = Talk::with(settings.clone(), true);
    let path = t.dir.path().join("relay");
    let mut delivery = String::new();
    if matches!(case, "question" | "answer" | "fetch" | "ack" | "ack_close") {
        t.send_report();
    }
    if case == "answer" {
        t.send_question();
        t.relay.fetch(&t.grok).unwrap();
    }
    if matches!(case, "ack" | "ack_close") {
        delivery = t.relay.fetch(&t.asker).unwrap()["message"]["delivery"]
            .as_str()
            .unwrap()
            .into();
    }
    let interrupted = matches!(case, "stop_before_fetch" | "stop_after_lending");
    if interrupted {
        t.send_report();
        t.send_question();
        if case == "stop_after_lending" {
            assert_eq!(
                t.relay.fetch(&t.grok).unwrap()["message"]["kind"],
                "question"
            );
        }
    }
    let highest = interrupted.then(|| t.rows()["highest"].as_i64().unwrap());
    let key = if case == "answer" { &t.grok } else { &t.asker };
    let request = json!({"case":case,"key":key,"delivery":delivery,"page_limit":page_limit});
    drop(t.relay);
    let file = path.join("relay.sqlite3");
    let last = page_limit.then(|| fill_audit(&path));
    let baseline = fs::read(&file).unwrap();
    let before = snapshot(&path);
    let core = relay_local(&path, settings.clone(), &t.time, 0, |_| {});
    perform(&core, &request);
    drop(core);
    let after = snapshot(&path);
    assert_ne!(before, after, "{case}");
    for &point in points.iter().chain(&["before_commit", "after_commit"]) {
        fs::write(&file, &baseline).unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "crash_child"])
            .env("RELAY_TEST_POINT", point)
            .env("RELAY_TEST_STORE", &path)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(request.to_string().as_bytes())
            .unwrap();
        assert_eq!(child.wait().unwrap().signal(), Some(9), "{case}/{point}");
        assert_eq!(
            snapshot(&path),
            if point == "after_commit" {
                &after
            } else {
                &before
            }
            .clone(),
            "{case}/{point}"
        );
        if interrupted {
            if let Some((highest, last)) = highest.zip(last) {
                remove_audit_fill(&path, highest, last);
            }
            let committed = point == "after_commit";
            let now = AM + 600;
            t.time.store(now, SeqCst);
            let reopened = relay_local(&path, settings.clone(), &t.time, 80, |_| {});
            let number = if committed { 2 } else { 1 };
            if committed {
                reopened.start(&start(number, now), true).unwrap();
            }
            reopened.lease(&common::lease(number, 0, now, 120)).unwrap();
            let received = reopened.fetch(&t.grok).unwrap();
            if committed {
                assert_eq!(received["message"], Value::Null, "{case}/{point}");
            } else {
                assert_eq!(received["message"]["kind"], "question", "{case}/{point}");
            }
            t.time.store(AM, SeqCst);
        }
    }
}

macro_rules! crash_case {
    ($name:ident, $($point:literal),+ $(,)?) => {
        #[test]
        fn $name() {
            run_crashes(stringify!($name), &[$($point),+], false);
        }
    };
}

crash_case!(
    question,
    "write_call",
    "write_approval",
    "write_message",
    "write_row"
);
crash_case!(
    answer,
    "write_call",
    "write_answer_confirmation",
    "write_message",
    "write_row",
    "write_answer_delivery",
    "write_answer_row"
);
crash_case!(fetch, "write_call", "write_delivery", "write_row");
crash_case!(
    ack,
    "write_call",
    "write_ack_delivery",
    "write_ack_message",
    "write_row"
);
crash_case!(
    ack_close,
    "write_call",
    "write_close",
    "write_close_row",
    "write_ack_delivery",
    "write_ack_message",
    "write_row"
);
crash_case!(stop_before_fetch, "write_stop", "write_control_row");
crash_case!(stop_after_lending, "write_stop", "write_control_row");
crash_case!(lease, "write_lease");
crash_case!(
    old_copy,
    "write_old_state",
    "write_key_revoke",
    "write_sequence",
    "write_control_row"
);

#[test]
fn emergency_stop_after_lending() {
    run_crashes(
        "stop_after_lending",
        &[
            "write_stop",
            "write_emergency_state",
            "write_emergency_sequence",
            "write_control_row",
        ],
        true,
    );
}

#[test]
fn emergency_old_copy() {
    run_crashes(
        "old_copy",
        &[
            "write_emergency_state",
            "write_emergency_sequence",
            "write_control_row",
        ],
        true,
    );
}

crash_case!(
    rotate,
    "write_key_serial",
    "write_key_digest",
    "write_control_row"
);

#[test]
fn emergency_rotate_rolls_back_or_commits_the_key_and_event_together() {
    run_crashes(
        "rotate",
        &[
            "write_key_serial",
            "write_key_digest",
            "write_emergency_state",
            "write_emergency_sequence",
            "write_control_row",
        ],
        true,
    );
}
