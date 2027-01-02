//! Commands a home runs. The lock is held for state changes, never for a long poll.

use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use vodozemac::olm::Account;

use crate::approval::{self, Fields, Proof, Refusal, Signed};
use crate::fail::{Fail, Result};
use crate::home::{Content, Direction, Home, Letter, Peer, SendFailure, Shown, State};
use crate::net;
use crate::seal::{self, Inner, Outcome};
use crate::text::clean;
use crate::wire::*;

use crate::limits::*;

/// Debug builds only. A crash leaves the same durable state as a killed process.
fn crash_point(_name: &str) {
    #[cfg(debug_assertions)]
    if std::env::var("POST_CRASH_AT").is_ok_and(|p| p == _name) {
        std::process::abort();
    }
}

fn out(line: &str) -> Result<()> {
    writeln!(std::io::stdout(), "{line}").map_err(|_| Fail::disk("cannot print the result"))
}

fn out_json(value: Value) -> Result<()> {
    out(&value.to_string())
}

fn line_for(home: &Home, state: &State, json: bool) -> Result<()> {
    let line = home.full_line(state)?;
    if json {
        out_json(json!({ "line": line }))
    } else {
        out(&line)
    }
}

pub fn key(name: &str, json: bool) -> Result<()> {
    Home::running()?;
    if !valid_address(name) {
        return Err(Fail::input("an address looks like name@house"));
    }
    let home = Home::active()?;
    let state = match home.load()? {
        Some(s) if s.name == name => s,
        Some(_) => {
            return Err(Fail::new(69, "this home already has an address"));
        }
        None => {
            let mut account = Account::new();
            account.generate_one_time_keys(ONE_TIME_KEYS);
            let state = State::new(name, home.keep_account(&account));
            home.save(&state)?;
            crash_point("keyed");
            state
        }
    };
    line_for(&home, &state, json)
}

pub fn line(json: bool) -> Result<()> {
    let home = Home::lock()?;
    line_for(&home, &home.state()?, json)
}

pub fn add(line: &str, key: &str) -> Result<()> {
    Home::running()?;
    let (name, code) =
        parse_line(line).ok_or_else(|| Fail::input("a complete name@house line is required"))?;
    let home = Home::active()?;
    let mut state = home.state()?;
    if name == state.name {
        return Err(Fail::input("that is your own address"));
    }
    if state.allowed.get(name).is_some_and(|old| old != code) {
        return Err(Fail::refused(
            "a different line is already added for that address",
        ));
    }
    if state.owner_keys.get(name).is_some_and(|old| old != key) {
        return Err(Fail::refused(
            "a different owner key is already pinned for that address",
        ));
    }
    check_owner_key(key)?;
    if let Some(peer) = state.peers.get(name)
        && seal::line_code(&peer.curve, &peer.ed)? != code
    {
        state.peers.remove(name);
    }
    if !state.allowed.contains_key(name) && state.allowed.len() >= MAX_ADDRESSES {
        return Err(Fail::new(
            75,
            "the home has no room for another correspondent",
        ));
    }
    let changed = !state.allowed.contains_key(name) || !state.owner_keys.contains_key(name);
    let own_line = home.full_line(&state)?;
    let old = state.pair_code(&own_line, name);
    state.allowed.insert(name.into(), code.into());
    state.owner_keys.insert(name.into(), key.into());
    if changed {
        state.pinned_at.insert(name.into(), state.now);
        state.record_pin(name, old, state.pair_code(&own_line, name));
    }
    home.save(&state)
}

fn check_owner_key(key: &str) -> Result<()> {
    approval::public_key(key)
        .map(|_| ())
        .ok_or_else(|| Fail::input("owner key must be a base64 uncompressed P-256 public key"))
}

pub fn owner(key: &str) -> Result<()> {
    let home = Home::lock()?;
    let mut state = home.state()?;
    if state.owner_key.as_deref().is_some_and(|old| old != key) {
        return Err(Fail::refused(
            "a different owner key is already pinned for this home",
        ));
    }
    check_owner_key(key)?;
    if state.owner_key.is_none() {
        let own_line = home.full_line(&state)?;
        state.owner_key = Some(key.into());
        state.record_pin(&state.name.clone(), None, None);
        for name in state.allowed.keys().cloned().collect::<Vec<_>>() {
            if let Some(code) = state.pair_code(&own_line, &name) {
                state.record_pin(&name, None, Some(code));
            }
        }
        home.save(&state)?;
    }
    Ok(())
}

pub fn remove(name: &str) -> Result<()> {
    if !valid_address(name) {
        return Err(Fail::input("an address looks like name@house"));
    }
    let home = Home::lock()?;
    let mut state = home.state()?;
    let old = state.pair_code(&home.full_line(&state)?, name);
    let removed_line = state.allowed.remove(name).is_some();
    let removed_key = state.owner_keys.remove(name).is_some();
    if removed_line || removed_key {
        state.pinned_at.remove(name);
        state.record_pin(name, old, None);
    }
    state.pending_verified.remove(name);
    if let Some(envelope) = state.pending.remove(name) {
        state.fetch_after = state.fetch_after.min(envelope.n.saturating_sub(1));
    }
    if let Some(peer) = state.peers.get_mut(name) {
        peer.receive_only = true;
        peer.unanswered = None;
    }
    state.outbox.retain(|e| e.to != name);
    for letter in &mut state.letters {
        let unopened = letter.direction == Direction::Incoming
            && letter.from == name
            && matches!(letter.state, Shown::New | Shown::Opening | Shown::Held);
        let pending = letter.direction == Direction::Outgoing
            && letter.content.to == name
            && matches!(letter.state, Shown::Draft | Shown::Held);
        if unopened || pending {
            letter.state = Shown::Discarded;
        }
    }
    home.save(&state)
}

