//! The mailbox holds public keys, one-time keys and sealed envelopes.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::{HttpBody, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use hyper::server::conn::http1;
use hyper::service::{Service, service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, Semaphore};

use crate::clock;
use crate::fail::{Fail, Result};
use crate::limits::*;
use crate::wire::*;
use crate::{fsutil, seal};

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct Access {
    mailbox: String,
    allowed: BTreeMap<String, String>,
    tokens: BTreeMap<String, String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Daily {
    day: u64,
    count: usize,
}

impl Daily {
    fn take(&mut self, now: u64, limit: usize) -> bool {
        let day = (now / DAY).max(self.day);
        if day != self.day {
            self.day = day;
            self.count = 0;
        }
        if self.count >= limit {
            return false;
        }
        self.count += 1;
        true
    }
}

#[derive(Serialize, Deserialize)]
struct Account {
    curve: String,
    ed: String,
    token_sha: String,
    keys: Vec<SignedKey>,
    #[serde(default)]
    writes: Daily,
    #[serde(default)]
    claims: BTreeMap<String, VecDeque<u64>>,
    #[serde(default, skip_serializing)]
    handed: BTreeSet<String>,
    queue: Vec<Envelope>,
}

impl Account {
    fn add_keys(&mut self, keys: Vec<SignedKey>, used: Option<&BTreeSet<String>>) {
        for k in keys.into_iter().take(ONE_TIME_KEYS) {
            if k.key.len() != 43 || k.sig.len() != 86 {
                continue;
            }
            let known = used.is_some_and(|keys| keys.contains(&sha(&k.key)))
                || self.handed.contains(&k.key)
                || self.keys.iter().any(|have| have.key == k.key);
            if !known && self.keys.len() < ONE_TIME_KEYS {
                self.keys.push(k);
            }
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Data {
    next_n: u64,
    allowed: BTreeMap<String, String>,
    accounts: BTreeMap<String, Account>,
    #[serde(default, skip_serializing)]
    retired_keys: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    used_keys: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    mailbox: String,
    seen: BTreeMap<String, BTreeMap<String, u64>>,
    stopped: bool,
    revision: u64,
    now: u64,
}

type Reply = (StatusCode, Value);

fn refuse(status: StatusCode, why: &str) -> Reply {
    (status, json!({ "error": why }))
}

fn denied() -> Reply {
    refuse(StatusCode::FORBIDDEN, DENIED)
}

fn stopped() -> Reply {
    refuse(StatusCode::SERVICE_UNAVAILABLE, "mailbox stopped")
}

fn accepted() -> Reply {
    (StatusCode::OK, json!({}))
}

fn sha(s: &str) -> String {
    seal::hex(&Sha256::digest(s.as_bytes()))
}

impl Data {
    fn own(&mut self, name: &str, token: &str) -> std::result::Result<&mut Account, Reply> {
        match self.accounts.get_mut(name) {
            Some(a) if a.token_sha == sha(token) => Ok(a),
            _ => Err(denied()),
        }
    }

    fn active(&mut self, name: &str, token: &str) -> std::result::Result<&mut Account, Reply> {
        let stop = self.stopped;
        let account = self.own(name, token)?;
        if stop { Err(stopped()) } else { Ok(account) }
    }

    fn access(&self) -> Access {
        Access {
            mailbox: self.mailbox.clone(),
            allowed: self.allowed.clone(),
            tokens: self
                .accounts
                .iter()
                .map(|(name, a)| (a.token_sha.clone(), name.clone()))
                .collect(),
        }
    }

    fn migrate_keys(&mut self) {
        for (name, account) in &mut self.accounts {
            let retired = self.retired_keys.remove(&account.ed).unwrap_or_default();
            if !retired.is_empty() || !account.handed.is_empty() {
                self.used_keys.entry(name.clone()).or_default().extend(
                    std::mem::take(&mut account.handed)
                        .into_iter()
                        .chain(retired)
                        .map(|key| sha(&key)),
                );
            }
        }
        self.retired_keys.clear();
    }

    fn revoke(&mut self, name: &str) {
        self.accounts.remove(name);
        for account in self.accounts.values_mut() {
            account.queue.retain(|e| e.from != name);
            account.claims.remove(name);
        }
    }

    fn join(&mut self, r: Join) -> Reply {
        let code = seal::line_code(&r.curve, &r.ed).ok();
        if r.mailbox != self.mailbox {
            return denied();
        }
        if code.is_none()
            || self.allowed.get(&r.name) != code.as_ref()
            || r.token.len() != 64
            || !r.token.bytes().all(|b| b.is_ascii_hexdigit())
            || !seal::verify_join(&r)
        {
            return denied();
        }
        let token_sha = sha(&r.token);
        if self
            .accounts
            .get(&r.name)
            .is_some_and(|a| a.token_sha != token_sha || a.curve != r.curve || a.ed != r.ed)
        {
            return denied();
        }
        if self.stopped {
            return stopped();
        }
        let account = self
            .accounts
            .entry(r.name.clone())
            .or_insert_with(|| Account {
                curve: r.curve.clone(),
                ed: r.ed.clone(),
                token_sha,
                keys: Vec::new(),
                writes: Daily::default(),
                claims: BTreeMap::new(),
                handed: BTreeSet::new(),
                queue: Vec::new(),
            });
        if !account.writes.take(self.now, WRITES_PER_DAY) {
            return write_limited(self.now);
        }
        account.add_keys(r.keys, self.used_keys.get(&r.name));
        (
            StatusCode::OK,
            json!(Joined {
                left: account.keys.len()
            }),
        )
    }

    fn key(&mut self, r: KeyOf) -> Reply {
        if let Err(e) = self.active(&r.from, &r.token) {
            return e;
        }
        match self.accounts.get(&r.name) {
            Some(a) => (
                StatusCode::OK,
                json!(Identity {
                    curve: a.curve.clone(),
                    ed: a.ed.clone()
                }),
            ),
            None => denied(),
        }
    }

    fn claim(&mut self, r: Claim) -> Reply {
        if let Err(e) = self.active(&r.from, &r.token) {
            return e;
        }
        if r.from == r.name {
            return denied();
        }
        let Some(target) = self.accounts.get(&r.name) else {
            return denied();
        };
        if target.keys.is_empty()
            || self
                .used_keys
                .get(&r.name)
                .is_some_and(|keys| keys.len() >= USED_KEYS)
        {
            return refuse(StatusCode::GONE, "no one-time keys available");
        }
        let now = self.now;
        let asker = self
            .accounts
            .get_mut(&r.from)
            .expect("authenticated address");
        let all: usize = asker.claims.values().map(VecDeque::len).sum();
        let pair = asker.claims.entry(r.name.clone()).or_default();
        if all >= CLAIMS_PER_ADDRESS || pair.len() >= CLAIMS_PER_PAIR {
            let first = if pair.len() >= CLAIMS_PER_PAIR {
                pair.front().copied()
            } else {
                asker
                    .claims
                    .values()
                    .filter_map(|times| times.front().copied())
                    .min()
            };
            return limited(now, first.unwrap_or(now).saturating_add(DAY));
        }
        if !asker.writes.take(now, WRITES_PER_DAY) {
            return write_limited(now);
        }
        pair.push_back(now);
        let target = self.accounts.get_mut(&r.name).expect("checked target");
        let key = target.keys.remove(0);
        self.used_keys
            .entry(r.name)
            .or_default()
            .insert(sha(&key.key));
        (StatusCode::OK, json!(key))
    }

    fn keys(&mut self, r: Publish) -> Reply {
        if let Err(e) = self.active(&r.name, &r.token) {
            return e;
        }
        let account = self
            .accounts
            .get_mut(&r.name)
            .expect("authenticated address");
        if !account.writes.take(self.now, WRITES_PER_DAY) {
            return write_limited(self.now);
        }
        account.add_keys(r.keys, self.used_keys.get(&r.name));
        accepted()
    }

    fn send(&mut self, r: Send) -> std::result::Result<(u64, bool), Reply> {
        let mut envelope = r.envelope;
        self.active(&envelope.from, &r.token)?;
        if envelope.body.len() > MAX_SEALED {
            return Err(refuse(
                StatusCode::PAYLOAD_TOO_LARGE,
                "sealed envelope is too large",
            ));
        }
        if !envelope.shape_ok() || seal::message(&envelope).is_none() {
            return Err(refuse(StatusCode::BAD_REQUEST, "invalid envelope"));
        }
        let seen = self.seen.get(&envelope.from);
        if let Some(time) = seen.and_then(|ids| ids.get(&envelope.id)) {
            return Ok((*time, false));
        }
        let Some(receiver) = self.accounts.get(&envelope.to) else {
            return Err(denied());
        };
        let mut recent: Vec<_> = seen
            .into_iter()
            .flat_map(|ids| ids.values())
            .filter(|time| time.saturating_add(DAY) > self.now)
            .copied()
            .collect();
        if recent.len() >= LETTERS_PER_DAY {
            recent.sort_unstable();
            return Err(limited(self.now, recent[0].saturating_add(DAY)));
        }
        if receiver
            .queue
            .iter()
            .filter(|e| e.from == envelope.from)
            .count()
            >= QUEUED_PER_PAIR
            || self.accounts.values().map(|a| a.queue.len()).sum::<usize>() >= MAX_QUEUED
        {
            return Err(refuse(
                StatusCode::INSUFFICIENT_STORAGE,
                "the letter queue is full",
            ));
        }
        let sender = self
            .accounts
            .get_mut(&envelope.from)
            .expect("authenticated address");
        if !sender.writes.take(self.now, WRITES_PER_DAY) {
            return Err(write_limited(self.now));
        }
        self.seen
            .entry(envelope.from.clone())
            .or_default()
            .insert(envelope.id.clone(), self.now);
        self.next_n += 1;
        envelope.n = self.next_n;
        envelope.time = self.now;
        self.accounts
            .get_mut(&envelope.to)
            .expect("checked receiver")
            .queue
            .push(envelope);
        Ok((self.now, true))
    }

    fn ack(&mut self, r: Ack) -> std::result::Result<bool, Reply> {
        let account = self.active(&r.name, &r.token)?;
        if r.ns.len() > PAGE_ROWS {
            return Err(refuse(StatusCode::BAD_REQUEST, "too many receipts"));
        }
        // Receipts free room, even after the day's allowance for other writes is spent.
        let before = account.queue.len();
        account.queue.retain(|e| !r.ns.contains(&e.n));
        Ok(account.queue.len() != before)
    }

    fn advance(&mut self) -> bool {
        let now = clock::now().max(self.now);
        if now == self.now {
            return false;
        }
        self.now = now;
        let keep = |time: u64| time.saturating_add(RETENTION) > now;
        self.seen.retain(|_, ids| {
            ids.retain(|_, time| keep(*time));
            !ids.is_empty()
        });
        for account in self.accounts.values_mut() {
            account.queue.retain(|e| keep(e.time));
            account.claims.retain(|_, times| {
                times.retain(|time| time.saturating_add(DAY) > now);
                !times.is_empty()
            });
        }
        true
    }
}

fn limited(now: u64, retry_at: u64) -> Reply {
    (
        StatusCode::TOO_MANY_REQUESTS,
        json!({
            "error": "daily limit reached", "retry_at": retry_at, "retry_after": retry_at.saturating_sub(now)
        }),
    )
}

fn write_limited(now: u64) -> Reply {
    limited(now, (now / DAY + 1).saturating_mul(DAY))
}

fn store_error(_: std::io::Error) -> Fail {
    Fail::disk("cannot use the mailbox store")
}

/// The keeper and HTTP workers share this lock. The transaction persists before a
/// request can report success. No lock is held while a fetch waits.
fn transaction<T>(store: &Path, work: impl FnOnce(&mut Data) -> (T, bool)) -> Result<T> {
    let lock = fsutil::private_file(&store.join("lock")).map_err(store_error)?;
    lock.lock().map_err(store_error)?;
    let path = store.join("mailbox.json");
    let mut data = fsutil::load::<Data>(&path)
        .map_err(store_error)?
        .unwrap_or_default();
    let advanced = data.advance();
    let access_file = store.join("access.json");
    let before = fsutil::load::<Access>(&access_file)
        .ok()
        .flatten()
        .unwrap_or_default();
    let (result, changed) = work(&mut data);
    let after = data.access();
    if before != after {
        // Revoke cheap admission before the durable store changes. Publish grants after it.
        let mut restricted = before;
        restricted
            .tokens
            .retain(|hash, _| after.tokens.contains_key(hash));
        restricted
            .allowed
            .retain(|name, code| after.allowed.get(name) == Some(code));
        fsutil::save(&access_file, &restricted).map_err(store_error)?;
        fsutil::save(&path, &data).map_err(store_error)?;
        fsutil::save(&access_file, &after).map_err(store_error)?;
    } else if advanced || changed {
        fsutil::save(&path, &data).map_err(store_error)?;
    }
    Ok(result)
}

fn administer(store: &Path, update: impl FnOnce(&mut Data)) -> Result<()> {
    fsutil::private_dir(store).map_err(store_error)?;
    transaction(store, |data| {
        update(data);
        data.revision = data.revision.wrapping_add(1);
        ((), true)
    })
}

pub fn allow(store: &Path, line: &str) -> Result<()> {
    let (name, code) =
        parse_line(line).ok_or_else(|| Fail::input("a complete name@house line is required"))?;
    let mut full = false;
    administer(store, |data| {
        let addresses: BTreeSet<&str> = data
            .allowed
            .keys()
            .chain(data.used_keys.keys())
            .chain(data.seen.keys())
            .map(String::as_str)
            .collect();
        if addresses.len() >= MAX_ADDRESSES && !addresses.contains(name) {
            full = true;
            return;
        }
        if data.allowed.get(name).is_some_and(|old| old != code) {
            data.revoke(name);
        }
        data.allowed.insert(name.into(), code.into());
    })?;
    if full {
        Err(Fail::new(75, "the mailbox has no room for another address"))
    } else {
        Ok(())
    }
}

pub fn remove(store: &Path, name: &str) -> Result<()> {
    if !valid_address(name) {
        return Err(Fail::input("an address looks like name@house"));
    }
    administer(store, |data| {
        data.allowed.remove(name);
        data.revoke(name);
    })
}

pub fn stop(store: &Path, stopped: bool) -> Result<()> {
    administer(store, |data| data.stopped = stopped)
}

struct Mailbox {
    store: PathBuf,
    loopback: String,
    origin: Option<String>,
    slots: Semaphore,
    strangers: Semaphore,
    waiters: Semaphore,
    addresses: Mutex<BTreeMap<String, usize>>,
    waiting: Mutex<BTreeMap<String, usize>>,
    daily: Mutex<BTreeMap<String, Daily>>,
    arrived: Notify,
}

struct AddressSlot<'a> {
    counts: &'a Mutex<BTreeMap<String, usize>>,
    name: &'a str,
}

impl<'a> AddressSlot<'a> {
    fn take(
        counts: &'a Mutex<BTreeMap<String, usize>>,
        name: &'a str,
        limit: usize,
    ) -> Option<Self> {
        let mut locked = counts.lock().expect("address slots");
        let count = locked.entry(name.into()).or_default();
        if *count >= limit {
            return None;
        }
        *count += 1;
        Some(Self { counts, name })
    }
}

impl Drop for AddressSlot<'_> {
    fn drop(&mut self) {
        let mut locked = self.counts.lock().expect("address slots");
        if let Some(count) = locked.get_mut(self.name) {
            *count -= 1;
            if *count == 0 {
                locked.remove(self.name);
            }
        }
    }
}

fn busy() -> Response {
    response(refuse(StatusCode::SERVICE_UNAVAILABLE, "too many requests"))
}

fn parse<T: DeserializeOwned>(body: &[u8]) -> std::result::Result<T, Reply> {
    serde_json::from_slice(body)
        .map_err(|_| refuse(StatusCode::BAD_REQUEST, "request not understood"))
}

fn response((status, value): Reply) -> Response {
    let after = value["retry_after"].as_u64();
    let mut response = (status, Json(value)).into_response();
    if let Some(after) = after {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(after));
    }
    response
}

fn failed() -> Reply {
    refuse(
        StatusCode::INTERNAL_SERVER_ERROR,
        "cannot use the mailbox store",
    )
}

fn page(account: &Account, after: u64, changed: bool) -> Fetched {
    let mut messages = Vec::new();
    let mut bytes = 0;
    let mut more = false;
    if !changed {
        for envelope in account.queue.iter().filter(|e| e.n > after && e.shape_ok()) {
            let size = serde_json::to_vec(envelope).expect("envelope JSON").len() + 1;
            if messages.len() == PAGE_ROWS || bytes + size > PAGE_BYTES {
                more = true;
                break;
            }
            bytes += size;
            messages.push(envelope.clone());
        }
    }
    Fetched {
        messages,
        left: account.keys.len(),
        more,
    }
}

async fn fetch(mailbox: &Arc<Mailbox>, r: Fetch) -> Reply {
    let deadline = Instant::now() + Duration::from_millis(r.wait_ms.min(LONGEST_POLL_MS));
    let r = Arc::new(r);
    let mut revision = None;
    loop {
        let notified = mailbox.arrived.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let store = mailbox.store.clone();
        let r = r.clone();
        let expired = Instant::now() >= deadline;
        let read = tokio::task::spawn_blocking(move || {
            transaction(&store, |data| {
                let current = data.revision;
                let changed = revision.is_some_and(|before| before != current);
                let reply = match data.active(&r.name, &r.token) {
                    Err(e) => Some(e),
                    Ok(a)
                        if changed
                            || expired
                            || a.queue.iter().any(|e| e.n > r.after && e.shape_ok()) =>
                    {
                        Some((StatusCode::OK, json!(page(a, r.after, changed))))
                    }
                    Ok(_) => None,
                };
                ((current, reply), false)
            })
        })
        .await;
        match read {
            Ok(Ok((_, Some(reply)))) => return reply,
            Ok(Ok((current, None))) => revision = Some(current),
            _ => return failed(),
        }
        let delay = STORE_CHECK.min(deadline.saturating_duration_since(Instant::now()));
        let _ = tokio::time::timeout(delay, notified).await;
    }
}

async fn handle(State(mailbox): State<Arc<Mailbox>>, request: Request) -> Response {
    let Ok(_slot) = mailbox.slots.try_acquire() else {
        return busy();
    };
    let access = match fsutil::load::<Access>(&mailbox.store.join("access.json")) {
        Ok(Some(access)) => access,
        _ => return response(failed()),
    };
    let header_token = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|v| v.len() == 64)
        .map(str::to_owned);
    let owner = header_token
        .as_deref()
        .and_then(|token| access.tokens.get(&sha(token)));
    let (_stranger, _known) = if let Some(name) = owner {
        let Some(known) = AddressSlot::take(&mailbox.addresses, name, PER_ADDRESS) else {
            return busy();
        };
        (None, Some(known))
    } else {
        let Ok(stranger) = mailbox.strangers.try_acquire() else {
            return busy();
        };
        (Some(stranger), None)
    };
    if request.method() != Method::POST {
        return response(refuse(StatusCode::METHOD_NOT_ALLOWED, "use POST"));
    }
    if request
        .body()
        .size_hint()
        .upper()
        .is_some_and(|len| len > MAX_REQUEST as u64)
    {
        return response(refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request is too large",
        ));
    }
    let path = request.uri().path().to_owned();
    let origin = request
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .map(|authority| format!("http://{authority}"));
    let body = match tokio::time::timeout(BODY_TIMEOUT, to_bytes(request.into_body(), MAX_REQUEST))
        .await
    {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => {
            return response(refuse(
                StatusCode::PAYLOAD_TOO_LARGE,
                "cannot read the request body",
            ));
        }
        Err(_) => {
            return response(refuse(
                StatusCode::REQUEST_TIMEOUT,
                "request body took too long",
            ));
        }
    };
    if path == "/identity" {
        return response((
            StatusCode::OK,
            json!(MailboxId {
                mailbox: access.mailbox
            }),
        ));
    }
    if path == "/join" {
        let r: Join = match parse(&body) {
            Ok(r) => r,
            Err(e) => return response(e),
        };
        if r.mailbox != access.mailbox
            || Some(&r.origin) != origin.as_ref()
            || (r.origin != mailbox.loopback && Some(&r.origin) != mailbox.origin.as_ref())
            || !access.allowed.contains_key(&r.name)
            || seal::line_code(&r.curve, &r.ed).ok().as_ref() != access.allowed.get(&r.name)
            || !seal::verify_join(&r)
        {
            return response(denied());
        }
    } else {
        let Some(name) = owner else {
            return response(denied());
        };
        let request: Value = match parse(&body) {
            Ok(value) => value,
            Err(e) => return response(e),
        };
        let address = match path.as_str() {
            "/key" | "/claim" | "/send" => &request["from"],
            _ => &request["name"],
        };
        if request["token"].as_str() != header_token.as_deref() || address.as_str() != Some(name) {
            return response(denied());
        }
        let now = clock::now();
        let mut daily = mailbox.daily.lock().expect("request counts");
        daily.retain(|address, _| access.tokens.values().any(|known| known == address));
        if !daily
            .entry(name.clone())
            .or_default()
            .take(now, READS_PER_DAY)
        {
            return response(write_limited(now));
        }
    }
    if path == "/fetch" {
        let r: Fetch = match parse(&body) {
            Ok(r) => r,
            Err(e) => return response(e),
        };
        return if r.wait_ms != 0 {
            let Ok(_waiter) = mailbox.waiters.try_acquire() else {
                return busy();
            };
            let name = owner.expect("fetch is authenticated");
            let Some(_address) = AddressSlot::take(&mailbox.waiting, name, WAITERS_PER_ADDRESS)
            else {
                return busy();
            };
            response(fetch(&mailbox, r).await)
        } else {
            response(fetch(&mailbox, r).await)
        };
    }
    let store = mailbox.store.clone();
    let is_send = path == "/send";
    let done = tokio::task::spawn_blocking(move || {
        transaction(&store, |data| {
            if is_send {
                return parse(&body).and_then(|r| data.send(r)).map_or_else(
                    |reply| (reply, false),
                    |(accepted_at, changed)| {
                        (
                            (
                                StatusCode::OK,
                                json!({ "ok": true, "accepted_at": accepted_at }),
                            ),
                            changed,
                        )
                    },
                );
            }
            if path == "/ack" {
                return parse(&body)
                    .and_then(|r| data.ack(r))
                    .map_or_else(|reply| (reply, false), |changed| (accepted(), changed));
            }
            let reply = match path.as_str() {
                "/join" => parse(&body).map(|r| data.join(r)),
                "/key" => parse(&body).map(|r| data.key(r)),
                "/claim" => parse(&body).map(|r| data.claim(r)),
                "/keys" => parse(&body).map(|r| data.keys(r)),
                "/receipt" => parse::<ReceiptRequest>(&body).map(|r| {
                    if let Err(error) = data.active(&r.name, &r.token) {
                        return error;
                    }
                    let time = data.seen.get(&r.name).and_then(|ids| ids.get(&r.id));
                    (StatusCode::OK, json!({ "accepted_at": time }))
                }),
                "/status" => parse::<Fetch>(&body).map(|r| {
                    data.active(&r.name, &r.token)
                        .map_or_else(|e| e, |_| accepted())
                }),
                _ => Err(refuse(StatusCode::NOT_FOUND, "no such call")),
            }
            .unwrap_or_else(|e| e);
            let write =
                reply.0.is_success() && !matches!(path.as_str(), "/key" | "/status" | "/receipt");
            (reply, write)
        })
    })
    .await;
    let reply = match done {
        Ok(Ok(reply)) => reply,
        _ => failed(),
    };
    if is_send && reply.0.is_success() {
        mailbox.arrived.notify_waiters();
    }
    response(reply)
}

