mod common;

use common::*;
use morndo_relay::{Envelope, Hooks, Relay};
use serde_json::{Value, json};
use std::process::Command;
use std::sync::{
    Arc, Barrier,
    atomic::{AtomicI64, Ordering::SeqCst},
};

fn original() -> Envelope {
    // Keep the original signature valid across the lease gap.
    signed(
        approval(AM, 1, 3).document.replace(
            &format!("until={}", AM + 60),
            &format!("until={}", AM + 1200),
        ),
        1,
    )
}

fn queued() -> Talk {
    let t = Talk::new();
    t.send_report();
    send(&t, &original()).unwrap();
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

fn recalls(page: &Value) -> Vec<&Value> {
    page["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["event"] == "recalled")
        .collect()
}

fn renew(relay: &Relay, stop: i64, now: i64) {
    let page = relay.read(&read(0, now)).unwrap();
    relay
        .lease(&lease_from_row(stop, latest(&page), now, 120))
        .unwrap();
}

fn stamped(now: i64, stop: i64, recall: i64, nonce: u8) -> Envelope {
    let doc = approval(now, stop, nonce).document;
    let stop = format!("stop={stop}\n");
    let doc = doc
        .lines()
        .filter(|line| !line.starts_with("recall="))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    signed(doc.replace(&stop, &format!("{stop}recall={recall}\n")), 1)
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
        recalls(&restarted.read(&read(0, AM)).unwrap())[0]["reason"],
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
    assert_eq!(recalls(&t.rows())[0]["reason"], "gap");
}

#[test]
fn gap_of_599_keeps_an_unfetched_question() {
    let t = queued();
    t.advance(599);
    assert!(recalls(&t.rows()).is_empty());
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap()["message"]["kind"],
        "question"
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
        recalls(&restarted.read(&read(0, t.now())).unwrap()).len(),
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
        send(&t, &original())
            .expect_err("the old approval cannot wake the question")
            .code(),
        "approval"
    );
}

#[test]
fn a_new_signature_with_an_old_recall_cannot_wake_the_question() {
    let t = queued();
    t.advance(601);
    let stale = stamped(t.now(), 1, 0, 4);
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
    let recall = t.rows()["highest"].as_i64().unwrap() + 1;
    t.advance(601);
    let before_send = t.rows()["highest"].as_i64().unwrap();
    let fresh = stamped(t.now() - 30, 1, recall, 4);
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
        recalls(&page).len(),
        1,
        "first restart records its own recall"
    );
    let stale = stamped(AM, 1, page["highest"].as_i64().unwrap(), 4);
    drop(first);
    let second = reopen(&t);
    let page = second.read(&read(0, AM)).unwrap();
    assert_eq!(recalls(&page).len(), 2);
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
        recalls(&page).len(),
        1,
        "closed Relay still records the restart"
    );
    let last = page["highest"].as_i64().unwrap();
    restarted.start(&start(2, t.now()), true).unwrap();
    renew(&restarted, 2, t.now());
    let fresh = stamped(t.now(), 2, last, 4);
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
    let relay = relay_with_seed(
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
    assert!(recalls(&page).is_empty());
    assert_eq!(page["lease_end"], AM + 120);
    renew(&t.relay, 1, t.now());
    assert_eq!(recalls(&t.rows())[0]["reason"], "gap");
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
            .unwrap_err()
            .code(),
        "approval",
        "the recall check applies even before a question occupies its place"
    );
}
