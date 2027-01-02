//! Owner approval format v1. The home stores only public owner keys.

use std::io::Read;

use base64::{Engine, prelude::BASE64_STANDARD};
use p256::ecdsa::{DerSignature, VerifyingKey, signature::Verifier};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::fail::{Fail, Result};
use crate::limits::{MAX_ABOUT, MAX_TEXT};
use crate::{seal, text, wire};

pub const PURPOSE: &str = "letter-send";
pub const VERSION: u32 = 1;
pub const CLOCK_SKEW: u64 = 300;
const MAX_APPROVAL_JSON: usize = 64 * 1024;

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fields {
    pub purpose: String,
    pub version: u32,
    pub sender_line: String,
    pub receiver_line: String,
    pub id: String,
    pub thread: String,
    pub subject: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub reply: Option<String>,
    pub body: String,
}

/// The remaining signed fields are already present in the Olm plaintext.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proof {
    pub purpose: String,
    pub version: u32,
    pub sender_line: String,
    pub receiver_line: String,
    pub nonce: String,
    pub expires_at: u64,
    pub signature: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Signed {
    pub letter: Fields,
    pub nonce: String,
    pub expires_at: u64,
    pub signature: String,
}

impl Signed {
    pub fn from_stdin() -> Result<Self> {
        let mut input = Vec::new();
        std::io::stdin()
            .take(MAX_APPROVAL_JSON as u64 + 1)
            .read_to_end(&mut input)
            .map_err(|_| Fail::input("cannot read the signed approval"))?;
        if input.len() > MAX_APPROVAL_JSON {
            return Err(Fail::input("the signed approval is too large"));
        }
        serde_json::from_slice(&input)
            .map_err(|_| Fail::refused("a signed approval JSON object is required on stdin"))
    }

    pub fn into_proof(self) -> Proof {
        Proof {
            purpose: self.letter.purpose,
            version: self.letter.version,
            sender_line: self.letter.sender_line,
            receiver_line: self.letter.receiver_line,
            nonce: self.nonce,
            expires_at: self.expires_at,
            signature: self.signature,
        }
    }
}

pub struct Refusal {
    pub code: &'static str,
    pub why: &'static str,
}

impl Refusal {
    pub const MISSING: Self = Self::new("approval_missing", "it has no owner approval");
    pub const UNPINNED: Self = Self::new("approval_unpinned", "an owner key is unpinned");

    pub const fn new(code: &'static str, why: &'static str) -> Self {
        Self { code, why }
    }
}

pub fn public_key(encoded: &str) -> Option<VerifyingKey> {
    let mut bytes = [0; 65];
    if BASE64_STANDARD.decode_slice(encoded, &mut bytes).ok()? != bytes.len() || bytes[0] != 4 {
        return None;
    }
    VerifyingKey::from_sec1_bytes(&bytes).ok()
}

pub fn owner_fingerprint(pinned_key: &str) -> String {
    seal::hex(&Sha256::digest(pinned_key.as_bytes()))
}

pub const MAX_APPROVAL_SECONDS: u64 = 3600;

pub fn compare_code(own: (&str, &str), peer: (&str, &str)) -> String {
    let mut pair = [own, peer];
    pair.sort_unstable();
    let mut bytes = Vec::new();
    field(&mut bytes, b"morndo-post owner-pair");
    for (line, key) in pair {
        field(&mut bytes, line.as_bytes());
        field(&mut bytes, key.as_bytes());
    }
    let hex = seal::hex(&Sha256::digest(bytes)[..16]);
    (0..32)
        .step_by(4)
        .map(|i| &hex[i..i + 4])
        .collect::<Vec<_>>()
        .join("-")
}

pub fn visible(subject: &str, reply: Option<&str>, body: &str) -> bool {
    text::visible(subject, false)
        && reply.is_none_or(|value| text::visible(value, false))
        && text::visible(body, true)
}

pub fn valid(thread: &str, subject: &str, reply: Option<&str>, body: &str) -> bool {
    wire::valid_ref(thread)
        && reply.is_none_or(wire::valid_ref)
        && subject.len() <= MAX_ABOUT
        && (1..=MAX_TEXT).contains(&body.len())
}

fn field(bytes: &mut Vec<u8>, value: &[u8]) {
    bytes.extend_from_slice(&(value.len() as u32).to_be_bytes());
    bytes.extend_from_slice(value);
}

