mod common;
use common::*;

#[test]
fn key_and_line_work_offline() {
    let home = Home::new();
    let line = home.run(&["key", "alder@fern", "--drafts"]).ok().out;
    assert!(line.starts_with("alder@fern#"));
    assert_eq!(home.run(&["line"]).ok().out, line);
    assert_eq!(home.run(&["key", "alder@fern"]).ok().out, line);
    assert_eq!(home.run(&["key", "sedge@hollow"]).code, Some(69));
}

use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::Stdio;
use std::time::{Duration, Instant};

const DAY: u64 = 86_400;
const NOW: u64 = 2_000_000_000;

#[test]
fn unknown_receiver_is_refused_without_network_and_unknown_sender_leaves_no_words() {
    let p = pair();
    let before = p.proxy.bytes();
    assert_eq!(
        p.a.run(&["send", "sedge@hollow", "offline refusal"]).code,
        Some(67)
    );
    assert_eq!(p.proxy.bytes(), before);
    p.b.run(&["remove", "alice@lab"]).ok();
    p.a.send("bob@lab", "marker-yarrow-4");
    assert!(
        p.b.json(&["list"])["letters"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let history = p.b.json(&["history"]);
    assert!(!history["notices"].as_array().unwrap().is_empty());
    assert!(
        !all_files(&p.b.0)
            .iter()
            .any(|(_, b)| finds(b, "marker-yarrow-4"))
    );
    p.b.add(&p.a);
    p.a.send("bob@lab", "known again");
    assert!(p.b.read().contains("known again"));
}

fn fetch(mail: &Mailbox, name: &str, token: &Value) -> (u16, Vec<u8>) {
    post(
        &format!("{}/fetch", mail.url),
        &serde_json::to_vec(&json!({
            "name": name, "token": token, "wait_ms": 0
        }))
        .unwrap(),
    )
}

#[test]
fn admission_and_removal_apply_to_a_running_mailbox() {
    let p = pair();
    let stranger = Home::new();
    stranger.key("bob@lab", false);
    assert_eq!(
        stranger.run(&["join", "--mailbox", &p.mail.url]).code,
        Some(67)
    );
    let token = p.b.state()["token"].clone();
    assert_eq!(fetch(&p.mail, "bob@lab", &token).0, 200);
    let unknown = fetch(&p.mail, "unknown@lab", &token);
    let wrong = fetch(&p.mail, "bob@lab", &json!("synthetic-wrong"));
    assert_eq!(unknown, wrong);
    p.mail.admin(&["remove", "bob@lab"]).ok();
    assert_eq!(fetch(&p.mail, "bob@lab", &token), wrong);
    p.mail.admin(&["allow", &p.b.line()]).ok();
    p.b.join(&p.proxy.url);
    assert_eq!(fetch(&p.mail, "bob@lab", &token).0, 200);
}

fn wait_stops(p: &Pair, stop: impl FnOnce()) {
    let mut child =
        p.b.cmd(&["wait", "--seconds", "20", "--json"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
    let until = Instant::now() + Duration::from_secs(3);
    while !String::from_utf8_lossy(&p.proxy.bytes()).contains("\"wait_ms\":500") {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(10));
    }
    let started = Instant::now();
    stop();
    while child.try_wait().unwrap().is_none() {
        if started.elapsed() >= Duration::from_secs(2) {
            child.kill().unwrap();
            let _ = child.wait();
            panic!("wait stayed open after stop");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(70));
    assert!(output.stdout.is_empty());
}

#[test]
fn home_stop_interrupts_wait_and_hides_new_mail_until_start() {
    let p = pair();
    wait_stops(&p, || {
        p.b.run(&["stop"]).ok();
    });
    assert_eq!(p.b.json(&["status"])["stopped"], true);
    p.a.send("bob@lab", "waiting for start");
    for args in [
        vec!["list"],
        vec!["read"],
        vec!["send", "alice@lab", "kept"],
    ] {
        assert_eq!(p.b.run(&args).code, Some(70));
    }
    p.b.run(&["start"]).ok();
    assert!(p.b.read().contains("waiting for start"));
}

#[test]
fn mailbox_stop_interrupts_wait_and_fences_cached_unread_mail() {
    let p = pair();
    wait_stops(&p, || {
        p.mail.admin(&["stop"]).ok();
    });
    assert_eq!(p.a.transmit(&["send", "bob@lab", "kept"]).code, Some(70));
    p.mail.admin(&["start"]).ok();
    p.a.send("bob@lab", "cached");
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 1);
    p.mail.admin(&["stop"]).ok();
    assert_eq!(p.b.run(&["read"]).code, Some(70));
    p.mail.admin(&["start"]).ok();
    assert!(p.b.read().contains("cached"));
}

fn draft_pair() -> Pair {
    let (mail, proxy) = Proxy::start();
    let (a, b) = (Home::new(), Home::new());
    mail.admit(&a, "alice@lab", &proxy.url, true);
    mail.admit(&b, "bob@lab", &proxy.url, false);
    a.add(&b);
    b.add(&a);
    Pair { a, b, mail, proxy }
}

fn draft(p: &Pair, text: &str) -> (String, String) {
    let before = p.proxy.bytes();
    let v: Value =
        serde_json::from_str(&p.a.run(&["send", "bob@lab", text, "--json"]).ok().out).unwrap();
    assert_eq!(p.proxy.bytes(), before);
    (
        v["id"].as_str().unwrap().into(),
        v["digest"].as_str().unwrap().into(),
    )
}

#[test]
fn release_checks_the_signature_and_the_current_draft() {
    let p = draft_pair();
    let (id, digest) = draft(&p, "draft under review");
    assert_eq!(digest.len(), 64);
    assert_eq!(p.a.json(&["drafts"])["letters"][0]["digest"], digest);
    let proof = p.a.proof(&id);
    let mut invalid = proof.clone();
    invalid["signature"] = json!("invalid");
    assert_eq!(p.a.release(&id, &invalid).code, Some(67));
    let file = p.a.0.join("state.json");
    let original = fs::read_to_string(&file).unwrap();
    fs::write(
        &file,
        original.replace("draft under review", "changed after review"),
    )
    .unwrap();
    assert_eq!(p.a.release(&id, &proof).code, Some(68));
    assert!(p.b.run(&["list"]).ok().lines().is_empty());
    fs::write(&file, original).unwrap();
    p.a.run(&["stop"]).ok();
    assert_eq!(p.a.release(&id, &proof).code, Some(70));
    p.a.run(&["start"]).ok();
    p.a.release(&id, &proof).ok();
    assert!(p.b.read().contains("draft under review"));
    assert_eq!(p.a.json(&["status"])["drafts"], true);
    let (id, _) = draft(&p, "discarded note");
    p.a.run(&["discard", &id]).ok();
    assert_eq!(p.a.json(&["history"])["letters"][1]["state"], "discarded");
}

#[test]
fn release_restarts_at_each_send_boundary_without_sending_twice() {
    for point in ["released", "sealed", "sent"] {
        let p = draft_pair();
        let (id, _) = draft(&p, "once after release");
        let proof = p.a.proof(&id);
        let crashed = p.a.crash_approved_release(point, &id, &proof);
        assert_eq!(crashed.code, None, "{}", crashed.all());
        p.a.release(&id, &proof).ok();
        assert_eq!(p.b.run(&["list"]).ok().lines().len(), 1);
        assert!(p.b.read().contains("once after release"));
        assert_eq!(p.a.json(&["history"])["letters"][0]["state"], "sent");
    }
}

#[test]
fn mailbox_enforces_a_sliding_day_and_counts_a_retried_send_once() {
    let p = pair();
    p.a.clock(NOW);
    let clock = p.mail.store.join("clock");
    fs::write(&clock, NOW.to_string()).unwrap();
    assert_eq!(
        p.a.crash_release("sent", &["send", "bob@lab", "first only once"])
            .code,
        None
    );
    for _ in 1..20 {
        p.a.send("bob@lab", "within limit");
    }
    let denied = p.a.transmit(&["send", "bob@lab", "next day"]);
    assert_eq!(denied.code, Some(77), "{}", denied.all());
    assert!(denied.err.contains(&(NOW + DAY).to_string()));
    p.b.clock(NOW);
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 20);
    fs::write(&clock, (NOW - 3600).to_string()).unwrap();
    p.a.clock(NOW - 3600);
    assert_eq!(
        p.a.transmit(&["send", "bob@lab", "still held"]).code,
        Some(77)
    );
    fs::write(&clock, (NOW + DAY).to_string()).unwrap();
    p.a.clock(NOW + DAY);
    p.b.clock(NOW + DAY);
    p.a.run(&["list"]).ok();
    assert!(p.a.state()["outbox"].as_array().unwrap().is_empty());
    p.a.send("bob@lab", "A fresh approval the next day");
    p.b.run(&["list"]).ok();
    let history = p.b.json(&["history"]);
    let letters = history["letters"].as_array().unwrap();
    assert_eq!(letters.len(), 21);
    assert!(letters.iter().any(|letter| letter["time"] == NOW + DAY));
}

#[test]
fn receiver_holds_the_twenty_first_even_when_mailbox_allows_it() {
    let p = pair();
    p.a.clock(NOW);
    for index in 0..20 {
        p.a.send("bob@lab", &format!("note-{index}"));
    }
    // This mailbox fixture presents the sealed 21st letter regardless of the
    // real mailbox's count. The receiving home's clock never uses envelope time.
    let queued = std::sync::Arc::new(std::sync::Mutex::new(None));
    let captured = queued.clone();
    p.proxy.on_request(move |path, v| {
        if path == "/send" {
            let mut envelope = v.clone();
            envelope.as_object_mut().unwrap().remove("token");
            envelope["n"] = 1000.into();
            envelope["time"] = (NOW + DAY).into();
            *captured.lock().unwrap() = Some(envelope);
        }
    });
    assert_eq!(p.a.transmit(&["send", "bob@lab", "note-20"]).code, Some(77));
    p.proxy.on_response(move |path, value| {
        if path == "/fetch"
            && value["more"] != true
            && let Some(envelope) = queued.lock().unwrap().take()
        {
            value["messages"].as_array_mut().unwrap().push(envelope);
        }
    });
    p.b.clock(NOW);
    let waiting = p.b.json(&["wait", "--seconds", "1"]);
    assert_eq!(waiting["letters"].as_array().unwrap().len(), 20);
    let history = p.b.json(&["history"]);
    let held = &history["letters"][20];
    assert_eq!(held["state"], "held");
    assert_eq!(held["text"], Value::Null);
    assert_eq!(held["about"], Value::Null);
    assert_eq!(held["bytes"], 7);
    assert_eq!(
        p.b.run(&["read", held["id"].as_str().unwrap()]).code,
        Some(66)
    );
    p.b.clock(NOW - 3600);
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 20);
    p.b.clock(NOW + DAY);
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 21);
    p.b.clock(NOW);
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 21);
    p.b.clock(NOW + 30 * DAY);
    p.b.run(&["status"]).ok();
    assert!(
        p.b.json(&["history"])["letters"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(!all_files(&p.b.0).iter().any(|(_, b)| finds(b, "note-")));
}

#[test]
fn mailbox_bounds_concurrent_requests_and_slow_or_oversized_bodies() {
    let mail = Mailbox::start();
    let addr = mail.url.strip_prefix("http://").unwrap();
    let open = |size| {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        write!(stream, "POST /join HTTP/1.1\r\nHost: loopback.invalid\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n").unwrap();
        stream
    };
    let mut waiting: Vec<_> = (0..8).map(|_| open(12)).collect();
    std::thread::sleep(Duration::from_millis(175));
    let mut excess = String::new();
    open(12).read_to_string(&mut excess).unwrap();
    assert!(excess.starts_with("HTTP/1.1 503"), "{excess}");
    let mut expired = String::new();
    waiting.pop().unwrap().read_to_string(&mut expired).unwrap();
    assert!(expired.starts_with("HTTP/1.1 408"), "{expired}");
    drop(waiting);
    let mut oversized = String::new();
    open(200_000).read_to_string(&mut oversized).unwrap();
    assert!(oversized.starts_with("HTTP/1.1 413"), "{oversized}");
    let a = Home::new();
    mail.admit(&a, "rill@heath", &mail.url, false);
}

#[test]
fn default_home_permissions_and_redacted_errors() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    let dir = tmp("default");
    let run = |args: &[&str]| {
        Command::new(BIN)
            .args(args)
            .env_remove("MORNDO_POST_HOME")
            .env("HOME", &dir)
            .output()
            .unwrap()
    };
    let line = run(&["key", "larch@cove"]);
    assert!(line.status.success());
    assert_eq!(run(&["line"]).stdout, line.stdout);
    let home = dir.join(".local/share/morndo-post");
    assert_eq!(
        fs::metadata(&home).unwrap().permissions().mode() & 0o777,
        0o700
    );
    for (file, _) in all_files(&home) {
        assert_eq!(
            fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let bad = run(&[
        "send",
        "sedge@hollow",
        "private-words-in-error",
        "--unknown",
    ]);
    assert_eq!(bad.status.code(), Some(64));
    let err = String::from_utf8_lossy(&bad.stderr);
    assert!(!err.contains("private-words-in-error"));
    let p = pair();
    let secret = p.a.state()["token"].as_str().unwrap().to_owned();
    p.proxy.on_response(move |path, v| {
        if path == "/key" {
            *v = json!({ "curve": secret, "ed": "private-words-in-reply" });
        }
    });
    let bad =
        p.a.transmit(&["send", "bob@lab", "private-words-in-letter"]);
    assert_eq!(bad.code, Some(67));
    assert!(!bad.all().contains("private-words"));
    assert!(!bad.all().contains(p.a.state()["token"].as_str().unwrap()));
}

#[test]
fn history_keeps_both_directions_and_removes_expired_text_on_an_offline_command() {
    let p = pair();
    p.a.clock(NOW);
    p.b.clock(NOW);
    p.a.send("bob@lab", "outgoing iris");
    let opened = p.b.json(&["read"]);
    assert_eq!(opened["letter"]["text"], "outgoing iris");
    p.b.transmit(&[
        "send",
        "alice@lab",
        "incoming fern",
        "--reply",
        opened["letter"]["id"].as_str().unwrap(),
    ])
    .ok();
    assert_eq!(p.a.json(&["list"])["letters"].as_array().unwrap().len(), 1);
    let h = p.a.json(&["history"]);
    assert_eq!(h["letters"][0]["state"], "sent");
    assert_eq!(h["letters"][0]["direction"], "outgoing");
    assert_eq!(h["letters"][1]["state"], "new");
    assert_eq!(h["letters"][1]["direction"], "incoming");
    assert_eq!(h["letters"][1]["time"], NOW);
    assert_eq!(h["letters"][1]["text"], Value::Null);
    assert_eq!(h["letters"][1]["bytes"], 13);
    assert_eq!(p.a.json(&["read"])["letter"]["state"], "read");
    p.a.clock(NOW + 30 * DAY);
    p.a.run(&["line"]).ok();
    assert!(
        p.a.json(&["history"])["letters"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        !all_files(&p.a.0)
            .iter()
            .any(|(_, b)| finds(b, "outgoing iris") || finds(b, "incoming fern"))
    );
}

#[test]
fn removal_ends_an_authenticated_long_poll() {
    let p = pair();
    let token = p.b.state()["token"].clone();
    let url = p.proxy.url.clone();
    let request = std::thread::spawn(move || {
        post(
            &format!("{url}/fetch"),
            &serde_json::to_vec(&json!({
                "name": "bob@lab", "token": token, "wait_ms": 8_000
            }))
            .unwrap(),
        )
    });
    let until = Instant::now() + Duration::from_secs(3);
    while !String::from_utf8_lossy(&p.proxy.bytes()).contains("\"wait_ms\":8000") {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(10));
    }
    let started = Instant::now();
    p.mail.admin(&["remove", "bob@lab"]).ok();
    assert_eq!(request.join().unwrap().0, 403);
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[test]
fn matching_public_keys_alone_do_not_admit_a_join() {
    let (mail, proxy) = Proxy::start();
    let home = Home::new();
    mail.admin(&["allow", &home.key("larch@cove", false)]).ok();
    proxy.on_request(|path, value| {
        if path == "/join" {
            value["token"] = "0".repeat(64).into();
        }
    });
    let bad = home.run(&["join", "--mailbox", &proxy.url]);
    assert_eq!(bad.code, Some(67), "{}", bad.all());
    proxy.honest();
    home.join(&proxy.url);
}

#[test]
fn a_readmitted_home_can_receive_after_rejoining() {
    let p = pair();
    p.mail.admin(&["remove", "bob@lab"]).ok();
    p.mail.admin(&["allow", &p.b.line()]).ok();
    p.b.join(&p.proxy.url);
    p.a.send("bob@lab", "welcome back");
    assert!(p.b.read().contains("welcome back"));
}
