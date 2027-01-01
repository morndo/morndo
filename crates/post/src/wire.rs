//! What crosses between a home and the mailbox. Subject and text are only ever inside
//! `Envelope::body`, sealed.

use serde::{Deserialize, Serialize};

pub const MAX_TEXT: usize = 8 * 1024;
pub const MAX_ABOUT: usize = 200;
pub const ONE_TIME_KEYS: usize = 20;
pub const MAX_WAITING: usize = 200;
pub const MAX_REQUEST: usize = 128 * 1024;

#[derive(Clone, Serialize, Deserialize)]
pub struct SignedKey {
    pub key: String,
    pub sig: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Envelope {
    /// The mailbox's own running number, used to acknowledge.
    #[serde(default)]
    pub n: u64,
    pub id: String,
    pub from: String,
    pub to: String,
    pub kind: usize,
    pub body: String,
    #[serde(default)]
    pub time: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Join {
    pub name: String,
    pub curve: String,
    pub ed: String,
    pub token: String,
    #[serde(default)]
    pub proof: String,
    pub keys: Vec<SignedKey>,
}

impl Join {
    pub fn signing_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(&(
            "morndo-post join v1",
            &self.name,
            &self.curve,
            &self.ed,
            &self.token,
        ))
        .expect("strings serialize to JSON")
    }
}

#[derive(Serialize, Deserialize)]
pub struct Joined {
    pub left: usize,
}

#[derive(Serialize, Deserialize)]
pub struct KeyOf {
    pub from: String,
    pub token: String,
    pub name: String,
}

#[derive(Serialize, Deserialize)]
pub struct Identity {
    pub curve: String,
    pub ed: String,
}

#[derive(Serialize, Deserialize)]
pub struct Claim {
    pub from: String,
    pub token: String,
    pub name: String,
}

#[derive(Serialize, Deserialize)]
pub struct Publish {
    pub name: String,
    pub token: String,
    pub keys: Vec<SignedKey>,
}

#[derive(Serialize, Deserialize)]
pub struct Send {
    pub token: String,
    #[serde(flatten)]
    pub envelope: Envelope,
}

#[derive(Serialize, Deserialize)]
pub struct Fetch {
    pub name: String,
    pub token: String,
    pub wait_ms: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Fetched {
    pub messages: Vec<Envelope>,
    /// One-time keys the mailbox still holds for this address.
    pub left: usize,
}

#[derive(Serialize, Deserialize)]
pub struct Ack {
    pub name: String,
    pub token: String,
    pub ns: Vec<u64>,
}

/// `name@house`, plain lower-case letters, digits and `. _ -`.
pub fn valid_address(a: &str) -> bool {
    let part = |p: &str| {
        !p.is_empty()
            && p.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c))
    };
    a.len() <= 64 && a.split_once('@').is_some_and(|(n, h)| part(n) && part(h))
}

pub fn valid_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn parse_line(line: &str) -> Option<(&str, &str)> {
    let (name, code) = line.split_once('#')?;
    const ALPHABET: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
    if valid_address(name)
        && code.len() == 26
        && code.bytes().all(|b| ALPHABET.contains(&b))
        && code
            .as_bytes()
            .last()
            .is_some_and(|b| b"048cgmrw".contains(b))
    {
        Some((name, code))
    } else {
        None
    }
}
