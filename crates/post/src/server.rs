//! The mailbox holds public keys, one-time keys and sealed envelopes.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{HttpBody, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, Semaphore};

use crate::clock::{self, RETENTION};
use crate::fail::{Fail, Result};
use crate::wire::*;
use crate::{fsutil, seal};

const MAX_STORED_KEYS: usize = 100;
const LONGEST_POLL_MS: u64 = 30_000;
const BODY_TIMEOUT: Duration = Duration::from_secs(2);
const STORE_CHECK: Duration = Duration::from_millis(100);

#[derive(Serialize, Deserialize)]
struct Account {
    curve: String,
    ed: String,
    token_sha: String,
    keys: Vec<SignedKey>,
    /// A one-time key is handed out at most once.
    handed: BTreeSet<String>,
    queue: Vec<Envelope>,
}

impl Account {
    fn add_keys(&mut self, keys: Vec<SignedKey>) {
        for k in keys {
            if k.key.len() != 43 || k.sig.len() != 86 {
                continue;
            }
            let known =
                self.handed.contains(&k.key) || self.keys.iter().any(|have| have.key == k.key);
            if !known && self.keys.len() < MAX_STORED_KEYS {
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
    retired_keys: BTreeMap<String, BTreeSet<String>>,
    rates: BTreeMap<String, VecDeque<u64>>,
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
    refuse(StatusCode::FORBIDDEN, "address or credentials refused")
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

    fn revoke(&mut self, name: &str) {
        if let Some(account) = self.accounts.remove(name) {
            self.retired_keys
                .entry(account.ed)
                .or_default()
                .extend(account.handed);
        }
        for account in self.accounts.values_mut() {
            account.queue.retain(|e| e.from != name);
        }
    }

    fn join(&mut self, r: Join) -> Reply {
        let code = seal::line_code(&r.curve, &r.ed).ok();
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
        let account = self.accounts.entry(r.name).or_insert_with(|| Account {
            curve: r.curve.clone(),
            ed: r.ed.clone(),
            token_sha,
            keys: Vec::new(),
            handed: self.retired_keys.remove(&r.ed).unwrap_or_default(),
            queue: Vec::new(),
        });
        account.add_keys(r.keys);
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
        let Some(account) = self.accounts.get_mut(&r.name) else {
            return denied();
        };
        if account.keys.is_empty() {
            return refuse(StatusCode::GONE, "no one-time keys available");
        }
        let key = account.keys.remove(0);
        account.handed.insert(key.key.clone());
        (StatusCode::OK, json!(key))
    }

    fn keys(&mut self, r: Publish) -> Reply {
        match self.active(&r.name, &r.token) {
            Ok(account) => account.add_keys(r.keys),
            Err(e) => return e,
        }
        accepted()
    }

    fn send(&mut self, r: Send) -> Reply {
        let mut envelope = r.envelope;
        if let Err(e) = self.active(&envelope.from, &r.token) {
            return e;
        }
        if !valid_id(&envelope.id) || seal::message(&envelope).is_none() {
            return refuse(StatusCode::BAD_REQUEST, "invalid envelope");
        }
        if self
            .seen
            .get(&envelope.from)
            .is_some_and(|ids| ids.contains_key(&envelope.id))
        {
            return accepted();
        }
        let Some(account) = self.accounts.get_mut(&envelope.to) else {
            return denied();
        };
        let times = self.rates.entry(envelope.from.clone()).or_default();
        if let Some(retry_at) = clock::retry_at(times) {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                json!({
                    "error": "daily limit reached", "retry_at": retry_at, "retry_after": retry_at.saturating_sub(self.now)
                }),
            );
        }
        if account.queue.len() >= MAX_WAITING {
            return refuse(
                StatusCode::INSUFFICIENT_STORAGE,
                "the receiver's mailbox is full",
            );
        }
        times.push_back(self.now);
        self.seen
            .entry(envelope.from.clone())
            .or_default()
            .insert(envelope.id.clone(), self.now);
        self.next_n += 1;
        envelope.n = self.next_n;
        envelope.time = self.now;
        account.queue.push(envelope);
        accepted()
    }

    fn ack(&mut self, r: Ack) -> Reply {
        match self.active(&r.name, &r.token) {
            Ok(account) => account.queue.retain(|e| !r.ns.contains(&e.n)),
            Err(e) => return e,
        }
        accepted()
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
        }
        self.rates.retain(|_, times| {
            times.retain(|time| time.saturating_add(clock::DAY) > now);
            !times.is_empty()
        });
        true
    }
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
    let (result, changed) = work(&mut data);
    if advanced || changed {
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
    administer(store, |data| {
        if data.allowed.get(name).is_some_and(|old| old != code) {
            data.revoke(name);
        }
        data.allowed.insert(name.into(), code.into());
    })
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
    slots: Semaphore,
    arrived: Notify,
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
                    Ok(a) if changed || expired || !a.queue.is_empty() => {
                        let messages = if changed { Vec::new() } else { a.queue.clone() };
                        Some((
                            StatusCode::OK,
                            json!(Fetched {
                                messages,
                                left: a.keys.len()
                            }),
                        ))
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
        return response(refuse(StatusCode::SERVICE_UNAVAILABLE, "too many requests"));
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
    if path == "/fetch" {
        return response(match parse(&body) {
            Ok(r) => fetch(&mailbox, r).await,
            Err(e) => e,
        });
    }
    let store = mailbox.store.clone();
    let is_send = path == "/send";
    let done = tokio::task::spawn_blocking(move || {
        transaction(&store, |data| {
            let reply = match path.as_str() {
                "/join" => parse(&body).map(|r| data.join(r)),
                "/key" => parse(&body).map(|r| data.key(r)),
                "/claim" => parse(&body).map(|r| data.claim(r)),
                "/keys" => parse(&body).map(|r| data.keys(r)),
                "/send" => parse(&body).map(|r| data.send(r)),
                "/ack" => parse(&body).map(|r| data.ack(r)),
                "/status" => parse::<Fetch>(&body).map(|r| {
                    data.active(&r.name, &r.token)
                        .map_or_else(|e| e, |_| accepted())
                }),
                _ => Err(refuse(StatusCode::NOT_FOUND, "no such call")),
            }
            .unwrap_or_else(|e| e);
            let write = reply.0.is_success() && path != "/key" && path != "/status";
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

pub fn serve(listen: &str, store: PathBuf) -> Result<()> {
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
    transaction(&store, |_| ((), false))?;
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
            slots: Semaphore::new(64),
            arrived: Notify::new(),
        });
        let app = Router::new().fallback(handle).with_state(mailbox);
        writeln!(std::io::stdout(), "listening on {bound}").map_err(store_error)?;
        std::io::stdout().flush().map_err(store_error)?;
        axum::serve(listener, app).await.map_err(store_error)
    })
}
