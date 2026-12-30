mod common;

use std::sync::atomic::Ordering::SeqCst;

use common::*;
use morndo_relay::{Agent, Relay, Settings};
use serde_json::{Value, json};

const DELIVERY_SECONDS: i64 = 600;

fn resume(relay: &Relay, number: i64, now: i64, after: i64) {
    relay.start(&start(number, now), true).unwrap();
    renew(relay, number, now, after);
}

fn renew(relay: &Relay, number: i64, now: i64, after: i64) {
    let page = relay.read(&read(after, now)).unwrap();
    relay
        .lease(&lease_from_row(number, latest(&page), now, 120))
        .unwrap();
}

#[test]
fn a_stop_ends_a_question_that_has_never_been_lent() {
    let t = Talk::new();
    t.send_report();
    let receipt = t.send_question();
    t.relay.stop(&stop(2, AM)).unwrap();
    resume(&t.relay, 2, AM, 0);

    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
    assert_eq!(
        t.relay
            .send(&t.asker, "question", question(), Some(&approval(AM, 2, 4)))
            .unwrap(),
        receipt
    );
    let mut second = question();
    second["post"] = json!(0);
    let fresh = signed(
        approval(AM, 2, 5).document.replace("post=1\n", "post=0\n"),
        1,
    );
    assert_eq!(
        t.relay
            .send(&t.asker, "question", second, Some(&fresh))
            .unwrap_err()
            .code(),
        "different_content"
    );
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
}

#[test]
fn an_answer_is_refused_when_the_stopped_question_was_never_lent() {
    let t = Talk::new();
    t.send_report();
    t.send_question();
    t.relay.stop(&stop(2, AM)).unwrap();
    resume(&t.relay, 2, AM, 0);
    assert_eq!(
        t.relay
            .send(&t.grok, "answer", json!({"text":"Blue."}), None)
            .unwrap_err()
            .code(),
        "question_ended"
    );
}

#[test]
fn a_stop_prevents_relending_but_allows_an_answer_to_a_question_already_lent() {
    let t = Talk::new();
    t.send_report();
    t.send_question();
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap()["message"]["kind"],
        "question"
    );
    t.relay.stop(&stop(2, AM)).unwrap();
    resume(&t.relay, 2, AM, 0);
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);

    let now = AM + DELIVERY_SECONDS;
    t.time.store(now, SeqCst);
    renew(&t.relay, 2, now, 0);
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
    assert_eq!(
        t.relay
            .send(&t.grok, "answer", json!({"text":"Blue."}), None)
            .unwrap()["status"],
        "accepted"
    );
}

#[test]
fn a_report_can_first_be_lent_after_restart() {
    let t = Talk::new();
    t.send_report();
    t.relay.stop(&stop(2, AM)).unwrap();
    resume(&t.relay, 2, AM, 0);
    assert_eq!(
        t.relay.fetch(&t.asker).unwrap()["message"]["body"],
        report()
    );
}

#[test]
fn without_a_stop_a_question_can_be_lent_and_relent() {
    let t = Talk::new();
    t.send_report();
    t.send_question();
    t.advance(DELIVERY_SECONDS);
    let first = t.relay.fetch(&t.grok).unwrap()["message"].clone();
    assert_eq!(first["body"], json!({"text":"Is it blue?","post":1}));
    t.advance(DELIVERY_SECONDS);
    let second = t.relay.fetch(&t.grok).unwrap()["message"].clone();
    assert_eq!(second["body"], first["body"]);
    assert_ne!(second["delivery"], first["delivery"]);
}

#[test]
fn an_emergency_stop_also_ends_the_question() {
    let t = Talk::with(
        Settings {
            database_bytes: 128 * 1024,
            ..settings()
        },
        true,
    );
    t.send_report();
    t.send_question();
    let path = t.dir.path().join("relay");
    let highest = t.rows()["highest"].as_i64().unwrap();
    let last = fill_audit(&path);
    t.relay.stop(&stop(2, AM)).unwrap();
    resume(&t.relay, 2, AM, last);
    remove_audit_fill(&path, highest, last);
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
    assert_eq!(
        t.relay.fetch(&t.asker).unwrap()["message"]["kind"],
        "report"
    );
}

fn assert_old_state_recovery(at_limit: bool) {
    let t = if at_limit {
        Talk::with(
            Settings {
                database_bytes: 128 * 1024,
                ..settings()
            },
            true,
        )
    } else {
        Talk::new()
    };
    t.send_report();
    t.send_question();
    let highest = t.rows()["highest"].as_i64().unwrap();
    let path = t.dir.path().join("relay");
    let last = if at_limit { fill_audit(&path) } else { highest };
    assert_eq!(
        t.relay
            .lease(&lease(1, last + 1, AM, 120))
            .unwrap_err()
            .code(),
        "old_state"
    );
    assert_eq!(
        latest(&t.relay.read(&read(last, AM)).unwrap())["reason"],
        "old_state"
    );
    // Check the closure itself, before the recovery stop can end the question.
    let db = rusqlite::Connection::open(path.join("relay.sqlite3")).unwrap();
    let ended: bool = db
        .query_row(
            "SELECT messages.confirmed=0 AND messages.question_epoch<>state.question_epoch
         FROM messages CROSS JOIN state WHERE messages.kind='question'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(ended);
    drop(db);
    if at_limit {
        remove_audit_fill(&path, highest, last);
    }
    t.relay.stop(&stop(2, AM)).unwrap();
    t.relay.start(&start(2, AM), true).unwrap();
    let grok = t.relay.rotate(Agent::Grok).unwrap();
    renew(&t.relay, 2, AM, highest);

    assert_eq!(t.relay.fetch(&grok).unwrap()["message"], Value::Null);
    assert_eq!(
        t.relay
            .send(&grok, "answer", json!({"text":"Blue."}), None)
            .unwrap_err()
            .code(),
        "question_ended"
    );
}

#[test]
fn old_state_recovery_does_not_restore_the_unconfirmed_question() {
    assert_old_state_recovery(false);
}

#[test]
fn emergency_old_state_recovery_does_not_restore_the_unconfirmed_question() {
    assert_old_state_recovery(true);
}
