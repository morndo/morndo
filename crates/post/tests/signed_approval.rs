mod common;

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::{env, fs};

use base64::{Engine, prelude::BASE64_STANDARD as B64};
use common::{Home, Mailbox, post};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use vodozemac::Curve25519PublicKey;
use vodozemac::olm::{Account, AccountPickle, SessionConfig};

const NOW: u64 = 1_900_000_000;
const ID: &str = "0123456789abcdef";
const OTHER_ID: &str = "fedcba9876543210";
const BODY: &str = "Saffron seedlings\n\tunder the east window.";

fn pipe(mut command: Command, input: &[u8]) -> std::process::Output {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // A stopped or older program may refuse before reading stdin.
    let _ = child.stdin.take().unwrap().write_all(input);
    child.wait_with_output().unwrap()
}

fn openssl(args: &[&str], input: &[u8]) -> Vec<u8> {
    let mut cmd = Command::new("openssl");
    cmd.args(args);
    let output = pipe(cmd, input);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

struct Signer {
    key: Vec<u8>,
    public: String,
}

impl Signer {
    fn new() -> Self {
        let key = openssl(
            &[
                "genpkey",
                "-algorithm",
                "EC",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
            ],
            &[],
        );
        let der = openssl(&["pkey", "-pubout", "-outform", "DER"], &key);
        let public = B64.encode(&der[der.len() - 65..]);
        Self { key, public }
    }

    fn sign(&self, letter: Value, nonce: &str, expires_at: u64) -> Value {
        let hash = Sha256::digest(signing_bytes(&letter, nonce, expires_at));
        let path = common::tmp("approval-hash").join("input");
        fs::write(&path, hash).unwrap();
        let signature = openssl(
            &[
                "pkeyutl",
                "-sign",
                "-inkey",
                "/dev/stdin",
                "-pkeyopt",
                "digest:sha256",
                "-in",
                path.to_str().unwrap(),
            ],
            &self.key,
        );
        json!({"letter": letter, "nonce": nonce, "expires_at": expires_at, "signature": B64.encode(signature)})
    }
}

// This encoder is independent of the program. Keep it aligned with the documented vector.
fn signing_bytes(letter: &Value, nonce: &str, expires_at: u64) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut field = |data: &[u8]| {
        bytes.extend_from_slice(&(data.len() as u32).to_be_bytes());
        bytes.extend_from_slice(data);
    };
    let string = |name: &str| letter[name].as_str().unwrap().as_bytes();
    field(string("purpose"));
    field(&(letter["version"].as_u64().unwrap() as u32).to_be_bytes());
    for name in ["sender_line", "receiver_line", "id", "thread", "subject"] {
        field(string(name));
    }
    let mut reply = vec![u8::from(!letter["reply"].is_null())];
    if let Some(value) = letter["reply"].as_str() {
        reply.extend(value.as_bytes());
    }
    field(&reply);
    field(string("body"));
    field(&B64.decode(nonce).unwrap());
    field(&expires_at.to_be_bytes());
    bytes
}

fn nonce() -> String {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).unwrap();
    B64.encode(bytes)
}

fn set_pin(home: &Home, name: &str, line: Option<&str>, key: Option<&str>) {
    let mut state = home.state();
    if let Some(line) = line {
        state["allowed"][name] = json!(line.split_once('#').unwrap().1);
        state["owner_keys"][name] = json!(key);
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
    let (status, identity) = post(&format!("{url}/key"), &lookup);
    assert_eq!(status, 200);
    let identity: Value = serde_json::from_slice(&identity).unwrap();
    let (status, one_time) = post(&format!("{url}/claim"), &lookup);
    assert_eq!(status, 200);
    let one_time: Value = serde_json::from_slice(&one_time).unwrap();
    let curve = |value: &Value| Curve25519PublicKey::from_base64(value.as_str().unwrap()).unwrap();
    let mut session = account
        .create_outbound_session(
            SessionConfig::version_1(),
            curve(&identity["curve"]),
            curve(&one_time["key"]),
        )
        .unwrap();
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
    let f = Fixture::new();
    for (a, b, own, peer) in [
        (&f.a, &f.b, &f.signer, &f.receiver),
        (&f.b, &f.a, &f.receiver, &f.signer),
    ] {
        a.run(&["owner", &own.public]).ok();
        a.run(&["add", &b.line(), "--owner", &peer.public]).ok();
        for denied in [
            a.run(&["owner", &peer.public]),
            a.run(&["add", &b.line(), "--owner", &own.public]),
        ] {
            assert_eq!(denied.code, Some(67));
            assert!(
                denied.err.contains("owner key"),
                "{denied_err}",
                denied_err = denied.err
            );
        }
    }
    let a = f.a.json(&["status"]);
    let b = f.b.json(&["status"]);
    assert_eq!(a["owner_key"], f.signer.public);
    assert_eq!(b["owner_key"], f.receiver.public);
    let peer = &a["correspondents"]["reed@cove"];
    assert_eq!(peer["line"], f.b.line());
    assert_eq!(peer["owner_key"], f.receiver.public);
    let code = peer["compare_code"].as_str().unwrap();
    assert_eq!(code, b["correspondents"]["larch@fen"]["compare_code"]);
    set_pin(&f.a, "", None, Some(&Signer::new().public));
    assert_ne!(
        f.a.json(&["status"])["correspondents"]["reed@cove"]["compare_code"],
        code
    );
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
