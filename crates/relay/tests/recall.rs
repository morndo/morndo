mod common;

use common::*;
use morndo_relay::{Envelope, Hooks, Relay};
use serde_json::{Value, json};
use std::process::Command;
use std::sync::{
    Arc, Barrier,
    atomic::{AtomicI64, Ordering::SeqCst},
};

fn original(recall: i64) -> Envelope {
    // Keep the original signature valid across the lease gap.
    signed(
        approval_with_recall(AM, 1, recall, 3).document.replace(
            &format!("until={}", AM + 60),
            &format!("until={}", AM + 1200),
        ),
        1,
    )
}

fn queued() -> Talk {
    let t = Talk::new();
    t.send_report();
    send(&t, &original(t.rows()["recall"].as_i64().unwrap())).unwrap();
    t
}

fn send(t: &Talk, approval: &Envelope) -> Result<Value, morndo_relay::Error> {
    t.relay
        .send(&t.asker, "question", question(), Some(approval))
}

fn reopen(t: &Talk) -> Relay {
    let now = t.now();
    Relay::open(
        &t.dir.path().join("relay"),
        settings(),
        signer(1).verifying_key(),
        signer(2).verifying_key(),
        Hooks::new(
            move || now,
            |bytes| {
                bytes.fill(75);
                Ok(())
            },
            |_| {},
        ),
    )
    .unwrap()
}

fn later_recalls(page: &Value) -> Vec<&Value> {
    page["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["event"] == "recalled" && r["recall"].as_i64().unwrap() > 1)
        .collect()
}

fn renew(relay: &Relay, stop: i64, now: i64) {
    let page = relay.read(&read(0, now)).unwrap();
    relay
        .lease(&lease_from_row(stop, latest(&page), now, 120))
        .unwrap();
}

#[test]
fn restart_hides_an_unfetched_question() {
    let t = queued();
    let restarted = reopen(&t);
    renew(&restarted, 1, AM);
    assert_eq!(
        restarted.fetch(&t.grok).unwrap(),
        json!({"message":null}),
        "restart must hide the unfetched question"
    );
    assert_eq!(
        later_recalls(&restarted.read(&read(0, AM)).unwrap())[0]["reason"],
        "restart"
    );
}

#[test]
fn gap_of_601_hides_an_unfetched_question() {
    let t = queued();
    t.advance(601);
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap(),
        json!({"message":null}),
        "601-second gap must hide the unfetched question"
    );
    assert_eq!(later_recalls(&t.rows())[0]["reason"], "gap");
}

#[test]
fn gap_of_599_keeps_an_unfetched_question() {
    let t = queued();
    t.advance(599);
    assert!(later_recalls(&t.rows()).is_empty());
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap()["message"]["kind"],
        "question"
    );
}

#[test]
fn an_accepted_question_is_lendable_after_question_until() {
    let t = queued();
    for _ in 0..18 {
        t.advance(590);
    }
    t.advance(181);
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap()["message"]["body"],
        json!({"text":"Is it blue?","post":1})
    );
}

#[test]
fn lent_question_survives_restart_and_gap() {
    let t = queued();
    let first = t.relay.fetch(&t.grok).unwrap();
    t.advance(601);
    let restarted = reopen(&t);
    renew(&restarted, 1, t.now());
    let again = restarted.fetch(&t.grok).unwrap();
    assert_eq!(again["message"]["body"], first["message"]["body"]);
    assert_ne!(again["message"]["delivery"], first["message"]["delivery"]);
    assert_eq!(
        later_recalls(&restarted.read(&read(0, t.now())).unwrap()).len(),
        2,
        "both recalls happened after the first delivery"
    );
}

#[test]
fn fetch_racing_the_first_lease_after_a_gap_cannot_escape_recall() {
    let lease_written = Arc::new(Barrier::new(2));
    let fetch_started = Arc::new(Barrier::new(2));
    let clock = Arc::new(AtomicI64::new(AM));
    let t = Talk::with_hook(settings(), true, {
        let clock = clock.clone();
        let lease_written = lease_written.clone();
        let fetch_started = fetch_started.clone();
        move |point| {
            if clock.load(SeqCst) != AM {
                if point == "write_lease" {
                    lease_written.wait();
                    fetch_started.wait();
                } else if point == "before_action" {
                    fetch_started.wait();
                }
            }
        }
    });
    t.send_report();
    t.send_question();
    clock.store(AM + 601, SeqCst);
    std::thread::scope(|s| {
        let lease = s.spawn(|| t.advance(601));
        lease_written.wait();
        let fetch = s.spawn(|| t.relay.fetch(&t.grok).unwrap());
        lease.join().unwrap();
        assert_eq!(
            fetch.join().unwrap(),
            json!({"message":null}),
            "a racing fetch must see the recall with the lease"
        );
    });
}

