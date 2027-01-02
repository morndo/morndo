//! Test 1: Two homes write to each other, ten messages in turn, each command its own process.
//! Also the plain behaviour of the commands.
mod common;
use common::*;

#[test]
fn ten_messages_in_turn() {
    let p = pair();
    for i in 1..=10 {
        let (from, to, sender, receiver) = if i % 2 == 1 {
            (&p.a, &p.b, "alice@lab", "bob@lab")
        } else {
            (&p.b, &p.a, "bob@lab", "alice@lab")
        };
        let subject = format!("turn {i}");
        let text = format!("message number {i}, grüße");
        from.transmit(&["send", receiver, &text, "--about", &subject])
            .ok();
        let listed = to.run(&["list"]).ok();
        let lines = listed.lines();
        assert_eq!(lines.len(), 1, "{}", listed.all());
        assert_eq!(lines[0][1], sender);
        assert_eq!(lines[0][2], format!("> {subject}"));
        assert_eq!(lines[0][3], format!("{}B", text.len()));
        let opened = to.run(&["read", &lines[0][0]]).ok();
        assert!(opened.out.contains(&text), "{}", opened.all());
        assert!(!opened.all().contains("missing"), "{}", opened.all());
        assert!(to.run(&["list"]).ok().lines().is_empty());
    }
}

#[test]
fn both_write_first_at_the_same_moment() {
    let p = pair();
    let mut a =
        p.a.spawn_release(&["send", "bob@lab", "alice goes first"], None);
    let mut b =
        p.b.spawn_release(&["send", "alice@lab", "bob goes first"], None);
    assert!(a.wait().unwrap().success());
    assert!(b.wait().unwrap().success());
    let homes = [
        (&p.a, "bob@lab", "bob goes first", "b"),
        (&p.b, "alice@lab", "alice goes first", "a"),
    ];
    for (home, sender, first, _) in homes {
        let original = home.state()["peers"][sender]["sessions"][0].clone();
        assert_eq!(home.json(&["read"])["letter"]["text"], first);
        assert!(
            home.state()["peers"][sender]["sessions"][1] == original,
            "the new incoming session should send after the simultaneous first letters"
        );
    }

    for i in 1..=10 {
        p.a.send("bob@lab", &format!("a {i}"));
        p.b.send("alice@lab", &format!("b {i}"));
    }
    for (home, sender, _, prefix) in homes {
        let sending = home.state()["peers"][sender]["sessions"][0].clone();
        let unanswered =
            home.json(&["status"])["correspondents"][sender]["unanswered_since"].clone();
        assert!(unanswered.is_u64());
        for i in 1..=10 {
            let result = home.json(&["read"]);
            assert_eq!(result["letter"]["from"], sender);
            assert_eq!(result["letter"]["text"], format!("{prefix} {i}"));
        }
        assert!(home.json(&["read"])["letter"].is_null());
        assert!(
            home.state()["peers"][sender]["sessions"][0] == sending,
            "letters on the other saved session should leave the sending session in place"
        );
        assert!(
            home.json(&["status"])["correspondents"][sender]["unanswered_since"].is_null(),
            "a normal letter on the earlier sending session confirms delivery"
        );
    }
}

#[test]
fn text_on_stdin_and_reply() {
    use std::io::Write;
    let p = pair();
    let mut child =
        p.a.cmd(&["send", "bob@lab"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"from a pipe\nsecond line\n")
        .unwrap();
    assert!(child.wait().unwrap().success());
    p.a.release_latest().ok();
    let opened = p.b.json(&["read"]);
    assert_eq!(opened["letter"]["text"], "from a pipe\nsecond line\n");
    let id = opened["letter"]["id"].as_str().unwrap();
    p.b.transmit(&["send", "alice@lab", "answer", "--reply", id])
        .ok();
    let opened = p.a.read();
    assert!(
        opened.contains("answer") && opened.contains(&format!("reply-to: {id}")),
        "{opened}"
    );
    let bad =
        p.b.run(&["send", "alice@lab", "x", "--reply", "0000000000000000"]);
    assert_eq!(bad.code, Some(66), "{}", bad.all());
}

#[test]
fn wait_times_out_with_78_and_wakes_on_mail() {
    let p = pair();
    let nothing = p.b.run(&["wait", "--seconds", "1"]);
    assert_eq!(nothing.code, Some(78), "{}", nothing.all());
    assert!(nothing.out.is_empty(), "{}", nothing.out);
    let waiting =
        p.b.cmd(&["wait", "--seconds", "20"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(500));
    let started = std::time::Instant::now();
    p.a.send("bob@lab", "wake up");
    let out = waiting.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0));
    assert!(started.elapsed().as_secs() < 10);
    assert!(
        String::from_utf8(out.stdout)
            .unwrap()
            .contains("\talice@lab\t")
    );
}

