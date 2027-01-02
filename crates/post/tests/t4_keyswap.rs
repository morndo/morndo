//! Test 4: The mailbox swaps the receiver's key on second contact: refused.
mod common;
use common::*;

use serde_json::Value;

fn keys_of_mallory(p: &Pair) -> (Value, Value) {
    let m = Home::new();
    p.mail.admit(&m, "mallory@lab", &p.proxy.url, false);
    p_keys(p, "mallory@lab")
}

fn swap(p: &Pair, curve: Value, ed: Value) {
    p.proxy.on_response(move |path, v| {
        if path == "/key" {
            v["curve"] = curve.clone();
            v["ed"] = ed.clone();
        }
    });
}

#[test]
fn a_swapped_key_on_second_contact_is_refused() {
    let p = pair();
    let (curve, ed) = keys_of_mallory(&p);
    p.a.send("bob@lab", "first contact");
    for (c, e) in [
        (curve.clone(), ed.clone()),
        (curve.clone(), Value::Null),
        (Value::Null, ed.clone()),
    ] {
        let (honest_c, honest_e) = (p_keys(&p, "bob@lab").0, p_keys(&p, "bob@lab").1);
        swap(
            &p,
            if c.is_null() { honest_c } else { c },
            if e.is_null() { honest_e } else { e },
        );
        let refused = p.a.transmit(&["send", "bob@lab", "SECRET-after-swap"]);
        assert_eq!(refused.code, Some(67), "{}", refused.all());
        assert!(
            refused.err.contains("REFUSED") && refused.err.contains("key"),
            "{}",
            refused.err
        );
        p.proxy.honest();
    }
    // Counterpart: with the honest key the second contact goes through.
    p.a.send("bob@lab", "second contact");
    assert!(p.b.read().contains("first contact"));
    let second = p.b.read();
    assert!(
        second.contains("second contact") && !second.contains("SECRET"),
        "{second}"
    );
}

fn p_keys(p: &Pair, name: &str) -> (Value, Value) {
    let body = serde_json::to_vec(&serde_json::json!({
        "name": name, "from": "alice@lab", "token": p.a.state()["token"]
    }))
    .unwrap();
    let (_, reply) = post(&format!("{}/key", p.mail.url), &body);
    let v: Value = serde_json::from_slice(&reply).unwrap();
    (v["curve"].clone(), v["ed"].clone())
}

#[test]
fn add_pins_the_line_before_first_contact() {
    let p = pair();
    let (curve, ed) = keys_of_mallory(&p);
    swap(&p, curve.clone(), ed.clone());
    assert_eq!(
        p.a.transmit(&["send", "bob@lab", "wrong key"]).code,
        Some(67)
    );
    p.proxy.honest();
    p.a.add(&p.b);
    p.a.send("bob@lab", "right key");
    assert!(p.b.read().contains("right key"));
    swap(&p, curve, ed);
    assert_eq!(
        p.a.transmit(&["send", "bob@lab", "wrong again"]).code,
        Some(67)
    );
}

#[test]
fn lines_are_stable_across_first_contact_in_both_directions() {
    let p = pair();
    let lines = (p.a.line(), p.b.line());
    p.a.send("bob@lab", "hi");
    assert!(p.b.read().contains("hi"));
    p.b.send("alice@lab", "hi back");
    assert!(p.a.read().contains("hi back"));
    assert_eq!((p.a.line(), p.b.line()), lines);
}

#[test]
fn a_one_time_key_with_a_bad_signature_and_an_empty_supply_are_refused() {
    let p = pair();
    p.proxy.on_response(|path, v| {
        if path == "/claim" {
            v["sig"] =
                base64::Engine::encode(&base64::prelude::BASE64_STANDARD_NO_PAD, [7u8; 64]).into();
        }
    });
    let bad = p.a.transmit(&["send", "bob@lab", "x"]);
    assert_eq!(bad.code, Some(67), "{}", bad.all());
    assert!(bad.err.contains("signature"), "{}", bad.err);
    p.proxy.honest();
    // Strangers use up bob's one-time keys while bob does not look.
    let mut homes = Vec::new();
    let mut ran_out = None;
    for i in 0..25 {
        let h = Home::new();
        p.mail.admit(&h, &format!("s{i}@lab"), &p.proxy.url, false);
        h.add(&p.b);
        let sent = h.transmit(&["send", "bob@lab", "x"]);
        homes.push(h);
        if sent.code != Some(0) {
            ran_out = Some(sent);
            break;
        }
    }
    let ran_out = ran_out.expect("the supply is finite");
    assert_eq!(ran_out.code, Some(67), "{}", ran_out.all());
    assert!(ran_out.err.contains("one-time"), "{}", ran_out.err);
    // Bob looks, the supply is filled again.
    p.b.run(&["list"]).ok();
    p.b.add(homes.last().unwrap());
    homes.last().unwrap().send("bob@lab", "now it works");
    assert!(p.b.read().contains("now it works"));
}
