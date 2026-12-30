mod common;

use std::{fs, sync::atomic::Ordering::SeqCst};

use common::*;
use morndo_relay::{Agent, Envelope, Error};
use serde_json::{Value, json};

const DAY: i64 = 86_400;
const GAP: i64 = 1_000_000;

fn refused<T: std::fmt::Debug>(result: Result<T, Error>, code: &str) {
    assert_eq!(result.expect_err("call must be refused").code(), code);
}

fn cursor_lease(stop: i64, row: &Value, now: i64) -> Envelope {
    lease(stop, row["row"].as_i64().unwrap(), now, 120)
}

fn latest(page: &Value) -> &Value {
    page["rows"].as_array().unwrap().last().unwrap()
}

fn restore_snapshot(t: &Talk) -> Vec<u8> {
    let path = t.dir.path().join("relay/relay.sqlite3");
    t.relay.maintain().unwrap();
    fs::read(path).unwrap()
}

#[test]
fn a_stop_on_a_restored_copy_cannot_replace_the_hubs_row() {
    let t = Talk::new();
    let backup = restore_snapshot(&t);
    t.send_report();
    let seen = latest(&t.rows()).clone();
    let path = t.dir.path().join("relay");
    drop(t.relay);
    fs::write(path.join("relay.sqlite3"), backup).unwrap();
    let core = relay_with_seed(&path, settings(), &t.time, 80, |_| {});
    core.stop(&stop(2, AM)).unwrap();
    core.start(&start(2, AM), true).unwrap();
    assert_eq!(
        latest(&core.read(&read(0, AM)).unwrap())["row"],
        seen["row"]
    );
    refused(core.lease(&cursor_lease(2, &seen, AM)), "old_state");
    refused(core.fetch(&t.grok), "unauthorized");
    refused(core.fetch(&t.asker), "unauthorized");
}

#[test]
fn a_copy_from_before_a_rotation_cannot_restore_the_replaced_key() {
    let t = Talk::new();
    t.send_report();
    let backup = restore_snapshot(&t);
    let new_key = t.relay.rotate(Agent::Grok).unwrap();
    assert_ne!(t.grok, new_key);
    refused(t.relay.fetch(&t.grok), "unauthorized");
    let seen = latest(&t.rows()).clone();
    let path = t.dir.path().join("relay");
    drop(t.relay);
    fs::write(path.join("relay.sqlite3"), backup).unwrap();
    let core = relay_with_seed(&path, settings(), &t.time, 80, |_| {});
    refused(core.lease(&cursor_lease(1, &seen, AM)), "old_state");
    refused(core.fetch(&t.grok), "unauthorized");
    refused(core.fetch(&t.asker), "unauthorized");
    assert_eq!(seen["event"], "key");
    assert_eq!(seen["agent"], "grok");
    assert_eq!(seen["serial"], 3);
    assert!(!seen.to_string().contains(&new_key));
    assert!(seen.get("digest").is_none());
}

#[test]
fn a_quiet_relay_keeps_its_latest_row_after_ninety_days() {
    let t = Talk::new();
    t.send_report();
    let seen = latest(&t.rows()).clone();
    let now = AM + 91 * DAY;
    t.time.store(now, SeqCst);
    t.relay.maintain().unwrap();
    assert_eq!(t.rows()["rows"].as_array().unwrap().len(), 1);
    let current = t.rows();
    assert_eq!(latest(&current)["row"], seen["row"]);
    assert_eq!(latest(&current)["mark"], seen["mark"]);
    assert_eq!(latest(&current)["body"], Value::Null);
    assert_eq!(
        t.relay.lease(&cursor_lease(1, &seen, now)).unwrap()["lease_end"],
        now + 120
    );
}

#[test]
fn a_lease_for_a_pruned_intermediate_row_detects_an_old_copy() {
    let t = Talk::new();
    t.send_report();
    let seen = latest(&t.rows()).clone();
    t.relay.fetch(&t.asker).unwrap();
    let now = AM + 91 * DAY;
    t.time.store(now, SeqCst);
    t.relay.maintain().unwrap();
    refused(t.relay.lease(&cursor_lease(1, &seen, now)), "old_state");
    refused(t.relay.fetch(&t.grok), "unauthorized");
    refused(t.relay.fetch(&t.asker), "unauthorized");
}

