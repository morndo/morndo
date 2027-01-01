//! Test 2: Seal proof: no marker in anything the mailbox received or stored.
mod common;
use common::*;

use base64::{Engine, prelude::BASE64_STANDARD};

const SUBJECT: &str = "MARKERSUBJECT-quince-7731";
const TEXT: &str = "MARKERTEXT-marmalade-9902";

fn stored(mail: &Mailbox) -> Vec<u8> {
    all_files(&mail.store)
        .into_iter()
        .flat_map(|(_, b)| b)
        .collect()
}

#[test]
fn a_talk_leaves_no_marker_at_the_mailbox() {
    let p = pair();
    p.a.transmit(&[
        "send",
        "bob@lab",
        &format!("please note {TEXT} now"),
        "--about",
        SUBJECT,
    ])
    .ok();
    // Searched while the message still waits in the store, and again after the talk.
    let waiting = stored(&p.mail);
    assert!(waiting.len() > 1024, "the store holds the sealed message");
    for marker in [SUBJECT, TEXT] {
        assert!(!finds(&waiting, marker), "{marker} in the store");
    }
    assert!(p.b.read().contains(TEXT));
    p.b.transmit(&["send", "alice@lab", TEXT, "--about", SUBJECT])
        .ok();
    assert!(p.a.read().contains(SUBJECT));
    p.a.transmit(&["send", "bob@lab", TEXT, "--about", SUBJECT])
        .ok();
    for marker in [SUBJECT, TEXT] {
        assert!(!finds(&p.proxy.bytes(), marker), "{marker} on the wire");
        assert!(!finds(&stored(&p.mail), marker), "{marker} in the store");
    }
}

#[test]
fn counterpart_an_unsealed_store_gives_the_markers_away() {
    let p = pair();
    // Somebody who does not seal: plain bytes, packed the way bodies are packed.
    let token = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let seen = token.clone();
    p.proxy.on_request(move |path, v| {
        if path == "/fetch" {
            *seen.lock().unwrap() = v["token"].as_str().unwrap().to_owned();
        }
    });
    p.a.run(&["list"]).ok();
    let body = BASE64_STANDARD.encode(format!("{{\"about\":\"{SUBJECT}\",\"text\":\"{TEXT}\"}}"));
    let send = serde_json::json!({
        "token": token.lock().unwrap().clone(), "id": "00000000000000aa",
        "from": "alice@lab", "to": "bob@lab", "kind": 1, "body": body,
    });
    let (status, _) = post(
        &format!("{}/send", p.proxy.url),
        &serde_json::to_vec(&send).unwrap(),
    );
    assert_eq!(status, 400);
    let unsealed = serde_json::to_vec(&send).unwrap();
    for marker in [SUBJECT, TEXT] {
        assert!(
            finds(&p.proxy.bytes(), marker),
            "the search misses {marker} on the wire"
        );
        assert!(
            finds(&unsealed, marker),
            "the search misses {marker} in an unsealed record"
        );
        assert!(!finds(&stored(&p.mail), marker));
    }
}
