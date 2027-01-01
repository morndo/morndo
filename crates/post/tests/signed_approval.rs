mod common;

use std::io::Read;
use std::process::Command;
use std::{env, fs};

use base64::{Engine, prelude::BASE64_STANDARD as B64};
use common::approval::{Signer, nonce, pipe};
use common::{Home, Mailbox, post};
use serde_json::{Value, json};
use vodozemac::Curve25519PublicKey;
use vodozemac::olm::{Account, AccountPickle, Session, SessionConfig, SessionPickle};

const NOW: u64 = 1_900_000_000;
const ID: &str = "0123456789abcdef";
const OTHER_ID: &str = "fedcba9876543210";
const BODY: &str = "Saffron seedlings\n\tunder the east window.";

fn set_pin(home: &Home, name: &str, line: Option<&str>, key: Option<&str>) {
    let mut state = home.state();
    if let Some(line) = line {
        state["allowed"][name] = json!(line.split_once('#').unwrap().1);
        if let Some(key) = key {
            state["owner_keys"][name] = json!(key);
        } else {
            state["owner_keys"].as_object_mut().unwrap().remove(name);
        }
    } else {
        state["owner_key"] = json!(key);
    }
    fs::write(
        home.0.join("state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
}

struct Fixture {
    mail: Mailbox,
    a: Home,
    b: Home,
    signer: Signer,
    receiver: Signer,
}

impl Fixture {
    fn new() -> Self {
        let mail = Mailbox::start();
        fs::write(mail.store.join("clock"), NOW.to_string()).unwrap();
        let (a, b) = (Home::new(), Home::new());
        a.clock(NOW);
        b.clock(NOW);
        mail.admit(&a, "larch@fen", &mail.url, false);
        mail.admit(&b, "reed@cove", &mail.url, false);
        let (signer, receiver) = (Signer::new(), Signer::new());
        set_pin(&a, "", None, Some(&signer.public));
        set_pin(&b, "", None, Some(&receiver.public));
        set_pin(&a, "reed@cove", Some(&b.line()), Some(&receiver.public));
        set_pin(&b, "larch@fen", Some(&a.line()), Some(&signer.public));
        Self {
            mail,
            a,
            b,
            signer,
            receiver,
        }
    }

    fn fields(&self, id: &str) -> Value {
        json!({
            "purpose": "letter-send", "version": 1, "sender_line": self.a.line(),
            "receiver_line": self.b.line(), "id": id, "thread": format!("larch@fen/{ID}"),
            "subject": "Seed tray", "reply": OTHER_ID, "body": BODY,
        })
    }

    fn inner(&self, letter: &Value, approval: Option<&Value>, seq: u64) -> Value {
        let mut inner = json!({
            "from": "larch@fen", "to": "reed@cove", "id": letter["id"], "seq": seq,
            "thread": letter["thread"], "reply_to": letter["reply"], "about": letter["subject"],
            "text": letter["body"],
        });
        if let Some(approval) = approval {
            inner["approval"] = json!({
                "purpose": approval["letter"]["purpose"], "version": approval["letter"]["version"],
                "sender_line": approval["letter"]["sender_line"], "receiver_line": approval["letter"]["receiver_line"],
                "nonce": approval["nonce"], "expires_at": approval["expires_at"], "signature": approval["signature"],
            });
        }
        inner
    }

    fn send_inner(&self, inner: &Value) {
        let mut command = Command::new(env::current_exe().unwrap());
        command.args(["--exact", "alternate_post_process", "--nocapture"]);
        command.env("ALTERNATE_POST_HOME", &self.a.0);
        let output = pipe(command, &serde_json::to_vec(inner).unwrap());
        assert!(
            output.status.success(),
            "alternate sender failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn refused(&self, reason: &str) {
        let list = self.b.json(&["list"]);
        assert_eq!(
            list["letters"],
            json!([]),
            "a refused letter appeared in list: {list}"
        );
        assert_eq!(self.b.json(&["read"])["letter"], Value::Null);
        let history = self.b.json(&["history"]);
        assert!(
            history["letters"]
                .as_array()
                .unwrap()
                .iter()
                .all(|l| l["state"] == "read"),
            "{history}"
        );
        assert!(
            !self.b.state()["letters"]
                .to_string()
                .contains("rejected marker")
        );
        let status = self.b.json(&["status"]);
        assert_eq!(
            status["refused"][reason], 1,
            "wrong refusal reason: {status}"
        );
    }
}

// A different process reads the sender's home, obtains a transport key from the
// keeper and constructs the entire enclosure itself. It never invokes post.
#[test]
fn alternate_post_process() {
    let Some(dir) = env::var_os("ALTERNATE_POST_HOME") else {
        return;
    };
    let dir = std::path::PathBuf::from(dir);
    let state: Value = serde_json::from_slice(&fs::read(dir.join("state.json")).unwrap()).unwrap();
    let key = fs::read(dir.join("key")).unwrap().try_into().unwrap();
    let account = Account::from_pickle(
        AccountPickle::from_encrypted(state["account"].as_str().unwrap(), &key).unwrap(),
    );
    let mut bytes = Vec::new();
    std::io::stdin().read_to_end(&mut bytes).unwrap();
    let inner: Value = serde_json::from_slice(&bytes).unwrap();
    let url = state["url"].as_str().unwrap();
    let lookup = serde_json::to_vec(
        &json!({"from": state["name"], "token": state["token"], "name": "reed@cove"}),
    )
    .unwrap();
    let session_file = dir.join("alternate-session");
    let mut session = if let Ok(pickle) = fs::read_to_string(&session_file) {
        Session::from_pickle(SessionPickle::from_encrypted(&pickle, &key).unwrap())
    } else {
        let (status, identity) = post(&format!("{url}/key"), &lookup);
        assert_eq!(status, 200);
        let identity: Value = serde_json::from_slice(&identity).unwrap();
        let (status, one_time) = post(&format!("{url}/claim"), &lookup);
        assert_eq!(status, 200);
        let one_time: Value = serde_json::from_slice(&one_time).unwrap();
        let curve =
            |value: &Value| Curve25519PublicKey::from_base64(value.as_str().unwrap()).unwrap();
        account
            .create_outbound_session(
                SessionConfig::version_1(),
                curve(&identity["curve"]),
                curve(&one_time["key"]),
            )
            .unwrap()
    };
    let mut padded = (bytes.len() as u32).to_le_bytes().to_vec();
    padded.extend(bytes);
    padded.resize(padded.len().div_ceil(1024) * 1024, 0);
    let (kind, sealed) = session.encrypt(padded).unwrap().to_parts();
    let request = json!({"token": state["token"], "id": inner["id"], "from": state["name"],
        "to": "reed@cove", "kind": kind, "body": B64.encode(sealed)});
    assert_eq!(
        post(
            &format!("{url}/send"),
            &serde_json::to_vec(&request).unwrap()
        )
        .0,
        200
    );
    fs::write(session_file, session.pickle().encrypt(&key)).unwrap();
}

fn attack(change: &str, expected: &str) {
    let f = Fixture::new();
    let mut letter = f.fields(ID);
    letter["body"] = json!("rejected marker");
    if change == "sender" {
        letter["sender_line"] = json!(f.b.line());
    }
    if change == "receiver" {
        letter["receiver_line"] = json!(f.a.line());
    }
    if change == "purpose" {
        letter["purpose"] = json!("future-action");
    }
    if change == "version" {
        letter["version"] = json!(0);
    }
    if change == "hidden" {
        letter["body"] = json!("rejected marker\u{034f}");
    }
    let signer = if change == "owner" {
        &f.receiver
    } else {
        &f.signer
    };
    let expiry = match change {
        "expired" => NOW - 301,
        "future" => NOW + 86_701,
        _ => NOW + 900,
    };
    let approval = signer.sign(letter.clone(), &nonce(), expiry);
    let mut inner = f.inner(&letter, (change != "missing").then_some(&approval), 1);
    match change {
        "subject" => inner["about"] = json!("Edited subject"),
        "reply" => inner["reply_to"] = Value::Null,
        "body" => inner["text"] = json!("rejected marker changed"),
        "thread" => inner["thread"] = json!(OTHER_ID),
        "inner_sender" => inner["from"] = json!("reed@cove"),
        "inner_receiver" => inner["to"] = json!("larch@fen"),
        "unpinned" => set_pin(&f.b, "larch@fen", Some(&f.a.line()), None),
        _ => {}
    }
    f.send_inner(&inner);
    f.refused(expected);
}

macro_rules! refusals {
    ($($test:ident: $change:literal => $reason:literal),+ $(,)?) => {
        $(#[test] fn $test() { attack($change, $reason); })+
    };
}

refusals! {
    missing_or_legacy_approval: "missing" => "approval_missing",
    old_approval_version: "version" => "approval_version",
    unknown_approval_purpose: "purpose" => "approval_purpose",
    wrong_owner: "owner" => "approval_signature",
    wrong_sender_line: "sender" => "approval_sender",
    wrong_receiver_line: "receiver" => "approval_receiver",
    wrong_sealed_sender_address: "inner_sender" => "letter_sender",
    wrong_sealed_receiver_address: "inner_receiver" => "letter_receiver",
    edited_subject: "subject" => "approval_signature",
    edited_reply: "reply" => "approval_signature",
    edited_body: "body" => "approval_signature",
    edited_thread: "thread" => "approval_signature",
    expired_at_receiver: "expired" => "approval_expired",
    too_far_ahead_at_receiver: "future" => "approval_future",
    hidden_at_receiver: "hidden" => "approval_text",
    unpinned_owner: "unpinned" => "approval_unpinned",
}

#[test]
fn spent_number_survives_ack_crashes_restart_and_readd() {
    for point in ["saved", "acknowledged", "acked"] {
        let f = Fixture::new();
        let number = nonce();
        let letter = f.fields(ID);
        let approval = f.signer.sign(letter.clone(), &number, NOW - 300);
        f.send_inner(&f.inner(&letter, Some(&approval), 1));
        assert_eq!(f.b.crash(point, &["list"]).code, None);
        assert_eq!(f.b.json(&["read"])["letter"]["text"], BODY);
        f.b.run(&["remove", "larch@fen"]).ok();
        f.b.run(&["add", &f.a.line(), "--owner", &f.signer.public])
            .ok();
        let mut repeated = f.fields(OTHER_ID);
        repeated["body"] = json!("rejected marker");
        let proof = f.signer.sign(repeated.clone(), &number, NOW + 900);
        f.send_inner(&f.inner(&repeated, Some(&proof), 42));
        f.refused("approval_replay");
        let proof = f.signer.sign(repeated.clone(), &nonce(), NOW + 900);
        // Keep the new signature's fields but transplant it to a new id.
        let mut moved = f.inner(&repeated, Some(&proof), 43);
        moved["id"] = json!("9999999999999999");
        f.send_inner(&moved);
        f.refused("approval_signature");
    }
}

#[test]
fn send_is_always_a_draft_and_release_verifies_the_full_snapshot() {
    let f = Fixture::new();
    let before = fs::read(f.mail.store.join("mailbox.json")).unwrap();
    let draft =
        f.a.json(&["send", "reed@cove", BODY, "--about", "Seed tray"]);
    assert_eq!(
        draft["state"], "draft",
        "send dispatched without owner approval"
    );
    assert_eq!(fs::read(f.mail.store.join("mailbox.json")).unwrap(), before);
    let id = draft["id"].as_str().unwrap();
    let mut expected = f.fields(id);
    expected["reply"] = Value::Null;
    expected["thread"] = json!(format!("larch@fen/{id}"));
    assert_eq!(f.a.json(&["approval", id]), expected);
    assert_eq!(f.a.run(&["release", id]).code, Some(67));
    assert_ne!(
        f.a.run(&["release", id, draft["digest"].as_str().unwrap()])
            .code,
        Some(0)
    );
    let release = |proof: Value| {
        pipe(
            f.a.cmd(&["release", id, "--json"]),
            &serde_json::to_vec(&proof).unwrap(),
        )
    };
    for (field, changed) in [
        ("sender_line", json!(f.b.line())),
        ("receiver_line", json!(f.a.line())),
        ("id", json!(ID)),
        ("thread", json!(OTHER_ID)),
        ("subject", json!("edited")),
        ("reply", json!("")),
        ("body", json!("edited")),
        ("purpose", json!("other")),
        ("version", json!(0)),
    ] {
        let mut letter = expected.clone();
        letter[field] = changed;
        assert!(
            !release(f.signer.sign(letter, &nonce(), NOW + 900))
                .status
                .success(),
            "signed change to {field} was accepted"
        );
    }
    for (signer, expiry) in [
        (&f.receiver, NOW + 900),
        (&f.signer, NOW - 1),
        (&f.signer, NOW + 86_401),
    ] {
        assert!(
            !release(signer.sign(expected.clone(), &nonce(), expiry))
                .status
                .success()
        );
    }
    assert!(
        release(f.signer.sign(expected, &nonce(), NOW + 86_400))
            .status
            .success()
    );
    assert_eq!(f.b.json(&["read"])["letter"]["text"], BODY);
}

#[test]
fn pin_changes_are_refused_and_the_comparison_is_symmetric() {
    let (a, b) = (Home::new(), Home::new());
    a.run(&["key", "larch@fen"]).ok();
    b.run(&["key", "reed@cove"]).ok();
    let (a_line, b_line) = (a.line(), b.line());
    for (home, other, other_line) in [(&a, &b, &b_line), (&b, &a, &a_line)] {
        let own = home.owner_key();
        let peer = other.owner_key();
        assert_eq!(home.json(&["status"])["owner_key"], Value::Null);
        home.run(&["owner", own]).ok();
        home.run(&["add", other_line, "--owner", peer]).ok();
        for denied in [
            home.run(&["owner", peer]),
            home.run(&["add", other_line, "--owner", own]),
        ] {
            assert_eq!(denied.code, Some(67));
            assert!(
                denied.err.contains("owner key"),
                "{denied_err}",
                denied_err = denied.err
            );
        }
    }
    let a_status = a.json(&["status"]);
    let b_status = b.json(&["status"]);
    assert_eq!(a_status["owner_key"], a.owner_key());
    assert_eq!(b_status["owner_key"], b.owner_key());
    let peer = &a_status["correspondents"]["reed@cove"];
    assert_eq!(peer["line"], b_line);
    assert_eq!(peer["owner_key"], b.owner_key());
    let code = peer["compare_code"].as_str().unwrap();
    assert_eq!(
        code,
        b_status["correspondents"]["larch@fen"]["compare_code"]
    );
    set_pin(&a, "", None, Some(&Signer::new().public));
    assert_ne!(
        a.json(&["status"])["correspondents"]["reed@cove"]["compare_code"],
        code
    );
}

#[test]
fn legacy_local_mail_is_hidden_and_unsigned_outbox_is_dropped() {
    let f = Fixture::new();
    let mut sender = f.a.state();
    let mut receiver = f.b.state();
    for state in [&mut sender, &mut receiver] {
        state.as_object_mut().unwrap().remove("signed_letters");
    }
    let letter = |incoming| {
        json!({
            "id": ID, "from": "larch@fen", "to": "reed@cove", "time": NOW,
            "direction": if incoming { "incoming" } else { "outgoing" },
            "about": "Earlier note", "text": "old garden notes", "reply_to": null,
            "state": if incoming { "new" } else { "held" }, "interrupted": false, "digest": null
        })
    };
    sender["letters"] = json!([letter(false)]);
    receiver["letters"] = json!([letter(true)]);
    sender["outbox"] =
        json!([{"id": ID, "from": "larch@fen", "to": "reed@cove", "kind": 0, "body": "YQ=="}]);
    for (home, state) in [(&f.a, sender), (&f.b, receiver)] {
        fs::write(
            home.0.join("state.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
    }
    let before = fs::read(f.mail.store.join("mailbox.json")).unwrap();
    assert_eq!(f.b.json(&["history"])["letters"], json!([]));
    assert_eq!(f.b.json(&["read"])["letter"], Value::Null);
    f.a.run(&["list"]).ok();
    assert_eq!(f.a.state()["outbox"], json!([]));
    assert_eq!(f.a.json(&["history"])["letters"][0]["state"], "discarded");
    assert_eq!(fs::read(f.mail.store.join("mailbox.json")).unwrap(), before);
}

#[test]
fn unsafe_fields_refuse_before_signing_and_maximum_signed_text_fits() {
    let f = Fixture::new();
    for args in [
        vec!["send", "reed@cove", "line\u{200d}"],
        vec!["send", "reed@cove", "plain", "--about", "line\n"],
        vec!["send", "reed@cove", "plain", "--reply", "x\u{202e}"],
        vec!["send", "reed@cove", "line\u{7f}"],
    ] {
        let rejected = f.a.run(&args);
        assert_eq!(rejected.code, Some(65), "{args:?} {}", rejected.all());
    }
    let overflow = "x".repeat(8193);
    assert_eq!(f.a.run(&["send", "reed@cove", &overflow]).code, Some(65));
    let text = "\t\n\\\"".repeat(2048);
    let subject = "\\\"".repeat(100);
    let draft = f.a.json(&["send", "reed@cove", &text, "--about", &subject]);
    let id = draft["id"].as_str().unwrap();
    let fields = f.a.json(&["approval", id]);
    let proof = f.signer.sign(fields, &nonce(), NOW + 900);
    let release = pipe(
        f.a.cmd(&["release", id]),
        &serde_json::to_vec(&proof).unwrap(),
    );
    assert!(
        release.status.success(),
        "{}",
        String::from_utf8_lossy(&release.stderr)
    );
    let letter = f.b.json(&["read"]);
    assert_eq!(letter["letter"]["text"], text);
    assert_eq!(letter["letter"]["about"], subject);
}

#[test]
fn maximum_signed_payload_with_full_reply_fits_and_stays_sealed() {
    let (mail, proxy) = common::Proxy::start();
    let (a, b) = (Home::new(), Home::new());
    let sender = format!("{}@fen", "l".repeat(60));
    let receiver = format!("{}@cove", "r".repeat(59));
    mail.admit(&a, &sender, &proxy.url, false);
    mail.admit(&b, &receiver, &proxy.url, false);
    a.add(&b);
    b.add(&a);
    b.send(&sender, "Seed tray");
    let opened = a.json(&["read"]);
    let reply = format!("{}/{}", receiver, opened["letter"]["id"].as_str().unwrap());
    // Quotes and backslashes use the largest JSON expansion of allowed scalars.
    let text = "\\".repeat(8192);
    let subject = "\"".repeat(200);
    let draft = a.json(&[
        "send", &receiver, &text, "--about", &subject, "--reply", &reply,
    ]);
    let id = draft["id"].as_str().unwrap();
    let proof = a.proof(id);
    a.release(id, &proof).ok();
    for field in ["nonce", "signature"] {
        let marker = proof[field].as_str().unwrap();
        assert!(!common::finds(&proxy.bytes(), marker));
        assert!(
            !fs::read(mail.store.join("mailbox.json"))
                .unwrap()
                .windows(marker.len())
                .any(|part| part == marker.as_bytes())
        );
    }
    let letter = b.json(&["read"]);
    assert_eq!(letter["letter"]["text"], text);
    assert_eq!(letter["letter"]["about"], subject);
    assert_eq!(letter["letter"]["reply_to"], reply);
    assert_eq!(letter["letter"]["thread"], reply);
}
