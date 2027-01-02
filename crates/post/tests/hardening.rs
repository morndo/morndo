mod common;
use common::*;

use serde_json::{Value, json};
use std::io::Write;
use std::net::TcpStream;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

const DAY: u64 = 86_400;
const NOW: u64 = 2_000_000_000;

fn isolate() -> MutexGuard<'static, ()> {
    static IO: Mutex<()> = Mutex::new(());
    IO.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn drafts() -> Pair {
    let (mail, proxy) = Proxy::start();
    let (a, b) = (Home::new(), Home::new());
    mail.admit(&a, "alice@lab", &proxy.url, true);
    mail.admit(&b, "bob@lab", &proxy.url, false);
    a.add(&b);
    b.add(&a);
    Pair { a, b, mail, proxy }
}

fn draft(home: &Home, rest: &[&str]) -> Value {
    let mut args = vec!["send", "bob@lab", "garden note", "--json"];
    args.extend(rest);
    serde_json::from_str(&home.run(&args).ok().out).unwrap()
}

fn release(home: &Home, d: &Value) -> Ran {
    let id = d["id"].as_str().unwrap();
    home.release(id, &home.proof(id))
}

fn api(url: &str, path: &str, v: Value) -> (u16, Value) {
    let (code, body) = post(&format!("{url}{path}"), &serde_json::to_vec(&v).unwrap());
    (code, serde_json::from_slice(&body).unwrap())
}

fn fetch(mail: &Mailbox, home: &Home) -> Value {
    api(
        &mail.url,
        "/fetch",
        json!({
            "name": home.state()["name"]["line"], "token": home.state()["token"], "wait_ms": 0
        }),
    )
    .1
}

#[test]
fn draft_outlives_the_letter_it_replies_to() {
    let _test = isolate();
    let p = drafts();
    p.a.clock(NOW);
    p.b.clock(NOW);
    p.b.send("alice@lab", "original");
    let opened = p.a.json(&["read"]);
    let id = opened["letter"]["id"].as_str().unwrap();
    p.a.clock(NOW + 29 * DAY);
    let d = draft(&p.a, &["--reply", id]);
    p.a.clock(NOW + 31 * DAY);
    release(&p.a, &d).ok();
    p.b.clock(NOW + 31 * DAY);
    assert_eq!(p.b.json(&["read"])["letter"]["reply_to"], id);
}

#[test]
fn recovered_receipt_expires_at_its_original_arrival_deadline() {
    let _test = isolate();
    let p = pair();
    p.b.clock(NOW);
    p.a.clock(NOW);
    p.a.send("bob@lab", "arrives once");
    assert_eq!(p.b.crash("acknowledged", &["list"]).code, None);
    p.b.clock(NOW + 29 * DAY);
    assert_eq!(p.b.json(&["read"])["letter"]["time"], NOW);
    p.b.clock(NOW + 30 * DAY);
    assert_eq!(
        p.b.json(&["history"])["letters"].as_array().unwrap().len(),
        0
    );
}

#[test]
fn release_reports_its_own_receipt_with_later_letters_waiting() {
    let _test = isolate();
    let p = drafts();
    p.a.clock(NOW);
    p.b.clock(NOW);
    let clock = p.mail.store.join("clock");
    for i in 0..20 {
        std::fs::write(&clock, (NOW - 60 + i).to_string()).unwrap();
        release(&p.a, &draft(&p.a, &[])).ok();
    }
    p.b.run(&["list"]).ok();
    // Queue near the end of the mailbox's daily window so the original
    // one-hour approvals are still valid when the first slot opens.
    let next = NOW + DAY - 60;
    std::fs::write(&clock, (next - 1800).to_string()).unwrap();
    p.a.clock(next - 1800);
    let first = draft(&p.a, &[]);
    let second = draft(&p.a, &[]);
    let first_id = first["id"].as_str().unwrap();
    let second_id = second["id"].as_str().unwrap();
    let first_proof = p.a.proof(first_id);
    let second_proof = p.a.proof(second_id);
    assert_eq!(p.a.release(first_id, &first_proof).code, Some(77));
    assert_eq!(p.a.release(second_id, &second_proof).code, Some(77));
    std::fs::write(clock, next.to_string()).unwrap();
    p.a.clock(next);
    p.a.release(first_id, &first_proof).ok();
    assert_eq!(p.a.release(second_id, &second_proof).code, Some(77));
}