fn assert_excessive_gap(stop_gap: i64, row_gap: i64) {
    let t = Talk::new();
    let before = t.rows();
    let highest = before["highest"].as_i64().unwrap();
    let seen = if row_gap == 0 { 0 } else { highest + row_gap };
    refused(t.relay.lease(&lease(1 + stop_gap, seen, AM, 120)), "lease");
    assert_eq!(t.rows(), before);
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
    assert_eq!(t.relay.fetch(&t.asker).unwrap()["message"], Value::Null);
}

#[test]
fn excessive_stop_gap_changes_nothing() {
    assert_excessive_gap(GAP + 1, 0);
}

#[test]
fn excessive_seen_gap_changes_nothing() {
    assert_excessive_gap(0, GAP + 1);
}

#[test]
fn a_signed_lease_requires_a_canonical_mark_and_zero_for_the_initial_cursor() {
    let legacy = format!(
        "relay-lease/1\nstop=1\nseen=0\nissued={AM}\nuntil={}\n",
        AM + 120
    );
    let work = signer(1).verifying_key();
    let verify = |wire| morndo_relay::verify(&signed(wire, 1), &work, "relay-lease/1");
    refused(verify(legacy.clone()), "document");
    for mark in [nonce(1), format!("{}=", nonce(0)), "AAAA".into()] {
        refused(
            verify(legacy.replace("seen=0\n", &format!("seen=0\nmark={mark}\n"))),
            "document",
        );
    }
    verify(legacy.replace("seen=0\n", &format!("seen=0\nmark={}\n", nonce(0)))).unwrap();
}

#[test]
fn the_default_listener_has_a_fixed_port() {
    assert_ne!(settings().listen.port(), 0);
}

#[test]
fn each_document_rejects_the_other_hub_key() {
    let t = Talk::with(settings(), false);
    refused(t.relay.stop(&signed(stop(2, AM).document, 1)), "document");
    refused(
        t.relay.start(&signed(start(1, AM).document, 1), true),
        "document",
    );
    t.relay.start(&start(1, AM), true).unwrap();
    refused(
        t.relay.lease(&signed(lease(1, 0, AM, 120).document, 2)),
        "document",
    );
    t.relay.lease(&lease(1, 0, AM, 120)).unwrap();
    refused(t.relay.read(&signed(read(0, AM).document, 2)), "document");
    t.send_report();
    let wrong = signed(approval(AM, 1, 3).document, 2);
    refused(
        t.relay.send(&t.asker, "question", question(), Some(&wrong)),
        "approval",
    );
    t.send_question();
}

#[test]
fn an_approval_issued_before_the_last_stop_is_refused_even_for_the_current_number() {
    let t = Talk::new();
    t.send_report();
    let now = AM + 10;
    t.time.store(now, SeqCst);
    t.relay.stop(&stop(2, now)).unwrap();
    t.relay.start(&start(2, now), true).unwrap();
    t.relay.lease(&lease(2, 0, now, 120)).unwrap();
    let stale = approval(AM, 2, 3);
    refused(
        t.relay.send(&t.asker, "question", question(), Some(&stale)),
        "approval",
    );
    let fresh = approval(now, 2, 3);
    assert_eq!(
        t.relay
            .send(&t.asker, "question", question(), Some(&fresh))
            .unwrap()["status"],
        "accepted"
    );
}

#[test]
fn key_creation_is_blocked_until_old_copy_recovery() {
    let t = Talk::new();
    let unseen = t.rows()["highest"].as_i64().unwrap() + 1;
    refused(t.relay.lease(&lease(1, unseen, AM, 120)), "old_state");
    refused(t.relay.rotate(Agent::Grok), "old_state");
    refused(t.relay.rotate(Agent::Asker), "old_state");
    t.relay.stop(&stop(2, AM)).unwrap();
    refused(t.relay.rotate(Agent::Grok), "old_state");
    t.relay.start(&start(2, AM), true).unwrap();
    assert_ne!(t.relay.rotate(Agent::Grok).unwrap(), t.grok);
}

