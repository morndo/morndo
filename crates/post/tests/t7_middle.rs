//! Two mailbox worlds offer different keys under the same names. Only added lines
//! authorize a recipient or sender, including on the very first letter.
mod common;
use common::*;

use serde_json::Value;
use std::sync::Arc;

struct Middle {
    url: String,
    server: Arc<tiny_http::Server>,
    as_bob: Home,
    as_alice: Home,
    worlds: (Mailbox, Mailbox),
}

impl Drop for Middle {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

impl Middle {
    fn start() -> Middle {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let (for_alice, for_bob) = (
            Mailbox::with_origin(Some(&url)),
            Mailbox::with_origin(Some(&url)),
        );
        let (as_bob, as_alice) = (Home::new(), Home::new());
        for_alice.admit(&as_bob, "bob@lab", &for_alice.url, false);
        for_bob.admit(&as_alice, "alice@lab", &for_bob.url, false);
        let (s, a, b) = (server.clone(), for_alice.url.clone(), for_bob.url.clone());
        std::thread::spawn(move || {
            for mut req in s.incoming_requests() {
                let (a, b) = (a.clone(), b.clone());
                std::thread::spawn(move || {
                    let path = req.url().to_owned();
                    let mut body = Vec::new();
                    req.as_reader().read_to_end(&mut body).unwrap();
                    let v: Value = serde_json::from_slice(&body).unwrap();
                    let alices = match path.as_str() {
                        "/key" | "/send" | "/claim" => v["from"] == "alice@lab",
                        _ => v["name"] == "alice@lab",
                    };
                    let (status, reply) =
                        post(&format!("{}{path}", if alices { &a } else { &b }), &body);
                    let response = tiny_http::Response::from_data(reply).with_status_code(status);
                    let _ = req.respond(response);
                });
            }
        });
        Middle {
            url,
            server,
            as_bob,
            as_alice,
            worlds: (for_alice, for_bob),
        }
    }

