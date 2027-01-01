//! Test 3: Changed byte, repeat, swap between threads, wrong receiver, false sender: each is
//! refused and the next honest message still arrives.
mod common;
use common::*;

use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::Value;
use std::sync::{Arc, Mutex};

fn flip(envelope: &mut Value, at_from_end: usize) {
    let mut b = BASE64_STANDARD
        .decode(envelope["body"].as_str().unwrap())
        .unwrap();
    let i = b.len() - at_from_end;
    b[i] ^= 1;
    envelope["body"] = BASE64_STANDARD.encode(b).into();
}

/// Changes what the mailbox hands out on fetch.
fn on_fetch(p: &Proxy, mut change: impl FnMut(&mut Vec<Value>) + Send + 'static) {
    p.on_response(move |path, v| {
        if path == "/fetch" {
            change(v["messages"].as_array_mut().unwrap());
        }
    });
}

fn talk_both_ways(p: &Pair) {
    p.a.send("bob@lab", "hello");
    assert!(p.b.read().contains("hello"));
    p.b.send("alice@lab", "hello back");
    assert!(p.a.read().contains("hello back"));
}

#[track_caller]
fn refused(home: &Home) {
    let got = home.run(&["list"]).ok();
    assert!(got.lines().is_empty(), "{}", got.all());
    assert!(got.err.contains("REFUSED"), "{}", got.all());
}

#[track_caller]
fn next_one_arrives(p: &Pair) {
    p.proxy.honest();
    p.a.send("bob@lab", "honest again");
    let got = p.b.read();
    assert!(got.contains("honest again"), "{got}");
}

#[test]
fn counterpart_through_an_honest_middle_all_arrives() {
    let p = pair();
    talk_both_ways(&p);
    on_fetch(&p.proxy, |_| {});
    next_one_arrives(&p);
}

#[test]
fn a_changed_byte_in_a_first_message() {
    let p = pair();
    p.a.send("bob@lab", "first");
    on_fetch(&p.proxy, |m| m.iter_mut().for_each(|e| flip(e, 20)));
    refused(&p.b);
    next_one_arrives(&p);
}

#[test]
fn a_changed_byte_in_a_later_message() {
    let p = pair();
    talk_both_ways(&p);
    for at in [1, 20, 200] {
        p.a.send("bob@lab", "tampered with");
        on_fetch(&p.proxy, move |m| m.iter_mut().for_each(|e| flip(e, at)));
        refused(&p.b);
        next_one_arrives(&p);
    }
}

#[test]
fn a_changed_message_id() {
    let p = pair();
    talk_both_ways(&p);
    p.a.send("bob@lab", "x");
    on_fetch(&p.proxy, |m| {
        m.iter_mut()
            .for_each(|e| e["id"] = "00000000000000ff".into())
    });
    refused(&p.b);
    next_one_arrives(&p);
}

#[test]
fn the_same_message_delivered_twice() {
    let p = pair();
    talk_both_ways(&p);
    // Twice in one delivery, and once more later.
    let kept: Arc<Mutex<Option<Value>>> = Arc::default();
    let k = kept.clone();
    p.a.send("bob@lab", "only once");
    on_fetch(&p.proxy, move |m| {
        if let Some(first) = m.first().cloned() {
            *k.lock().unwrap() = Some(first.clone());
            m.push(first);
        }
    });
    let got = p.b.run(&["list"]).ok();
    assert_eq!(got.lines().len(), 1, "{}", got.all());
    assert!(got.err.contains("REFUSED"), "{}", got.all());
    assert!(p.b.read().contains("only once"));
    let again = kept.lock().unwrap().take().unwrap();
    on_fetch(&p.proxy, move |m| m.push(again.clone()));
    refused(&p.b);
    // The same sealed bytes under a new id: the library and the sequence number refuse it.
    let k = kept.clone();
    p.a.send("bob@lab", "second");
    on_fetch(&p.proxy, move |m| {
        if let Some(first) = m.first().cloned() {
            *k.lock().unwrap() = Some(first);
        }
    });
    assert!(p.b.read().contains("second"));
    let mut renamed = kept.lock().unwrap().take().unwrap();
    renamed["id"] = "00000000000000ee".into();
    on_fetch(&p.proxy, move |m| m.push(renamed.clone()));
    refused(&p.b);
    next_one_arrives(&p);
}

