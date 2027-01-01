mod common;
use common::*;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;

// These cases test injected failures, independently of resource contention.
fn isolated_mailboxes() -> std::sync::MutexGuard<'static, ()> {
    static IO: std::sync::Mutex<()> = std::sync::Mutex::new(());
    IO.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn draft_pair() -> Pair {
    let (mail, proxy) = Proxy::start();
    let (a, b) = (Home::new(), Home::new());
    mail.admit(&a, "alder@fern", &proxy.url, true);
    mail.admit(&b, "reed@cove", &proxy.url, false);
    a.add(&b);
    b.add(&a);
    Pair { a, b, mail, proxy }
}

fn saved_draft(p: &Pair) -> Value {
    serde_json::from_str(
        &p.a.run(&[
            "send",
            "reed@cove",
            "seed tray",
            "--about",
            "greenhouse",
            "--json",
        ])
        .ok()
        .out,
    )
    .unwrap()
}

fn replace_cove(p: &Pair) -> Home {
    let replacement = Home::new();
    p.a.run(&["remove", "reed@cove"]).ok();
    p.mail.admin(&["remove", "reed@cove"]).ok();
    p.mail.admit(&replacement, "reed@cove", &p.proxy.url, false);
    replacement.add(&p.a);
    p.a.add(&replacement);
    replacement
}

#[test]
fn history_only_reveals_incoming_words_after_an_open() {
    let _fixture = isolated_mailboxes();
    let p = pair();
    p.b.send("alice@lab", "outgoing iris");
    p.a.run(&[
        "send",
        "bob@lab",
        "marker-yarrow",
        "--about",
        "marker-borage",
    ])
    .ok();
    p.b.run(&["list"]).ok();
    for stopped in [false, true] {
        if stopped {
            p.b.run(&["stop"]).ok();
            p.mail.admin(&["stop"]).ok();
        }
        let prior = p.proxy.bytes();
        let h = p.b.json(&["history"]);
        assert_eq!(h["letters"][0]["text"], "outgoing iris");
        let unopened = &h["letters"][1];
        assert_eq!(unopened["state"], "new");
        assert_eq!(unopened["about"], Value::Null);
        assert_eq!(unopened["text"], Value::Null);
        assert_eq!(unopened["bytes"], 13);
        let plain = p.b.run(&["history"]).ok().out;
        assert!(plain.contains("not opened yet"));
        assert!(!plain.contains("marker-yarrow") && !plain.contains("marker-borage"));
        assert_eq!(p.proxy.bytes(), prior);
    }
    p.b.run(&["start"]).ok();
    p.mail.admin(&["start"]).ok();
    assert!(p.b.read().contains("marker-yarrow"));
    p.b.run(&["stop"]).ok();
    let h = p.b.json(&["history"]);
    assert_eq!(h["letters"][1]["text"], "marker-yarrow");
    assert_eq!(h["letters"][1]["about"], "marker-borage");
}

fn extra(p: &Pair, name: &str) -> Home {
    let h = Home::new();
    p.mail.admit(&h, name, &p.proxy.url, false);
    h.add(&p.b);
    p.b.add(&h);
    h
}

fn mailbox_queue(p: &Pair) -> Value {
    let response = post(
        &format!("{}/fetch", p.mail.url),
        &serde_json::to_vec(&json!({
            "name": "bob@lab", "token": p.b.state()["token"], "wait_ms": 0
        }))
        .unwrap(),
    );
    assert_eq!(response.0, 200);
    serde_json::from_slice::<Value>(&response.1).unwrap()["messages"].clone()
}

#[test]
fn a_lookup_failure_fences_one_sender_at_every_position_in_a_fetch() {
    let _fixture = isolated_mailboxes();
    for (index, blocked) in ["alice@lab", "carol@lab", "sedge@lab"]
        .into_iter()
        .enumerate()
    {
        let p = pair();
        let c = extra(&p, "carol@lab");
        let s = extra(&p, "sedge@lab");
        for text in ["first", "second"] {
            for sender in [&p.a, &c, &s] {
                sender.send("bob@lab", text);
            }
        }
        let mut keys = 0;
        p.proxy.fail_requests(move |path, _| {
            if path != "/key" {
                return None;
            }
            let at = keys;
            keys += 1;
            (at == index).then_some(if index == 1 { 403 } else { 500 })
        });
        let lines = p.b.run(&["list"]).ok().lines();
        assert_eq!(lines.len(), 4, "{blocked}: {lines:?}");
        assert!(lines.iter().all(|l| l[1] != blocked));
        let state = p.b.state();
        assert!(state["peers"][blocked].is_null());
        assert!(state["rates"][blocked].is_null());
        let waiting = mailbox_queue(&p);
        assert_eq!(waiting.as_array().unwrap().len(), 2);
        assert!(
            waiting
                .as_array()
                .unwrap()
                .iter()
                .all(|e| e["from"] == blocked)
        );
        p.proxy.honest();
        assert_eq!(p.b.run(&["list"]).ok().lines().len(), 6);
        assert_eq!(p.b.state()["peers"][blocked]["received"], 2);
    }
}