pub fn join(url: &str) -> Result<()> {
    Home::running()?;
    if !net::valid_url(url) {
        return Err(Fail::input("--mailbox wants an HTTP origin"));
    }
    let url = url.trim_end_matches('/');
    let home = Home::active()?;
    let mut state = home.state()?;
    if (!state.url.is_empty() && state.url != url)
        || state
            .joining
            .as_deref()
            .is_some_and(|pending| pending != url)
    {
        return Err(Fail::new(
            69,
            "this home is already bound to another mailbox",
        ));
    }
    let id: MailboxId = call(url, "/identity", &json!({ "name": state.name }))?;
    if !valid_id(&id.mailbox) || (!state.mailbox.is_empty() && state.mailbox != id.mailbox) {
        return Err(Fail::refused(
            "the mailbox identity differs from the saved identity",
        ));
    }
    let mut account = home.account(&state.account)?;
    let _control = Home::control()?;
    Home::running()?;
    if !state.registered && state.joining.is_none() {
        state.token = seal::random_hex(32)?;
        state.mailbox = id.mailbox.clone();
        state.joining = Some(url.into());
        home.save(&state)?;
    }
    let mut request = Join {
        name: state.name.clone(),
        curve: account.curve25519_key().to_base64(),
        ed: account.ed25519_key().to_base64(),
        token: state.token.clone(),
        keys: seal::unpublished(&account),
        proof: String::new(),
        mailbox: id.mailbox,
        origin: url.to_owned(),
    };
    request.proof = account.sign(request.signing_bytes()).to_base64();
    let joined = match net::call::<Joined>(url, "/join", &request) {
        Ok(joined) => joined,
        Err(e) => {
            if !state.registered && e.join_refused {
                state.joining = None;
                state.mailbox.clear();
                state.token.clear();
                home.save(&state)?;
            }
            return Err(e);
        }
    };
    crash_point("registered");
    account.mark_keys_as_published();
    state.account = home.keep_account(&account);
    state.url = url.into();
    state.mailbox = request.mailbox;
    state.joining = None;
    state.registered = true;
    home.save(&state)?;
    drop(_control);
    if let Err(e) = top_up(&home, &mut state, joined.left) {
        eprintln!("note: one-time key replenishment is waiting: {e}");
    }
    out(&format!("joined {}", state.name))
}

fn call<T: serde::de::DeserializeOwned>(
    url: &str,
    path: &str,
    body: &impl serde::Serialize,
) -> Result<T> {
    Home::running()?;
    net::call(url, path, body)
}

fn ask(state: &State, wait_ms: u64) -> Fetch {
    Fetch {
        name: state.name.clone(),
        token: state.token.clone(),
        wait_ms,
        after: state.fetch_after,
    }
}

fn verified_peer(state: &State, name: &str, line: &str) -> Result<Option<Peer>> {
    let offered: Identity = call(
        &state.url,
        "/key",
        &KeyOf {
            from: state.name.clone(),
            token: state.token.clone(),
            name: name.into(),
        },
    )?;
    let (_, code) = parse_line(line).ok_or_else(|| Fail::disk("the added line is damaged"))?;
    if seal::line_code(&offered.curve, &offered.ed).ok().as_deref() != Some(code) {
        return Ok(None);
    }
    Ok(match state.peers.get(name) {
        Some(p) if p.curve == offered.curve && p.ed == offered.ed => Some(p.clone()),
        Some(_) => None,
        None => Some(Peer {
            curve: offered.curve,
            ed: offered.ed,
            ..Peer::default()
        }),
    })
}

fn retire(state: &mut State, at: usize, failure: SendFailure) {
    let letter = &mut state.letters[at];
    state
        .outbox
        .retain(|e| e.from != letter.from || e.id != letter.id);
    letter.state = Shown::Discarded;
    letter.send_failure = Some(failure);
}

fn confirm(state: &mut State, at: usize, accepted_at: u64) {
    let letter = &mut state.letters[at];
    state
        .outbox
        .retain(|e| e.from != letter.from || e.id != letter.id);
    letter.state = Shown::Sent;
    letter.accepted_at = Some(accepted_at);
    letter.receipt_pending = false;
    letter.send_failure = None;
    if let Some(peer) = state.peers.get_mut(&letter.content.to) {
        peer.unanswered.get_or_insert(state.now);
    }
}

fn recover_receipt(home: &Home, state: &mut State, at: usize) -> Result<()> {
    let reply: Value = call(
        &state.url,
        "/receipt",
        &json!({
            "name": state.name, "token": state.token, "id": state.letters[at].id,
        }),
    )
    .map_err(|error| {
        if error.code == 67 {
            Fail::new(76, "the mailbox did not give a timed receipt")
        } else {
            error
        }
    })?;
    if let Some(time) = reply["accepted_at"].as_u64().filter(|time| *time > 0) {
        confirm(state, at, time);
    } else if reply.get("accepted_at") == Some(&Value::Null) {
        state.letters[at].receipt_pending = false;
    } else {
        return Err(Fail::new(76, "the mailbox did not give a timed receipt"));
    }
    home.save(state)
}

fn expired_approval() -> Fail {
    Fail::refused("the owner approval expired")
}

fn expire_envelope(home: &Home, state: &mut State, at: usize) -> Result<()> {
    retire(state, at, SendFailure::SignatureExpired);
    home.save(state)?;
    if state.letters[at].receipt_pending {
        recover_receipt(home, state, at).or_else(deferred)?;
    }
    Ok(())
}

