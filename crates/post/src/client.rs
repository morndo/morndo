//! Commands a home runs. The lock is held for state changes, never for a long poll.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use vodozemac::olm::Account;

use crate::fail::{Fail, Result};
use crate::home::{Content, Direction, Home, Letter, Peer, Shown, State};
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
    let a = home.account(&state.account)?;
    let code = seal::line_code(
        &a.curve25519_key().to_base64(),
        &a.ed25519_key().to_base64(),
    )?;
    let line = format!("{}#{code}", state.name);
    if json {
        out_json(json!({ "line": line }))
    } else {
        out(&line)
    }
}

pub fn key(name: &str, drafts: bool, json: bool) -> Result<()> {
    Home::running()?;
    if !valid_address(name) {
        return Err(Fail::input("an address looks like name@house"));
    }
    let home = Home::active()?;
    let state = match home.load()? {
        Some(s) if s.name == name && s.drafts == drafts => s,
        Some(_) => {
            return Err(Fail::new(
                69,
                "this home already has an address and draft setting",
            ));
        }
        None => {
            let mut account = Account::new();
            account.generate_one_time_keys(ONE_TIME_KEYS);
            let state = State::new(name, drafts, home.keep_account(&account));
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

pub fn add(line: &str) -> Result<()> {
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
    state.allowed.insert(name.into(), code.into());
    home.save(&state)
}

pub fn remove(name: &str) -> Result<()> {
    if !valid_address(name) {
        return Err(Fail::input("an address looks like name@house"));
    }
    let home = Home::lock()?;
    let mut state = home.state()?;
    state.allowed.remove(name);
    state.pending.remove(name);
    if let Some(peer) = state.peers.get_mut(name) {
        peer.sessions
            .retain(|pickle| home.session(pickle).is_ok_and(|s| s.has_received_message()));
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
            if !state.registered && matches!(e.code, 67 | 70) {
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

/// Hand saved envelopes to the mailbox in order, independently for each receiver.
fn flush(home: &Home, state: &mut State) -> Result<BTreeMap<String, Fail>> {
    let mut kept = BTreeMap::new();
    let mut blocked: BTreeMap<String, u8> = BTreeMap::new();
    for envelope in state.outbox.clone() {
        if let Some(code) = blocked.get(&envelope.to) {
            kept.insert(
                envelope.id,
                Fail::new(*code, "an earlier letter to this receiver is still waiting"),
            );
            continue;
        }
        let request = Send {
            token: state.token.clone(),
            envelope: envelope.clone(),
        };
        match call::<Value>(&state.url, "/send", &request) {
            Ok(_) => {
                crash_point("sent");
                state
                    .outbox
                    .retain(|e| e.from != envelope.from || e.id != envelope.id);
                if let Some(letter) = state.letters.iter_mut().find(|l| {
                    l.direction == Direction::Outgoing
                        && l.from == envelope.from
                        && l.id == envelope.id
                }) {
                    letter.state = Shown::Sent;
                }
                home.save(state)?;
            }
            Err(e) if e.code == 70 => return Err(e),
            Err(e) => {
                blocked.insert(envelope.to, e.code);
                kept.insert(envelope.id, e);
            }
        }
    }
    Ok(kept)
}

fn prepare(home: &Home, state: &mut State, mut letter: Letter, at: Option<usize>) -> Result<()> {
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
    if peer
        .unanswered
        .is_some_and(|since| since.saturating_add(UNANSWERED) <= state.now)
    {
        peer.sessions
            .retain(|pickle| home.session(pickle).is_ok_and(|s| s.has_received_message()));
        peer.unanswered = None;
    }
    if peer.sessions.is_empty() {
        let claim = Claim {
            from: state.name.clone(),
            token: state.token.clone(),
            name: to.clone(),
        };
        let key: SignedKey = call(&state.url, "/claim", &claim)?;
        let session = seal::open_to(&home.account(&state.account)?, &peer, &key)?;
        peer.sessions.push(home.keep_session(&session));
        peer.unanswered = Some(state.now);
    }
    peer.sent += 1;
    let inner = Inner {
        from: state.name.clone(),
        to: to.clone(),
        id: letter.id.clone(),
        seq: peer.sent,
        thread: thread.clone(),
        reply_to: letter.content.reply_to.clone(),
        about: letter.content.about.clone(),
        text: letter.content.text.clone(),
    };
    let (kind, body) = seal::seal(home, &mut peer, &inner)?;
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
    if let Some(at) = at {
        state.letters[at] = letter;
    } else {
        state.letters.push(letter);
    }
    // The queued envelope, approved letter and ratchet advance survive as one update.
    home.save(state)?;
    if at.is_some() {
        crash_point("released");
    }
    crash_point("sealed");
    Ok(())
}

fn text_input(text: Option<String>) -> Result<String> {
    let text = match text {
        Some(t) => t,
        None => {
            let mut t = String::new();
            std::io::stdin()
                .take(MAX_TEXT as u64 + 2)
                .read_to_string(&mut t)
                .map_err(|_| Fail::input("cannot read the text as UTF-8"))?;
            t.strip_suffix('\n').unwrap_or(&t).to_owned()
        }
    };
    if text.is_empty() || text.len() > MAX_TEXT {
        return Err(Fail::input("text must have 1 to 8192 bytes"));
    }
    Ok(text)
}

fn sent(home: &Home, state: &mut State, id: &str, json: bool) -> Result<()> {
    let result = flush(home, state);
    if state
        .letters
        .iter()
        .any(|l| l.from == state.name && l.id == id && l.state == Shown::Sent)
    {
        return receipt(id, None, json);
    }
    if let Some(error) = result?.remove(id) {
        return Err(Fail::new(
            error.code,
            format!("{}. The sealed letter is kept for retry", error.why),
        ));
    }
    receipt(id, None, json)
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
    text: Option<String>,
    about: &str,
    reply: Option<String>,
    json: bool,
) -> Result<()> {
    Home::running()?;
    if !valid_address(to) || about.len() > MAX_ABOUT {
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
    let text = text_input(text)?;
    let home = Home::active()?;
    let mut state = home.state()?;
    if state.line(to).as_deref() != Some(&line) {
        return Err(Fail::refused(
            "the receiver's line changed while preparing the letter",
        ));
    }

    let content = Content {
        to: to.into(),
        about: about.into(),
        reply_to: reply,
        text,
    };
    let id = seal::random_hex(HEX_ID / 2)?;
    let thread = match content.reply_to.as_ref() {
        Some(reference) => state.reply_thread(reference, &line)?,
        None => format!("{}/{id}", state.name),
    };
    let digest = state.drafts.then(|| content.digest(&line));
    let letter = Letter {
        id: id.clone(),
        from: state.name.clone(),
        time: state.now,
        direction: Direction::Outgoing,
        content,
        state: Shown::Draft,
        interrupted: false,
        digest: digest.clone(),
        line: Some(line),
        thread: Some(thread),
    };
    if state.drafts {
        state.letters.push(letter);
        home.save(&state)?;
        return receipt(&id, digest.as_deref(), json);
    }
    state.joined()?;
    prepare(&home, &mut state, letter, None)?;
    sent(&home, &mut state, &id, json)
}

fn draft_at(state: &State, id: &str) -> Result<usize> {
    state
        .letters
        .iter()
        .position(|l| {
            l.id == id
                && l.from == state.name
                && l.direction == Direction::Outgoing
                && l.digest.is_some()
        })
        .ok_or_else(|| Fail::missing("no draft with that id"))
}

pub fn release(id: &str, digest: &str, json: bool) -> Result<()> {
    let home = Home::active()?;
    let mut state = home.state()?;
    Home::running()?;
    let at = draft_at(&state, id)?;
    let letter = state.letters[at].clone();
    let line = letter
        .line
        .as_deref()
        .ok_or_else(|| Fail::new(68, "the draft has no saved receiver line"))?;
    if letter.digest.as_deref() != Some(digest) || letter.content.digest(line) != digest {
        return Err(Fail::new(68, "the digest does not match the stored draft"));
    }
    let to = letter.content.to.clone();
    if state.line(&to).as_deref() != Some(line) {
        return Err(Fail::refused(
            "the receiver's current line differs from the draft",
        ));
    }
    state.joined()?;
    match letter.state {
        Shown::Draft => prepare(&home, &mut state, letter, Some(at))?,
        Shown::Held => {}
        Shown::Sent => return receipt(id, None, json),
        _ => return Err(Fail::missing("that draft was discarded")),
    }
    sent(&home, &mut state, id, json)
}

pub fn discard(id: &str) -> Result<()> {
    let home = Home::lock()?;
    let mut state = home.state()?;
    let at = draft_at(&state, id)?;
    match state.letters[at].state {
        Shown::Draft | Shown::Discarded => state.letters[at].state = Shown::Discarded,
        _ => return Err(Fail::refused("that draft has already been released")),
    }
    home.save(&state)
}

fn open_envelope(
    home: &Home,
    state: &State,
    envelope: &Envelope,
    id: &str,
) -> Result<(Outcome, Option<Peer>)> {
    let no = |why: &str| Ok((Outcome::Refused(why.into()), None));
    if id.is_empty() || envelope.to != state.name {
        return no("it has an invalid envelope");
    }
    let Some(line) = state.line(&envelope.from) else {
        return no("the sender's line was not added");
    };
    if let Some(peer) = state.peers.get(&envelope.from) {
        return Ok((
            seal::take_in(home, state, peer.clone(), envelope, line)?,
            None,
        ));
    }
    let Some(peer) = verified_peer(state, &envelope.from, &line)? else {
        return no("the sender's key differs from the added line");
    };
    let outcome = seal::take_in(home, state, peer.clone(), envelope, line)?;
    Ok((outcome, Some(peer)))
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

fn refused_note(state: &mut State, from: &str, why: &str, notes: &mut usize) {
    if *notes < NOTICES_PER_PASS {
        state.note(from, format!("REFUSED a letter: {why}"));
        *notes += 1;
    }
}

/// Stage sealed mail before acknowledgment, with bounded work per inbox check.
fn receive(home: &Home, state: &mut State) -> Result<bool> {
    state.joined()?;
    let mut blocked = BTreeSet::new();
    let mut notes = 0;
    let mut left = ONE_TIME_KEYS;
    let mut more = false;
    let mut processed = 0;
    for page_index in 0..PAGES_PER_PASS {
        let fetched = fetch_page(&state.url, ask(state, 0))?;
        Home::running()?;
        if page_index == 0 {
            state.promote();
        }
        let mut envelopes = Vec::new();
        if page_index == 0 {
            envelopes.extend(state.pending.values().take(MAX_ADDRESSES).cloned());
            envelopes.sort_by_key(|e| e.n);
        }
        let mut after = state.fetch_after;
        for mut envelope in fetched.messages.into_iter().take(PAGE_ROWS) {
            after = after.max(envelope.n);
            if !state
                .pending
                .get(&envelope.from)
                .is_some_and(|p| p.n == envelope.n && p.id == envelope.id)
            {
                envelope.time = state.now;
                envelopes.push(envelope);
            }
        }
        left = fetched.left;
        more = fetched.more && after > state.fetch_after;
        if !envelopes.is_empty() {
            crash_point("fetched");
        }
        let mut rejected = Vec::new();
        for envelope in envelopes {
            Home::running()?;
            if processed >= ENVELOPES_PER_PASS {
                more = true;
                break;
            }
            processed += 1;
            if blocked.contains(&envelope.from) {
                continue;
            }
            let receipt = format!("{}/{}", envelope.from, envelope.id);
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
                            && l.from == envelope.from
                            && l.state == Shown::Held
                    })
                    .count()
                    >= HELD_PER_SENDER;
            let mut incoming = None;
            if state.unacked.get(&envelope.n) != Some(&receipt) {
                if envelope.body.len() > MAX_SEALED {
                    refused_note(
                        state,
                        &envelope.from,
                        "the sealed envelope is too large",
                        &mut notes,
                    );
                    rejected.push((envelope.n, envelope.from));
                    continue;
                }
                if held_full {
                    refused_note(state, &envelope.from, "the held quota is full", &mut notes);
                    rejected.push((envelope.n, envelope.from));
                    continue;
                }
                let id = if valid_id(&envelope.id) {
                    envelope.id.as_str()
                } else {
                    ""
                };
                match open_envelope(home, state, &envelope, id) {
                    Ok((Outcome::Taken(letter), verified)) => {
                        if let Some(peer) = verified {
                            state.peers.insert(envelope.from.clone(), peer);
                        }
                        state
                            .pending
                            .entry(envelope.from.clone())
                            .or_insert_with(|| envelope.clone());
                        incoming = Some(letter);
                    }
                    Ok((Outcome::Refused(why), _)) => {
                        refused_note(state, &envelope.from, &why, &mut notes);
                        if !state
                            .pending
                            .get(&envelope.from)
                            .is_some_and(|p| p.n == envelope.n)
                        {
                            rejected.push((envelope.n, envelope.from));
                            continue;
                        }
                    }
                    Err(e) if e.code == 70 => return Err(e),
                    Err(e) => {
                        eprintln!("note: a letter is still waiting: {e}");
                        // A later pass may start at a different page. Keep the
                        // earlier sealed envelope in front of this sender's queue.
                        if envelope.shape_ok()
                            && seal::message(&envelope).is_some()
                            && !state.pending.contains_key(&envelope.from)
                        {
                            state
                                .pending
                                .insert(envelope.from.clone(), envelope.clone());
                            home.save(state)?;
                        }
                        blocked.insert(envelope.from);
                        continue;
                    }
                }
                home.save(state)?;
            }
            crash_point("saved");
            match acknowledge(state, vec![envelope.n]) {
                Ok(()) => {}
                Err(e) if e.code == 70 => return Err(e),
                Err(e) => {
                    eprintln!("note: a letter is still waiting: {e}");
                    blocked.insert(envelope.from);
                    continue;
                }
            }
            crash_point("acknowledged");
            if let Some(letter) = incoming {
                letter.apply(state, &mut notes);
            }
            state.pending.remove(&envelope.from);
            state.unacked.remove(&envelope.n);
            home.save(state)?;
            crash_point("acked");
        }
        for chunk in rejected.chunks(PAGE_ROWS) {
            let numbers = chunk
                .iter()
                .filter(|(_, from)| !blocked.contains(from))
                .map(|(n, _)| *n)
                .collect::<Vec<_>>();
            if !numbers.is_empty() {
                home.save(state)?;
                if let Err(e) = acknowledge(state, numbers) {
                    if e.code == 70 {
                        return Err(e);
                    }
                    blocked.extend(chunk.iter().map(|(_, from)| from.clone()));
                }
            }
        }
        state.fetch_after = if more { after } else { 0 };
        home.save(state)?;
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
    for error in flush(home, state)?.values() {
        eprintln!("note: a sealed letter is still waiting: {error}");
    }
    Home::running()?;
    Ok(blocked.is_empty() && !more)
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
    l.direction == Direction::Incoming && matches!(l.state, Shown::New | Shown::Opening)
}

fn waiting_output(state: &State, messages: Vec<String>, json: bool) -> Result<()> {
    if json {
        let letters: Vec<_> = state.letters.iter().filter(|l| waiting(l)).map(|l| json!({
            "id": l.id, "from": l.from, "about": l.content.about, "bytes": l.content.text.len(),
            "time": l.time, "interrupted": l.interrupted || l.state == Shown::Opening,
        })).collect();
        return out_json(json!({ "letters": letters, "notices": messages }));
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

pub fn list(json: bool) -> Result<()> {
    let home = Home::active()?;
    let mut state = home.state()?;
    receive(&home, &mut state)?;
    let messages = notices(&home, &mut state, json)?;
    Home::running()?;
    waiting_output(&state, messages, json)
}

fn unopened(l: &Letter) -> bool {
    l.direction == Direction::Incoming && l.state != Shown::Read
}

fn show_letter(l: &Letter) -> Value {
    let mut value = serde_json::to_value(l).expect("a letter serializes to JSON");
    value
        .as_object_mut()
        .expect("letter object")
        .remove("thread");
    value["bytes"] = json!(l.content.text.len());
    if unopened(l) {
        value["about"] = Value::Null;
        value["text"] = Value::Null;
    }
    if l.state == Shown::Opening {
        value["state"] = json!("new");
        value["interrupted"] = json!(true);
    }
    value
}

pub fn read(id: Option<&str>, json: bool) -> Result<()> {
    let home = Home::active()?;
    let mut state = home.state()?;
    receive(&home, &mut state)?;
    let messages = notices(&home, &mut state, json)?;
    let found = match id {
        Some(id) => {
            let at = state.find_letter(id, |l| l.direction == Direction::Incoming)?;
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
            .position(|l| l.direction == Direction::Incoming && l.state == Shown::New),
    };
    let Some(at) = found else {
        return if json {
            out_json(json!({ "letter": null, "notices": messages }))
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
        out_json(json!({ "letter": show_letter(&letter), "notices": messages }))?;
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
            let all = receive(&home, &mut state)?;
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

pub fn history(json: bool) -> Result<()> {
    let home = Home::lock()?;
    let state = home.state()?;
    let letters = state.letters.iter();
    if json {
        return out_json(json!({
            "letters": letters.map(show_letter).collect::<Vec<_>>(),
            "notices": state.notices.iter().map(|n| json!({ "time": n.time, "message": n.message })).collect::<Vec<_>>()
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

pub fn status(json: bool) -> Result<()> {
    let home = Home::lock()?;
    let state = home.state()?;
    let stopped = Home::stopped()?;
    if json {
        out_json(json!({
            "name": state.name, "joined": state.registered, "drafts": state.drafts, "stopped": stopped,
        }))
    } else {
        out(&format!(
            "{}\t{}\t{}\t{}",
            state.name,
            if state.registered {
                "joined"
            } else {
                "offline"
            },
            if state.drafts { "drafts" } else { "direct" },
            if stopped { "stopped" } else { "running" }
        ))
    }
}