#[test]
fn pages_bound_the_number_of_sealed_envelopes_and_drain_in_order() {
    let _test = isolate();
    let p = pair();
    for i in 0..12 {
        p.a.send("bob@lab", &format!("note {i}"));
    }
    let page = fetch(&p.mail, &p.b);
    let messages = page["messages"].as_array().unwrap();
    assert!(messages.len() <= 8 && !messages.is_empty());
    assert!(
        messages
            .windows(2)
            .all(|pair| pair[0]["n"].as_u64() < pair[1]["n"].as_u64())
    );
    assert_eq!(p.b.run(&["list"]).ok().lines().len(), 12);
}

#[test]
fn oversized_envelopes_are_refused_at_the_mailbox_and_home() {
    use base64::{Engine, prelude::BASE64_STANDARD};
    let _test = isolate();
    let p = pair();
    let huge = |v: &mut Value| {
        let mut bytes = BASE64_STANDARD.decode(v["body"].as_str().unwrap()).unwrap();
        bytes.resize(60_000, 0);
        v["body"] = BASE64_STANDARD.encode(bytes).into();
    };
    p.proxy.on_request(move |path, v| {
        if path == "/send" {
            huge(v);
        }
    });
    assert_eq!(p.a.transmit(&["send", "bob@lab", "first"]).code, Some(65));
    assert_eq!(p.a.state()["outbox"], json!([]));
    assert_eq!(p.a.state()["letters"][0]["state"], "discarded");
    p.proxy.honest();
    // Use the ordinary delivery path to check the home-side length guard separately.
    p.a.send("bob@lab", "Within the mailbox limit");
    p.proxy.on_response(move |path, v| {
        if path == "/fetch"
            && let Some(e) = v["messages"].as_array_mut().unwrap().first_mut()
        {
            huge(e);
        }
    });
    let r = p.b.run(&["list"]).ok();
    assert!(r.err.contains("too large"), "{}", r.all());
}

#[test]
fn routed_counters_and_replay_material_are_separate_from_a_removed_account() {
    let _test = isolate();
    let p = pair();
    let a = p.a.state();
    let own = json!({"from": "alice@lab", "token": a["token"], "name": "alice@lab"});
    assert_eq!(api(&p.mail.url, "/claim", own).0, 403);
    let other = json!({"from": "alice@lab", "token": a["token"], "name": "bob@lab"});
    assert_eq!(api(&p.mail.url, "/claim", other.clone()).0, 200);
    p.mail.admin(&["remove", "bob@lab"]).ok();
    let state: Value =
        serde_json::from_slice(&std::fs::read(p.mail.store.join("mailbox.json")).unwrap()).unwrap();
    assert!(state["accounts"]["bob@lab"].is_null());
    assert!(state["retired_keys"].is_null());
    assert!(
        state["used_keys"]["bob@lab"]
            .as_array()
            .is_some_and(|v| v.len() == 1)
    );
}

#[test]
fn one_partner_cannot_exhaust_another_partners_claims() {
    let _test = isolate();
    let p = pair();
    let c = Home::new();
    p.mail.admit(&c, "sedge@lab", &p.proxy.url, false);
    c.add(&p.b);
    p.b.add(&c);
    let ask = json!({"from": "alice@lab", "token": p.a.state()["token"], "name": "bob@lab"});
    for _ in 0..3 {
        api(&p.mail.url, "/claim", ask.clone());
    }
    assert_eq!(api(&p.mail.url, "/claim", ask).0, 429);
    c.send("bob@lab", "sedge arrives");
    assert!(p.b.read().contains("sedge arrives"));
}

fn stalled(addr: &str, token: Option<&str>) -> TcpStream {
    let mut stream = TcpStream::connect(addr).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream, "POST /fetch HTTP/1.1\r\nHost: loopback.invalid\r\nContent-Length: 80\r\nConnection: close\r\n").unwrap();
    if let Some(token) = token {
        write!(stream, "Authorization: Bearer {token}\r\n").unwrap();
    }
    write!(stream, "\r\n").unwrap();
    stream
}