/// Hand saved envelopes to the mailbox in order, independently for each receiver.
fn flush(home: &Home, state: &mut State) -> Result<BTreeMap<String, Fail>> {
    let mut kept = BTreeMap::new();
    let mut blocked: BTreeMap<String, u8> = BTreeMap::new();
    for envelope in state.outbox.clone() {
        let Some(at) = state.letters.iter().position(|l| {
            l.direction == Direction::Outgoing
                && l.state == Shown::Held
                && l.from == envelope.from
                && l.id == envelope.id
        }) else {
            continue;
        };
        state.now = crate::clock::now().max(state.now);
        let expiry = match state.letters[at].approval_expires_at {
            Some(expiry) if expiry <= state.now => {
                expire_envelope(home, state, at)?;
                if state.letters[at].state != Shown::Sent {
                    kept.insert(envelope.id, expired_approval());
                }
                continue;
            }
            // A pre-upgrade envelope can only be retried with its original proof.
            None => {
                kept.insert(
                    envelope.id,
                    Fail::refused("retry with the original sealed approval"),
                );
                continue;
            }
            Some(expiry) => expiry,
        };
        let letter = &state.letters[at];
        let thread_ok = letter
            .thread
            .as_deref()
            .zip(letter.line.as_deref())
            .is_some_and(|(thread, line)| {
                state.thread_matches(&letter.id, thread, letter.content.reply_to.as_deref(), line)
            });
        if !thread_ok || expiry > state.now.saturating_add(approval::MAX_APPROVAL_SECONDS) {
            retire(state, at, SendFailure::ApprovalRefused);
            home.save(state)?;
            kept.insert(
                envelope.id,
                Fail::refused("the queued approval has an invalid thread or lifetime"),
            );
            continue;
        }
        if let Some(code) = blocked.get(&envelope.to) {
            kept.insert(
                envelope.id,
                Fail::new(*code, "an earlier letter to this receiver is still waiting"),
            );
            continue;
        }
        // The saved outbox time is the earliest retry. The keeper assigns arrival time.
        let was_pending = state.letters[at].receipt_pending;
        let result = if envelope.time > state.now {
            Err(Fail::limited(envelope.time))
        } else {
            if !was_pending {
                state.letters[at].receipt_pending = true;
                home.save(state)?;
            }
            state.now = crate::clock::now().max(state.now);
            if expiry <= state.now {
                state.letters[at].receipt_pending = was_pending;
                expire_envelope(home, state, at)?;
                if state.letters[at].state != Shown::Sent {
                    kept.insert(envelope.id, expired_approval());
                }
                continue;
            }
            let mut request = Send {
                token: state.token.clone(),
                envelope: envelope.clone(),
            };
            request.envelope.time = 0;
            call::<Value>(&state.url, "/send", &request).and_then(|reply| {
                reply["accepted_at"]
                    .as_u64()
                    .filter(|time| *time > 0)
                    .ok_or_else(|| Fail::new(76, "the mailbox did not give a timed receipt"))
            })
        };
        match result {
            Ok(accepted_at) => {
                crash_point("sent");
                confirm(state, at, accepted_at);
                home.save(state)?;
            }
            Err(e) if e.code == 70 => return Err(e),
            Err(e) => {
                // Reachability failures can hide an acceptance. A definitive
                // refusal only clears the uncertainty from this attempt.
                if e.code != 76 {
                    state.letters[at].receipt_pending = was_pending;
                }
                if matches!(e.code, 65 | 67) {
                    retire(state, at, SendFailure::ApprovalRefused);
                } else {
                    if let Some(retry) = e.retry_at
                        && retry > state.now
                        && let Some(saved) = state
                            .outbox
                            .iter_mut()
                            .find(|saved| saved.id == envelope.id)
                    {
                        saved.time = retry;
                    }
                    blocked.insert(envelope.to, e.code);
                }
                home.save(state)?;
                kept.insert(envelope.id, e);
            }
        }
    }
    Ok(kept)
}