#[test]
fn old_approval_does_not_wake_a_recalled_question() {
    let t = queued();
    t.advance(601);
    assert_eq!(
        send(&t, &original(1))
            .expect_err("the old approval cannot wake the question")
            .code(),
        "approval"
    );
}

#[test]
fn a_new_signature_with_an_old_recall_cannot_wake_the_question() {
    let t = queued();
    t.advance(601);
    let stale = approval_with_recall(t.now(), 1, 0, 4);
    assert_eq!(
        send(&t, &stale)
            .expect_err("an old recall cannot wake the question")
            .code(),
        "approval"
    );
}

#[test]
fn a_fresh_approval_wakes_the_same_question_once() {
    let t = queued();
    t.advance(601);
    let page = t.rows();
    let recall = page["recall"].as_i64().unwrap();
    let before_send = page["highest"].as_i64().unwrap();
    let fresh = approval_with_recall(t.now() - 30, 1, recall, 4);
    let other = json!({"class":"free","post":1,"text":"Is it green?"});
    assert_eq!(
        t.relay
            .send(&t.asker, "question", other, Some(&fresh))
            .unwrap_err()
            .code(),
        "different_content"
    );
    let receipt = send(&t, &fresh).unwrap();
    assert_eq!(receipt["status"], "accepted");
    let after = t.rows();
    assert_eq!(
        after["highest"],
        before_send + 1,
        "waking the question adds one row"
    );
    assert_eq!(send(&t, &fresh).unwrap(), receipt);
    assert_eq!(
        t.rows()["highest"],
        after["highest"],
        "retrying the send adds no row"
    );
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap()["message"]["kind"],
        "question"
    );
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
}

#[test]
fn newest_of_two_restarts_fences_an_approval() {
    let t = queued();
    let first = reopen(&t);
    let page = first.read(&read(0, AM)).unwrap();
    assert_eq!(
        later_recalls(&page).len(),
        1,
        "first restart records its own recall"
    );
    let stale = approval_with_recall(AM, 1, page["recall"].as_i64().unwrap(), 4);
    drop(first);
    let second = reopen(&t);
    let page = second.read(&read(0, AM)).unwrap();
    assert_eq!(later_recalls(&page).len(), 2);
    renew(&second, 1, AM);
    assert_eq!(
        second
            .send(&t.asker, "question", question(), Some(&stale))
            .unwrap_err()
            .code(),
        "approval"
    );
    assert_eq!(second.fetch(&t.grok).unwrap()["message"], Value::Null);
}

#[test]
fn restart_during_stop_preserves_the_stop() {
    let t = queued();
    t.relay.stop(&stop(2, AM)).unwrap();
    t.time.store(AM + 601, SeqCst);
    let restarted = reopen(&t);
    let page = restarted.read(&read(0, t.now())).unwrap();
    assert_eq!(page["state"], "closed");
    assert_eq!(
        later_recalls(&page).len(),
        1,
        "closed Relay still records the restart"
    );
    let last = page["highest"].as_i64().unwrap();
    restarted.start(&start(2, t.now()), true).unwrap();
    renew(&restarted, 2, t.now());
    let fresh = approval_with_recall(t.now(), 2, page["recall"].as_i64().unwrap(), 4);
    let _ = restarted.send(&t.asker, "question", question(), Some(&fresh));
    assert_eq!(restarted.fetch(&t.grok).unwrap()["message"], Value::Null);
    assert_eq!(
        restarted.read(&read(0, t.now())).unwrap()["highest"],
        last,
        "start again needs no gap and cannot wake the ended question"
    );
}