    fn homes(&self) -> (Home, Home) {
        let (a, b) = (Home::new(), Home::new());
        self.worlds.0.admit(&a, "alice@lab", &self.url, false);
        self.worlds.1.admit(&b, "bob@lab", &self.url, false);
        self.as_bob.add(&a);
        self.as_alice.add(&b);
        (a, b)
    }
}

#[test]
fn with_no_lines_neither_end_sends_or_reads() {
    let m = Middle::start();
    let (a, b) = m.homes();
    for (from, address, forged) in [(&a, "bob@lab", &m.as_bob), (&b, "alice@lab", &m.as_alice)] {
        assert_eq!(
            from.transmit(&["send", address, "unapproved letter"]).code,
            Some(67)
        );
        assert!(forged.read().is_empty());
    }
    m.as_bob.send("alice@lab", "unapproved sender");
    m.as_alice.send("bob@lab", "unapproved sender");
    for h in [&a, &b] {
        let got = h.run(&["list"]).ok();
        assert!(
            got.lines().is_empty() && got.err.contains("REFUSED"),
            "{}",
            got.all()
        );
        assert!(
            !all_files(&h.0)
                .iter()
                .any(|(_, bytes)| finds(bytes, "unapproved sender"))
        );
    }
}

#[test]
fn line_is_one_line_with_the_whole_fingerprint() {
    let m = Middle::start();
    let (a, b) = m.homes();
    for (home, name) in [(&a, "alice@lab"), (&b, "bob@lab")] {
        let out = home.run(&["line"]).ok().out;
        assert_eq!(out.lines().count(), 1);
        let (address, code) = out.trim().split_once('#').unwrap();
        assert_eq!(address, name);
        assert_eq!(code.len(), 26);
        assert!(
            code.bytes()
                .all(|c| b"0123456789abcdefghjkmnpqrstvwxyz".contains(&c))
        );
        assert_eq!(home.json(&["line"])["line"], out.trim());
    }
}

#[test]
fn with_both_lines_a_lying_mailbox_is_refused_at_first_contact() {
    let m = Middle::start();
    let (a, b) = m.homes();
    a.add(&b);
    b.add(&a);
    for (home, address, other) in [(&a, "bob@lab", &m.as_bob), (&b, "alice@lab", &m.as_alice)] {
        let sent = home.transmit(&["send", address, "genuine draft"]);
        assert_eq!(sent.code, Some(67));
        assert!(sent.err.contains("key"));
        assert!(other.read().is_empty());
    }
    m.as_alice.send("bob@lab", "wrong key");
    m.as_bob.send("alice@lab", "wrong key");
    for h in [&a, &b] {
        let got = h.run(&["list"]).ok();
        assert!(
            got.lines().is_empty() && got.err.contains("REFUSED"),
            "{}",
            got.all()
        );
        assert!(
            !all_files(&h.0)
                .iter()
                .any(|(_, bytes)| finds(bytes, "wrong key"))
        );
    }
}

#[test]
fn each_end_needs_its_own_line() {
    let m = Middle::start();
    let (a, b) = m.homes();
    b.add(&a);
    assert_eq!(
        a.transmit(&["send", "bob@lab", "missing line"]).code,
        Some(67)
    );
    assert_eq!(
        b.transmit(&["send", "alice@lab", "mismatched line"]).code,
        Some(67)
    );
    assert!(m.as_bob.read().is_empty());
    assert!(m.as_alice.read().is_empty());
}

#[test]
fn a_key_swapped_after_the_first_contact() {
    let p = pair();
    p.a.send("bob@lab", "first");
    assert!(p.b.read().contains("first"));
    let other = Home::new();
    p.mail.admit(&other, "sedge@lab", &p.proxy.url, false);
    other.add(&p.b);
    let body = serde_json::to_vec(&serde_json::json!({
        "name": "sedge@lab", "from": "alice@lab", "token": p.a.state()["token"]
    }))
    .unwrap();
    let theirs: Value =
        serde_json::from_slice(&post(&format!("{}/key", p.mail.url), &body).1).unwrap();
    other.send("bob@lab", "wrong sender key");
    p.proxy.on_response(move |path, v| {
        if path == "/key" {
            *v = theirs.clone();
        }
        if path == "/fetch" {
            for e in v["messages"].as_array_mut().unwrap() {
                e["from"] = "alice@lab".into();
            }
        }
    });
    let sent = p.a.transmit(&["send", "bob@lab", "second"]);
    assert_eq!(sent.code, Some(67));
    let got = p.b.run(&["list"]).ok();
    assert!(
        got.lines().is_empty() && got.err.contains("REFUSED"),
        "{}",
        got.all()
    );
}

#[test]
fn counterpart_with_an_honest_mailbox_the_same_lines_work() {
    let p = pair();
    p.a.add(&p.b);
    p.b.add(&p.a);
    p.a.send("bob@lab", "meet by the fern");
    assert!(p.b.read().contains("meet by the fern"));
    p.b.send("alice@lab", "agreed");
    assert!(p.a.read().contains("agreed"));
}

#[test]
fn shortened_altered_or_misaddressed_lines_cannot_authorize_sending() {
    let p = pair();
    let bob = p.b.line();
    let (address, code) = bob.split_once('#').unwrap();
    let mut altered = code.to_owned();
    altered.replace_range(..1, if code.starts_with('2') { "3" } else { "2" });
    for line in [
        format!("{address}#{}", &code[..25]),
        format!("{address}#{}", &code[..8]),
        format!("{address}#"),
        format!("{address}#{code}0"),
        format!("{address}#{}", code.to_ascii_uppercase()),
        format!("{address}#{code}#{code}"),
    ] {
        assert_eq!(
            p.a.run(&["add", &line, "--owner", p.b.owner_key()]).code,
            Some(65)
        );
    }
    assert_eq!(
        p.a.run(&[
            "add",
            &format!("{address}#{altered}"),
            "--owner",
            p.b.owner_key()
        ])
        .code,
        Some(67)
    );
    p.a.run(&["remove", address]).ok();
    p.a.run(&[
        "add",
        &format!("{address}#{altered}"),
        "--owner",
        p.b.owner_key(),
    ])
    .ok();
    assert_eq!(
        p.a.transmit(&["send", address, "key differs"]).code,
        Some(67)
    );
    p.a.run(&[
        "add",
        &format!("bop@lab#{code}"),
        "--owner",
        p.b.owner_key(),
    ])
    .ok();
    assert_eq!(
        p.a.transmit(&["send", "bop@lab", "address differs"]).code,
        Some(67)
    );
    assert!(p.b.read().is_empty());
    p.a.run(&["remove", address]).ok();
    p.a.add(&p.b);
    p.a.send(address, "arrives");
    assert!(p.b.read().contains("arrives"));
}