fn prepare(
    home: &Home,
    state: &mut State,
    at: usize,
    mut letter: Letter,
    proof: Proof,
) -> Result<()> {
    let to = &letter.content.to;
    let line = letter
        .line
        .as_deref()
        .ok_or_else(|| Fail::refused("the letter has no verified receiver line"))?;
    let thread = letter
        .thread
        .as_ref()
        .ok_or_else(|| Fail::missing("the draft has no saved thread"))?;
    let mut peer = verified_peer(state, to, line)?.ok_or_else(|| {
        Fail::refused("REFUSED: the mailbox gave a key that differs from the added line")
    })?;
    if peer.receive_only || peer.sessions.is_empty() {
        let claim = Claim {
            from: state.name.clone(),
            token: state.token.clone(),
            name: to.clone(),
        };
        let key: SignedKey = call(&state.url, "/claim", &claim)?;
        let session = seal::open_to(&home.account(&state.account)?, &peer, &key)?;
        peer.sessions.insert(0, home.keep_session(&session));
        peer.sessions.truncate(SESSIONS_KEPT);
        peer.receive_only = false;
    }
    peer.sent = peer.sent.saturating_add(1);
    letter.sealed_approval = Some(proof.fingerprint());
    letter.approval_expires_at = Some(proof.expires_at);
    let inner = Inner {
        from: state.name.clone(),
        to: to.clone(),
        id: letter.id.clone(),
        seq: peer.sent,
        thread: thread.clone(),
        reply_to: letter.content.reply_to.clone(),
        about: letter.content.about.clone(),
        text: letter.content.text.clone(),
        approval: Some(proof),
    };
    let (kind, body) = seal::seal(home, &mut peer, &inner)?;
    if body.len() > MAX_SEALED {
        return Err(Fail::input("the sealed letter is too large"));
    }
    Home::running()?;
    state.peers.insert(to.clone(), peer);
    state.outbox.push(Envelope {
        n: 0,
        id: letter.id.clone(),
        from: state.name.clone(),
        to: to.clone(),
        kind,
        body,
        time: 0,
    });
    letter.state = Shown::Held;
    letter.owner_approved = true;
    state.letters[at] = letter;
    // The queued envelope, approved letter and ratchet advance survive as one update.
    home.save(state)?;
    crash_point("released");
    crash_point("sealed");
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct MessageInput {
    subject: String,
    body: String,
}

fn text_input(file: Option<&std::path::Path>, json: bool) -> Result<MessageInput> {
    let source: Box<dyn Read> = match file {
        Some(path) => Box::new(
            std::fs::File::open(path).map_err(|_| Fail::input("cannot open the letter file"))?,
        ),
        None => Box::new(std::io::stdin()),
    };
    let max = if json {
        6 * (MAX_TEXT + MAX_ABOUT) + 128
    } else {
        MAX_TEXT
    };
    let mut text = String::new();
    source
        .take(max as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| Fail::input("cannot read the letter as UTF-8"))?;
    if text.len() > max {
        return Err(Fail::input("the letter input is too large"));
    }
    let message = if json {
        serde_json::from_str::<MessageInput>(&text)
            .map_err(|_| Fail::input("letter JSON needs subject and body strings"))?
    } else {
        MessageInput {
            subject: String::new(),
            body: text,
        }
    };
    if message.body.is_empty() || message.body.len() > MAX_TEXT || message.subject.len() > MAX_ABOUT
    {
        return Err(Fail::input(
            "a letter needs 1 to 8192 body bytes and at most 200 subject bytes",
        ));
    }
    Ok(message)
}

fn sent(home: &Home, state: &mut State, id: &str, json: bool) -> Result<()> {
    let result = flush(home, state);
    if let Some(letter) = state
        .letters
        .iter()
        .find(|l| l.from == state.name && l.id == id && l.state == Shown::Sent)
    {
        return sent_receipt(id, letter.accepted_at, json);
    }
    if let Some(error) = result?.remove(id) {
        return Err(error);
    }
    receipt(id, None, json)
}

fn sent_receipt(id: &str, accepted_at: Option<u64>, json: bool) -> Result<()> {
    if json {
        out_json(json!({ "id": id, "state": "sent", "digest": null, "accepted_at": accepted_at }))
    } else {
        receipt(id, None, false)
    }
}

fn receipt(id: &str, digest: Option<&str>, json: bool) -> Result<()> {
    match (json, digest) {
        (true, _) => out_json(
            json!({ "id": id, "state": if digest.is_some() { "draft" } else { "sent" }, "digest": digest }),
        ),
        (false, Some(digest)) => out(&format!("draft {id} {digest}")),
        (false, None) => out(&format!("sent {id}")),
    }
}

pub fn send(
    to: &str,
    has_text_args: bool,
    file: Option<&std::path::Path>,
    message_json: bool,
    reply: Option<String>,
    json: bool,
) -> Result<()> {
    if has_text_args {
        return Err(Fail::input(
            "read letter text from stdin or --file; use --message-json for subject and body",
        ));
    }
    Home::running()?;
    if !valid_address(to) {
        return Err(Fail::input(
            "send wants a name@house address and a subject of at most 200 bytes",
        ));
    }
    let line = {
        let home = Home::active()?;
        home.state()?
            .line(to)
            .ok_or_else(|| Fail::refused("REFUSED: add that correspondent's line first"))?
    };
    let MessageInput {
        subject: about,
        body: text,
    } = text_input(file, message_json)?;
    if !approval::visible(&about, reply.as_deref(), &text) {
        return Err(Fail::input("hidden or control characters in letter fields"));
    }
    let home = Home::active()?;
    let mut state = home.state()?;
    if state.line(to).as_deref() != Some(&line) {
        return Err(Fail::refused(
            "the receiver's line changed while preparing the letter",
        ));
    }

    let content = Content {
        to: to.into(),
        about,
        reply_to: reply,
        text,
    };
    let id = seal::random_hex(HEX_ID / 2)?;
    let thread = match content.reply_to.as_ref() {
        Some(reference) => state.reply_thread(reference, &line)?,
        None => id.clone(),
    };
    let digest = content.digest(&line);
    let letter = Letter {
        id: id.clone(),
        from: state.name.clone(),
        time: state.now,
        direction: Direction::Outgoing,
        content,
        state: Shown::Draft,
        interrupted: false,
        digest: Some(digest.clone()),
        line: Some(line),
        thread: Some(thread),
        owner_approved: false,
        sender_owner: None,
        sealed_approval: None,
        accepted_at: None,
        approval_expires_at: None,
        receipt_pending: false,
        send_failure: None,
    };
    state.letters.push(letter);
    home.save(&state)?;
    receipt(&id, Some(&digest), json)
}

fn draft_at(state: &State, id: &str) -> Result<usize> {
    state
        .letters
        .iter()
        .position(|l| {
            l.id == id
                && l.from == state.name
                && l.direction == Direction::Outgoing
                && (l.digest.is_some() || l.state == Shown::Draft)
        })
        .ok_or_else(|| Fail::missing("no draft with that id"))
}

fn approval_fields(home: &Home, state: &State, letter: &Letter) -> Result<Fields> {
    let receiver_line = letter
        .line
        .as_deref()
        .ok_or_else(|| Fail::refused("the draft has no saved receiver line"))?;
    if state.line(&letter.content.to).as_deref() != Some(receiver_line) {
        return Err(Fail::refused(
            "the receiver's current line differs from the draft",
        ));
    }
    if !state.owner_keys.contains_key(&letter.content.to) || state.owner_key.is_none() {
        return Err(Fail::refused(Refusal::UNPINNED.why));
    }
    let fields = saved_approval_fields(home, state, letter)?;
    if !state.thread_matches(
        &fields.id,
        &fields.thread,
        fields.reply.as_deref(),
        &fields.receiver_line,
    ) {
        return Err(Fail::refused(
            "the thread does not match the letter it answers",
        ));
    }
    Ok(fields)
}

fn saved_approval_fields(home: &Home, state: &State, letter: &Letter) -> Result<Fields> {
    let receiver_line = letter
        .line
        .as_deref()
        .ok_or_else(|| Fail::refused("the letter has no saved receiver line"))?;
    let thread = letter
        .thread
        .as_deref()
        .ok_or_else(|| Fail::missing("the draft has no saved thread"))?;
    let Content {
        about,
        reply_to,
        text,
        ..
    } = &letter.content;
    if !approval::visible(about, reply_to.as_deref(), text) {
        return Err(Fail::input("hidden or control characters in letter fields"));
    }
    if !valid_id(&letter.id) || !approval::valid(thread, about, reply_to.as_deref(), text) {
        return Err(Fail::input("the draft has invalid fields"));
    }
    Ok(Fields {
        purpose: approval::PURPOSE.into(),
        version: approval::VERSION,
        sender_line: home.full_line(state)?,
        receiver_line: receiver_line.into(),
        id: letter.id.clone(),
        thread: thread.into(),
        subject: about.clone(),
        reply: reply_to.clone(),
        body: text.clone(),
    })
}

pub fn approval(id: &str, json: bool) -> Result<()> {
    if !json {
        return Err(Fail::new(64, "use approval ID --json"));
    }
    let home = Home::lock()?;
    let state = home.state()?;
    let letter = &state.letters[draft_at(&state, id)?];
    if !matches!(letter.state, Shown::Draft | Shown::Held | Shown::Sent) {
        return Err(Fail::missing("that draft was discarded"));
    }
    let fields = approval_fields(&home, &state, letter)?;
    out_json(serde_json::to_value(fields).expect("approval fields serialize to JSON"))
}

pub fn release(id: &str, json: bool) -> Result<()> {
    Home::running()?;
    let signed = Signed::from_stdin()?;
    let home = Home::active()?;
    let mut state = home.state()?;
    let at = draft_at(&state, id)?;
    let letter = state.letters[at].clone();
    let expired = signed.expires_at <= state.now;
    let receipt_only = letter.state == Shown::Sent
        || letter.state == Shown::Discarded && letter.receipt_pending
        || letter.state == Shown::Held && expired;
    let fields = if receipt_only {
        saved_approval_fields(&home, &state, &letter)?
    } else {
        approval_fields(&home, &state, &letter)?
    };
    if signed.letter != fields {
        return Err(Fail::new(
            68,
            "the approval fields do not match the stored draft",
        ));
    }
    let proof = signed.into_proof();
    if (matches!(letter.state, Shown::Held | Shown::Sent) || letter.receipt_pending)
        && letter.sealed_approval.as_deref() != Some(&proof.fingerprint())
    {
        return Err(Fail::refused(
            "a different or unrecorded approval was supplied; the original approval remains sealed",
        ));
    }
    if letter.state == Shown::Discarded && letter.receipt_pending {
        recover_receipt(&home, &mut state, at)?;
        if let Some(time) = state.letters[at].accepted_at {
            return sent_receipt(id, Some(time), json);
        }
        return Err(Fail::missing("that draft was discarded"));
    }
    if letter.state == Shown::Sent {
        if letter.accepted_at.is_none() {
            recover_receipt(&home, &mut state, at)?;
        }
        return state.letters[at].accepted_at.map_or_else(
            || Err(Fail::new(76, "the mailbox did not give a timed receipt")),
            |time| sent_receipt(id, Some(time), json),
        );
    }
    if letter.state == Shown::Held && expired {
        // Expiry is independent of permission to seal. Retire the existing
        // ciphertext even if the post command came from an expired owner tap.
        expire_envelope(&home, &mut state, at)?;
        return state.letters[at].accepted_at.map_or_else(
            || Err(expired_approval()),
            |time| sent_receipt(id, Some(time), json),
        );
    }
    let owner = state
        .owner_key
        .as_deref()
        .ok_or_else(|| Fail::refused(Refusal::UNPINNED.why))?;
    proof
        .verify(&fields, owner, state.now, 0)
        .map_err(|why| Fail::refused(why.why))?;
    state.joined()?;
    match letter.state {
        Shown::Draft => prepare(&home, &mut state, at, letter, proof)?,
        Shown::Held => {
            if letter.approval_expires_at.is_none() {
                state.letters[at].approval_expires_at = Some(proof.expires_at);
                home.save(&state)?;
            }
        }
        _ => return Err(Fail::missing("that draft was discarded")),
    }
    sent(&home, &mut state, id, json)
}

pub fn delivery_receipt(id: &str, json: bool) -> Result<()> {
    let home = Home::active()?;
    let mut state = home.state()?;
    let at = draft_at(&state, id)?;
    if state.letters[at].accepted_at.is_none()
        && (state.letters[at].receipt_pending || state.letters[at].state == Shown::Sent)
    {
        recover_receipt(&home, &mut state, at)?;
    }
    let time = state.letters[at]
        .accepted_at
        .ok_or_else(|| Fail::missing("no timed mailbox receipt"))?;
    sent_receipt(id, Some(time), json)
}

pub fn discard(id: &str) -> Result<()> {
    let home = Home::lock()?;
    let mut state = home.state()?;
    let at = draft_at(&state, id)?;
    match state.letters[at].state {
        Shown::Held => {
            state
                .outbox
                .retain(|envelope| envelope.id != id || envelope.from != state.name);
            state.letters[at].state = Shown::Discarded;
        }
        Shown::Draft | Shown::Discarded => state.letters[at].state = Shown::Discarded,
        _ => return Err(Fail::refused("that draft has already been released")),
    }
    home.save(&state)
}

fn open_envelope(home: &Home, state: &mut State, envelope: &Envelope) -> Result<Outcome> {
    let no = |code, why| Ok(Outcome::Refused(Refusal::new(code, why)));
    if !valid_id(&envelope.id) || envelope.to != state.name {
        return no("envelope_invalid", "it has an invalid envelope");
    }
    let Some(line) = state.line(&envelope.from) else {
        return no("sender_unknown", "the sender's line was not added");
    };
    if let Some(peer) = state.peers.get(&envelope.from) {
        return seal::take_in(home, state, peer.clone(), envelope, line);
    }
    let Some(peer) = verified_peer(state, &envelope.from, &line)? else {
        return no("sender_key", "the sender's key differs from the added line");
    };
    let outcome = seal::take_in(home, state, peer.clone(), envelope, line)?;
    if matches!(outcome, Outcome::Taken(_)) {
        // A staged receipt must still open even if the lookup stops working.
        state.peers.insert(envelope.from.clone(), peer);
    }
    Ok(outcome)
}

fn fetch_page(url: &str, ask: Fetch) -> Result<Fetched> {
    Home::running()?;
    let url = url.to_owned();
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let _ = send.send(net::call(&url, "/fetch", &ask));
    });
    loop {
        Home::running()?;
        match receive.recv_timeout(STORE_CHECK) {
            Ok(reply) => return reply,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(Fail::new(76, "the mailbox reply ended early"));
            }
        }
    }
}