#[test]
fn slow_unadmitted_bodies_and_one_partner_leave_room_for_other_homes() {
    let _test = isolate();
    let p = pair();
    let address = p.mail.url.strip_prefix("http://").unwrap();
    let a = p.a.state();
    let mut streams: Vec<_> = (0..64).map(|_| stalled(address, None)).collect();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(
        api(
            &p.mail.url,
            "/status",
            json!({"name":"bob@lab","token":p.b.state()["token"],"wait_ms":0})
        )
        .0,
        200
    );
    streams.clear();
    for _ in 0..16 {
        streams.push(stalled(address, a["token"].as_str()));
    }
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(
        api(
            &p.mail.url,
            "/status",
            json!({"name":"alice@lab","token":a["token"],"wait_ms":0})
        )
        .0,
        503
    );
    assert_eq!(
        api(
            &p.mail.url,
            "/status",
            json!({"name":"bob@lab","token":p.b.state()["token"],"wait_ms":0})
        )
        .0,
        200
    );
}

#[test]
fn home_limits_envelopes_and_notice_work_per_pass() {
    let _test = isolate();
    let p = pair();
    p.proxy.on_response(|path, v| {
        if path == "/fetch" {
            v["messages"] = (1..=64)
                .map(|n| json!({"n":n,"id":"","from":"","to":"","kind":0,"body":""}))
                .collect();
        }
    });
    let before = p.proxy.bytes().len();
    p.b.run(&["list"]).ok();
    let bytes = p.proxy.bytes();
    let requests = String::from_utf8_lossy(&bytes[before..]);
    assert!(requests.matches("/ack").count() <= 8);
    assert!(p.b.json(&["history"])["notices"].as_array().unwrap().len() <= 16);
}

#[test]
fn rejected_join_has_no_token_for_a_different_mailbox() {
    let _test = isolate();
    let (_a, proxy) = Proxy::start();
    let b = Mailbox::start();
    let h = Home::new();
    let line = h.key("alder@fern", false);
    let identity = api(&b.url, "/identity", json!({})).1;
    let mailbox_id = identity["mailbox"].clone();
    proxy.on_response(move |path, v| {
        if path == "/identity" {
            *v = identity.clone();
        }
    });
    let captured = Arc::new(Mutex::new(Value::Null));
    let saved = captured.clone();
    proxy.on_request(move |path, v| {
        if path == "/join" {
            *saved.lock().unwrap() = v.clone();
        }
    });
    assert_eq!(h.run(&["join", "--mailbox", &proxy.url]).code, Some(67));
    let old = captured.lock().unwrap().clone();
    assert_eq!(old["origin"], proxy.url);
    assert_eq!(old["mailbox"], mailbox_id);
    assert!(h.state()["token"].as_str().unwrap_or("").is_empty());
    b.admin(&["allow", &line]).ok();
    assert_eq!(api(&b.url, "/join", old.clone()).0, 403);
    h.join(&b.url);
    assert_ne!(old["token"], h.state()["token"]);
}

#[test]
fn every_plain_subject_and_text_line_is_marked() {
    let _test = isolate();
    let p = pair();
    let text = "first\n\nid: a separate line\nabout: another line";
    p.a.transmit(&["send", "bob@lab", text, "--about", "opening second"])
        .ok();
    let id = p.b.run(&["list"]).ok().lines()[0][0].clone();
    let plain = p.b.read();
    assert!(plain.contains("> first\n> \n> id: a separate line\n> about: another line"));
    assert!(plain.contains("> opening second"));
    assert_eq!(p.b.json(&["read", &id])["letter"]["text"], text);
}