#[test]
fn a_failed_ack_keeps_the_sender_fenced_at_each_position_and_lets_others_continue() {
    let _fixture = isolated_mailboxes();
    let names = ["alice@lab", "carol@lab", "sedge@lab"];
    for index in 0..6 {
        let p = pair();
        let c = extra(&p, names[1]);
        let s = extra(&p, names[2]);
        for text in ["first", "second", "third"] {
            for sender in [&p.a, &c, &s] {
                sender.send("bob@lab", text);
            }
        }
        let blocked = names[index % 3];
        let earlier = index / 3;
        let mut acks = 0;
        p.proxy.fail_requests(move |path, _| {
            if path != "/ack" {
                return None;
            }
            let at = acks;
            acks += 1;
            (at == index).then_some(500)
        });
        let lines = p.b.run(&["list"]).ok().lines();
        assert_eq!(lines.len(), 6 + earlier);
        assert_eq!(lines.iter().filter(|l| l[1] == blocked).count(), earlier);
        let state = p.b.state();
        assert_eq!(state["peers"][blocked]["received"], earlier);
        assert_eq!(
            state["rates"][blocked].as_array().map_or(0, Vec::len),
            earlier
        );
        let waiting = mailbox_queue(&p);
        assert_eq!(waiting.as_array().unwrap().len(), 3 - earlier);
        assert!(
            waiting
                .as_array()
                .unwrap()
                .iter()
                .all(|e| e["from"] == blocked)
        );
        p.proxy.honest();
        assert_eq!(p.b.run(&["list"]).ok().lines().len(), 9);
        assert_eq!(p.b.state()["peers"][blocked]["received"], 3);
    }
}

#[test]
fn a_damaged_sender_session_does_not_stop_the_rest_of_a_fetch() {
    let _fixture = isolated_mailboxes();
    let p = pair();
    let c = extra(&p, "carol@lab");
    p.a.send("bob@lab", "establish a session");
    assert!(p.b.read().contains("establish"));
    let original = p.b.state()["peers"]["alice@lab"]["sessions"].clone();
    let mut state = p.b.state();
    state["peers"]["alice@lab"]["sessions"] = json!(["damaged synthetic pickle"]);
    let path = p.b.0.join("state.json");
    fs::write(&path, serde_json::to_vec(&state).unwrap()).unwrap();
    p.a.send("bob@lab", "wait for repair");
    p.a.send("bob@lab", "also wait");
    c.send("bob@lab", "unaffected");
    let lines = p.b.run(&["list"]).ok().lines();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0][1], "carol@lab");
    let mut state = p.b.state();
    assert_eq!(state["peers"]["alice@lab"]["received"], 1);
    assert_eq!(state["rates"]["alice@lab"].as_array().unwrap().len(), 1);
    assert_eq!(mailbox_queue(&p).as_array().unwrap().len(), 2);
    state["peers"]["alice@lab"]["sessions"] = original;
    fs::write(path, serde_json::to_vec(&state).unwrap()).unwrap();
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 3);
}

#[test]
fn draft_digest_and_history_name_the_whole_line() {
    let _fixture = isolated_mailboxes();
    let p = draft_pair();
    let draft = saved_draft(&p);
    let line = p.b.line();
    let bytes = serde_json::to_vec(&json!([line, "greenhouse", null, "seed tray"])).unwrap();
    let expected: String = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(p.a.json(&["drafts"])["letters"][0]["line"], line);
    assert_eq!(draft["digest"], expected);
    p.a.run(&["release", draft["id"].as_str().unwrap(), &expected])
        .ok();
    assert_eq!(p.a.json(&["history"])["letters"][0]["line"], line);
    assert!(p.b.read().contains("seed tray"));
}