fn acknowledge(state: &State, ns: Vec<u64>) -> Result<()> {
    let ack = Ack {
        name: state.name.clone(),
        token: state.token.clone(),
        ns,
    };
    call::<Value>(&state.url, "/ack", &ack)?;
    Ok(())
}

fn refused_note(state: &mut State, from: &str, why: &str, notes: &mut usize) -> bool {
    if *notes >= NOTICES_PER_PASS {
        return false;
    }
    *notes += 1;
    state.note(from, format!("REFUSED a letter: {why}"))
}

/// Keep the oldest envelope durable before advancing the cursor or acknowledging it.
fn take_envelope(
    home: &Home,
    state: &mut State,
    envelope: &Envelope,
    notes: &mut usize,
) -> Result<()> {
    Home::running()?;
    let before_check = state.now;
    state.now = crate::clock::now().max(state.now).max(envelope.time);
    let held_full = state
        .rates
        .get(&envelope.from)
        .and_then(crate::clock::retry_at)
        .is_some()
        && state
            .letters
            .iter()
            .filter(|l| {
                l.direction == Direction::Incoming
                    && l.owner_approved
                    && l.from == envelope.from
                    && l.state == Shown::Held
            })
            .count()
            >= HELD_PER_SENDER;
    let had_peer = state.peers.contains_key(&envelope.from);
    let outcome = if envelope.body.len() > MAX_SEALED {
        Ok(Outcome::Refused(Refusal::new(
            "envelope_size",
            "the sealed envelope is too large",
        )))
    } else if held_full {
        Ok(Outcome::Refused(Refusal::new(
            "held_quota",
            "the held quota is full",
        )))
    } else {
        open_envelope(home, state, envelope)
    };
    let recovering = state.pending.contains_key(&envelope.from);
    if !recovering {
        let mut saved = envelope.clone();
        if !saved.shape_ok() {
            // Keep a bounded record even when a malformed envelope needs a receipt.
            saved.id.clear();
            saved.to.clear();
            saved.body.clear();
        }
        state.pending.insert(envelope.from.clone(), saved);
    }

    let mut first_verified = false;
    if let Ok(Outcome::Taken(incoming)) = &outcome
        && let std::collections::btree_map::Entry::Vacant(slot) =
            state.pending_verified.entry(envelope.from.clone())
    {
        slot.insert(incoming.verified_at);
        first_verified = true;
    }
    if !recovering
        || first_verified
        || state.now != before_check
        || (!had_peer && state.peers.contains_key(&envelope.from))
    {
        home.save(state)?;
    }
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(e) => return deferred(e),
    };

    crash_point("saved");
    if let Err(e) = acknowledge(state, vec![envelope.n]) {
        return deferred(e);
    }
    crash_point("acknowledged");
    match outcome {
        Outcome::Taken(letter) => letter.apply(state),
        Outcome::Refused(reason) => {
            let count = state.refused.entry(reason.code.into()).or_default();
            *count = count.saturating_add(1);
            refused_note(state, &envelope.from, reason.why, notes);
        }
    }
    state.pending.remove(&envelope.from);
    state.pending_verified.remove(&envelope.from);
    if recovering {
        // Pages may have passed over this sender's letters while the receipt waited.
        state.fetch_after = state.fetch_after.min(envelope.n);
    }
    home.save(state)?;
    crash_point("acked");
    Ok(())
}