#[test]
fn failed_refusal_flush_keeps_counts_for_retry() {
    let t = Talk::new();
    refused(
        t.relay.send(&t.asker, "report", report(), None),
        "direction",
    );
    let expected = t.rows()["refused"].clone();
    assert_eq!(expected[0]["count"], 1);
    let db = rusqlite::Connection::open(t.dir.path().join("relay/relay.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_fixture_count BEFORE UPDATE ON refusals
        BEGIN SELECT RAISE(FAIL,'fixture refuses write'); END;",
    )
    .unwrap();
    assert!(t.relay.maintain().is_err());
    assert_eq!(t.rows()["refused"], expected);
    db.execute_batch("DROP TRIGGER reject_fixture_count;")
        .unwrap();
    t.relay.maintain().unwrap();
    assert_eq!(t.rows()["refused"], expected);
    let stored: i64 = db.query_row("SELECT CAST(count AS INTEGER) FROM refusals WHERE who='asker' AND reason='direction' AND CAST(hour AS INTEGER)=?1",
        [AM / 3600], |row| row.get(0)).unwrap();
    assert_eq!(stored, 1);
}

#[test]
fn maintenance_deletes_words_at_seven_days_and_intermediate_rows_at_ninety() {
    let t = Talk::new();
    t.send_report();
    let report_id = latest(&t.rows())["row"].clone();
    t.relay.fetch(&t.asker).unwrap();
    let newest = latest(&t.rows())["row"].clone();
    let db = rusqlite::Connection::open(t.dir.path().join("relay/relay.sqlite3")).unwrap();
    let stored = || {
        db.query_row("SELECT body FROM messages WHERE kind='report'", [], |row| {
            row.get::<_, Option<String>>(0)
        })
        .unwrap()
    };
    t.time.store(AM + 7 * DAY - 1, SeqCst);
    t.relay.maintain().unwrap();
    assert!(stored().unwrap().contains("Blue."));
    t.time.store(AM + 7 * DAY, SeqCst);
    t.relay.maintain().unwrap();
    assert_eq!(stored(), None);
    t.time.store(AM + 90 * DAY - 1, SeqCst);
    t.relay.maintain().unwrap();
    assert!(
        t.rows()["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["row"] == report_id)
    );
    t.time.store(AM + 90 * DAY, SeqCst);
    t.relay.maintain().unwrap();
    let stored_rows: Vec<i64> = db
        .prepare("SELECT row FROM audit ORDER BY row")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(!stored_rows.contains(&report_id.as_i64().unwrap()));
    assert_eq!(t.rows()["highest"], newest);
}

#[test]
fn daily_action_limit_applies_after_the_minute_limit_has_reset() {
    let t = Talk::new();
    for _ in 0..30 {
        for _ in 0..10 {
            assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
        }
        t.advance(60);
    }
    refused(t.relay.fetch(&t.grok), "rate_limit");
    assert_eq!(t.relay.fetch(&t.asker).unwrap()["message"], Value::Null);
    t.advance(DAY - 30 * 60);
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
}

#[test]
fn start_checks_issuance_expiry_and_the_ten_minute_duration() {
    let t = Talk::with(settings(), false);
    let schedule = |issued, until| {
        signed(
            format!(
                "relay-start/1\nstop=1\nissued={issued}\nuntil={until}\nnonce={}\n",
                nonce(1)
            ),
            2,
        )
    };
    for (issue, until) in [(AM + 1, AM + 60), (AM - 60, AM), (AM, AM + 601)] {
        refused(t.relay.start(&schedule(issue, until), true), "start");
    }
    assert_eq!(
        t.relay.start(&schedule(AM, AM + 600), true).unwrap()["state"],
        "open"
    );
}