#[test]
fn two_messages_swapped_between_threads() {
    let p = pair();
    talk_both_ways(&p);
    p.a.send("bob@lab", "thread one: yes");
    p.a.send("bob@lab", "thread two: no");
    on_fetch(&p.proxy, |m| {
        if m.len() == 2 {
            let (x, y) = (m[0]["body"].clone(), m[1]["body"].clone());
            (m[0]["body"], m[1]["body"]) = (y, x);
        }
    });
    let got = p.b.run(&["list"]).ok();
    assert!(got.lines().is_empty(), "{}", got.all());
    assert_eq!(got.err.matches("REFUSED").count(), 2, "{}", got.all());
    next_one_arrives(&p);
}

#[test]
fn delivered_out_of_order_the_gap_is_said_and_nothing_blocks() {
    let p = pair();
    talk_both_ways(&p);
    p.a.send("bob@lab", "one");
    p.a.send("bob@lab", "two");
    let held: Arc<Mutex<Vec<Value>>> = Arc::default();
    let h = held.clone();
    on_fetch(&p.proxy, move |m| {
        if m.len() == 2 {
            h.lock().unwrap().push(m.remove(0));
        }
    });
    let got = p.b.run(&["list"]).ok();
    assert_eq!(got.lines().len(), 1, "{}", got.all());
    assert!(got.err.contains("missing"), "{}", got.all());
    assert!(p.b.read().contains("two"));
    // The older one turning up afterwards is not the next number: refused.
    let late = held.lock().unwrap().pop().unwrap();
    on_fetch(&p.proxy, move |m| m.push(late.clone()));
    refused(&p.b);
    next_one_arrives(&p);
}

#[test]
fn a_message_for_alice_handed_to_bob() {
    let p = pair();
    let c = Home::new();
    p.mail.admit(&c, "carol@lab", &p.proxy.url, false);
    c.add(&p.a);
    p.a.add(&c);
    talk_both_ways(&p);
    c.send("alice@lab", "for alice only");
    let taken: Arc<Mutex<Option<Value>>> = Arc::default();
    let t = taken.clone();
    on_fetch(&p.proxy, move |m| *t.lock().unwrap() = m.first().cloned());
    assert!(p.a.read().contains("for alice only"));
    for readdressed in [false, true] {
        let mut wrong = taken.lock().unwrap().clone().unwrap();
        if readdressed {
            wrong["to"] = "bob@lab".into();
            wrong["id"] = "00000000000000dd".into();
        }
        on_fetch(&p.proxy, move |m| m.push(wrong.clone()));
        refused(&p.b);
    }
    next_one_arrives(&p);
}

#[test]
fn a_false_sender_name() {
    let p = pair();
    let m = Home::new();
    p.mail.admit(&m, "mallory@lab", &p.proxy.url, false);
    m.add(&p.b);
    talk_both_ways(&p);
    for first in ["trust me", "trust me again"] {
        m.send("bob@lab", first);
        on_fetch(&p.proxy, |msgs| {
            msgs.iter_mut().for_each(|e| e["from"] = "alice@lab".into())
        });
        refused(&p.b);
        p.proxy.honest();
    }
    next_one_arrives(&p);
}

#[test]
fn a_false_sender_name_on_first_contact() {
    let p = pair();
    let m = Home::new();
    p.mail.admit(&m, "mallory@lab", &p.proxy.url, false);
    m.add(&p.b);
    m.send("bob@lab", "i am alice");
    on_fetch(&p.proxy, |msgs| {
        msgs.iter_mut().for_each(|e| e["from"] = "alice@lab".into())
    });
    refused(&p.b);
    next_one_arrives(&p);
}