fn receive(home: &Home, state: &mut State, retry_outbox: bool) -> Result<bool> {
    state.joined()?;
    if state.promote() {
        home.save(state)?;
    }
    let mut notes = 0;
    let mut left = ONE_TIME_KEYS;
    let mut more = false;
    let mut rejected_waiting = false;
    let mut pending: Vec<_> = state
        .pending
        .values()
        .take(MAX_ADDRESSES)
        .cloned()
        .collect();
    pending.sort_by_key(|e| e.n);
    for envelope in pending {
        take_envelope(home, state, &envelope, &mut notes)?;
    }

    for _ in 0..PAGES_PER_PASS {
        let fetched = fetch_page(&state.url, ask(state, 0))?;
        Home::running()?;
        let mut after = state.fetch_after;
        let mut changed = false;
        let mut rejected = Vec::new();
        left = fetched.left;
        if !fetched.messages.is_empty() {
            crash_point("fetched");
        }
        for mut envelope in fetched.messages.into_iter().take(PAGE_ROWS) {
            after = after.max(envelope.n);
            if state.pending.contains_key(&envelope.from) {
                continue;
            }
            if !state.allowed.contains_key(&envelope.from) {
                changed |= refused_note(
                    state,
                    &envelope.from,
                    "the sender's line was not added",
                    &mut notes,
                );
                rejected.push(envelope.n);
                continue;
            }
            envelope.time = crate::clock::now().max(state.now);
            take_envelope(home, state, &envelope, &mut notes)?;
        }
        if !rejected.is_empty() {
            let count = rejected.len() as u64;
            match acknowledge(state, rejected) {
                Ok(()) => {
                    let refused = state.refused.entry("sender_unknown".into()).or_default();
                    *refused = refused.saturating_add(count);
                    changed = true;
                }
                Err(e) if e.code == 70 => return Err(e),
                Err(_) => rejected_waiting = true,
            }
        }
        more = fetched.more && after > state.fetch_after;
        let next = if more { after } else { 0 };
        if changed || next != state.fetch_after {
            state.fetch_after = next;
            home.save(state)?;
        }
        if !more {
            break;
        }
    }
    if let Err(e) = top_up(home, state, left) {
        if matches!(e.code, 70 | 74) {
            return Err(e);
        }
        eprintln!("note: one-time key replenishment is waiting: {e}");
    }
    if retry_outbox {
        for error in flush(home, state)?.values() {
            eprintln!("note: a sealed letter is still waiting: {error}");
        }
    }
    Home::running()?;
    Ok(state.pending.is_empty() && !rejected_waiting && !more)
}

fn deferred(error: Fail) -> Result<()> {
    if error.code == 70 {
        return Err(error);
    }
    eprintln!("note: a letter is still waiting: {error}");
    Ok(())
}

/// Mark keys published only once the mailbox has received them.
fn top_up(home: &Home, state: &mut State, left: usize) -> Result<()> {
    if left >= ONE_TIME_KEYS / 2 {
        return Ok(());
    }
    let mut account = home.account(&state.account)?;
    let waiting = account.one_time_keys().len();
    let wanted = ONE_TIME_KEYS.saturating_sub(left + waiting);
    if wanted > 0 {
        account.generate_one_time_keys(wanted);
        state.account = home.keep_account(&account);
        home.save(state)?;
    }
    let publish = Publish {
        name: state.name.clone(),
        token: state.token.clone(),
        keys: seal::unpublished(&account),
    };
    call::<Value>(&state.url, "/keys", &publish)?;
    account.mark_keys_as_published();
    state.account = home.keep_account(&account);
    home.save(state)
}

fn notices(home: &Home, state: &mut State, json: bool) -> Result<Vec<String>> {
    let mut messages = Vec::new();
    if !json {
        print_pin_notices(state);
    }
    for notice in state
        .notices
        .iter_mut()
        .filter(|n| !n.reported)
        .take(NOTICES_PER_PASS)
    {
        if !json {
            eprintln!("note: {}", notice.message);
        }
        messages.push(notice.message.clone());
        notice.reported = true;
    }
    if !messages.is_empty() {
        home.save(state)?;
    }
    Ok(messages)
}

fn waiting(l: &Letter) -> bool {
    l.direction == Direction::Incoming
        && l.owner_approved
        && matches!(l.state, Shown::New | Shown::Opening)
}

