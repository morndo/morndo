use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::Error;

pub(crate) const LEASE: &str = "relay-lease/1";
pub(crate) const READ: &str = "relay-read/1";
pub(crate) const APPROVE: &str = "relay-approve/1";
pub(crate) const STOP: &str = "relay-stop/1";
pub(crate) const START: &str = "relay-start/1";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    pub document: String,
    pub signature: String,
}

pub fn verify(envelope: &Envelope, key: &VerifyingKey, kind: &str) -> Result<(), Error> {
    parse(envelope, key, kind).map(|_| ())
}

pub(crate) struct Document<'a> {
    fields: &'static [&'static str],
    values: Vec<&'a str>,
}

impl<'a> Document<'a> {
    pub fn get(&self, field: &str) -> &'a str {
        self.fields
            .iter()
            .position(|name| *name == field)
            .map_or("", |index| self.values[index])
    }

    pub fn number(&self, field: &str) -> Result<i64, Error> {
        self.get(field).parse().map_err(|_| Error::Document)
    }
}

pub(crate) fn parse<'a>(
    envelope: &'a Envelope,
    key: &VerifyingKey,
    kind: &str,
) -> Result<Document<'a>, Error> {
    let fields: &'static [&'static str] = match kind {
        LEASE => &["stop", "seen", "mark", "recall", "gap", "issued", "until"],
        READ => &["after", "issued", "nonce"],
        APPROVE => &[
            "action",
            "to",
            "talk",
            "report",
            "post",
            "class",
            "table",
            "item",
            "text",
            "text_sha256",
            "stop",
            "recall",
            "issued",
            "until",
            "nonce",
        ],
        STOP => &["stop", "issued"],
        START => &["stop", "issued", "until", "nonce"],
        _ => return Err(Error::Document),
    };
    let wire = &envelope.document;
    if wire.len() > 4096 {
        return Err(Error::Document);
    }
    let mut lines = wire.split_terminator('\n');
    if lines.next() != Some(kind) {
        return Err(Error::Document);
    }
    let mut canonical = format!("{kind}\n");
    let mut values = Vec::with_capacity(fields.len());
    for name in fields {
        let (field, value) = lines
            .next()
            .and_then(|line| line.split_once('='))
            .ok_or(Error::Document)?;
        if field != *name
            || value.is_empty()
            || value.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(Error::Document);
        }
        let valid = match field {
            "gap" => matches!(value, "none" | "gap" | "drop"),
            "nonce" => decode::<16>(value).is_some(),
            "mark" => decode::<16>(value)
                .is_some_and(|mark| values.last().copied() != Some("0") || mark == [0; 16]),
            "text" => B64.decode(value).ok().is_some_and(|bytes| {
                B64.encode(&bytes) == value && std::str::from_utf8(&bytes).is_ok()
            }),
            "report" | "text_sha256" => {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            }
            "action" => value == "send-question",
            "to" => value == "grok",
            "class" => matches!(value, "list" | "free"),
            "talk" => value.split_once('/').is_some_and(|(date, slot)| {
                matches!(slot, "am" | "pm")
                    && date.len() == 10
                    && date
                        .parse::<jiff::civil::Date>()
                        .is_ok_and(|parsed| parsed.to_string() == date)
            }),
            _ => value
                .parse::<i64>()
                .is_ok_and(|n| (0..=9_007_199_254_740_991).contains(&n) && n.to_string() == value),
        };
        if !valid {
            return Err(Error::Document);
        }
        canonical.push_str(&format!("{field}={value}\n"));
        values.push(value);
    }
    if canonical != *wire {
        return Err(Error::Document);
    }
    let signature =
        Signature::from_bytes(&decode::<64>(&envelope.signature).ok_or(Error::Document)?);
    key.verify_strict(wire.as_bytes(), &signature)
        .map_err(|_| Error::Document)?;
    Ok(Document { fields, values })
}

pub(crate) fn decode<const N: usize>(text: &str) -> Option<[u8; N]> {
    if text.len() != (N * 8).div_ceil(6) {
        return None;
    }
    let bytes: [u8; N] = B64.decode(text).ok()?.try_into().ok()?;
    (B64.encode(bytes) == text).then_some(bytes)
}

pub(crate) fn hash(bytes: impl AsRef<[u8]>) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub(crate) fn hex(bytes: impl AsRef<[u8]>) -> String {
    hash(bytes).iter().map(|b| format!("{b:02x}")).collect()
}
