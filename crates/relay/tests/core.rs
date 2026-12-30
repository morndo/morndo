mod common;

use std::{
    fs,
    os::unix::{fs::PermissionsExt, process::ExitStatusExt},
    process::Command,
    sync::{
        Arc, Barrier,
        atomic::{AtomicI64, Ordering::SeqCst},
    },
};

use common::*;
use morndo_relay::{Error, Settings, list_text, talk_at};
use proptest::prelude::*;
use serde_json::{Value, json};

fn refused<T: std::fmt::Debug>(result: Result<T, Error>, code: &str) {
    assert_eq!(result.expect_err("call must be refused").code(), code);
}

#[test]
fn direction_order_and_deadlines_use_the_relay_clock() {
    let t = Talk::new();
    for (key, kind) in [
        (&t.grok, "question"),
        (&t.asker, "report"),
        (&t.asker, "answer"),
    ] {
        refused(t.relay.send(key, kind, json!({}), None), "direction");
    }
    refused(
        t.relay.send(&t.grok, "note", json!({}), None),
        "invalid_form",
    );
    refused(
        t.relay.send(&t.asker, "question", question(), None),
        "order",
    );
    refused(
        t.relay
            .send(&t.grok, "answer", json!({"text":"Blue."}), None),
        "order",
    );
    assert_eq!(t.relay.fetch(&t.grok).unwrap(), json!({"message":null}));
    t.advance(-601);
    refused(t.relay.send(&t.grok, "report", report(), None), "window");
    t.advance(1);
    assert_eq!(t.send_report()["id"], "2027-01-01/am/report");
    t.send_question();
    assert_eq!(
        t.relay.fetch(&t.grok).unwrap()["message"]["body"],
        json!({"text":"Is it blue?","post":1})
    );
    t.relay
        .send(&t.grok, "answer", json!({"text":"Blue."}), None)
        .unwrap();
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
    t.advance(3 * 3600 + 60 * 20);
    refused(t.relay.fetch(&t.asker), "window");

    let t = Talk::new();
    t.advance(3001);
    t.send_report();
    refused(
        t.relay.send(&t.asker, "question", question(), None),
        "window",
    );
    let fetched = t.relay.fetch(&t.asker).unwrap();
    let id = fetched["message"]["delivery"].as_str().unwrap();
    assert_eq!(
        t.relay.ack(&t.asker, id, true).unwrap(),
        t.relay.ack(&t.asker, id, true).unwrap()
    );

    let t = Talk::new();
    t.send_report();
    t.advance(3 * 3600 + 60 * 20 + 1);
    refused(
        t.relay.send(&t.asker, "question", question(), None),
        "window",
    );
}

#[test]
fn berlin_transition_days_have_civil_windows() {
    let s = Settings::default();
    for (utc, before, expected) in [
        (
            "2027-03-28T05:30:00Z",
            "2027-03-28T05:29:59Z",
            "2027-03-28/am",
        ),
        (
            "2027-10-31T06:30:00Z",
            "2027-10-31T06:29:59Z",
            "2027-10-31/am",
        ),
        (
            "2027-03-28T13:00:00Z",
            "2027-03-28T12:59:59Z",
            "2027-03-28/pm",
        ),
        (
            "2027-10-31T14:00:00Z",
            "2027-10-31T13:59:59Z",
            "2027-10-31/pm",
        ),
    ] {
        let unix = |iso: &str| iso.parse::<jiff::Timestamp>().unwrap().as_second();
        assert_eq!(talk_at(&s, unix(before)), None);
        assert_eq!(talk_at(&s, unix(utc)).as_deref(), Some(expected));
    }
}