#[test]
fn removal_discards_drafts_and_release_still_checks_the_current_line() {
    let _fixture = isolated_mailboxes();
    let p = draft_pair();
    let draft = saved_draft(&p);
    let original = p.a.state()["letters"][0].clone();
    let replacement = replace_cove(&p);
    let id = draft["id"].as_str().unwrap();
    let digest = draft["digest"].as_str().unwrap();
    let before = p.proxy.bytes();
    assert_eq!(p.a.json(&["history"])["letters"][0]["state"], "discarded");
    assert!(
        p.a.json(&["drafts"])["letters"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_ne!(p.a.run(&["release", id, digest]).code, Some(0));
    // Simulate an old draft surviving a local edit to the correspondence state.
    let mut state = p.a.state();
    state["letters"][0] = original;
    fs::write(
        p.a.0.join("state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    assert_ne!(p.a.run(&["release", id, digest]).code, Some(0));
    assert_eq!(p.proxy.bytes(), before);
    assert!(replacement.read().is_empty());
}

#[test]
fn a_reply_cannot_carry_an_old_thread_to_a_replacement_key() {
    let _fixture = isolated_mailboxes();
    let p = draft_pair();
    p.b.send("alder@fern", "a letter from the original key");
    let opened = p.a.json(&["read"]);
    let id = opened["letter"]["id"].as_str().unwrap();
    replace_cove(&p);
    let before = p.proxy.bytes();
    assert_ne!(
        p.a.run(&["send", "reed@cove", "reply to original", "--reply", id])
            .code,
        Some(0)
    );
    assert_eq!(p.proxy.bytes(), before);
}

#[test]
fn stopped_commands_refuse_before_changes_and_join_can_resume_at_another_mailbox() {
    let _fixture = isolated_mailboxes();
    let p = draft_pair();
    let draft = saved_draft(&p);
    let pending = Home::new();
    pending.key("larch@heath", false);
    pending.run(&["stop"]).ok();
    let before = p.proxy.bytes();
    let state = pending.state();
    for command in [
        vec!["key", "larch@heath"],
        vec!["add", &p.a.line()],
        vec!["join", "--mailbox", &p.proxy.url],
        vec!["send", "alder@fern", "note"],
        vec!["list"],
        vec!["read"],
        vec!["wait", "--seconds", "0"],
        vec!["release", "0000000000000000", "synthetic-digest"],
    ] {
        assert_eq!(pending.run(&command).code, Some(70), "{command:?}");
    }
    assert_eq!(pending.state()["url"], state["url"]);
    assert_eq!(pending.state()["allowed"], state["allowed"]);
    assert_eq!(p.proxy.bytes(), before);
    for command in [
        vec!["line"],
        vec!["status"],
        vec!["history"],
        vec!["drafts"],
        vec!["remove", "alder@fern"],
        vec!["stop"],
    ] {
        pending.run(&command).ok();
    }
    p.a.run(&["stop"]).ok();
    p.a.run(&["discard", draft["id"].as_str().unwrap()]).ok();
    pending.run(&["start"]).ok();
    p.mail.admin(&["allow", &pending.line()]).ok();
    pending.join(&p.mail.url);
}

#[test]
fn a_definitively_refused_join_does_not_bind_the_home() {
    let _fixture = isolated_mailboxes();
    let first = Mailbox::start();
    let second = Mailbox::start();
    let home = Home::new();
    let line = home.key("larch@heath", false);
    assert_eq!(home.run(&["join", "--mailbox", &first.url]).code, Some(67));
    assert_eq!(home.state()["url"], "");
    second.admin(&["allow", &line]).ok();
    home.join(&second.url);
}

#[test]
fn a_crash_after_mailbox_ack_recovers_the_staged_letter() {
    let _fixture = isolated_mailboxes();
    let p = pair();
    p.a.send("bob@lab", "staged until acknowledged");
    assert_eq!(p.b.crash("acknowledged", &["list"]).code, None);
    assert!(mailbox_queue(&p).as_array().unwrap().is_empty());
    assert!(p.b.state()["rates"]["alice@lab"].is_null());
    assert!(p.b.read().contains("staged until acknowledged"));
    assert!(p.b.read().is_empty());
    assert_eq!(
        p.b.state()["rates"]["alice@lab"].as_array().unwrap().len(),
        1
    );
}

#[test]
fn an_unconfirmed_key_refresh_does_not_hide_delivered_letters() {
    let _fixture = isolated_mailboxes();
    let p = pair();
    for i in 0..6 {
        let home = Home::new();
        p.mail
            .admit(&home, &format!("clave{i}@lab"), &p.proxy.url, false);
        let claim = serde_json::to_vec(&json!({
            "from": home.state()["name"], "token": home.state()["token"], "name": "bob@lab"
        }))
        .unwrap();
        for _ in 0..2 {
            assert_eq!(post(&format!("{}/claim", p.mail.url), &claim).0, 200);
        }
    }
    p.a.send("bob@lab", "already acknowledged");
    p.proxy
        .fail_requests(|path, _| (path == "/keys").then_some(500));
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 1);
    assert!(mailbox_queue(&p).as_array().unwrap().is_empty());
    p.proxy.honest();
    assert!(p.b.read().contains("already acknowledged"));
    assert!(p.b.read().is_empty());
}

#[test]
fn a_send_waiting_on_stdin_cannot_switch_its_receiver_line() {
    let _fixture = isolated_mailboxes();
    use std::io::Write;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let p = draft_pair();
    p.a.run(&["send", "reed@cove", "draft to expire"]).ok();
    // Observe real pruning so the test need not rely on a save after a clock tick.
    let expires = p.a.state()["letters"][0]["time"].as_u64().unwrap() + 30 * 86_400;
    p.a.clock(expires);
    let mut sender =
        p.a.cmd(&["send", "reed@cove"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while !p.a.state()["letters"].as_array().unwrap().is_empty() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    replace_cove(&p);
    sender
        .stdin
        .take()
        .unwrap()
        .write_all(
            b"old receiver only
",
        )
        .unwrap();
    assert_eq!(sender.wait_with_output().unwrap().status.code(), Some(67));
    assert!(
        p.a.json(&["drafts"])["letters"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn an_expired_staged_receipt_does_not_restore_an_old_letter() {
    let _fixture = isolated_mailboxes();
    let p = pair();
    let now = p.b.state()["now"].as_u64().unwrap() + 1;
    p.b.clock(now);
    p.a.send("bob@lab", "keep for thirty days");
    assert_eq!(p.b.crash("acknowledged", &["list"]).code, None);
    assert!(mailbox_queue(&p).as_array().unwrap().is_empty());
    p.b.clock(now + 30 * 86_400);
    p.b.run(&["status"]).ok();
    assert!(p.b.read().is_empty());
    assert!(
        p.b.json(&["history"])["letters"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn history_pages_keep_a_stable_sender_cursor_and_hide_unopened_words() {
    let Pair {
        a: receiver,
        b: sender,
        mail: _mail,
        proxy: _proxy,
    } = draft_pair();
    for text in ["First sample.", "Second sample.", "Third sample."] {
        sender.run(&["send", "alder@fern", text]).ok();
    }
    receiver.run(&["list"]).ok();
    let path = receiver.0.join("state.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let at = state["letters"][0]["time"].clone();
    let notice = json!({"time": at, "message": "REFUSED a letter: sample", "reported": true});
    state["notices"] = json!([notice, notice]);
    fs::write(path, serde_json::to_vec(&state).unwrap()).unwrap();
    let first: Value = serde_json::from_str(
        &receiver
            .run(&["history", "--json", "--limit", "2"])
            .ok()
            .out,
    )
    .unwrap();
    let rows = first["letters"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|l| l["text"].is_null()));
    assert!(first["notices"][0]["id"].is_string());
    assert_ne!(first["notices"][0]["id"], first["notices"][1]["id"]);
    let cursor = first["next"].as_str().unwrap();
    let second: Value = serde_json::from_str(
        &receiver
            .run(&["history", "--json", "--limit", "2", "--after", cursor])
            .ok()
            .out,
    )
    .unwrap();
    assert_eq!(second["letters"].as_array().unwrap().len(), 1);
    assert!(second["next"].is_null());
    assert_eq!(second["notices"], json!([]));
    assert!(rows.iter().all(|l| l["id"] != second["letters"][0]["id"]));
}

#[test]
fn a_new_line_starts_each_address_part_with_a_letter_or_digit() {
    for name in ["_fern@cove", "fern@-cove", ".fern@cove"] {
        let home = Home::new();
        assert_eq!(home.run(&["key", "--", name]).code, Some(65));
    }
    let home = Home::new();
    home.run(&["key", "0fern@cove-2"]).ok();
}
