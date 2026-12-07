//! Acting calls repeated under their key (review round 01, item 5): `session.create`, `session.send`,
//! `session.answer`, `session.interrupt` and `session.restart` take an optional `idempotencyKey`; a repeated key
//! returns the first outcome without acting again, also after a daemon restart. Every name and text here is made up.

mod support;

use std::time::Duration;

use serde_json::{Value, json};
use sessions::engine::claude::fingerprint;
use support::*;

#[test]
fn create_keys_bind_parameters_and_ignore_environment_values_across_daemon_restarts() {
    let root = scratch("key-create");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let daemon = start(&root);
    let mut client = Client::connect(&root);
    let make = |title: &str, env: Value| json!({"engine": "claude", "cwd": cwd, "title": title, "env": env, "idempotencyKey": "create:book"});
    let params = make("book", json!({"MORNDO_FIXTURE_COLOR": "violet"}));
    let first = client.call("session.create", params.clone()).unwrap();
    let sid = first["session"]["sessionId"].as_str().unwrap();
    let check = |client: &mut Client| {
        for retry in [
            params.clone(),
            make("book", json!({"MORNDO_FIXTURE_COLOR": "green"})),
        ] {
            assert_eq!(
                client.call("session.create", retry).unwrap()["session"]["sessionId"],
                sid
            );
        }
        let collisions = [
            make("another book", json!({"MORNDO_FIXTURE_COLOR": "violet"})),
            make("book", json!({"MORNDO_FIXTURE_SHADE": "violet"})),
        ];
        let outcomes: Vec<_> = collisions
            .into_iter()
            .map(|p| client.call("session.create", p))
            .collect();
        let codes: Vec<_> = outcomes.iter().map(code).collect();
        assert_eq!(
            codes,
            vec![Some(-32602), Some(-32602)],
            "different titles and environment names must be refused"
        );
        for error in outcomes.into_iter().map(Result::unwrap_err) {
            assert!(
                error["message"]
                    .as_str()
                    .unwrap()
                    .contains("used for a different call")
            );
        }
        assert_eq!(
            client.call("session.list", json!({})).unwrap()["sessions"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    };
    check(&mut client);
    client.wait_state(sid, "idle", 10);
    daemon.kill();
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    check(&mut client);
    client
        .call("session.stop", json!({"sessionId": sid, "force": true}))
        .unwrap();
}

#[test]
fn restart_fingerprints_keep_environment_names_without_values_or_their_digest() {
    let root = scratch("key-restart-env");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let first = client.create_claude(&cwd, json!({}));
    let second = client.create_claude(&cwd, json!({}));
    let mut fingerprints = Vec::new();
    let mut leaked = Vec::new();
    for (sid, value) in [(&first, "violet-fixture"), (&second, "green-fixture")] {
        client.wait_state(sid, "idle", 10);
        client
            .call("session.stop", json!({"sessionId": sid, "force": true}))
            .unwrap();
        client.wait_state(sid, "exited", 10);
        let env = json!({"MORNDO_FIXTURE_COLOR": value, "MORNDO_FIXTURE_BOOK": "notes"});
        let old_digest = fingerprint(&json!(["session.restart", env]));
        client
            .call(
                "session.restart",
                json!({"sessionId": sid, "env": env, "idempotencyKey": "restart:book"}),
            )
            .unwrap();
        let log = std::fs::read_to_string(root.join("d/sessions").join(sid).join("events.jsonl"))
            .unwrap();
        leaked.push((log.contains(value), log.contains(&old_digest)));
        let saved = log
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find_map(|line| {
                line["key_fingerprints"]["restart:book"]
                    .as_str()
                    .map(str::to_owned)
            })
            .expect("the keyed restart has a fingerprint on disk");
        fingerprints.push(saved);
        client
            .call("session.stop", json!({"sessionId": sid, "force": true}))
            .unwrap();
    }
    assert!(
        fingerprints[0] == fingerprints[1] && leaked == [(false, false); 2],
        "same names must give the same fingerprint and keep the values and old digests off disk: equal={}, found (value, old digest)={leaked:?}",
        fingerprints[0] == fingerprints[1]
    );
    let repeat = |env| json!({"sessionId": first, "env": env, "idempotencyKey": "restart:book"});
    let same_names = client
        .call(
            "session.restart",
            repeat(
                json!({"MORNDO_FIXTURE_BOOK": "changed", "MORNDO_FIXTURE_COLOR": "green-fixture"}),
            ),
        )
        .unwrap();
    assert_eq!(same_names["session"]["sessionId"], first);
    let different_names = client.call(
        "session.restart",
        repeat(json!({"MORNDO_FIXTURE_BOOK": "notes"})),
    );
    assert_eq!(code(&different_names), Some(-32602));
}

#[test]
fn a_send_key_rejects_a_different_method_or_text() {
    let root = scratch("key-conflict");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({}));
    let send =
        json!({"sessionId": sid, "text": "SCENARIO permission", "idempotencyKey": "send:first"});
    assert_eq!(client.call("session.send", send.clone()), Ok(json!({})));
    client.wait_state(&sid, "waiting", 20);
    let snapshot = client
        .call("session.subscribe", json!({"sessionId": sid}))
        .unwrap();
    let action = &snapshot["snapshot"]["pendingActions"][0]["actionId"];
    let collisions = [
        (
            "session.answer",
            json!({"sessionId": sid, "actionId": action, "answer": {"kind": "allow"}, "idempotencyKey": "send:first"}),
        ),
        (
            "session.send",
            json!({"sessionId": sid, "text": "another manuscript", "idempotencyKey": "send:first"}),
        ),
    ];
    let check = |client: &mut Client| {
        let outcomes: Vec<_> = collisions
            .iter()
            .map(|(method, params)| client.call(method, params.clone()))
            .collect();
        assert!(
            outcomes.iter().all(|out| code(out) == Some(-32602)
                && out.as_ref().unwrap_err()["message"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("used for a different call")),
            "both collisions must say the key was used for a different call: {outcomes:?}"
        );
        assert_eq!(client.info(&sid)["pendingActions"], 1);
        assert_eq!(client.user_texts(&sid), vec!["SCENARIO permission"]);
        assert_eq!(client.call("session.send", send.clone()), Ok(json!({})));
    };
    check(&mut client);
    daemon.kill();
    let _daemon = start(&root);
    check(&mut Client::connect(&root));
}

#[test]
fn a_running_send_key_refuses_different_text_and_keeps_its_first_outcome() {
    let root = scratch("key-running");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({}));
    client.wait_state(&sid, "idle", 10);
    let events = root.join("d/sessions").join(&sid).join("events.jsonl");
    fault_when(&events, "enospc", "one manuscript");
    let send =
        json!({"sessionId": sid, "text": "one manuscript", "idempotencyKey": "send:running"});
    let spawn_send = || {
        let (root, send) = (root.clone(), send.clone());
        std::thread::spawn(move || Client::connect(&root).call("session.send", send))
    };
    let first = spawn_send();
    assert!(wait_until(Duration::from_secs(5), || {
        client.info(&sid)["recordError"].is_string()
    }));
    let repeat = spawn_send();
    let collision = client.call(
        "session.send",
        json!({"sessionId": sid, "text": "two manuscripts", "idempotencyKey": "send:running"}),
    );
    assert_eq!(code(&collision), Some(-32602));
    heal(&events);
    assert_eq!(first.join().unwrap(), Ok(json!({})));
    assert_eq!(repeat.join().unwrap(), Ok(json!({})));
    assert_eq!(client.user_texts(&sid), vec!["one manuscript"]);
    client
        .call("session.stop", json!({"sessionId": sid, "force": true}))
        .unwrap();
}

#[test]
fn a_repeated_create_send_and_answer_key_returns_the_first_outcome_without_acting_again() {
    let root = scratch("keys");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({"idempotencyKey": "create:notes"}));
    let again = client.create_claude(&cwd, json!({"idempotencyKey": "create:notes"}));
    assert_eq!(again, sid, "the same key answers the session it made");
    assert_eq!(
        client.call("session.list", json!({})).unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "and makes no second one"
    );
    let send = json!({"sessionId": sid, "text": "SCENARIO hello", "idempotencyKey": "send:hello"});
    client.call("session.send", send.clone()).unwrap();
    client.wait_state(&sid, "idle", 20);
    client.call("session.send", send.clone()).unwrap();
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(
        client.user_texts(&sid),
        vec!["SCENARIO hello"],
        "a repeated send key does not send again"
    );
    client
        .call(
            "session.send",
            json!({"sessionId": sid, "text": "SCENARIO permission", "idempotencyKey": "send:permission"}),
        )
        .unwrap();
    client.wait_state(&sid, "waiting", 20);
    let action = client
        .call("session.subscribe", json!({"sessionId": sid}))
        .unwrap()["snapshot"]["pendingActions"][0]["actionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let answer = |key: &str| json!({"sessionId": sid, "actionId": action, "answer": {"kind": "allow"}, "idempotencyKey": key});
    assert_eq!(
        client.call("session.answer", answer("answer:allow")),
        Ok(json!({}))
    );
    client.wait_state(&sid, "idle", 20);
    assert_eq!(
        client.call("session.answer", answer("answer:allow")),
        Ok(json!({})),
        "a repeated answer key returns the first outcome"
    );
    assert_eq!(
        code(&client.call("session.answer", answer("answer:other"))),
        Some(-32010),
        "another key is a new answer, to an action that is gone"
    );
    // the keys outlive the daemon
    daemon.kill();
    drop(client);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    client.wait_state(&sid, "idle", 20);
    assert_eq!(
        client.create_claude(&cwd, json!({"idempotencyKey": "create:notes"})),
        sid,
        "a create key holds across a restart"
    );
    assert_eq!(
        client.call("session.send", send),
        Ok(json!({})),
        "a send key holds across a restart"
    );
    assert_eq!(
        client.call("session.answer", answer("answer:allow")),
        Ok(json!({})),
        "an answer key holds across a restart"
    );
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        client.user_texts(&sid),
        vec!["SCENARIO hello", "SCENARIO permission"]
    );
    let _ = client.call("session.stop", json!({"sessionId": sid, "force": true}));
}

