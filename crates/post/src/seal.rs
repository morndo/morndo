//! Sealing with vodozemac's Olm (version 1) through its documented calls, and the
//! checks on what was sealed.

use base64::{Engine, prelude::BASE64_STANDARD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use vodozemac::olm::{Account, OlmMessage, Session, SessionConfig};
use vodozemac::{Curve25519PublicKey, Ed25519PublicKey, Ed25519Signature};

use crate::approval::{self, CLOCK_SKEW, Fields, Proof, Refusal};
use crate::clock;
use crate::fail::{Fail, Result};
use crate::home::{Content, Direction, Home, Letter, Peer, Shown, State};
use crate::wire::*;

use crate::limits::{MAX_SEALED, PAD_STEP, SESSIONS_KEPT};

/// Everything about a message that the mailbox must not see or change.
#[derive(Serialize, Deserialize)]
pub struct Inner {
    pub from: String,
    pub to: String,
    pub id: String,
    // Emit the legacy field for older signed-letter readers. Ignore it on receive.
    #[serde(skip_deserializing)]
    pub seq: u64,
    pub thread: String,
    pub reply_to: Option<String>,
    pub about: String,
    pub text: String,
    pub approval: Option<Proof>,
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn random_hex(bytes: usize) -> Result<String> {
    let mut b = vec![0u8; bytes];
    getrandom::fill(&mut b).map_err(|_| Fail::disk("cannot prepare the letter"))?;
    Ok(hex(&b))
}

/// 128 bits of SHA-256 over both public keys.
fn digest(curve: &str, ed: &str) -> Result<[u8; 16]> {
    let curve = Curve25519PublicKey::from_base64(curve)
        .map_err(|_| Fail::refused("a public key is invalid"))?;
    let ed =
        Ed25519PublicKey::from_base64(ed).map_err(|_| Fail::refused("a public key is invalid"))?;
    let digest = Sha256::new()
        .chain_update(ed.as_bytes())
        .chain_update(curve.as_bytes())
        .finalize();
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    Ok(out)
}

/// The fingerprint in in 26 characters, for the line `name@house#...`. The alphabet
/// (Crockford's) has no i, l, o or u.
pub fn line_code(curve: &str, ed: &str) -> Result<String> {
    const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
    let value = u128::from_be_bytes(digest(curve, ed)?);
    // 25 times five bits from the top, then the last three, filled up with zeros.
    let mut out: String = (0..25)
        .map(|i| ALPHABET[(value >> (123 - 5 * i)) as usize & 31] as char)
        .collect();
    out.push(ALPHABET[((value & 7) << 2) as usize] as char);
    Ok(out)
}

/// The join is tied to the name and routing token by the holder of the signing key.
pub fn verify_join(join: &Join) -> bool {
    let (Ok(key), Ok(proof)) = (
        Ed25519PublicKey::from_base64(&join.ed),
        Ed25519Signature::from_base64(&join.proof),
    ) else {
        return false;
    };
    key.verify(&join.signing_bytes(), &proof).is_ok()
}

pub fn message(envelope: &Envelope) -> Option<OlmMessage> {
    if envelope.body.len() > MAX_SEALED {
        return None;
    }
    let bytes = BASE64_STANDARD.decode(&envelope.body).ok()?;
    OlmMessage::from_parts(envelope.kind, &bytes).ok()
}

/// The one-time keys not yet known to be at the mailbox, each signed.
pub fn unpublished(account: &Account) -> Vec<SignedKey> {
    account
        .one_time_keys()
        .values()
        .map(|k| SignedKey {
            key: k.to_base64(),
            sig: account.sign(k.as_bytes()).to_base64(),
        })
        .collect()
}

/// A new session towards `peer`, only with a one-time key that peer has signed.
pub fn open_to(account: &Account, peer: &Peer, key: &SignedKey) -> Result<Session> {
    let bad = "REFUSED: the one-time key from the mailbox does not carry the receiver's signature; nothing was sent";
    let ed = Ed25519PublicKey::from_base64(&peer.ed).map_err(|_| Fail::refused(bad))?;
    let curve = Curve25519PublicKey::from_base64(&peer.curve).map_err(|_| Fail::refused(bad))?;
    let otk = Curve25519PublicKey::from_base64(&key.key).map_err(|_| Fail::refused(bad))?;
    let sig = Ed25519Signature::from_base64(&key.sig).map_err(|_| Fail::refused(bad))?;
    ed.verify(otk.as_bytes(), &sig)
        .map_err(|_| Fail::refused(bad))?;
    account
        .create_outbound_session(SessionConfig::version_1(), curve, otk)
        .map_err(|_| Fail::refused("cannot open a session with that key"))
}

/// Length, JSON, then zeros up to the next step, so that the size says little.
fn pad(inner: &Inner) -> Result<Vec<u8>> {
    let json = serde_json::to_vec(inner).map_err(|_| Fail::disk("cannot prepare the letter"))?;
    let mut out = (json.len() as u32).to_le_bytes().to_vec();
    out.extend(json);
    out.resize(out.len().div_ceil(PAD_STEP) * PAD_STEP, 0);
    Ok(out)
}

fn unpad(plain: &[u8]) -> Option<Inner> {
    let len = u32::from_le_bytes(plain.get(..4)?.try_into().ok()?) as usize;
    serde_json::from_slice(plain.get(4..4usize.checked_add(len)?)?).ok()
}

/// Seals using the current sending session. Returns kind and body.
pub fn seal(home: &Home, peer: &mut Peer, inner: &Inner) -> Result<(usize, String)> {
    let mut session = home.session(
        peer.sessions
            .first()
            .ok_or_else(|| Fail::disk("no session for that letter"))?,
    )?;
    let (kind, bytes) = session
        .encrypt(pad(inner)?)
        .map_err(|_| Fail::disk("cannot seal the letter"))?
        .to_parts();
    peer.sessions[0] = home.keep_session(&session);
    Ok((kind, BASE64_STANDARD.encode(bytes)))
}

pub enum Outcome {
    Taken(Box<Incoming>),
    Refused(Refusal),
}

pub struct Incoming {
    account: Option<String>,
    peer: Peer,
    letter: Letter,
    pub verified_at: u64,
    nonce: String,
    until: u64,
}

impl Incoming {
    pub fn apply(mut self, state: &mut State) {
        let from = self.letter.from.clone();
        if let Some(account) = self.account {
            state.account = account;
        }
        state.peers.insert(from.clone(), self.peer);
        if clock::admit(state.rates.entry(from).or_default(), state.now).is_err() {
            self.letter.state = Shown::Held;
        }
        state.spent_approvals.insert(self.nonce, self.until);
        state.letters.push(self.letter);
    }
}

/// Opens an envelope on copies of the saved ratchets. The caller commits the
/// result only after the sealed envelope is durable and the mailbox confirms its receipt.
pub fn take_in(
    home: &Home,
    state: &mut State,
    mut peer: Peer,
    envelope: &Envelope,
    line: String,
) -> Result<Outcome> {
    use Outcome::{Refused, Taken};
    let no = |code, why| Ok(Refused(Refusal::new(code, why)));
    let from = envelope.from.as_str();
    if state
        .letters
        .iter()
        .any(|l| l.direction == Direction::Incoming && l.from == from && l.id == envelope.id)
    {
        return no("letter_repeat", "a repeat of a letter already received");
    }
    let Some(message) = message(envelope) else {
        return no("envelope_encoding", "it cannot be decoded");
    };

    let mut account = None;
    let mut opened = None;
    let mut sending_answered = false;
    for (i, sealed) in peer.sessions.iter().enumerate() {
        let mut session = home.session(sealed)?;
        if i == 0 && !peer.receive_only {
            sending_answered = session.has_received_message();
        }
        if let OlmMessage::PreKey(m) = &message
            && m.session_id() != session.session_id()
        {
            continue;
        }
        if let Ok(plain) = session.decrypt(&message) {
            opened = Some((Some(i), session, plain));
            break;
        }
    }
    if opened.is_none()
        && let OlmMessage::PreKey(m) = &message
    {
        let Ok(curve) = Curve25519PublicKey::from_base64(&peer.curve) else {
            return no("sender_key", "the sender's key is not valid");
        };
        let mut copy = home.account(&state.account)?;
        if let Ok(made) = copy.create_inbound_session(SessionConfig::version_1(), curve, m) {
            opened = Some((None, made.session, made.plaintext));
            account = Some(copy);
        }
    }
    let Some((at, session, plain)) = opened else {
        return no(
            "envelope_open",
            "it does not open with that sender's key (changed on the way, repeated, or not from them)",
        );
    };
    let Some(inner) = unpad(&plain) else {
        return no("letter_encoding", "what was sealed is not a message");
    };
    if inner.from != from {
        return no(
            "letter_sender",
            "the sender sealed inside it is another one",
        );
    }
    if inner.to != state.name {
        return no("letter_receiver", "it was sealed for another address");
    }
    if inner.id != envelope.id {
        return no("letter_id", "it was moved to another message's place");
    }
    if !approval::visible(&inner.about, inner.reply_to.as_deref(), &inner.text) {
        return no(
            "approval_text",
            "the letter has hidden or control characters",
        );
    }
    if !approval::valid(
        &inner.thread,
        &inner.about,
        inner.reply_to.as_deref(),
        &inner.text,
    ) {
        return no("letter_fields", "the sealed letter has invalid fields");
    }
    let Some(proof) = &inner.approval else {
        return Ok(Refused(Refusal::MISSING));
    };
    let receiver_line = home.full_line(state)?;
    if proof.sender_line != line {
        return no(
            "approval_sender",
            "the signed sender line differs from the pinned line",
        );
    }
    if proof.receiver_line != receiver_line {
        return no(
            "approval_receiver",
            "the signed receiver line differs from this home",
        );
    }
    let Some(owner_key) = state
        .owner_keys
        .get(from)
        .filter(|_| state.owner_key.is_some())
    else {
        return Ok(Refused(Refusal::UNPINNED));
    };
    let fields = Fields {
        purpose: proof.purpose.clone(),
        version: proof.version,
        sender_line: proof.sender_line.clone(),
        receiver_line: proof.receiver_line.clone(),
        id: inner.id.clone(),
        thread: inner.thread.clone(),
        subject: inner.about.clone(),
        reply: inner.reply_to.clone(),
        body: inner.text.clone(),
    };
    // A verified, durable envelope can finish a receipt after the approval expires.
    state.now = clock::now().max(state.now);
    let verified_at = state
        .pending_verified
        .get(from)
        .copied()
        .unwrap_or(state.now);
    if let Err(reason) = proof.verify(&fields, owner_key, verified_at, CLOCK_SKEW) {
        return Ok(Refused(reason));
    }
    if !state.thread_matches(&inner.id, &inner.thread, inner.reply_to.as_deref(), &line) {
        return no(
            "letter_thread",
            "the thread does not match the letter it answers",
        );
    }
    if state.spent_approvals.contains_key(&proof.nonce) {
        return no(
            "approval_replay",
            "the owner approval number was already used",
        );
    }
    let sealed = home.keep_session(&session);
    if let Some(i) = at {
        peer.sessions[i] = sealed;
    } else {
        // A fresh inbound session can answer a first send that never reached the peer.
        peer.sessions.insert(usize::from(sending_answered), sealed);
    }
    peer.sessions.truncate(SESSIONS_KEPT);
    // A normal message means the peer has received on this session, even
    // when it is no longer our sending session.
    let confirms_sending = at.is_some() && matches!(message, OlmMessage::Normal(_));
    let replaces_sending = at.is_none() && !sending_answered;
    if !peer.receive_only && (confirms_sending || replaces_sending) {
        peer.unanswered = None;
    }
    Ok(Taken(Box::new(Incoming {
        account: account.map(|a| home.keep_account(&a)),
        peer,
        verified_at,
        nonce: proof.nonce.clone(),
        until: proof.expires_at.saturating_add(CLOCK_SKEW),
        letter: Letter {
            id: envelope.id.clone(),
            from: from.to_owned(),
            time: envelope.time,
            direction: Direction::Incoming,
            content: Content {
                to: inner.to,
                about: inner.about,
                text: inner.text,
                reply_to: inner.reply_to,
            },
            state: Shown::New,
            interrupted: false,
            digest: None,
            line: Some(line),
            thread: Some(inner.thread),
            owner_approved: true,
            sender_owner: Some(approval::owner_fingerprint(owner_key)),
            sealed_approval: None,
            accepted_at: None,
            approval_expires_at: None,
            receipt_pending: false,
            send_failure: None,
        },
    })))
}