#[test]
fn a_restart_row_at_the_saved_cursor_still_closes_old_state() {
    let t = Talk::new();
    t.send_report();
    let before = t.rows()["highest"].as_i64().unwrap();
    t.send_question();
    let saved = t.rows();
    let dir = t.dir.path().join("relay");
    let db = rusqlite::Connection::open(dir.join("relay.sqlite3")).unwrap();
    db.execute("DELETE FROM audit WHERE row>?1", [before])
        .unwrap();
    db.execute(
        "UPDATE sqlite_sequence SET seq=?1 WHERE name='audit'",
        [before],
    )
    .unwrap();
    let restored = reopen(&t);
    let page = restored.read(&read(0, AM)).unwrap();
    assert_eq!(
        page["highest"], saved["highest"],
        "the restore's restart row occupies the old cursor"
    );
    assert_eq!(
        restored
            .lease(&lease_from_row(1, latest(&saved), AM, 120))
            .unwrap_err()
            .code(),
        "old_state"
    );
    let page = restored.read(&read(0, AM)).unwrap();
    assert_eq!(page["state"], "closed");
    assert_eq!(latest(&page)["reason"], "old_state");
}

#[test]
fn gap_crash_child() {
    let Some(path) = std::env::var_os("RELAY_TEST_GAP_STORE") else {
        return;
    };
    let relay = relay_local(
        path.as_ref(),
        settings(),
        &Arc::new(AtomicI64::new(AM + 601)),
        80,
        |point| {
            if point == "write_recall" {
                Command::new("kill")
                    .args(["-KILL", &std::process::id().to_string()])
                    .status()
                    .unwrap();
            }
        },
    );
    renew(&relay, 1, AM + 601);
}

#[test]
fn crash_between_recall_and_lease_rolls_back_both() {
    use std::os::unix::process::ExitStatusExt;
    let t = queued();
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "gap_crash_child"])
        .env("RELAY_TEST_GAP_STORE", t.dir.path().join("relay"))
        .status()
        .unwrap();
    assert_eq!(
        status.signal(),
        Some(9),
        "child must reach the crash point after recording the gap"
    );
    t.time.store(AM + 601, SeqCst);
    let page = t.rows();
    assert!(later_recalls(&page).is_empty());
    assert_eq!(page["lease_end"], AM + 120);
    renew(&t.relay, 1, t.now());
    assert_eq!(later_recalls(&t.rows())[0]["reason"], "gap");
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
}

#[test]
fn a_new_question_rejects_an_approval_from_before_restart() {
    let t = Talk::new();
    t.send_report();
    let stale = approval(AM, 1, 3);
    let restarted = reopen(&t);
    renew(&restarted, 1, AM);
    assert_eq!(
        restarted
            .send(&t.asker, "question", question(), Some(&stale))
            .expect_err("the recall check applies even before a question occupies its place")
            .code(),
        "approval"
    );
}

fn small() -> morndo_relay::Settings {
    morndo_relay::Settings {
        database_bytes: 128 * 1024,
        ..settings()
    }
}