#[test]
fn a_repeated_interrupt_and_restart_key_returns_the_first_outcome_without_acting_again() {
    let root = scratch("keys-stop");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({}));
    let mut turn = Client::connect(&root);
    turn.call("session.subscribe", json!({"sessionId": sid, "fromSeq": 1}))
        .unwrap();
    client
        .call(
            "session.send",
            json!({"sessionId": sid, "text": "SCENARIO count 120"}),
        )
        .unwrap();
    // The session is "running" once the message is written. A stop before the CLI's first frame of the turn is held and
    // answers "at-start", so this waits for words of the turn.
    turn.wait_event("item.delta");
    let interrupt = json!({"sessionId": sid, "idempotencyKey": "interrupt:slow"});
    let first = client.call("session.interrupt", interrupt.clone()).unwrap();
    assert_eq!(first, json!({"stopped": "now"}));
    client.wait_state(&sid, "idle", 20);
    assert_eq!(
        client.call("session.interrupt", interrupt),
        Ok(first),
        "a repeated interrupt key returns the first outcome"
    );
    std::thread::sleep(Duration::from_millis(300));
    let last = client.info(&sid)["lastSeq"].as_u64().unwrap() as usize;
    let mut watcher = Client::connect(&root);
    let interrupted = watcher
        .replay(&sid, 1, last)
        .iter()
        .filter(|e| e["event"]["type"] == "interrupted")
        .count();
    assert_eq!(interrupted, 1, "the turn was interrupted once");
    client
        .call("session.stop", json!({"sessionId": sid, "force": true}))
        .unwrap();
    client.wait_state(&sid, "exited", 20);
    let meta = root.join("d/sessions").join(&sid).join("meta.json");
    let run = || -> u64 {
        serde_json::from_slice::<Value>(&std::fs::read(&meta).unwrap()).unwrap()["run"]
            .as_u64()
            .unwrap()
    };
    let restart = json!({"sessionId": sid, "idempotencyKey": "restart:once"});
    client.call("session.restart", restart.clone()).unwrap();
    assert_eq!(run(), 2);
    let again = client.call("session.restart", restart);
    assert!(
        again.is_ok(),
        "a repeated restart key returns the first outcome: {again:?}"
    );
    assert_eq!(run(), 2, "and does not start the process again");
    let _ = client.call("session.stop", json!({"sessionId": sid, "force": true}));
}

