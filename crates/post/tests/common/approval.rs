use std::io::Write;
use std::process::{Command, Stdio};

use base64::{Engine, prelude::BASE64_STANDARD as B64};
use p256::ecdsa::{DerSignature, SigningKey, signature::Signer as _};
use serde_json::{Value, json};

pub fn pipe(mut command: Command, input: &[u8]) -> std::process::Output {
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

pub struct Signer {
    key: SigningKey,
    pub public: String,
}

impl Signer {
    pub fn new() -> Self {
        let key = loop {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).unwrap();
            if let Ok(key) = SigningKey::from_slice(&bytes) {
                break key;
            }
        };
        let public = B64.encode(key.verifying_key().to_sec1_point(false).as_bytes());
        Self { key, public }
    }

    pub fn sign(&self, letter: Value, nonce: &str, expires_at: u64) -> Value {
        let signature: DerSignature = self.key.sign(&signing_bytes(&letter, nonce, expires_at));
        json!({"letter": letter, "nonce": nonce, "expires_at": expires_at, "signature": B64.encode(signature.as_bytes())})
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

pub fn nonce() -> String {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).unwrap();
    B64.encode(bytes)
}