fn waiting_output(state: &State, messages: Vec<String>, json: bool) -> Result<()> {
    if json {
        let letters: Vec<_> = state.letters.iter().filter(|l| waiting(l)).map(|l| json!({
            "id": l.id, "from": l.from, "about": l.content.about, "bytes": l.content.text.len(),
            "time": l.time, "interrupted": l.interrupted || l.state == Shown::Opening,
        })).collect();
        return out_json(
            json!({ "letters": letters, "notices": messages, "pin_changes": state.unseen_pins().collect::<Vec<_>>() }),
        );
    }
    for l in state.letters.iter().filter(|l| waiting(l)) {
        let note = if l.state == Shown::Opening || l.interrupted {
            "\tmay have been shown already"
        } else {
            ""
        };
        let about = if l.content.about.is_empty() {
            "-".into()
        } else {
            clean(&l.content.about, false)
        };
        out(&format!(
            "{}\t{}\t> {about}\t{}B{note}",
            l.id,
            l.from,
            l.content.text.len()
        ))?;
    }
    Ok(())
}

pub fn list(json: bool, no_retry: bool) -> Result<()> {
    let home = Home::active()?;
    let mut state = home.state()?;
    receive(&home, &mut state, !no_retry).inspect_err(|_| print_pin_notices(&state))?;
    let messages = notices(&home, &mut state, json)?;
    Home::running()?;
    waiting_output(&state, messages, json)
}

fn unopened(l: &Letter) -> bool {
    l.direction == Direction::Incoming && l.owner_approved && l.state != Shown::Read
}

const LEGACY_VERIFICATION: &str = "from before signatures, not verified";

fn show_letter(l: &Letter) -> Value {
    let mut value = serde_json::to_value(l).expect("a letter serializes to JSON");
    let fields = value.as_object_mut().expect("letter object");
    for internal in [
        "owner_approved",
        "sender_owner",
        "sealed_approval",
        "approval_expires_at",
    ] {
        fields.remove(internal);
    }
    value["bytes"] = json!(l.content.text.len());
    if unopened(l) {
        value["about"] = Value::Null;
        value["text"] = Value::Null;
    }
    if l.legacy_incoming() {
        value["state"] = json!("legacy");
        value["verification"] = json!(LEGACY_VERIFICATION);
    } else if l.state == Shown::Opening {
        value["state"] = json!("new");
        value["interrupted"] = json!(true);
    }
    value
}

pub fn read(id: Option<&str>, json: bool, no_retry: bool) -> Result<()> {
    let home = Home::active()?;
    let mut state = home.state()?;
    receive(&home, &mut state, !no_retry).inspect_err(|_| print_pin_notices(&state))?;
    let messages = notices(&home, &mut state, json)?;
    let found = match id {
        Some(id) => {
            let at = state.find_letter(id, |l| {
                l.direction == Direction::Incoming && l.owner_approved
            })?;
            if !matches!(
                state.letters[at].state,
                Shown::New | Shown::Opening | Shown::Read
            ) {
                return Err(Fail::missing("no readable letter with that id"));
            }
            Some(at)
        }
        None => state
            .letters
            .iter()
            .position(|l| waiting(l) && l.state == Shown::New),
    };
    let Some(at) = found else {
        return if json {
            out_json(
                json!({ "letter": null, "notices": messages, "pin_changes": state.unseen_pins().collect::<Vec<_>>() }),
            )
        } else {
            Ok(())
        };
    };
    let mut letter = state.letters[at].clone();
    letter.interrupted |= letter.state == Shown::Opening;
    letter.state = Shown::Read;
    if state.letters[at].state != Shown::Read {
        state.letters[at].state = Shown::Opening;
        state.letters[at].interrupted = letter.interrupted;
        home.save(&state)?;
    }
    crash_point("opening");
    Home::running()?;
    if json {
        out_json(
            json!({ "letter": show_letter(&letter), "notices": messages, "pin_changes": state.unseen_pins().collect::<Vec<_>>() }),
        )?;
    } else {
        print_letter(&letter)?;
    }
    std::io::stdout()
        .flush()
        .map_err(|_| Fail::disk("cannot print the letter"))?;
    crash_point("shown");
    state.letters[at] = letter;
    home.save(&state)
}

fn print_letter(letter: &Letter) -> Result<()> {
    out(&format!("id: {}\nfrom: {}\nabout:", letter.id, letter.from))?;
    print_words(&letter.content.about)?;
    if let Some(reply) = &letter.content.reply_to {
        out(&format!("reply-to: {reply}"))?;
    }
    if letter.interrupted {
        out("note: may have been shown already")?;
    }
    out("")?;
    print_words(&letter.content.text)
}

fn print_words(words: &str) -> Result<()> {
    for line in clean(words, true).split('\n') {
        out(&format!("> {line}"))?;
    }
    Ok(())
}

pub fn wait(seconds: Option<u64>, json: bool) -> Result<()> {
    let deadline = seconds.map(|s| Instant::now() + Duration::from_secs(s.min(31_536_000)));
    loop {
        let (url, ask, all) = {
            let home = Home::active()?;
            let mut state = home.state()?;
            let all =
                receive(&home, &mut state, true).inspect_err(|_| print_pin_notices(&state))?;
            if state
                .letters
                .iter()
                .any(|l| waiting(l) && l.state == Shown::New)
            {
                let messages = notices(&home, &mut state, json)?;
                Home::running()?;
                return waiting_output(&state, messages, json);
            }
            if !json {
                notices(&home, &mut state, false)?;
            }
            (state.url.clone(), ask(&state, HOME_POLL_MS), all)
        };
        let left = deadline.map_or(HOME_POLL_MS, |d| {
            d.saturating_duration_since(Instant::now()).as_millis() as u64
        });
        if left == 0 {
            return Err(Fail::new(78, "no mail yet"));
        }
        let delay = left.min(HOME_POLL_MS);
        if all {
            let request = Fetch {
                wait_ms: delay,
                ..ask
            };
            let result = fetch_page(&url, request);
            Home::running()?;
            result?;
        } else {
            std::thread::sleep(Duration::from_millis(delay));
        }
    }
}

const HISTORY_PAGE_MAX: usize = 128;

fn history_key(l: &Letter) -> (Reverse<u64>, &str, &str) {
    (Reverse(l.time), &l.from, &l.id)
}

fn history_cursor(cursor: &str) -> Option<(Reverse<u64>, &str, &str)> {
    let (time, rest) = cursor.split_once('/')?;
    let (sender, id) = rest.split_once('/')?;
    // A previous page can contain a retained address from before the name rules changed.
    if sender.is_empty() || sender.len() > MAX_ADDRESS || !valid_id(id) {
        return None;
    }
    Some((Reverse(time.parse().ok()?), sender, id))
}

