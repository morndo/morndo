//! Commands a home runs. The lock is held for state changes, never for a long poll.

use std::collections::BTreeMap;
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

const POLL_MS: u64 = 500;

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
    if !valid_address(name) {
        return Err(Fail::input("an address looks like name@house"));
    }
    let home = Home::lock()?;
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
            let state = State::new(
                name,
                drafts,
                seal::random_hex(32)?,
                home.keep_account(&account),
            );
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
    let (name, code) =
        parse_line(line).ok_or_else(|| Fail::input("a complete name@house line is required"))?;
    let home = Home::lock()?;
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
    state.outbox.retain(|e| e.to != name);
    for letter in &mut state.letters {
        let unopened = letter.direction == Direction::Incoming
            && letter.from == name
            && matches!(letter.state, Shown::New | Shown::Opening | Shown::Held);
        let pending = letter.direction == Direction::Outgoing
            && letter.content.to == name
            && letter.state == Shown::Held;
        if unopened || pending {
            letter.state = Shown::Discarded;
        }
    }
    home.save(&state)
}

pub fn join(url: &str) -> Result<()> {
    if !net::valid_url(url) {
        return Err(Fail::input("--mailbox wants an HTTP origin"));
    }
    let url = url.trim_end_matches('/');
    let home = Home::lock()?;
    let mut state = home.state()?;
    if !state.url.is_empty() && state.url != url {
        return Err(Fail::new(
            69,
            "this home is already bound to another mailbox",
        ));
    }
    let mut account = home.account(&state.account)?;
    let mut request = Join {
        name: state.name.clone(),
        curve: account.curve25519_key().to_base64(),
        ed: account.ed25519_key().to_base64(),
        token: state.token.clone(),
        keys: seal::unpublished(&account),
        proof: String::new(),
    };
    request.proof = account.sign(request.signing_bytes()).to_base64();
    // Persist the binding before the first request so a lost receipt can be retried.
    state.url = url.into();
    home.save(&state)?;
    let joined: Joined = call(&state.url, "/join", &request)?;
    crash_point("registered");
    account.mark_keys_as_published();
    state.account = home.keep_account(&account);
    state.registered = true;
    home.save(&state)?;
    top_up(&home, &mut state, joined.left)?;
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
    }
}

fn verified_peer(state: &State, name: &str) -> Result<Peer> {
    let Some(code) = state.allowed.get(name) else {
        return Err(Fail::refused(
            "REFUSED: add that correspondent's line first",
        ));
    };
    let offered: Identity = call(
        &state.url,
        "/key",
        &KeyOf {
            from: state.name.clone(),
            token: state.token.clone(),
            name: name.into(),
        },
    )?;
    if seal::line_code(&offered.curve, &offered.ed).ok().as_ref() != Some(code) {
        return Err(Fail::refused(
            "REFUSED: the mailbox gave a key that differs from the added line",
        ));
    }
    match state.peers.get(name) {
        Some(p) if p.curve == offered.curve && p.ed == offered.ed => Ok(p.clone()),
        Some(_) => Err(Fail::refused("REFUSED: the mailbox gave a different key")),
        None => Ok(Peer {
            curve: offered.curve,
            ed: offered.ed,
            ..Peer::default()
        }),
    }
}

/// Hand saved envelopes to the mailbox in order, independently for each receiver.
fn flush(home: &Home, state: &mut State) -> Result<BTreeMap<String, Fail>> {
    let mut kept = BTreeMap::new();
    for envelope in state.outbox.clone() {
        if kept.contains_key(&envelope.to) {
            continue;
        }
        let request = Send {
            token: state.token.clone(),
            envelope: envelope.clone(),
        };
        match call::<Value>(&state.url, "/send", &request) {
            Ok(_) => {
                crash_point("sent");
                state.outbox.retain(|e| e.id != envelope.id);
                if let Some(letter) = state
                    .letters
                    .iter_mut()
                    .find(|l| l.direction == Direction::Outgoing && l.id == envelope.id)
                {
                    letter.state = Shown::Sent;
                }
                home.save(state)?;
            }
            Err(e) if e.code == 70 => return Err(e),
            Err(e) => {
                kept.insert(envelope.to.clone(), e);
            }
        }
    }
    Ok(kept)
}