fn signing_bytes(letter: &Fields, nonce: &[u8; 32], expires_at: u64) -> Vec<u8> {
    let mut bytes = Vec::new();
    field(&mut bytes, letter.purpose.as_bytes());
    field(&mut bytes, &letter.version.to_be_bytes());
    for value in [
        &letter.sender_line,
        &letter.receiver_line,
        &letter.id,
        &letter.thread,
        &letter.subject,
    ] {
        field(&mut bytes, value.as_bytes());
    }
    let mut reply = vec![u8::from(letter.reply.is_some())];
    if let Some(value) = &letter.reply {
        reply.extend_from_slice(value.as_bytes());
    }
    field(&mut bytes, &reply);
    field(&mut bytes, letter.body.as_bytes());
    field(&mut bytes, nonce);
    field(&mut bytes, &expires_at.to_be_bytes());
    bytes
}

impl Proof {
    pub fn fingerprint(&self) -> String {
        let encoded = serde_json::to_vec(self).expect("approval proof serializes to JSON");
        seal::hex(&Sha256::digest(encoded))
    }

    pub fn verify(
        &self,
        fields: &Fields,
        owner_key: &str,
        now: u64,
        skew: u64,
    ) -> std::result::Result<(), Refusal> {
        if self.purpose != PURPOSE {
            return Err(Refusal::new(
                "approval_purpose",
                "the approval purpose is unknown",
            ));
        }
        if self.version != VERSION {
            return Err(Refusal::new(
                "approval_version",
                "the approval version is unknown",
            ));
        }
        if if skew == 0 {
            self.expires_at <= now
        } else {
            self.expires_at.saturating_add(skew) < now
        } {
            return Err(Refusal::new(
                "approval_expired",
                "the owner approval expired",
            ));
        }
        if self.expires_at > now.saturating_add(MAX_APPROVAL_SECONDS) {
            return Err(Refusal::new(
                "approval_future",
                "the approval expiry is too far ahead",
            ));
        }
        let mut nonce = [0; 32];
        if BASE64_STANDARD.decode_slice(&self.nonce, &mut nonce).ok() != Some(nonce.len()) {
            return Err(Refusal::new(
                "approval_nonce",
                "the approval number is invalid",
            ));
        }
        let bad_signature = || {
            Refusal::new(
                "approval_signature",
                "the owner's signature does not match the letter",
            )
        };
        let key = public_key(owner_key).ok_or_else(bad_signature)?;
        let mut der = [0; 72];
        let len = BASE64_STANDARD
            .decode_slice(&self.signature, &mut der)
            .map_err(|_| bad_signature())?;
        let signature = DerSignature::from_bytes(&der[..len]).map_err(|_| bad_signature())?;
        key.verify(&signing_bytes(fields, &nonce, self.expires_at), &signature)
            .map_err(|_| bad_signature())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swift_vector_round_trips() {
        let vector: serde_json::Value =
            serde_json::from_str(include_str!("../tests/approval-v1.json")).unwrap();
        let signed: Signed = serde_json::from_value(vector["approval"].clone()).unwrap();
        let nonce: [u8; 32] = BASE64_STANDARD
            .decode(&signed.nonce)
            .unwrap()
            .try_into()
            .unwrap();
        let bytes = signing_bytes(&signed.letter, &nonce, signed.expires_at);
        assert_eq!(seal::hex(&bytes), vector["bytes_hex"]);
        let empty_reply = Fields {
            reply: Some(String::new()),
            ..signed.letter
        };
        assert_ne!(
            bytes,
            signing_bytes(&empty_reply, &nonce, signed.expires_at)
        );
        let signed: Signed = serde_json::from_value(vector["approval"].clone()).unwrap();
        let fields: Fields = serde_json::from_value(vector["approval"]["letter"].clone()).unwrap();
        assert!(
            signed
                .into_proof()
                .verify(
                    &fields,
                    vector["public_sec1"].as_str().unwrap(),
                    1_900_000_000,
                    0
                )
                .is_ok()
        );
    }
}

#[cfg(test)]
#[test]
fn security_pair_code_matches_the_swift_vector() {
    let v: serde_json::Value =
        serde_json::from_str(include_str!("../tests/pair-code-v1.json")).unwrap();
    let pair = |i: usize| {
        (
            v["pairs"][i]["line"].as_str().unwrap(),
            v["pairs"][i]["public_key"].as_str().unwrap(),
        )
    };
    assert_eq!(compare_code(pair(0), pair(1)), v["compare_code"]);
    assert_eq!(compare_code(pair(1), pair(0)), v["compare_code"]);
}