pub fn serve(listen: &str, store: PathBuf, origin: Option<&str>) -> Result<()> {
    if origin.is_some_and(|o| !crate::net::valid_url(o)) {
        return Err(Fail::input("--origin wants an HTTP origin"));
    }
    let origin = origin.map(|o| o.trim_end_matches('/').to_owned());
    let addr: SocketAddr = listen
        .parse()
        .map_err(|_| Fail::input("--listen wants an address like 127.0.0.1:PORT"))?;
    if !addr.ip().is_loopback() {
        return Err(Fail::input("the mailbox listens on loopback only"));
    }
    fsutil::private_dir(&store).map_err(store_error)?;
    let server = fsutil::private_file(&store.join("serve.lock")).map_err(store_error)?;
    server
        .try_lock()
        .map_err(|_| Fail::new(69, "a mailbox already serves this store"))?;
    let access_path = store.join("access.json");
    let id = seal::random_hex(HEX_ID / 2)?;
    transaction(&store, |data| {
        if data.mailbox.is_empty() {
            data.mailbox = id;
        }
        data.migrate_keys();
        ((), true)
    })?;
    transaction(&store, |data| {
        (fsutil::save(&access_path, &data.access()), false)
    })?
    .map_err(store_error)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .enable_all()
        .build()
        .map_err(|_| Fail::disk("cannot start mailbox workers"))?;
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .map_err(|_| Fail::disk("cannot listen"))?;
        let bound = listener
            .local_addr()
            .map_err(|_| Fail::disk("cannot get the listening address"))?;
        let mailbox = Arc::new(Mailbox {
            store,
            loopback: format!("http://{bound}"),
            origin,
            slots: Semaphore::new(REQUESTS),
            strangers: Semaphore::new(UNADMITTED),
            waiters: Semaphore::new(WAITERS),
            addresses: Mutex::default(),
            waiting: Mutex::default(),
            daily: Mutex::default(),
            arrived: Notify::new(),
        });
        let app = Router::new().fallback(handle).with_state(mailbox);
        writeln!(std::io::stdout(), "listening on {bound}").map_err(store_error)?;
        std::io::stdout().flush().map_err(store_error)?;
        serve_connections(listener, app, CONNECTIONS, CONNECTION_LIFETIME).await;
        Ok(())
    })
}