#[test]
fn serving_starts_on_a_full_database_and_can_stop_and_prune() {
    let t = Talk::with(small(), true);
    let path = t.dir.path().join("relay");
    let last = fill_audit(&path);
    let restarted = Relay::open(
        &path,
        small(),
        signer(1).verifying_key(),
        signer(2).verifying_key(),
        Hooks::new(
            || AM + 91 * 86400,
            |bytes| {
                bytes.fill(75);
                Ok(())
            },
            |_| {},
        ),
    )
    .expect("serve must open at the page limit");
    let page = restarted.read(&read(last, restarted.now())).unwrap();
    assert_eq!(page["recall"], 2);
    assert_eq!(page["highest"], last);
    restarted.stop(&stop(2, restarted.now())).unwrap();
    let page = restarted.read(&read(last, restarted.now())).unwrap();
    assert_eq!(page["recall"], 2, "Stop preserves the recall counter");
    assert_eq!(latest(&page)["event"], "stopped");
    assert!(later_recalls(&page).is_empty());
    restarted.maintain().expect("prune at the page limit");
    assert_eq!(
        restarted.read(&read(0, restarted.now())).unwrap()["rows"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn a_full_database_accepts_the_first_lease_after_a_gap() {
    let t = Talk::with(small(), true);
    let path = t.dir.path().join("relay");
    let last = fill_audit(&path);
    t.time.store(AM + 601, SeqCst);
    let grant = t
        .relay
        .lease(&lease(1, 0, t.now(), 120))
        .expect("lease after gap must work at the page limit");
    assert_eq!(grant["recall"], 2);
    let page = t.relay.read(&read(last, t.now())).unwrap();
    assert_eq!(page["recall_reason"], "gap");
    assert_eq!(page["highest"], last);
    t.relay.stop(&stop(2, t.now())).unwrap();
    t.time.store(AM + 91 * 86400, SeqCst);
    t.relay.maintain().unwrap();
    assert_eq!(t.relay.read(&read(last, t.now())).unwrap()["recall"], 2);
}

fn repeat_after_recall(confirm: bool) {
    let t = queued();
    let receipt = send(&t, &original(1)).unwrap();
    let fetched = t.relay.fetch(&t.grok).unwrap();
    if confirm {
        t.relay
            .ack(
                &t.grok,
                fetched["message"]["delivery"].as_str().unwrap(),
                false,
            )
            .unwrap();
    }
    t.advance(601);
    assert_eq!(
        send(&t, &original(1)).expect("a question Grok already had keeps its receipt"),
        receipt
    );
}

#[test]
fn a_lent_question_accepts_its_original_retry_after_recall() {
    repeat_after_recall(false);
}

#[test]
fn a_confirmed_question_accepts_its_original_retry_after_recall() {
    repeat_after_recall(true);
}

#[test]
fn a_hub_gap_wish_fences_delivery_and_repeated_leases_make_one_recall() {
    for elapsed in [605, 640, 660] {
        assert_hub_gap_wish(elapsed, false);
    }
}

#[test]
fn a_hub_gap_wish_also_fences_periodic_leases_with_every_reply_lost() {
    assert_hub_gap_wish(1260, true);
}

fn assert_hub_gap_wish(elapsed: i64, periodic: bool) {
    let t = queued();
    let seen = t.rows();
    let number = latest(&seen)["row"].as_i64().unwrap();
    let mark = latest(&seen)["mark"].as_str().unwrap();
    let base = seen["recall"].as_i64().unwrap();
    for seconds in (60..elapsed).step_by(if periodic { 60 } else { elapsed as usize }) {
        t.time.store(AM + seconds, SeqCst);
        t.relay
            .lease(&lease_with_mark(1, number, mark, t.now(), 120))
            .unwrap();
    }
    t.time.store(AM + elapsed, SeqCst);
    let lease = lease_with_mark(1, number, mark, t.now(), 120);
    let wished = signed(
        lease
            .document
            .replace("recall=0\ngap=none\n", &format!("recall={base}\ngap=gap\n")),
        1,
    );
    let result = t
        .relay
        .lease(&wished)
        .expect("Relay accepts the signed gap wish");
    let recall = result["recall"].as_i64().unwrap();
    assert_eq!(
        recall,
        base + 1,
        "a hub gap wish fences an otherwise live lease"
    );
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
    assert_eq!(t.relay.lease(&wished).unwrap()["recall"], recall);
    assert_eq!(later_recalls(&t.rows()).len(), 1);
    assert_eq!(latest(&t.rows())["reason"], "gap");
    let fresh = approval_with_recall(t.now(), 1, recall, 4);
    send(&t, &fresh).unwrap();
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap()["message"]["kind"],
        "question"
    );
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
}

#[test]
fn a_new_hub_reads_the_latest_recall_after_ninety_days_and_can_sign() {
    let t = Talk::new();
    t.advance(601);
    let recall = t.rows()["recall"].as_i64().unwrap();
    let grok = t.relay.rotate(morndo_relay::Agent::Grok).unwrap();
    let now = "2027-04-03T05:40:00Z"
        .parse::<jiff::Timestamp>()
        .unwrap()
        .as_second();
    assert!(now - t.now() > 90 * 86_400);
    t.time.store(now, SeqCst);

    // Advance the state written by quiet lease renewals without replaying ninety days of them.
    let db = rusqlite::Connection::open(t.dir.path().join("relay/relay.sqlite3")).unwrap();
    db.execute("UPDATE state SET last_lease=?1", [now - 60])
        .unwrap();
    drop(db);
    t.relay.maintain().unwrap();

    let page = t.relay.read(&read(0, now)).unwrap();
    assert_eq!(page["recall"], recall);
    assert_eq!(page["recall_reason"], "gap");
    assert!(
        page["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["event"] != "recalled"),
        "the hub learns the latest recall after its history row is pruned"
    );
    let lease = t
        .relay
        .lease(&lease_from_row(1, latest(&page), now, 120))
        .unwrap();
    assert_eq!(
        lease["recall"], recall,
        "a quiet renewal does not replace the recall"
    );

    let posted = t.relay.send(&grok, "report", report(), None).unwrap();
    let talk = posted["id"]
        .as_str()
        .unwrap()
        .strip_suffix("/report")
        .unwrap();
    let approval = approval_with_recall(now, 1, page["recall"].as_i64().unwrap(), 4);
    let approval = signed(
        approval
            .document
            .replace("talk=2027-01-01/am", &format!("talk={talk}")),
        1,
    );
    assert_eq!(send(&t, &approval).unwrap()["status"], "accepted");
    assert_eq!(
        t.relay.fetch(&grok).unwrap()["message"]["body"],
        json!({"text":"Is it blue?","post":1})
    );
}

#[test]
fn full_recalls_leave_the_saved_cursor_and_keys_usable() {
    let t = Talk::with(small(), true);
    let path = t.dir.path().join("relay");
    let last = fill_audit(&path);
    let restarted = relay_with_seed(&path, small(), &t.time, 80, |_| {});
    let page = restarted.read(&read(last, AM)).unwrap();
    let seen = page["highest"].as_i64().unwrap();
    let mark = page["rows"].as_array().unwrap().last().map_or_else(
        || page["after_mark"].as_str().unwrap(),
        |row| row["mark"].as_str().unwrap(),
    );
    let first = page["recall"].as_i64().unwrap();
    t.time.store(AM + 601, SeqCst);
    restarted
        .lease(&lease_with_mark(1, seen, mark, t.now(), 120))
        .unwrap();
    let page = restarted.read(&read(seen, t.now())).unwrap();
    assert_eq!(
        page["after_mark"], mark,
        "a second full recall must preserve the hub cursor"
    );
    assert_eq!(page["recall"], first + 1);
    restarted.stop(&stop(2, t.now())).unwrap();
    drop(restarted);

    let reopened = relay_with_seed(&path, small(), &t.time, 90, |_| {});
    let page = reopened.read(&read(seen, t.now())).unwrap();
    assert_eq!(page["after_mark"], mark);
    assert_eq!(page["recall"], first + 2);
    assert_eq!(page["recall_reason"], "restart");
    reopened.start(&start(2, t.now()), true).unwrap();
    reopened
        .lease(&lease_with_mark(2, seen, mark, t.now(), 120))
        .unwrap();
    for key in [&t.grok, &t.asker] {
        assert_eq!(reopened.fetch(key).unwrap()["message"], Value::Null);
    }
}

#[test]
fn a_newer_recall_in_a_lease_detects_a_restored_copy_with_the_same_cursor() {
    let t = Talk::new();
    let page = t.rows();
    let row = latest(&page);
    let next = page["recall"].as_i64().unwrap() + 1;
    let original = lease_from_row(1, row, AM, 120);
    let lease = signed(
        original
            .document
            .replace("recall=0\n", &format!("recall={next}\n")),
        1,
    );
    let error = t
        .relay
        .lease(&lease)
        .expect_err("a higher recall counter reveals an old copy even when the cursor matches");
    assert_eq!(error.code(), "old_state");
    for key in [&t.grok, &t.asker] {
        assert_eq!(t.relay.fetch(key).unwrap_err().code(), "unauthorized");
    }
}

#[test]
fn the_counter_in_a_valid_approval_detects_an_old_copy() {
    let t = Talk::new();
    t.send_report();
    let next = t.rows()["recall"].as_i64().unwrap() + 1;
    let approval = approval_with_recall(AM, 1, next, 3);
    let error =
        send(&t, &approval).expect_err("a higher signed approval counter reveals an old copy");
    assert_eq!(error.code(), "old_state");
    assert_eq!(t.relay.fetch(&t.grok).unwrap_err().code(), "unauthorized");
}

#[test]
fn a_drop_wish_is_recorded_as_drop_and_not_as_a_gap() {
    let t = queued();
    let page = t.rows();
    let original = lease_from_row(1, latest(&page), AM, 120);
    let recall = page["recall"].as_i64().unwrap();
    let lease = signed(
        original.document.replace(
            "recall=0\ngap=none\n",
            &format!("recall={recall}\ngap=drop\n"),
        ),
        1,
    );
    let accepted = t
        .relay
        .lease(&lease)
        .expect("a signed drop wish is a separate reason");
    assert_eq!(accepted["recall"], recall + 1);
    assert_eq!(t.rows()["recall_reason"], "drop");
    assert_eq!(latest(&t.rows())["reason"], "drop");
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
}
