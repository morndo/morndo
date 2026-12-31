mod common;

use common::*;
use morndo_relay::{Envelope, verify};
use serde_json::{Value, json};

fn vectors() -> Value {
    let lease = lease(1, 0, AM, 120);
    let gap = signed(lease.document.replace("gap=none\n", "gap=gap\n"), 1);
    let drop = signed(lease.document.replace("gap=none\n", "gap=drop\n"), 1);
    let docs = [
        (lease, 1),
        (gap, 1),
        (drop, 1),
        (read(0, AM), 1),
        (approval_with_recall(AM, 1, 7, 3), 1),
        (stop(2, AM), 2),
        (start(1, AM), 2),
    ];
    let entry =
        |envelope: Envelope| json!({"bytes":envelope.document,"signature":envelope.signature});
    let documents: Vec<_> =
        docs.into_iter()
            .map(|(good, seed)| {
                let wire = &good.document;
                let mut lines: Vec<_> = wire.lines().collect();
                let kind = lines[0];
                let first = lines[1];
                let (field, value) = first.split_once('=').unwrap();
                let mut problems = vec![
                    ("missing_final_lf", wire.trim_end_matches('\n').to_owned()),
                    ("crlf", wire.replace('\n', "\r\n")),
                    ("unknown_field", format!("{wire}extra=1\n")),
                    ("empty_value", wire.replacen(first, &format!("{field}="), 1)),
                    (
                        "space_around_equals",
                        wire.replacen(first, &format!("{field} = {value}"), 1),
                    ),
                ];
                if kind == "relay-lease/1" {
                    let mark = nonce(0);
                    let wish = lines[5];
                    problems.extend([
                        ("missing_mark", wire.replace(&format!("mark={mark}\n"), "")),
                        ("missing_recall", wire.replace("recall=0\n", "")),
                        ("invalid_gap", wire.replace(wish, "gap=1")),
                        (
                            "padded_mark",
                            wire.replace(&format!("mark={mark}"), &format!("mark={mark}=")),
                        ),
                        (
                            "initial_cursor_nonzero_mark",
                            wire.replace(&format!("mark={mark}"), &format!("mark={}", nonce(1))),
                        ),
                    ]);
                }
                if kind == "relay-approve/1" {
                    problems.extend([
                        ("missing_recall", wire.replace("recall=7\n", "")),
                        (
                            "noncanonical_recall",
                            wire.replace("recall=7\n", "recall=07\n"),
                        ),
                    ]);
                }
                lines.swap(1, 2);
                problems.push(("wrong_order", format!("{}\n", lines.join("\n"))));
                let mut broken: Vec<_> = problems.into_iter().map(|(reason, wire)| {
            json!({"reason":reason,"signed":entry(signed(wire, seed))})
        }).collect();
                broken.push(json!({"reason":"wrong_signature","signed":entry(signed(wire, 3))}));
                json!({"kind":kind,"key":seed,"valid":entry(good),"broken":broken})
            })
            .collect();
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let keys: Vec<_> = [1, 2]
        .into_iter()
        .map(|seed| {
            json!({
                "key":seed,
                "testSeed":URL_SAFE_NO_PAD.encode([seed;32]),
                "public":URL_SAFE_NO_PAD.encode(signer(seed).verifying_key().as_bytes()),
            })
        })
        .collect();
    json!({"keys": keys,"documents":documents})
}

#[test]
fn vectors_match_and_each_broken_document_is_refused() {
    let actual = vectors();
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("contract/vectors.json");
    if std::env::var_os("RELAY_WRITE_VECTORS").is_some() {
        std::fs::write(
            &path,
            format!("{}\n", serde_json::to_string_pretty(&actual).unwrap()),
        )
        .unwrap();
    }
    let expected: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(actual, expected);
    let envelope = |entry: &Value| Envelope {
        document: entry["bytes"].as_str().unwrap().to_owned(),
        signature: entry["signature"].as_str().unwrap().to_owned(),
    };
    for doc in actual["documents"].as_array().unwrap() {
        let key = signer(doc["key"].as_u64().unwrap() as u8).verifying_key();
        let kind = doc["kind"].as_str().unwrap();
        verify(&envelope(&doc["valid"]), &key, kind).unwrap();
        for case in doc["broken"].as_array().unwrap() {
            assert!(
                verify(&envelope(&case["signed"]), &key, kind).is_err(),
                "{kind} {}",
                case["reason"]
            );
        }
    }
}