async fn serve_connections(
    listener: tokio::net::TcpListener,
    app: Router,
    limit: usize,
    lifetime: Duration,
) {
    let connections = Arc::new(Semaphore::new(limit));
    let waiting = Arc::new(Mutex::new(VecDeque::<Arc<Notify>>::new()));
    // Hyper's HTTP/1 Builder uses the supplied timer for incomplete headers.
    let mut http = http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .keep_alive(false);
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            tokio::time::sleep(STORE_CHECK).await;
            continue;
        };
        let deadline = tokio::time::Instant::now() + lifetime;
        let permit = match connections.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                let oldest = waiting.lock().expect("waiting headers").pop_front();
                let Some(cancel) = oldest else {
                    continue;
                };
                // Make room for a new connection without interrupting an active request.
                cancel.notify_one();
                connections
                    .clone()
                    .acquire_owned()
                    .await
                    .expect("connection slots")
            }
        };
        let cancel = Arc::new(Notify::new());
        waiting
            .lock()
            .expect("waiting headers")
            .push_back(cancel.clone());
        let waiting = waiting.clone();
        let headers = waiting.clone();
        let ready = cancel.clone();
        let service = TowerToHyperService::new(app.clone());
        let service = service_fn(move |request| {
            headers
                .lock()
                .expect("waiting headers")
                .retain(|entry| !Arc::ptr_eq(entry, &ready));
            service.call(request)
        });
        let connection = http.serve_connection(TokioIo::new(stream), service);
        tokio::spawn(async move {
            let _permit = permit;
            tokio::select! {
                biased;
                _ = cancel.notified() => {},
                _ = tokio::time::timeout_at(deadline, connection) => {},
            }
            waiting
                .lock()
                .expect("waiting headers")
                .retain(|entry| !Arc::ptr_eq(entry, &cancel));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpStream;

    #[test]
    fn a_connection_with_an_unread_reply_releases_its_slot() {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let replying = Arc::new(Notify::new());
                let app = Router::new()
                    .route("/ready", axum::routing::get(|| async { "ready" }))
                    .fallback({
                        let replying = replying.clone();
                        move || async move {
                            replying.notify_one();
                            // Exceed the loopback buffers so the reply cannot finish.
                            vec![0u8; 16 * 1024 * 1024]
                        }
                    });
                let lifetime = Duration::from_millis(250);
                let server = tokio::spawn(serve_connections(listener, app, 1, lifetime));
                let _slow = tokio::task::spawn_blocking(move || {
                    let mut slow = TcpStream::connect(addr).unwrap();
                    slow.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
                        .unwrap();
                    slow
                })
                .await
                .unwrap();
                tokio::time::timeout(Duration::from_secs(2), replying.notified())
                    .await
                    .expect("the unread request reached the handler");

                tokio::task::spawn_blocking(move || {
                    let until = Instant::now() + Duration::from_secs(2);
                    loop {
                        let mut client = TcpStream::connect(addr).unwrap();
                        client.set_read_timeout(Some(lifetime)).unwrap();
                        let mut reply = Vec::new();
                        if client
                            .write_all(b"GET /ready HTTP/1.1\r\nHost: localhost\r\n\r\n")
                            .is_ok()
                            && client.read_to_end(&mut reply).is_ok()
                            && reply.starts_with(b"HTTP/1.1 200")
                        {
                            break;
                        }
                        assert!(
                            Instant::now() < until,
                            "an unread reply must give up its connection slot"
                        );
                        std::thread::sleep(Duration::from_millis(10));
                    }
                })
                .await
                .unwrap();
                server.abort();
            });
    }

    #[test]
    fn new_connection_replaces_oldest_incomplete_headers_at_capacity() {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let app = Router::new().fallback(|| async { "ready" });
                let server = tokio::spawn(serve_connections(listener, app, 2, CONNECTION_LIFETIME));
                tokio::task::spawn_blocking(move || {
                    let mut oldest = TcpStream::connect(addr).unwrap();
                    let _newer = TcpStream::connect(addr).unwrap();
                    oldest
                        .set_read_timeout(Some(Duration::from_secs(1)))
                        .unwrap();
                    let mut client = TcpStream::connect(addr).unwrap();
                    client
                        .set_read_timeout(Some(Duration::from_secs(1)))
                        .unwrap();
                    client
                        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
                        .unwrap();
                    let mut reply = String::new();
                    client.read_to_string(&mut reply).unwrap();
                    assert!(reply.starts_with("HTTP/1.1 200"));
                    assert_eq!(oldest.read(&mut [0]).unwrap(), 0);
                })
                .await
                .unwrap();
                server.abort();
            });
    }
}
