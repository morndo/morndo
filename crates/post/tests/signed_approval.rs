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
        let url = mail.url.clone();
        Self::at(mail, &url)
    }

    fn at(mail: Mailbox, url: &str) -> Self {
        fs::write(mail.store.join("clock"), NOW.to_string()).unwrap();
        let (a, b) = (Home::new(), Home::new());
        a.clock(NOW);
        b.clock(NOW);
        mail.admit(&a, "larch@fen", url, false);
        mail.admit(&b, "reed@cove", url, false);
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
        &json!({"from": state["name"]["line"], "token": state["token"], "name": "reed@cove"}),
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
    let request = json!({"token": state["token"], "id": inner["id"], "from": state["name"]["line"],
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
    if change == "private_use" {
        letter["body"] = json!("rejected marker\u{e000}");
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
    private_use_at_receiver: "private_use" => "approval_text",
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
    expected["thread"] = json!(id);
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
        (&f.signer, NOW + 3601),
    ] {
        assert!(
            !release(signer.sign(expected.clone(), &nonce(), expiry))
                .status
                .success()
        );
    }
    assert!(
        release(f.signer.sign(expected, &nonce(), NOW + 3600))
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

fn seed_legacy_letter(f: &Fixture, incoming: bool) {
    let home = if incoming { &f.b } else { &f.a };
    let mut state = home.state();
    state.as_object_mut().unwrap().remove("signed_letters");
    state.as_object_mut().unwrap().remove("root_threads_by_id");
    state["letters"] = json!([{
        "id": ID, "from": "larch@fen", "to": "reed@cove", "time": NOW,
        "direction": if incoming { "incoming" } else { "outgoing" },
        "about": "Earlier note", "text": "old garden notes", "reply_to": null,
        "state": if incoming { "new" } else { "held" }, "interrupted": false, "digest": null,
        "line": if incoming { f.a.line() } else { f.b.line() },
        "thread": format!("larch@fen/{ID}"),
    }]);
    if !incoming {
        state["outbox"] =
            json!([{"id": ID, "from": "larch@fen", "to": "reed@cove", "kind": 0, "body": "YQ=="}]);
    }
    fs::write(
        home.0.join("state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
}

#[test]
fn legacy_incoming_is_readable_only_in_local_history() {
    let f = Fixture::new();
    seed_legacy_letter(&f, true);
    let history = f.b.json(&["history"]);
    assert_eq!(history["letters"][0]["text"], "old garden notes");
    assert_eq!(
        history["letters"][0]["verification"],
        "from before signatures, not verified"
    );
    assert!(
        f.b.run(&["history"])
            .ok()
            .out
            .contains("from before signatures, not verified")
    );
    assert_eq!(
        f.b.json(&["history", "--verified-only", "--limit", "128"])["letters"],
        json!([])
    );
    assert_eq!(f.b.json(&["list"])["letters"], json!([]));
    assert_eq!(f.b.json(&["read"])["letter"], Value::Null);
    assert_eq!(f.b.run(&["read", ID]).code, Some(66));
    assert_eq!(
        f.b.run(&["send", "larch@fen", "reply", "--reply", ID]).code,
        Some(66)
    );
}

#[test]
fn legacy_outbox_becomes_a_draft_again() {
    let f = Fixture::new();
    seed_legacy_letter(&f, false);
    let before = fs::read(f.mail.store.join("mailbox.json")).unwrap();
    f.a.run(&["list"]).ok();
    assert_eq!(f.a.state()["outbox"], json!([]));
    assert_eq!(
        f.a.json(&["drafts"])["letters"][0]["text"],
        "old garden notes"
    );
    assert_eq!(fs::read(f.mail.store.join("mailbox.json")).unwrap(), before);
    let proof = f
        .signer
        .sign(f.a.json(&["approval", ID]), &nonce(), NOW + 900);
    f.a.release(ID, &proof).ok();
    assert_eq!(f.b.json(&["read"])["letter"]["text"], "old garden notes");
}

#[test]
fn unsigned_sequence_has_no_effect_even_after_remove_and_add() {
    let f = Fixture::new();
    let first = f.fields(ID);
    let proof = f.signer.sign(first.clone(), &nonce(), NOW + 900);
    f.send_inner(&f.inner(&first, Some(&proof), u64::MAX));
    let first = f.b.json(&["read"]);
    assert_eq!(first["letter"]["text"], BODY);
    f.b.run(&["remove", "larch@fen"]).ok();
    f.b.run(&["add", &f.a.line(), "--owner", &f.signer.public])
        .ok();
    let second = f.fields(OTHER_ID);
    let proof = f.signer.sign(second.clone(), &nonce(), NOW + 900);
    f.send_inner(&f.inner(&second, Some(&proof), 1));
    let second = f.b.json(&["read"]);
    assert_eq!(second["letter"]["id"], OTHER_ID, "{second}");
    assert_eq!(first["notices"], json!([]));
    assert_eq!(second["notices"], json!([]));
}

#[test]
fn upgrade_clears_a_previous_unsigned_gap_notice_and_ignores_the_saved_counter() {
    let f = Fixture::new();
    let mut state = f.b.state();
    state["notices"] = json!([{
        "time": NOW, "sender": "larch@fen", "reported": false,
        "missing": u64::MAX - 1, "message": "An unsigned count claims letters are missing",
    }]);
    state["peers"]["larch@fen"] = json!({
        "curve": "", "ed": "", "sessions": [], "sent": 0, "received": u64::MAX,
    });
    fs::write(
        f.b.0.join("state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    assert_eq!(f.b.json(&["history"])["notices"], json!([]));
    // Keep the poisoned counter on a real cached transport peer.
    let first = f.fields(ID);
    let proof = f.signer.sign(first.clone(), &nonce(), NOW + 900);
    let mut state = f.b.state();
    state["peers"].as_object_mut().unwrap().remove("larch@fen");
    fs::write(
        f.b.0.join("state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    f.send_inner(&f.inner(&first, Some(&proof), 1));
    assert_eq!(f.b.json(&["read"])["letter"]["id"], ID);
    let mut state = f.b.state();
    state["peers"]["larch@fen"]["received"] = json!(u64::MAX);
    fs::write(
        f.b.0.join("state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    let second = f.fields(OTHER_ID);
    let proof = f.signer.sign(second.clone(), &nonce(), NOW + 900);
    f.send_inner(&f.inner(&second, Some(&proof), 2));
    assert_eq!(f.b.json(&["read"])["letter"]["id"], OTHER_ID);
}

#[test]
fn delayed_fetch_checks_expiry_when_the_envelope_arrives() {
    let (mail, proxy) = common::Proxy::start();
    let f = Fixture::at(mail, &proxy.url);
    let letter = f.fields(ID);
    let proof = f.signer.sign(letter.clone(), &nonce(), NOW - 300);
    f.send_inner(&f.inner(&letter, Some(&proof), 1));
    let clock = f.b.0.with_extension("clock");
    proxy.on_response(move |path, value| {
        if path == "/fetch" && value["messages"].as_array().is_some_and(|v| !v.is_empty()) {
            std::thread::sleep(std::time::Duration::from_secs(2));
            fs::write(&clock, (NOW + 2).to_string()).unwrap();
        }
    });
    f.refused("approval_expired");
}

#[test]
fn status_persists_the_clock_high_water_mark_across_rollback() {
    let f = Fixture::new();
    let letter = f.fields(ID);
    let proof = f.signer.sign(letter.clone(), &nonce(), NOW - 300);
    f.b.clock(NOW + 1);
    f.b.run(&["status"]).ok();
    f.b.clock(NOW);
    f.send_inner(&f.inner(&letter, Some(&proof), 1));
    f.refused("approval_expired");
}

#[test]
fn a_reply_cannot_reuse_the_previous_owners_identity() {
    let f = Fixture::new();
    let letter = f.fields(ID);
    let proof = f.signer.sign(letter.clone(), &nonce(), NOW + 900);
    f.send_inner(&f.inner(&letter, Some(&proof), 1));
    assert_eq!(f.b.json(&["read"])["letter"]["id"], ID);
    f.b.run(&["send", "larch@fen", "reply", "--reply", ID]).ok();
    f.b.run(&["remove", "larch@fen"]).ok();
    f.b.run(&["add", &f.a.line(), "--owner", &f.receiver.public])
        .ok();
    let refused = f.b.run(&["send", "larch@fen", "reply", "--reply", ID]);
    assert_eq!(refused.code, Some(66), "{}", refused.all());
}

#[test]
fn a_fresh_proof_cannot_retry_a_letter_sealed_with_an_expired_proof() {
    let (mail, proxy) = common::Proxy::start();
    let f = Fixture::at(mail, &proxy.url);
    let draft = f.a.json(&["send", "reed@cove", BODY]);
    let id = draft["id"].as_str().unwrap();
    let fields = f.a.json(&["approval", id]);
    let original = f.signer.sign(fields.clone(), &nonce(), NOW + 10);
    proxy.fail_requests(|path, _| (path == "/send").then_some(503));
    assert_ne!(f.a.release(id, &original).code, Some(0));
    assert_eq!(f.a.state()["letters"][0]["state"], "held");
    f.a.clock(NOW + 400);
    proxy.honest();
    let fresh = f.signer.sign(fields, &nonce(), NOW + 900);
    let refused = f.a.release(id, &fresh);
    assert_eq!(refused.code, Some(67), "{}", refused.all());
    assert!(
        refused.err.contains("original approval remains sealed"),
        "{}",
        refused.err
    );
    assert_eq!(f.a.state()["letters"][0]["state"], "held");
    assert_eq!(f.b.json(&["list"])["letters"], json!([]));
}

#[test]
fn receipt_recovery_keeps_the_first_verification_time_past_expiry() {
    for point in ["saved", "acknowledged", "acked"] {
        let (mail, proxy) = common::Proxy::start();
        let f = Fixture::at(mail, &proxy.url);
        let letter = f.fields(ID);
        let proof = f.signer.sign(letter.clone(), &nonce(), NOW + 1 - 300);
        f.send_inner(&f.inner(&letter, Some(&proof), 1));
        let clock = f.b.0.with_extension("clock");
        proxy.on_response(move |path, value| {
            if path == "/fetch" && value["messages"].as_array().is_some_and(|v| !v.is_empty()) {
                fs::write(&clock, (NOW + 1).to_string()).unwrap();
            }
        });
        assert_eq!(f.b.crash(point, &["list"]).code, None);
        let saved = f.b.state();
        f.b.clock(NOW + 2);
        assert_eq!(f.b.json(&["read"])["letter"]["id"], ID, "{point}");
        if point != "acked" {
            assert_eq!(saved["pending_verified"]["larch@fen"], NOW + 1, "{point}");
        }
    }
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
    assert_eq!(letter["letter"]["thread"], opened["letter"]["id"]);
}

#[test]
fn review_expired_outbox_cannot_leave_via_inbox_or_another_release() {
    for interactive in [true, false] {
        let (mail, proxy) = common::Proxy::start();
        let f = Fixture::at(mail, &proxy.url);
        let draft = f.a.json(&["send", "reed@cove", BODY]);
        let id = draft["id"].as_str().unwrap();
        let proof = f
            .signer
            .sign(f.a.json(&["approval", id]), &nonce(), NOW + 10);
        proxy.fail_requests(|path, _| (path == "/send").then_some(503));
        assert_eq!(f.a.release(id, &proof).code, Some(75));
        assert_eq!(f.a.state()["letters"][0]["state"], "held");
        f.a.clock(NOW + 11);
        proxy.honest();
        if interactive {
            f.a.run(&["list"]).ok();
        } else {
            let other = f.a.json(&["send", "reed@cove", "The next seed tray."]);
            let other_id = other["id"].as_str().unwrap();
            let proof = f
                .signer
                .sign(f.a.json(&["approval", other_id]), &nonce(), NOW + 100);
            f.a.release(other_id, &proof).ok();
        }
        let state = f.a.state();
        assert_eq!(state["outbox"], json!([]));
        assert_eq!(state["letters"][0]["state"], "discarded");
        assert!(
            !f.b.json(&["list"])["letters"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["id"] == id)
        );
    }
}

#[test]
fn review_untimed_legacy_receipt_keeps_the_same_envelope_for_retry() {
    let (mail, proxy) = common::Proxy::start();
    let f = Fixture::at(mail, &proxy.url);
    let draft = f.a.json(&["send", "reed@cove", BODY]);
    let id = draft["id"].as_str().unwrap();
    let proof = f
        .signer
        .sign(f.a.json(&["approval", id]), &nonce(), NOW + 100);
    proxy.on_response(|path, value| {
        if path == "/send" {
            *value = json!({});
        }
    });
    let result = f.a.release(id, &proof);
    assert_eq!(result.code, Some(76), "{}", result.all());
    assert_eq!(f.a.state()["letters"][0]["state"], "held");
    assert_eq!(f.a.state()["outbox"][0]["id"], id);
    proxy.honest();
    let sent = f.a.release(id, &proof).ok();
    assert_eq!(f.a.state()["letters"][0]["accepted_at"], NOW);
    assert_eq!(f.a.state()["outbox"], json!([]), "{}", sent.all());
    assert_eq!(f.b.json(&["list"])["letters"].as_array().unwrap().len(), 1);
}

#[test]
fn an_expired_retry_can_recover_an_earlier_acceptance_without_sending() {
    let (mail, proxy) = common::Proxy::start();
    let f = Fixture::at(mail, &proxy.url);
    let draft = f.a.json(&["send", "reed@cove", BODY]);
    let id = draft["id"].as_str().unwrap();
    let proof = f
        .signer
        .sign(f.a.json(&["approval", id]), &nonce(), NOW + 10);
    proxy.on_response(|path, value| {
        if path == "/send" {
            *value = json!({});
        }
    });
    assert_eq!(f.a.release(id, &proof).code, Some(76));
    f.a.clock(NOW + 11);
    proxy.honest();
    proxy.fail_requests(|path, _| {
        assert_ne!(
            path, "/send",
            "an expired approval must never submit ciphertext"
        );
        None
    });
    f.a.release(id, &proof).ok();
    assert_eq!(f.a.state()["letters"][0]["accepted_at"], NOW);
    assert_eq!(f.a.state()["outbox"], json!([]));
}

#[test]
fn security_pin_notices_survive_inbox_checks_and_acknowledgment_keeps_the_log() {
    let f = Fixture::new();
    f.a.run(&["remove", "reed@cove"]).ok();
    f.a.run(&["add", &f.b.line(), "--owner", &f.receiver.public])
        .ok();
    let added = f.a.json(&["status"]);
    let old = &added["correspondents"]["reed@cove"]["compare_code"];
    assert_eq!(added["correspondents"]["reed@cove"]["pinned_at"], NOW);
    assert!(
        added["pin_changes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|change| change["name"] == "reed@cove" && change["new_code"] == *old)
    );
    f.a.run(&["remove", "reed@cove"]).ok();
    let replacement = Signer::new();
    f.a.run(&["add", &f.b.line(), "--owner", &replacement.public])
        .ok();
    let status = f.a.json(&["status"]);
    let changes = status["pin_changes"].as_array().unwrap();
    assert!(
        changes
            .iter()
            .any(|change| change["old_code"] == *old && change["new_code"].is_null())
    );
    for _ in 0..2 {
        assert_eq!(f.a.json(&["list"])["pin_changes"], status["pin_changes"]);
    }
    f.mail.admin(&["stop"]).ok();
    let offline = f.a.run(&["list"]);
    assert_ne!(offline.code, Some(0));
    assert!(offline.err.contains("pin change"));
    f.mail.admin(&["start"]).ok();
    let last = changes.last().unwrap()["id"].to_string();
    f.a.run(&["pins-seen", &last]).ok();
    assert_eq!(f.a.json(&["status"])["pin_changes"], json!([]));
    assert_eq!(f.a.state()["pin_log"], status["pin_changes"]);
}

#[test]
fn security_long_approval_is_refused_by_program_and_receiver() {
    let f = Fixture::new();
    let draft = f.a.json(&["send", "reed@cove", BODY]);
    let id = draft["id"].as_str().unwrap();
    let fields = f.a.json(&["approval", id]);
    assert_eq!(
        f.a.release(id, &f.signer.sign(fields, &nonce(), NOW + 3601))
            .code,
        Some(67)
    );
    let fields = f.fields(ID);
    let proof = f.signer.sign(fields.clone(), &nonce(), NOW + 3601);
    f.send_inner(&f.inner(&fields, Some(&proof), 1));
    f.refused("approval_future");
}

#[test]
fn security_root_thread_is_its_id_and_receiver_refuses_a_forged_one() {
    let f = Fixture::new();
    let draft = f.a.json(&["send", "reed@cove", BODY]);
    let id = draft["id"].as_str().unwrap();
    assert_eq!(f.a.json(&["approval", id])["thread"], id);
    let mut fields = f.fields(ID);
    fields["reply"] = Value::Null;
    fields["thread"] = OTHER_ID.into();
    let proof = f.signer.sign(fields.clone(), &nonce(), NOW + 100);
    f.send_inner(&f.inner(&fields, Some(&proof), 1));
    f.refused("letter_thread");
}

#[test]
fn security_a_signed_reply_must_keep_the_known_parent_thread() {
    let f = Fixture::new();
    let draft = f.b.json(&["send", "larch@fen", "The parent letter."]);
    let id = draft["id"].as_str().unwrap();
    let parent = f.b.json(&["approval", id]);
    let proof = f.receiver.sign(parent, &nonce(), NOW + 100);
    f.b.release(id, &proof).ok();
    let mut reply = f.fields(ID);
    reply["reply"] = format!("reed@cove/{id}").into();
    reply["thread"] = OTHER_ID.into();
    let proof = f.signer.sign(reply.clone(), &nonce(), NOW + 100);
    f.send_inner(&f.inner(&reply, Some(&proof), 1));
    let inbox = f.b.json(&["list"]);
    assert_eq!(inbox["letters"], json!([]));
    assert_eq!(f.b.json(&["status"])["refused"]["letter_thread"], 1);

    assert_eq!(f.a.json(&["read"])["letter"]["id"], id);
    let response =
        f.a.json(&["send", "reed@cove", "The reply.", "--reply", id]);
    let response_id = response["id"].as_str().unwrap();
    let snapshot = f.a.json(&["approval", response_id]);
    assert_eq!(snapshot["thread"], id);
    let proof = f.signer.sign(snapshot, &nonce(), NOW + 100);
    f.a.release(response_id, &proof).ok();
    assert_eq!(f.b.json(&["read"])["letter"]["id"], response_id);
}

#[test]
fn security_send_rejects_body_in_process_arguments() {
    let f = Fixture::new();
    for args in [
        vec!["send", "reed@cove", BODY],
        vec!["send", "reed@cove", "--about", BODY],
    ] {
        let result = f.a.run_raw(&args);
        assert_eq!(result.code, Some(65));
        assert!(
            result.err.contains("stdin") && result.err.contains("--file"),
            "{}",
            result.all()
        );
        assert!(!result.err.contains(BODY));
    }
}

#[test]
fn sender_and_receiver_can_be_five_minutes_behind_the_mac() {
    let f = Fixture::new();
    let draft =
        f.a.json(&["send", "reed@cove", BODY, "--about", "Seed tray"]);
    let id = draft["id"].as_str().unwrap();
    let letter = f.a.json(&["approval", id]);
    let mac_now = NOW + 300;
    let approval = f.signer.sign(letter, &nonce(), mac_now + 3300);
    let output = pipe(
        f.a.cmd(&["release", id, "--json"]),
        &serde_json::to_vec(&approval).unwrap(),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(f.b.json(&["read"])["letter"]["text"], BODY);
}