#[test]
fn retries_keep_the_first_body_across_restart() {
    let t = Talk::new();
    let first = t.send_report();
    assert_eq!(t.send_report(), first);
    let path = t.dir.path().join("relay");
    drop(t.relay);
    let reopened = relay(&path, settings(), &t.time, |_| {});
    assert_eq!(
        reopened.send(&t.grok, "report", report(), None).unwrap(),
        first
    );
    let mut different = report();
    different["summary"] = json!("Another pebble.");
    refused(
        reopened.send(&t.grok, "report", different, None),
        "different_content",
    );
    let rows = reopened.read(&read(0, AM)).unwrap();
    assert_eq!(
        rows["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["event"] == "message")
            .count(),
        1
    );
}

#[test]
fn crash_child() {
    let Some(point) = std::env::var_os("RELAY_TEST_POINT") else {
        return;
    };
    let path = std::env::var_os("RELAY_TEST_STORE").unwrap();
    let key = std::io::read_to_string(std::io::stdin()).unwrap();
    let core = relay(
        path.as_ref(),
        settings(),
        &Arc::new(AtomicI64::new(AM)),
        move |stage| {
            if stage == point {
                let _ = Command::new("kill")
                    .args(["-KILL", &std::process::id().to_string()])
                    .status();
            }
        },
    );
    let _ = core.send(&key, "report", report(), None).unwrap();
}

#[test]
fn killed_writer_recovers_a_whole_transaction() {
    use std::{io::Write, process::Stdio};
    for point in [
        "write_message",
        "write_row",
        "before_commit",
        "after_commit",
    ] {
        let t = Talk::new();
        let path = t.dir.path().join("relay");
        drop(t.relay);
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
            .write_all(t.grok.as_bytes())
            .unwrap();
        assert_eq!(child.wait().unwrap().signal(), Some(9), "{point}");
        let core = relay(&path, settings(), &t.time, |_| {});
        let message = core.fetch(&t.asker).unwrap()["message"].clone();
        assert_eq!(!message.is_null(), point == "after_commit", "{point}");
        if !message.is_null() {
            assert_eq!(message["body"], report());
        }
        let first = core.send(&t.grok, "report", report(), None).unwrap();
        assert_eq!(core.send(&t.grok, "report", report(), None).unwrap(), first);
        let rows = core.read(&read(0, AM)).unwrap();
        assert_eq!(
            rows["rows"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| r["event"] == "message")
                .count(),
            1
        );
    }
}

#[test]
fn deliveries_expire_and_are_limited_to_five() {
    let t = Talk::new();
    t.send_report();
    let mut previous = String::new();
    for _ in 0..5 {
        let message = t.relay.fetch(&t.asker).unwrap()["message"].clone();
        let delivery = message["delivery"].as_str().unwrap();
        assert_ne!(delivery, previous);
        if !previous.is_empty() {
            refused(t.relay.ack(&t.asker, &previous, false), "stale_delivery");
        }
        assert_eq!(t.relay.fetch(&t.asker).unwrap()["message"], Value::Null);
        previous = delivery.to_owned();
        t.advance(600);
    }
    assert_eq!(t.relay.fetch(&t.asker).unwrap()["message"], Value::Null);
    assert_eq!(
        t.relay.ack(&t.asker, &previous, false).unwrap()["status"],
        "confirmed"
    );
}

#[test]
fn approval_fields_are_bound_and_failures_leave_the_slot_free() {
    for (field, replacement) in [
        ("action", "read"),
        ("to", "asker"),
        ("talk", "2027-01-01/pm"),
        ("report", &"ab".repeat(32)),
        ("post", "0"),
        ("class", "list"),
        ("table", "1"),
        ("item", "1"),
        ("text", "YWJj"),
        ("text_sha256", &"ab".repeat(32)),
        ("stop", "2"),
        ("issued", "1798785631"),
        ("until", "1798785599"),
        ("nonce", "YQ"),
        ("key", ""),
    ] {
        let t = Talk::new();
        t.send_report();
        let good = approval(AM, 1, 3);
        let wrong = good
            .document
            .lines()
            .map(|line| {
                if line.split_once('=').is_some_and(|(key, _)| key == field) {
                    format!("{field}={replacement}\n")
                } else {
                    format!("{line}\n")
                }
            })
            .collect::<String>();
        refused(
            t.relay.send(
                &t.asker,
                "question",
                question(),
                Some(&signed(wrong, if field == "key" { 2 } else { 1 })),
            ),
            "approval",
        );
        t.send_question();
    }

    let t = Talk::new();
    t.send_report();
    t.relay.stop(&stop(2, AM)).unwrap();
    t.relay.start(&start(2, AM), true).unwrap();
    t.relay.lease(&lease(2, 0, AM, 120)).unwrap();
    refused(
        t.relay
            .send(&t.asker, "question", question(), Some(&approval(AM, 1, 3))),
        "approval",
    );
    t.relay
        .send(&t.asker, "question", question(), Some(&approval(AM, 2, 3)))
        .unwrap();
}

#[test]
fn identical_concurrent_question_retries_create_one_row() {
    let t = Talk::new();
    t.send_report();
    let barrier = Barrier::new(2);
    std::thread::scope(|scope| {
        let send = || {
            barrier.wait();
            t.send_question()
        };
        let one = scope.spawn(send);
        let two = scope.spawn(send);
        assert_eq!(one.join().unwrap(), two.join().unwrap());
    });
    assert_eq!(t.send_question()["status"], "accepted");
    assert_eq!(
        t.rows()["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["id"] == "2027-01-01/am/question")
            .count(),
        1
    );
    refused(
        t.relay.send(
            &t.asker,
            "question",
            json!({"class":"free","post":1,"text":"Different?"}),
            Some(&approval(AM, 1, 3)),
        ),
        "different_content",
    );
}

#[test]
fn list_table_has_all_pairs_and_question_forms_are_disjoint() {
    let expected = [
        "how many people agree in the replies?",
        "which product do they name?",
        "did the maker answer in public?",
        "what did you see yourself, and what do you conclude?",
        "when was it posted?",
        "is it one person, or several with the same wish?",
        "what do they say they use today?",
        "is there a second public source?",
        "is it still there, and unchanged?",
        "what do they say they tried before?",
    ];
    for post in 1..=10 {
        for (i, suffix) in expected.iter().enumerate() {
            assert_eq!(
                list_text(i as u8 + 1, post).unwrap(),
                format!("Post {post}: {suffix}")
            );
        }
    }
    let t = Talk::new();
    t.send_report();
    let free = |text: &str| json!({"class":"free","post":0,"text":text});
    for value in [
        json!({"class":"list","table":1,"item":0,"post":1}),
        json!({"class":"list","table":1,"item":11,"post":1}),
        json!({"class":"list","table":1,"item":1,"post":2}),
        json!({"class":"list","post":1,"text":"Blue?"}),
        json!({"class":"free","table":1,"item":1,"post":1}),
        free("a\nb"),
        free("a\tb"),
        free("a\u{ad}b"),
        free("a\u{202e}b"),
        free("a\u{2028}b"),
        free("https://example.test"),
        free("WWW.example.test"),
        free(&"ä".repeat(301)),
    ] {
        refused(
            t.relay.send(&t.asker, "question", value, None),
            "invalid_form",
        );
        t.advance(60);
    }
    let text = "ä".repeat(300);
    let good = approval(t.now(), 1, 3)
        .document
        .replace("post=1\n", "post=0\n");
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let good = good
        .replace(
            &URL_SAFE_NO_PAD.encode("Is it blue?"),
            &URL_SAFE_NO_PAD.encode(&text),
        )
        .replace(&hash("Is it blue?"), &hash(&text));
    t.relay
        .send(&t.asker, "question", free(&text), Some(&signed(good, 1)))
        .unwrap();
}

#[test]
fn stop_refuses_each_action_and_survives_an_older_number() {
    for action in ["send", "fetch", "ack"] {
        let t = Talk::new();
        t.send_report();
        let fetched = t.relay.fetch(&t.asker).unwrap();
        let delivery = fetched["message"]["delivery"].as_str().unwrap();
        assert_eq!(t.relay.stop(&stop(2, AM)).unwrap()["changed"], true);
        assert_eq!(t.relay.stop(&stop(1, AM)).unwrap()["changed"], false);
        refused(
            match action {
                "send" => t
                    .relay
                    .send(&t.asker, "question", question(), Some(&approval(AM, 2, 3))),
                "fetch" => t.relay.fetch(&t.grok),
                _ => t.relay.ack(&t.asker, delivery, false),
            },
            "closed",
        );
    }
    let t = Talk::with(
        Settings {
            database_bytes: 4096,
            ..settings()
        },
        false,
    );
    t.relay.start(&start(1, AM), true).unwrap();
    t.relay.lease(&lease(1, 0, AM, 120)).unwrap();
    refused(t.relay.send(&t.grok, "report", report(), None), "full");
    t.time.store(AM + 121, SeqCst);
    assert_eq!(t.relay.stop(&stop(2, AM)).unwrap()["changed"], true);
}

#[test]
fn stop_wins_over_a_call_waiting_to_write() {
    let t = Talk::new();
    let ready = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    let writer = relay(&t.dir.path().join("relay"), settings(), &t.time, {
        let (ready, resume) = (ready.clone(), resume.clone());
        move |point| {
            if point == "before_action" {
                ready.wait();
                resume.wait();
            }
        }
    });
    std::thread::scope(|scope| {
        let pending = scope.spawn(|| writer.send(&t.grok, "report", report(), None));
        ready.wait();
        t.relay.stop(&stop(2, AM)).unwrap();
        resume.wait();
        refused(pending.join().unwrap(), "closed");
    });
}

#[test]
fn lease_ends_after_two_minutes_and_renewal_never_shortens_it() {
    let t = Talk::new();
    for bad in [
        lease(1, 0, AM, 121),
        lease(1, 0, AM + 31, 120),
        lease(2, 0, AM, 120),
    ] {
        refused(t.relay.lease(&bad), "lease");
    }
    t.relay.lease(&lease(1, 0, AM, 1)).unwrap();
    t.time.store(AM + 119, SeqCst);
    t.send_report();
    t.time.store(AM + 120, SeqCst);
    refused(t.relay.fetch(&t.asker), "lease");
    t.relay.lease(&lease(1, 0, t.now(), 120)).unwrap();
    assert_eq!(
        t.relay.fetch(&t.asker).unwrap()["message"]["kind"],
        "report"
    );
}

#[test]
fn restored_copy_closes_on_a_higher_seen_and_needs_local_confirmation() {
    let t = Talk::new();
    let path = t.dir.path().join("relay");
    drop(t.relay);
    let backup = fs::read(path.join("relay.sqlite3")).unwrap();
    let core = relay(&path, settings(), &t.time, |_| {});
    core.send(&t.grok, "report", report(), None).unwrap();
    let seen = core.read(&read(0, AM)).unwrap()["highest"]
        .as_i64()
        .unwrap();
    drop(core);
    fs::write(path.join("relay.sqlite3"), backup).unwrap();
    let core = relay(&path, settings(), &t.time, |_| {});
    refused(core.lease(&lease(1, seen, AM, 120)), "old_state");
    refused(core.fetch(&t.asker), "closed");
    refused(core.start(&start(1, AM), false), "confirmation");
    let fresh = start(1, AM).document.replace(&nonce(1), &nonce(5));
    core.start(&signed(fresh, 2), true).unwrap();
    core.lease(&lease(1, 0, AM, 120)).unwrap();
    assert_eq!(
        core.send(&t.grok, "report", report(), None).unwrap()["status"],
        "accepted"
    );
}

#[test]
fn exact_form_boundaries_reach_the_other_side_and_the_hub() {
    let t = Talk::new();
    let mut body = json!({"summary":format!("🟦{}", "ä".repeat(498)), "posts":(0..10).map(|_| json!({
        "url":format!("https://example.test/{}", "u".repeat(479)), "words":format!("🪨{}", "ä".repeat(298))
    })).collect::<Vec<_>>()});
    let mut total = serde_json::to_vec(&body).unwrap().len();
    for post in body["posts"].as_array_mut().unwrap() {
        let trim = (total - 8000).min(596);
        let mut words = post["words"].as_str().unwrap().to_owned();
        words.truncate(words.len() - (trim + trim % 2));
        if trim % 2 != 0 {
            words.push('b');
        }
        post["words"] = json!(words);
        total -= trim;
    }
    assert_eq!(serde_json::to_vec(&body).unwrap().len(), 8000);
    let mut too_big = body.clone();
    too_big["posts"][0]["words"] =
        json!(format!("{}b", body["posts"][0]["words"].as_str().unwrap()));
    refused(
        t.relay.send(&t.grok, "report", too_big, None),
        "invalid_form",
    );
    t.relay.send(&t.grok, "report", body.clone(), None).unwrap();
    assert_eq!(t.relay.fetch(&t.asker).unwrap()["message"]["body"], body);

    let t = Talk::new();
    t.send_report();
    t.send_question();
    let text = format!("🟩{}", "ä".repeat(3998));
    refused(
        t.relay
            .send(&t.grok, "answer", json!({"text":format!("{text}x")}), None),
        "invalid_form",
    );
    t.relay
        .send(&t.grok, "answer", json!({"text":text}), None)
        .unwrap();
    assert!(
        t.rows()["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["body"] == json!({"text":text}))
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]
    #[test]
    fn report_text_round_trips_byte_for_byte(chars in proptest::collection::vec(any::<char>(), 1..60)) {
        let t = Talk::new();
        let text: String = chars.into_iter().collect();
        let body = json!({"summary":text, "posts":report()["posts"]});
        match t.relay.send(&t.grok, "report", body.clone(), None) {
            Ok(_) => {
                prop_assert_eq!(&t.relay.fetch(&t.asker).unwrap()["message"]["body"], &body);
                prop_assert!(t.rows()["rows"].as_array().unwrap().iter().any(|r| r["body"] == body));
            }
            Err(error) => {
                prop_assert_eq!(error.code(), "invalid_form");
                prop_assert!(text.chars().any(|c| c.is_control() && c != '\n' && c != '\t'));
            }
        }
    }
}

#[test]
fn counters_are_per_key_and_refusals_are_coalesced() {
    let t = Talk::new();
    for _ in 0..10 {
        assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
    }
    for _ in 0..10_000 {
        refused(t.relay.fetch(&t.grok), "rate_limit");
    }
    assert_eq!(t.relay.fetch(&t.asker).unwrap()["message"], Value::Null);
    let page = t.rows();
    let rows: Vec<_> = page["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["event"] == "refused")
        .collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["count"], 10_000);
    t.advance(60);
    assert_eq!(t.relay.fetch(&t.grok).unwrap()["message"], Value::Null);
}

#[test]
fn loose_directory_and_database_modes_are_refused() {
    let t = Talk::new();
    let path = t.dir.path().join("relay");
    drop(t.relay);
    for (file, loose, correct) in [
        (path.clone(), 0o755, 0o700),
        (path.join("relay.sqlite3"), 0o644, 0o600),
    ] {
        fs::set_permissions(&file, fs::Permissions::from_mode(loose)).unwrap();
        refused(
            morndo_relay::Relay::open(
                &path,
                settings(),
                signer(1).verifying_key(),
                signer(2).verifying_key(),
                morndo_relay::Hooks::default(),
            ),
            "permissions",
        );
        fs::set_permissions(&file, fs::Permissions::from_mode(correct)).unwrap();
        drop(relay(&path, settings(), &t.time, |_| {}));
    }
}