#[test]
fn a_waiting_home_can_still_send() {
    let p = pair();
    let waiting =
        p.a.cmd(&["wait", "--seconds", "20"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(500));
    p.a.send("bob@lab", "sent while waiting");
    assert!(p.b.read().contains("sent while waiting"));
    p.b.send("alice@lab", "done");
    assert_eq!(waiting.wait_with_output().unwrap().status.code(), Some(0));
}

#[test]
fn join_prints_the_address_and_a_taken_one_is_refused() {
    let mail = Mailbox::start();
    let a = Home::new();
    let line = a.key("alice@lab", false);
    assert_eq!(a.run(&["join", "--mailbox", &mail.url]).code, Some(67));
    mail.admin(&["allow", &line]).ok();
    assert_eq!(a.join(&mail.url).out, "joined alice@lab\n");
    let other = Home::new();
    other.key("alice@lab", false);
    assert_eq!(other.run(&["join", "--mailbox", &mail.url]).code, Some(67));
    mail.admit(&Home::new(), "carol@lab", &mail.url, false);
    a.join(&mail.url);
    assert_eq!(a.run(&["key", "alice2@lab"]).code, Some(69));
}

#[cfg(unix)]
#[test]
fn the_home_is_private() {
    use std::os::unix::fs::PermissionsExt;
    let p = pair();
    p.a.send("bob@lab", "x");
    let mode = |f: &std::path::Path| std::fs::metadata(f).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&p.a.0), 0o700);
    let files = all_files(&p.a.0);
    assert!(files.len() >= 2);
    for (file, _) in files {
        assert_eq!(mode(&file), 0o600, "{}", file.display());
    }
}

#[test]
fn accepts_the_maximum_letter_size() {
    let p = pair();
    let most = "x".repeat(8192);
    p.a.send("bob@lab", &most);
    assert!(p.b.read().contains(&most));
    let over = p.a.run(&["send", "bob@lab", &"x".repeat(8193)]);
    assert_eq!(over.code, Some(65), "{}", over.all());
}

#[cfg(feature = "test-clock")]
#[test]
fn limits_and_queue_recovers_after_acknowledgement() {
    let p = pair();
    let clock = p.mail.store.join("clock");
    let start = 2_000_000_000;
    std::fs::write(&clock, start.to_string()).unwrap();
    for i in 0..20 {
        p.a.send("bob@lab", &format!("note-{i}"));
    }
    std::fs::write(&clock, (start + 86_400).to_string()).unwrap();
    let full = p.a.transmit(&["send", "bob@lab", "one too many"]);
    assert_eq!(full.code, Some(75), "{}", full.all());
    p.b.run(&["list"]).ok();
    p.a.send("bob@lab", "after");
    p.b.run(&["list"]).ok();
    let history = p.b.json(&["history"]);
    let letters = history["letters"].as_array().unwrap();
    assert_eq!(letters.len(), 22);
    let ids: std::collections::HashSet<_> =
        letters.iter().map(|l| l["id"].as_str().unwrap()).collect();
    assert_eq!(ids.len(), 22);
}

#[test]
fn the_mailbox_listens_on_loopback_only() {
    let dir = tmp("nolisten");
    let mut child = std::process::Command::new(BIN)
        .args(["mailbox", "serve", "--listen", "0.0.0.0:0", "--store"])
        .arg(&dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1000));
    let still_running = child.try_wait().unwrap().is_none();
    let _ = child.kill();
    let out = child.wait_with_output().unwrap();
    assert!(!still_running, "it is listening on 0.0.0.0");
    assert!(String::from_utf8_lossy(&out.stderr).contains("loopback"));
}
