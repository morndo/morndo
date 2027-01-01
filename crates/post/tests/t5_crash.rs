//! Test 5: Killed at each point between "sealed" and "sent" and between "fetched" and "shown":
//! nothing lost, nothing shown twice as new.
mod common;
use common::*;

/// The process must have died at the point, not ended by itself.
#[track_caller]
fn killed(r: &Ran) {
    assert_eq!(r.code, None, "it did not die: {}", r.all());
}

/// Everything bob is shown as new, until nothing is new.
fn drain(h: &Home) -> Vec<String> {
    let mut texts = Vec::new();
    loop {
        let r = h.run(&["read"]);
        if r.code != Some(0) || !r.out.contains("from: ") {
            return texts;
        }
        texts.push(
            r.out
                .split_once("\n\n")
                .unwrap()
                .1
                .lines()
                .map(|line| line.strip_prefix("> ").unwrap())
                .collect::<Vec<_>>()
                .join("\n"),
        );
        assert!(texts.len() < 20);
    }
}

fn contacted() -> Pair {
    let p = pair();
    p.a.send("bob@lab", "hello");
    assert_eq!(drain(&p.b), ["hello"]);
    p.b.send("alice@lab", "back");
    assert_eq!(drain(&p.a), ["back"]);
    p
}

#[test]
fn counterpart_without_a_kill_each_arrives_once() {
    let p = contacted();
    p.a.send("bob@lab", "one");
    p.a.send("bob@lab", "two");
    assert_eq!(drain(&p.b), ["one", "two"]);
}

#[test]
fn killed_while_sending() {
    for first_contact in [true, false] {
        for point in ["sealed", "sent"] {
            let p = if first_contact { pair() } else { contacted() };
            killed(&p.a.crash_release(point, &["send", "bob@lab", "one"]));
            p.a.send("bob@lab", "two");
            let got = p.b.run(&["list"]).ok();
            assert!(!got.err.contains("missing"), "{point}: {}", got.all());
            assert_eq!(
                drain(&p.b),
                ["one", "two"],
                "{point}, first contact {first_contact}"
            );
        }
    }
}

#[test]
fn a_kept_message_also_leaves_with_the_next_list() {
    let p = contacted();
    killed(&p.a.crash_release("sealed", &["send", "bob@lab", "one"]));
    p.a.run(&["list"]).ok();
    assert_eq!(drain(&p.b), ["one"]);
}

#[test]
fn killed_while_receiving() {
    for first_contact in [true, false] {
        for point in ["fetched", "saved", "acked"] {
            let p = if first_contact { pair() } else { contacted() };
            p.a.send("bob@lab", "one");
            killed(&p.b.crash(point, &["list"]));
            assert_eq!(
                drain(&p.b),
                ["one"],
                "{point}, first contact {first_contact}"
            );
            p.a.send("bob@lab", "two");
            assert_eq!(drain(&p.b), ["two"], "{point}");
        }
    }
}

#[test]
fn killed_between_opening_and_shown() {
    for (point, printed) in [("opening", false), ("shown", true)] {
        let p = contacted();
        p.a.send("bob@lab", "one");
        let dead = p.b.crash(point, &["read"]);
        killed(&dead);
        assert_eq!(dead.out.contains("one"), printed, "{point}: {}", dead.all());
        // Not lost: still listed, and said to have perhaps been shown; not offered as new.
        let listed = p.b.run(&["list"]).ok();
        let lines = listed.lines();
        assert_eq!(lines.len(), 1, "{point}: {}", listed.all());
        assert!(
            listed.out.contains("may have been shown"),
            "{point}: {}",
            listed.out
        );
        let again = p.b.run(&["read", &lines[0][0]]).ok();
        assert!(
            again.out.contains("one") && again.out.contains("may have been shown"),
            "{}",
            again.out
        );
        assert!(p.b.run(&["list"]).ok().lines().is_empty());
    }
}

#[test]
fn killed_while_waiting_after_the_fetch() {
    let p = contacted();
    p.a.send("bob@lab", "one");
    killed(&p.b.crash("saved", &["wait", "--seconds", "5"]));
    let woke = p.b.run(&["wait", "--seconds", "5"]).ok();
    assert_eq!(woke.lines().len(), 1);
    assert_eq!(drain(&p.b), ["one"]);
}

#[test]
fn killed_while_joining() {
    for point in ["keyed", "registered"] {
        let mail = Mailbox::start();
        let (a, b) = (Home::new(), Home::new());
        if point == "keyed" {
            killed(&a.crash(point, &["key", "alice@lab"]));
            a.run(&["owner", a.owner_key()]).ok();
        } else {
            mail.admin(&["allow", &a.key("alice@lab", false)]).ok();
            killed(&a.crash(point, &["join", "--mailbox", &mail.url]));
        }
        mail.admin(&["allow", &a.line()]).ok();
        a.join(&mail.url);
        mail.admit(&b, "bob@lab", &mail.url, false);
        a.add(&b);
        b.add(&a);
        b.send("alice@lab", "welcome");
        assert_eq!(drain(&a), ["welcome"], "{point}");
    }
}

#[test]
fn many_at_once_from_one_home() {
    let p = contacted();
    let children: Vec<_> = (0..8)
        .map(|i| {
            p.a.spawn_release(&["send", "bob@lab", &format!("p{i}")], None)
        })
        .collect();
    for mut c in children {
        assert!(c.wait().unwrap().success());
    }
    let got = p.b.run(&["list"]).ok();
    assert!(
        !got.all().contains("missing") && !got.all().contains("REFUSED"),
        "{}",
        got.all()
    );
    let mut texts = drain(&p.b);
    texts.sort();
    assert_eq!(texts, (0..8).map(|i| format!("p{i}")).collect::<Vec<_>>());
}