#[test]
fn a_send_held_for_the_handshake_is_kept_once_for_its_key() {
    let root = scratch("keys-held");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({"claude": {"model": "hold-handshake"}}));
    let send = json!({"sessionId": sid, "text": "SCENARIO hello", "idempotencyKey": "send:early"});
    client.call("session.send", send.clone()).unwrap();
    client.call("session.send", send).unwrap();
    // let the scripted CLI finish its handshake
    let gate = root.join("fake").join(format!("{sid}.go-handshake"));
    std::fs::write(&gate, "").unwrap();
    client.wait_state(&sid, "idle", 20);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        client.user_texts(&sid),
        vec!["SCENARIO hello"],
        "one message for one key, though it was sent twice before the handshake"
    );
    let _ = client.call("session.stop", json!({"sessionId": sid, "force": true}));
}

#[test]
fn two_sends_with_one_key_at_once_send_once_and_both_are_answered() {
    let root = scratch("keys-race");
    let _cleanup = Cleanup(root.clone());
    let cwd = work(&root);
    let _daemon = start(&root);
    let mut client = Client::connect(&root);
    let sid = client.create_claude(&cwd, json!({}));
    client
        .call(
            "session.send",
            json!({"sessionId": sid, "text": "SCENARIO hello"}),
        )
        .unwrap();
    client.wait_state(&sid, "idle", 20);
    let send =
        json!({"sessionId": sid, "text": "SCENARIO hello again", "idempotencyKey": "send:race"});
    let senders: Vec<_> = (0..2)
        .map(|_| {
            let (root, send) = (root.clone(), send.clone());
            std::thread::spawn(move || Client::connect(&root).call("session.send", send))
        })
        .collect();
    for sender in senders {
        assert_eq!(sender.join().unwrap(), Ok(json!({})), "both are answered");
    }
    client.wait_state(&sid, "idle", 20);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        client.user_texts(&sid),
        vec!["SCENARIO hello", "SCENARIO hello again"],
        "the keyed message was sent once"
    );
    let _ = client.call("session.stop", json!({"sessionId": sid, "force": true}));
}