fn prepare(home: &Home, state: &mut State, mut letter: Letter, at: Option<usize>) -> Result<()> {
    let to = &letter.content.to;
    let thread = match letter.content.reply_to.as_ref() {
        Some(r) => state
            .threads
            .get(r)
            .ok_or_else(|| Fail::missing("no letter with that reply id"))?
            .clone(),
        None => letter.id.clone(),
    };
    let mut peer = verified_peer(state, to)?;
    if peer.sessions.is_empty() {
        let claim = Claim {
            from: state.name.clone(),
            token: state.token.clone(),
            name: to.clone(),
        };
        let key: SignedKey = call(&state.url, "/claim", &claim)?;
        let session = seal::open_to(&home.account(&state.account)?, &peer, &key)?;
        peer.sessions.push(home.keep_session(&session));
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
    state.threads.insert(letter.id.clone(), thread);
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

fn sent(home: &Home, state: &mut State, id: &str, to: &str, json: bool) -> Result<()> {
    if let Some(error) = flush(home, state)?.remove(to) {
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
    if !valid_address(to) || about.len() > MAX_ABOUT {
        return Err(Fail::input(
            "send wants a name@house address and a subject of at most 200 bytes",
        ));
    }
    {
        let home = Home::lock()?;
        let state = home.state()?;
        Home::running()?;
        if !state.allowed.contains_key(to) {
            return Err(Fail::refused(
                "REFUSED: add that correspondent's line first",
            ));
        }
    }
    let text = text_input(text)?;
    let home = Home::lock()?;
    let mut state = home.state()?;
    Home::running()?;
    if !state.allowed.contains_key(to) {
        return Err(Fail::refused(
            "REFUSED: add that correspondent's line first",
        ));
    }
    if reply
        .as_ref()
        .is_some_and(|id| !state.threads.contains_key(id))
    {
        return Err(Fail::missing("no letter with that reply id"));
    }
    let content = Content {
        to: to.into(),
        about: about.into(),
        reply_to: reply,
        text,
    };
    let id = seal::random_hex(8)?;
    let digest = state.drafts.then(|| content.digest());
    let letter = Letter {
        id: id.clone(),
        from: state.name.clone(),
        time: state.now,
        direction: Direction::Outgoing,
        content,
        state: Shown::Draft,
        interrupted: false,
        digest: digest.clone(),
    };
    if state.drafts {
        state.letters.push(letter);
        home.save(&state)?;
        return receipt(&id, digest.as_deref(), json);
    }
    state.joined()?;
    prepare(&home, &mut state, letter, None)?;
    sent(&home, &mut state, &id, to, json)
}

fn draft_at(state: &State, id: &str) -> Result<usize> {
    state
        .letters
        .iter()
        .position(|l| l.id == id && l.direction == Direction::Outgoing && l.digest.is_some())
        .ok_or_else(|| Fail::missing("no draft with that id"))
}

pub fn release(id: &str, digest: &str, json: bool) -> Result<()> {
    let home = Home::lock()?;
    let mut state = home.state()?;
    Home::running()?;
    let at = draft_at(&state, id)?;
    let letter = state.letters[at].clone();
    if letter.digest.as_deref() != Some(digest) || letter.content.digest() != digest {
        return Err(Fail::new(68, "the digest does not match the stored draft"));
    }
    state.joined()?;
    let to = letter.content.to.clone();
    match letter.state {
        Shown::Draft => prepare(&home, &mut state, letter, Some(at))?,
        Shown::Held => {}
        Shown::Sent => return receipt(id, None, json),
        _ => return Err(Fail::missing("that draft was discarded")),
    }
    sent(&home, &mut state, id, &to, json)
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

/// Takes what waits at the mailbox. Saves before acknowledging, including refusals.
fn receive(home: &Home, state: &mut State) -> Result<bool> {
    state.joined()?;
    let fetched: Fetched = call(&state.url, "/fetch", &ask(state, 0))?;
    Home::running()?;
    // Check with the mailbox before exposing any newly eligible letters.
    state.promote();
    let mut all = true;
    if !fetched.messages.is_empty() {
        crash_point("fetched");
        let before = std::mem::take(&mut state.unacked);
        for envelope in fetched.messages {
            Home::running()?;
            let id = if valid_id(&envelope.id) {
                envelope.id.clone()
            } else {
                String::new()
            };
            if before.get(&envelope.n) != Some(&id) {
                if id.is_empty() || envelope.to != state.name {
                    state.note("REFUSED a letter with an invalid envelope");
                } else if !state.allowed.contains_key(&envelope.from) {
                    state.note("REFUSED a letter from a sender whose line was not added");
                } else {
                    if !state.peers.contains_key(&envelope.from) {
                        match verified_peer(state, &envelope.from) {
                            Ok(peer) => {
                                state.peers.insert(envelope.from.clone(), peer);
                            }
                            Err(e) if e.code == 67 => {
                                state.note("REFUSED a letter from a sender whose key could not be verified");
                                state.unacked.insert(envelope.n, id);
                                continue;
                            }
                            Err(e) if e.code == 70 => return Err(e),
                            Err(_) => {
                                all = false;
                                continue;
                            }
                        }
                    }
                    if let Outcome::Refused(why) = seal::take_in(home, state, &envelope)? {
                        state.note(format!("REFUSED a letter: {why}"));
                    }
                }
            }
            state.unacked.insert(envelope.n, id);
        }
        home.save(state)?;
        crash_point("saved");
        let ack = Ack {
            name: state.name.clone(),
            token: state.token.clone(),
            ns: state.unacked.keys().copied().collect(),
        };
        call::<Value>(&state.url, "/ack", &ack)?;
        state.unacked.clear();
        home.save(state)?;
        crash_point("acked");
    } else {
        home.save(state)?;
    }
    top_up(home, state, fetched.left)?;
    for error in flush(home, state)?.values() {
        eprintln!("note: a sealed letter is still waiting: {error}");
    }
    Home::running()?;
    Ok(all)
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
    for notice in &mut state.notices {
        if !notice.reported {
            if !json {
                eprintln!("note: {}", notice.message);
            }
            messages.push(notice.message.clone());
            notice.reported = true;
        }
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
            "{}\t{}\t{about}\t{}B{note}",
            l.id,
            l.from,
            l.content.text.len()
        ))?;
    }
    Ok(())
}

pub fn list(json: bool) -> Result<()> {
    let home = Home::lock()?;
    let mut state = home.state()?;
    receive(&home, &mut state)?;
    let messages = notices(&home, &mut state, json)?;
    Home::running()?;
    waiting_output(&state, messages, json)
}

fn show_letter(l: &Letter) -> Value {
    let mut value = serde_json::to_value(l).expect("a letter serializes to JSON");
    if l.state == Shown::Opening {
        value["state"] = json!("new");
        value["interrupted"] = json!(true);
    }
    value
}

pub fn read(id: Option<&str>, json: bool) -> Result<()> {
    let home = Home::lock()?;
    let mut state = home.state()?;
    receive(&home, &mut state)?;
    let messages = notices(&home, &mut state, json)?;
    let found = match id {
        Some(id) => Some(
            state
                .letters
                .iter()
                .position(|l| {
                    l.id == id
                        && l.direction == Direction::Incoming
                        && matches!(l.state, Shown::New | Shown::Opening | Shown::Read)
                })
                .ok_or_else(|| Fail::missing("no readable letter with that id"))?,
        ),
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
    out(&format!(
        "id: {}\nfrom: {}\nabout: {}",
        letter.id,
        letter.from,
        clean(&letter.content.about, false)
    ))?;
    if let Some(reply) = &letter.content.reply_to {
        out(&format!("reply-to: {reply}"))?;
    }
    if letter.interrupted {
        out("note: may have been shown already")?;
    }
    out("")?;
    out(&clean(&letter.content.text, true))
}

pub fn wait(seconds: Option<u64>, json: bool) -> Result<()> {
    let deadline = seconds.map(|s| Instant::now() + Duration::from_secs(s.min(31_536_000)));
    loop {
        let (url, ask, all) = {
            let home = Home::lock()?;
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
            (state.url.clone(), ask(&state, POLL_MS), all)
        };
        let left = deadline.map_or(POLL_MS, |d| {
            d.saturating_duration_since(Instant::now()).as_millis() as u64
        });
        if left == 0 {
            return Err(Fail::new(78, "no mail yet"));
        }
        let delay = left.min(POLL_MS);
        if all {
            let request = Fetch {
                wait_ms: delay,
                ..ask
            };
            let result = call::<Fetched>(&url, "/fetch", &request);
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
    let show_new = !state.letters.iter().any(waiting)
        || state.registered && call::<Value>(&state.url, "/status", &ask(&state, 0)).is_ok();
    let letters = state.letters.iter().filter(|l| show_new || !waiting(l));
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
        print_letter(l)?;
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