fn history_notices(state: &State) -> Vec<Value> {
    let mut occurrences = BTreeMap::new();
    state
        .notices
        .iter()
        .map(|n| {
            let identity = (n.time, n.sender.as_str(), n.message.as_str());
            let occurrence = occurrences.entry(identity).or_insert(0_u32);
            // Equal notices expire together. Their relative order within this group stays stable.
            let encoded = serde_json::to_vec(&(identity, *occurrence)).expect("notice identity");
            *occurrence += 1;
            json!({ "id": seal::hex(&Sha256::digest(encoded)), "time": n.time, "message": n.message })
        })
        .collect()
}

pub fn history(
    json: bool,
    limit: Option<usize>,
    after: Option<&str>,
    verified_only: bool,
) -> Result<()> {
    let cursor = after
        .map(|value| history_cursor(value).ok_or_else(|| Fail::input("invalid history cursor")))
        .transpose()?;
    if limit.is_some_and(|n| !(1..=HISTORY_PAGE_MAX).contains(&n)) {
        return Err(Fail::input("history limit must be from 1 to 128"));
    }
    let home = Home::lock()?;
    let state = home.state()?;
    let letters = state
        .letters
        .iter()
        .filter(|letter| !verified_only || !letter.legacy_incoming());
    if json {
        let options = if let Some(limit) = limit {
            let mut rows: Vec<_> = letters
                .filter(|l| cursor.is_none_or(|after| history_key(l) > after))
                .collect();
            rows.sort_unstable_by(|a, b| history_key(a).cmp(&history_key(b)));
            let next = if rows.len() > limit {
                let last = rows[limit - 1];
                rows.truncate(limit);
                Some(format!("{}/{}/{}", last.time, last.from, last.id))
            } else {
                None
            };
            (rows.into_iter().map(show_letter).collect::<Vec<_>>(), next)
        } else {
            (letters.map(show_letter).collect::<Vec<_>>(), None)
        };
        return out_json(json!({
            "letters": options.0,
            "notices": if after.is_none() { history_notices(&state) } else { Vec::new() },
            "next": options.1,
        }));
    }
    for note in &state.notices {
        out(&format!("{}\t{}", note.time, note.message))?;
    }
    for l in letters {
        let value = show_letter(l);
        out(&format!(
            "{}\t{}\t{}\t{}\t{}",
            l.time,
            value["state"].as_str().unwrap_or_default(),
            l.id,
            l.from,
            l.content.to
        ))?;
        if l.legacy_incoming() {
            out(LEGACY_VERIFICATION)?;
        }
        if unopened(l) {
            out(&format!("not opened yet ({}B)", l.content.text.len()))?;
        } else {
            print_letter(l)?;
        }
        out("")?;
    }
    Ok(())
}

pub fn drafts(json: bool) -> Result<()> {
    let home = Home::lock()?;
    let state = home.state()?;
    let letters = state.letters.iter().filter(|l| l.state == Shown::Draft);
    if json {
        return out_json(json!({ "letters": letters.map(show_letter).collect::<Vec<_>>() }));
    }
    for l in letters {
        out(&format!(
            "{}\t{}\t{}",
            l.id,
            l.content.to,
            l.digest.as_deref().unwrap_or_default()
        ))?;
    }
    Ok(())
}

pub fn stop(stopped: bool) -> Result<()> {
    Home::set_stop(stopped)?;
    Home::lock()?.state()?;
    Ok(())
}

#[derive(Serialize)]
struct CorrespondentStatus<'a> {
    line: String,
    owner_key: Option<&'a str>,
    compare_code: Option<String>,
    unanswered_since: Option<u64>,
    pinned_at: Option<u64>,
}

pub fn status(json: bool) -> Result<()> {
    let home = Home::lock()?;
    let state = home.state()?;
    let stopped = Home::stopped()?;
    let line = home.full_line(&state)?;
    let correspondents: BTreeMap<_, _> = state
        .allowed
        .iter()
        .map(|(name, code)| {
            let peer_line = format!("{name}#{code}");
            let owner_key = state.owner_keys.get(name).map(String::as_str);
            let compare_code = state.pair_code(&line, name);
            (
                name,
                CorrespondentStatus {
                    line: peer_line,
                    owner_key,
                    compare_code,
                    pinned_at: state.pinned_at.get(name).copied(),
                    unanswered_since: state.peers.get(name).and_then(|peer| peer.unanswered),
                },
            )
        })
        .collect();
    if json {
        out_json(json!({
            "name": state.name, "line": line, "owner_key": state.owner_key,
            "joined": state.registered, "drafts": true, "stopped": stopped,
            "correspondents": correspondents, "refused": state.refused,
            "pin_changes": state.unseen_pins().collect::<Vec<_>>(),
        }))
    } else {
        out(&format!(
            "{}\t{}\tdrafts\t{}",
            state.name,
            if state.registered {
                "joined"
            } else {
                "offline"
            },
            if stopped { "stopped" } else { "running" }
        ))?;
        out(&format!(
            "{line}\t{}",
            state.owner_key.as_deref().unwrap_or("unpinned")
        ))?;
        for peer in correspondents.values() {
            out(&format!(
                "{}\t{}\t{}\t{}",
                peer.line,
                peer.owner_key.unwrap_or("unpinned"),
                peer.compare_code.as_deref().unwrap_or("unavailable"),
                peer.pinned_at
                    .map(|time| time.to_string())
                    .as_deref()
                    .unwrap_or("unknown pin time")
            ))?;
        }
        print_pin_notices(&state);
        for (reason, count) in state.refused {
            out(&format!("refused\t{reason}\t{count}"))?;
        }
        Ok(())
    }
}

fn print_pin_notices(state: &State) {
    for entry in state.unseen_pins() {
        eprintln!(
            "note: pin change {} at {} for {}: {} → {}. Acknowledge with pins-seen {}.",
            entry.id,
            entry.time,
            entry.name,
            entry.old_code.as_deref().unwrap_or("none"),
            entry.new_code.as_deref().unwrap_or("none"),
            entry.id
        );
    }
}

pub fn pins_seen(id: u64) -> Result<()> {
    let home = Home::lock()?;
    let mut state = home.state()?;
    if !state.pin_log.iter().any(|entry| entry.id == id) {
        return Err(Fail::missing("no pin notice with that id"));
    }
    state.pins_seen = state.pins_seen.max(id);
    home.save(&state)
}