#[test]
fn an_unqualified_colliding_id_requires_a_sender() {
    let _test = isolate();
    let p = pair();
    p.a.send("bob@lab", "first");
    let first = p.b.json(&["read"]);
    let id = first["letter"]["id"].as_str().unwrap();
    // An on-disk fixture models two independently authenticated, equal ids.
    let mut state = p.b.state();
    let mut other = state["letters"][0].clone();
    other["from"] = "sedge@lab".into();
    other["text"] = "second".into();
    state["letters"].as_array_mut().unwrap().push(other);
    std::fs::write(
        p.b.0.join("state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    assert_eq!(p.b.run(&["read", id]).code, Some(65));
    assert_eq!(
        p.b.json(&["read", &format!("sedge@lab/{id}")])["letter"]["text"],
        "second"
    );
}

fn send_on_stale_key(p: &Pair) {
    let c = Home::new();
    p.mail.admit(&c, "sedge@lab", &p.proxy.url, false);
    c.add(&p.b);
    p.b.add(&c);
    let captured = Arc::new(Mutex::new(Value::Null));
    let saved = captured.clone();
    p.proxy.on_response(move |path, v| {
        if path == "/claim" {
            *saved.lock().unwrap() = v.clone();
        }
    });
    c.send("bob@lab", "consumes the one-time key");
    assert!(p.b.read().contains("consumes"));
    let stale = captured.lock().unwrap().clone();
    p.proxy.on_response(move |path, v| {
        if path == "/claim" {
            *v = stale.clone();
        }
    });
    p.a.send("bob@lab", "one stale receipt");
    let refused = p.b.run(&["read"]).ok();
    assert!(refused.out.is_empty(), "{}", refused.all());
    assert!(
        refused.err.contains("it does not open"),
        "{}",
        refused.all()
    );
    p.proxy.honest();
}

#[test]
fn a_fresh_letter_from_the_correspondent_recovers_a_stale_session() {
    let _test = isolate();
    let p = pair();
    send_on_stale_key(&p);
    p.b.send("alice@lab", "a fresh session");
    assert_eq!(p.a.json(&["read"])["letter"]["text"], "a fresh session");
    p.a.send("bob@lab", "answer on the fresh session");
    assert_eq!(
        p.b.json(&["read"])["letter"]["text"],
        "answer on the fresh session"
    );
}

#[test]
fn removing_and_adding_a_line_recovers_from_a_stale_one_time_key() {
    let _test = isolate();
    let p = pair();
    send_on_stale_key(&p);
    p.a.run(&["remove", "bob@lab"]).ok();
    p.a.add(&p.b);
    p.a.send("bob@lab", "new session");
    assert!(p.b.read().contains("new session"));
    assert_eq!(
        p.a.state()["peers"]["bob@lab"]["sessions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn full_size_sealed_letters_cross_a_page_at_one_megabit_per_second() {
    let _test = isolate();
    let p = pair();
    let text = "\\".repeat(8192);
    let subject = "\"".repeat(200);
    for _ in 0..9 {
        p.a.transmit(&["send", "bob@lab", &text, "--about", &subject])
            .ok();
    }
    let page = fetch(&p.mail, &p.b);
    let bytes = serde_json::to_vec(&page).unwrap().len();
    assert!(bytes > 180_000 && bytes <= 384 * 1024 + 1024, "{bytes}");
    assert_eq!(page["more"], true);
    p.proxy.tap.lock().unwrap().fetch_bytes_per_second = Some(125_000);
    assert_eq!(p.b.json(&["list"])["letters"].as_array().unwrap().len(), 9);
}

#[test]
fn the_held_quota_discards_overflow_from_one_sender() {
    let _test = isolate();
    let p = pair();
    p.b.clock(NOW);
    p.a.clock(NOW);
    for day in 0..3 {
        std::fs::write(p.mail.store.join("clock"), (NOW + day * DAY).to_string()).unwrap();
        for _ in 0..20 {
            p.a.send("bob@lab", "quota sample");
        }
        p.b.run(&["list"]).ok();
    }
    let h = p.b.json(&["history"]);
    let letters = h["letters"].as_array().unwrap();
    assert_eq!(letters.len(), 40);
    assert_eq!(letters.iter().filter(|l| l["state"] == "held").count(), 20);
    assert!(h["notices"].as_array().unwrap().len() <= 16);
    assert!(
        fetch(&p.mail, &p.b)["messages"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_mailbox_that_never_finishes_its_reply_times_out() {
    let _test = isolate();
    let p = pair();
    p.proxy.on_response(|path, _| {
        if path == "/fetch" {
            std::thread::sleep(Duration::from_secs(10));
        }
    });
    let start = std::time::Instant::now();
    assert_eq!(p.b.run(&["list"]).code, Some(76));
    assert!(start.elapsed() < Duration::from_secs(10));
}

#[test]
fn a_reply_queued_before_fifteen_minutes_still_opens() {
    let _test = isolate();
    let p = pair();
    p.a.clock(NOW);
    p.b.clock(NOW);
    p.a.send("bob@lab", "first letter");
    assert!(p.b.read().contains("first letter"));
    p.b.send("alice@lab", "queued reply");
    p.a.clock(NOW + 900);
    p.a.send("bob@lab", "second letter");
    assert!(p.a.read().contains("queued reply"));
    assert_eq!(
        p.a.json(&["status"])["correspondents"]["bob@lab"]["unanswered_since"],
        Value::Null
    );
}

#[test]
fn three_unanswered_sends_need_only_one_claim() {
    let _test = isolate();
    let p = pair();
    let claims = Arc::new(Mutex::new(0));
    let seen = claims.clone();
    p.proxy.on_request(move |path, _| {
        if path == "/claim" {
            *seen.lock().unwrap() += 1;
        }
    });
    for minute in [0, 15, 30] {
        p.a.clock(NOW + minute * 60);
        p.b.clock(NOW + minute * 60);
        p.a.send("bob@lab", "unanswered");
        assert!(p.b.read().contains("unanswered"));
    }
    assert_eq!(*claims.lock().unwrap(), 1);
    assert_eq!(
        p.a.json(&["status"])["correspondents"]["bob@lab"]["unanswered_since"],
        NOW
    );
}

#[test]
fn removing_and_adding_the_same_line_keeps_a_queued_reply_openable() {
    let _test = isolate();
    let p = pair();
    p.a.send("bob@lab", "first letter");
    assert!(p.b.read().contains("first letter"));
    p.b.send("alice@lab", "queued reply");
    p.a.run(&["remove", "bob@lab"]).ok();
    p.a.add(&p.b);
    assert!(p.a.read().contains("queued reply"));
    p.a.send("bob@lab", "on a fresh session");
    assert_eq!(
        p.a.state()["peers"]["bob@lab"]["sessions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let sending = p.b.state()["peers"]["alice@lab"]["sessions"][0].clone();
    assert!(p.b.read().contains("on a fresh session"));
    assert!(
        p.b.state()["peers"]["alice@lab"]["sessions"][0] == sending,
        "an answered sending session should stay active"
    );

    p.a.run(&["remove", "bob@lab"]).ok();
    let replacement = Home::new();
    replacement.key("bob@lab", false);
    p.a.add(&replacement);
    assert!(p.a.state()["peers"]["bob@lab"].is_null());
}

#[test]
fn a_stopped_retry_preserves_an_uncertain_registration() {
    let _test = isolate();
    let (mail, proxy) = Proxy::start();
    let home = Home::new();
    mail.admin(&["allow", &home.key("larch@heath", false)]).ok();
    let args = ["join", "--mailbox", &proxy.url];
    assert_eq!(home.crash("registered", &args).code, None);
    let registration = home.state();
    mail.admin(&["stop"]).ok();
    assert_eq!(home.run(&args).code, Some(70));
    mail.admin(&["start"]).ok();
    home.run(&args).ok();
    assert_eq!(home.state()["token"], registration["token"]);
}

#[test]
fn ambiguous_join_replies_keep_the_pending_registration() {
    let _test = isolate();
    let (mail, proxy) = Proxy::start();
    let home = Home::new();
    mail.admin(&["allow", &home.key("larch@heath", false)]).ok();
    let args = ["join", "--mailbox", &proxy.url];
    proxy.on_response(|path, value| {
        if path == "/join" {
            *value = json!({});
        }
    });
    assert_eq!(home.run(&args).code, Some(76));
    let registration = home.state();
    assert_eq!(registration["joining"], proxy.url);
    proxy.honest();
    for (status, exit) in [(503, 75), (500, 76), (404, 67), (410, 67), (403, 67)] {
        proxy.fail_requests(move |path, _| (path == "/join").then_some(status));
        assert_eq!(home.run(&args).code, Some(exit));
        assert_eq!(
            home.state()["token"],
            registration["token"],
            "HTTP {status}"
        );
    }
    proxy.honest();
    home.run(&args).ok();
    assert_eq!(home.state()["token"], registration["token"]);
}

#[test]
fn a_full_mailbox_can_readmit_an_address_counted_only_in_seen() {
    let _test = isolate();
    let p = pair();
    let line = p.a.line();
    let (_, code) = line.split_once('#').unwrap();
    p.a.send("bob@lab", "count this sender");
    for n in 0..62 {
        p.mail
            .admin(&["allow", &format!("sprig{n}@lab#{code}")])
            .ok();
    }
    p.mail.admin(&["remove", "alice@lab"]).ok();
    assert_eq!(
        p.mail.admin(&["allow", &format!("extra@lab#{code}")]).code,
        Some(75)
    );
    p.mail.admin(&["allow", &line]).ok();
}

#[test]
fn a_deferred_sender_keeps_its_place_across_page_passes() {
    let _test = isolate();
    let p = pair();
    let mut other_homes = Vec::new();
    for name in ["sedge@lab", "robin@lab"] {
        let home = Home::new();
        p.mail.admit(&home, name, &p.proxy.url, false);
        home.add(&p.b);
        p.b.add(&home);
        other_homes.push(home);
    }
    p.a.send("bob@lab", "first from alder");
    p.a.send("bob@lab", "second from alder");
    for home in &other_homes {
        for _ in 0..15 {
            home.send("bob@lab", "another sender");
        }
    }
    p.a.send("bob@lab", "third from alder");
    let queue = fetch(&p.mail, &p.b);
    let mut fail = true;
    p.proxy.fail_requests(move |path, v| {
        (path == "/key" && v["name"] == "alice@lab" && std::mem::take(&mut fail)).then_some(500)
    });
    let first = p.b.run(&["list"]).ok().lines();
    assert_eq!(first.len(), 30);
    assert!(first.iter().all(|l| l[1] != "alice@lab"));
    let state = p.b.state();
    assert_eq!(
        state["pending"]["alice@lab"]["n"],
        queue["messages"][0]["n"]
    );
    assert!(state["fetch_after"].as_u64() >= queue["messages"][1]["n"].as_u64());
    for _ in 0..3 {
        p.b.run(&["list"]).ok();
    }
    let from_alder: Vec<_> = p.b.state()["letters"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|letter| letter["from"] == "alice@lab")
        .map(|letter| letter["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        from_alder,
        ["first from alder", "second from alder", "third from alder"]
    );
}

#[test]
fn randomized_receipts_survive_paging_failures_and_restarts_in_sender_order() {
    fn draw(seed: &mut u64, limit: u64) -> u64 {
        *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        (*seed >> 32) % limit
    }

    let _test = isolate();
    for seed in [11, 37, 83] {
        let p = pair();
        let mut schedule = seed;
        let mut senders = Vec::new();
        let mut expected = std::collections::BTreeMap::new();
        for n in 0..12 {
            let home = Home::new();
            let name = format!("sprig{n}@lab");
            p.mail.admit(&home, &name, &p.proxy.url, false);
            home.add(&p.b);
            p.b.add(&home);
            expected.insert(name.clone(), Vec::<String>::new());
            senders.push((name, home, 3 + draw(&mut schedule, 8)));
        }
        let total: u64 = senders.iter().map(|(_, _, left)| left).sum();
        for n in 0..total {
            let at = draw(&mut schedule, senders.len() as u64) as usize;
            let (name, home, left) = (0..senders.len())
                .map(|offset| (at + offset) % senders.len())
                .find(|&at| senders[at].2 > 0)
                .map(|at| &mut senders[at])
                .unwrap();
            let text = format!("letter {n}");
            home.send("bob@lab", &text);
            expected.get_mut(name).unwrap().push(text);
            *left -= 1;
        }

        let mut pages = seed;
        p.proxy.on_response(move |path, value| {
            if path == "/fetch" {
                let rows = value["messages"].as_array_mut().unwrap();
                let room = 1 + draw(&mut pages, 8) as usize;
                if rows.len() > room {
                    rows.truncate(room);
                    value["more"] = json!(true);
                }
            }
        });
        let mut failures = seed;
        p.proxy
            .fail_requests(move |_, _| (draw(&mut failures, 7) == 0).then_some(500));
        let boundaries = ["fetched", "saved", "acknowledged", "acked"];
        let mut crashes = 0;
        for _ in 0..24 {
            let run = match draw(&mut schedule, 7) {
                at @ 0..=3 => p.b.crash(boundaries[at as usize], &["list"]),
                _ => p.b.run(&["list"]),
            };
            assert!(matches!(run.code, None | Some(0 | 76)), "{}", run.all());
            crashes += usize::from(run.code.is_none());
        }
        assert!(crashes > 0, "seed {seed}");

        p.proxy.honest();
        let mut shown = std::collections::BTreeMap::<String, Vec<String>>::new();
        for _ in 0..total {
            let result = p.b.json(&["read"]);
            let letter = &result["letter"];
            if letter.is_null() {
                break;
            }
            shown
                .entry(letter["from"].as_str().unwrap().into())
                .or_default()
                .push(letter["text"].as_str().unwrap().into());
        }
        assert!(p.b.json(&["read"])["letter"].is_null(), "seed {seed}");
        assert_eq!(shown, expected, "seed {seed}");
    }
}

#[test]
fn a_full_pair_keeps_other_letters_moving() {
    let _test = isolate();
    let p = pair();
    let c = Home::new();
    p.mail.admit(&c, "sedge@lab", &p.proxy.url, false);
    p.a.add(&c);
    c.add(&p.a);
    let clock = p.mail.store.join("clock");
    std::fs::write(&clock, NOW.to_string()).unwrap();
    p.a.clock(NOW);
    for _ in 0..20 {
        p.a.send("bob@lab", "waiting for reed");
    }
    assert_eq!(
        p.a.transmit(&["send", "bob@lab", "still waiting"]).code,
        Some(77)
    );
    let before = p.proxy.bytes().len();
    p.a.run(&["list"]).ok();
    assert!(!String::from_utf8_lossy(&p.proxy.bytes()[before..]).contains("/send"));

    std::fs::write(&clock, (NOW + DAY).to_string()).unwrap();
    p.a.clock(NOW + DAY);
    c.clock(NOW + DAY);
    p.a.send("sedge@lab", "another route");
    let state = p.a.state();
    assert_eq!(state["outbox"], json!([]));
    assert!(state["letters"].as_array().unwrap().iter().any(|letter| {
        letter["text"] == "still waiting"
            && letter["state"] == "discarded"
            && letter["send_failure"] == "signature_expired"
    }));
    assert_eq!(c.json(&["read"])["letter"]["text"], "another route");
}

#[test]
fn a_full_pair_does_not_spend_writes_and_receipts_can_drain_it() {
    let _test = isolate();
    let p = pair();
    let clock = p.mail.store.join("clock");
    std::fs::write(&clock, NOW.to_string()).unwrap();
    for _ in 0..20 {
        p.a.send("bob@lab", "queued");
    }
    let next = NOW + DAY;
    std::fs::write(&clock, next.to_string()).unwrap();
    assert_eq!(p.a.transmit(&["send", "bob@lab", "waiting"]).code, Some(75));
    std::fs::write(&clock, (next + 1).to_string()).unwrap();
    let before = p.proxy.bytes().len();
    p.a.run(&["list"]).ok();
    assert_eq!(
        String::from_utf8_lossy(&p.proxy.bytes()[before..])
            .matches("/send")
            .count(),
        1
    );
    let path = p.mail.store.join("mailbox.json");
    let mut store: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_ne!(store["accounts"]["alice@lab"]["writes"]["day"], next / DAY);
    store["accounts"]["bob@lab"]["writes"] = json!({"day": next / DAY, "count": 512});
    std::fs::write(&path, serde_json::to_vec(&store).unwrap()).unwrap();
    assert_eq!(p.b.json(&["list"])["letters"].as_array().unwrap().len(), 20);
    p.a.run(&["list"]).ok();
    assert!(p.a.state()["outbox"].as_array().unwrap().is_empty());
}

#[test]
fn later_letters_arrive_after_a_full_refusal_quota_without_inferred_gaps() {
    let _test = isolate();
    let p = pair();
    for _ in 0..16 {
        p.a.send("bob@lab", "sample to refuse");
    }
    p.proxy.on_response(|path, value| {
        if path == "/fetch" {
            for envelope in value["messages"].as_array_mut().unwrap() {
                envelope["body"] = json!("");
            }
        }
    });
    let refused = p.b.json(&["list"]);
    assert_eq!(refused["notices"].as_array().unwrap().len(), 16);
    p.proxy.honest();
    p.a.send("bob@lab", "the next good letter");
    let shown = p.b.json(&["read"]);
    assert_eq!(shown["letter"]["text"], "the next good letter");
    assert_eq!(shown["notices"], json!([]));
}

#[test]
fn a_wait_checks_the_correspondent_before_consulting_the_store() {
    let _test = isolate();
    let p = pair();
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .open(p.mail.store.join("lock"))
        .unwrap();
    lock.lock().unwrap();
    let url = p.mail.url.clone();
    let request = json!({
        "name": "bob@lab",
        "from": "alice@lab",
        "token": p.a.state()["token"],
        "wait_ms": 100
    });
    let (sent, received) = std::sync::mpsc::channel();
    let call = std::thread::spawn(move || {
        sent.send(api(&url, "/fetch", request).0).unwrap();
    });
    let reply = received.recv_timeout(Duration::from_secs(1));
    drop(lock);
    call.join().unwrap();
    assert_eq!(reply, Ok(403));
}

#[test]
fn an_idle_connection_closes_without_delaying_an_admitted_home() {
    use std::io::Read;
    let _test = isolate();
    let p = pair();
    let mut socket = TcpStream::connect(p.mail.url.trim_start_matches("http://")).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    p.a.run(&["list"]).ok();
    assert_eq!(socket.read(&mut [0]).unwrap(), 0);
}

#[test]
fn empty_inbox_passes_only_save_when_the_clock_advances() {
    use std::os::unix::fs::MetadataExt;
    let _test = isolate();
    let p = pair();
    let path = p.b.0.join("state.json");
    for second in 0..3 {
        p.b.clock(NOW + second);
        let original = std::fs::File::open(&path).unwrap();
        p.b.run(&["list"]).ok();
        assert_ne!(
            std::fs::metadata(&path).unwrap().ino(),
            original.metadata().unwrap().ino()
        );
        let advanced = std::fs::File::open(&path).unwrap();
        p.b.run(&["list"]).ok();
        assert_eq!(
            std::fs::metadata(&path).unwrap().ino(),
            advanced.metadata().unwrap().ino()
        );
    }
}

#[test]
fn further_first_messages_do_not_confirm_a_reply() {
    let _test = isolate();
    let p = pair();
    p.a.clock(NOW);
    p.b.clock(NOW);
    p.b.send("alice@lab", "first letter");
    assert_eq!(p.a.json(&["read"])["letter"]["text"], "first letter");
    p.a.send("bob@lab", "first reply");
    p.b.send("alice@lab", "before checking the inbox");
    assert_eq!(
        p.a.json(&["read"])["letter"]["text"],
        "before checking the inbox"
    );
    assert_eq!(
        p.a.json(&["status"])["correspondents"]["bob@lab"]["unanswered_since"],
        NOW
    );
    assert_eq!(p.b.json(&["read"])["letter"]["text"], "first reply");
    p.b.send("alice@lab", "after reading the reply");
    assert_eq!(
        p.a.json(&["read"])["letter"]["text"],
        "after reading the reply"
    );
    assert!(p.a.json(&["status"])["correspondents"]["bob@lab"]["unanswered_since"].is_null());
}
