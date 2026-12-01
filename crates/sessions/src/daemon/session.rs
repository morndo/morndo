//! A session: one task that owns its event log, its engine, its keeper link and its subscribers.
//!
//! Everything a session does happens in this task, one message at a time: commands from clients and
//! records from the keeper. That is what makes "the first answer wins", "seqs have no gaps" and "an
//! answer is resolved exactly when it reached the process" simple to keep true.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde_json::{Value, json};
use session_api::{
    AnswerParams, ClaudeInfo, CreateParams, Engine, ErrorCode, ErrorObject, Event, EventEnvelope,
    InterruptOutcome, InterruptResult, Item, NoticeLevel, RequestId, Response, SessionInfo,
    SessionState, SubscribeMode, SubscribeResult, Timestamp,
};
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot};

use super::launch::{self, Context};
use super::outq::OutQueue;
use crate::engine::answer::{AnswerError, map_answer};
use crate::engine::claude::{ClaudeEngine, Obligation, StopPlan, Tag};
use crate::engine::pty::PtyEngine;
use crate::keeper::log::{Channel, LogReader, Record};
use crate::keeper::proto::{FromKeeper, SpawnSpec, ToKeeper};
use crate::projection::Projection;
use crate::store::eventlog::{Batch, EventLog, EventPos, KeyOutcome, LogCursor, RangeReader};
use crate::store::held::{self, Held};
use crate::store::lenient::lenient;
use crate::store::meta::{self, Meta, SessionDir};

/// The result of a command.
pub type RpcResult = Result<Value, ErrorObject>;
/// Where a command's result goes.
pub type Reply = oneshot::Sender<RpcResult>;

fn err(code: ErrorCode, message: impl Into<String>) -> ErrorObject {
    code.with(message)
}

/// One client connection, as a session sees it.
#[derive(Clone)]
pub struct ConnRef {
    /// The connection's number.
    pub id: u64,
    /// Where its lines go.
    pub out: Arc<OutQueue>,
}

/// What clients ask a session to do.
pub enum Cmd {
    /// Subscribe a connection; the actor writes the response to the connection itself so it precedes the events.
    Subscribe {
        conn: ConnRef,
        id: Option<RequestId>,
        from_seq: Option<u64>,
    },
    /// Drop a connection's subscription.
    Unsubscribe { conn_id: u64 },
    /// A replay finished feeding a connection.
    ReplayDone { conn_id: u64, generation: u64 },
    /// Older items of the conversation, oldest first.
    History {
        before: Option<String>,
        limit: usize,
        reply: Reply,
    },
    /// One item, whole.
    Item { item_id: String, reply: Reply },
    /// One open action, whole.
    Action { action_id: String, reply: Reply },
    /// A user message.
    Send {
        text: String,
        by: String,
        key: Option<String>,
        reply: Reply,
    },
    /// An answer to an action.
    Answer {
        params: AnswerParams,
        by: String,
        reply: Reply,
    },
    /// Interrupt the current turn.
    Interrupt {
        by: String,
        key: Option<String>,
        reply: Reply,
    },
    /// Change the model.
    SetModel { model: String, reply: Reply },
    /// Change the permission mode.
    SetPermissionMode { mode: String, reply: Reply },
    /// Type into a terminal.
    Input { data: Vec<u8>, reply: Reply },
    /// Resize a terminal.
    Resize { cols: u16, rows: u16, reply: Reply },
    /// Stop the process. `reason`, when set, is written into the session's history first.
    Stop {
        force: bool,
        reason: Option<String>,
        reply: Reply,
    },
    /// Start an exited session again.
    Restart {
        env: Option<BTreeMap<String, String>>,
        key: Option<String>,
        reply: Reply,
    },
    /// The first call of an idempotency key was answered (sent by the session to itself).
    KeyOutcome { key: CallKey, result: RpcResult },
    /// The incompatible keeper was asked to stop. `notice` is what the session's history should say.
    IncompatibleEnded { notice: String },
    /// Let go of the session's files (it is being removed); only an ended session accepts.
    Remove { reply: Reply },
}

/// How the daemon reaches a session.
#[derive(Clone)]
pub struct SessionHandle {
    /// The session's id.
    pub id: String,
    /// The engine.
    pub engine: Engine,
    /// The session as `session.get` reports it, kept current by the session's task.
    pub info: Arc<RwLock<SessionInfo>>,
    /// Commands to the session's task.
    pub tx: mpsc::UnboundedSender<Cmd>,
}

impl SessionHandle {
    /// The session as it is now.
    pub fn info(&self) -> SessionInfo {
        self.info.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Sends a command and waits for its result.
    pub async fn call(&self, make: impl FnOnce(Reply) -> Cmd) -> RpcResult {
        let (reply, result) = oneshot::channel();
        self.tx
            .send(make(reply))
            .map_err(|_| err(ErrorCode::NotRunning, "the session is gone"))?;
        match tokio::time::timeout(Duration::from_secs(30), result).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(err(ErrorCode::Internal, "the session dropped the request")),
            Err(_) => Err(err(
                ErrorCode::Internal,
                "the session did not answer in time",
            )),
        }
    }
}

enum KeeperMsg {
    Record {
        generation: u64,
        offset: u64,
        record: Record,
    },
    SpawnFailed {
        generation: u64,
    },
    Closed {
        generation: u64,
    },
}

struct Link {
    tx: mpsc::UnboundedSender<ToKeeper>,
}

#[allow(clippy::large_enum_variant)] // one per session, never moved around
enum Eng {
    Claude(ClaudeEngine),
    Pty(PtyEngine),
}

impl Eng {
    fn feed(&mut self, offset: u64, record: &Record, now: &Timestamp) -> Vec<Event> {
        match self {
            Eng::Claude(engine) => engine.feed(offset, record, now),
            Eng::Pty(engine) => engine.feed(record),
        }
    }

    fn checkpoint(&self) -> Value {
        match self {
            Eng::Claude(engine) => serde_json::to_value(engine.checkpoint()),
            Eng::Pty(engine) => serde_json::to_value(engine.checkpoint()),
        }
        .unwrap_or(Value::Null)
    }

    fn obligations(&self) -> Vec<Obligation> {
        match self {
            Eng::Claude(engine) => engine.obligations(),
            Eng::Pty(_) => Vec::new(),
        }
    }
}

struct Inflight {
    tag: Vec<u8>,
    data: Vec<u8>,
    reply: Option<Reply>,
    /// What the reply says once the write is in the keeper's log.
    done: Value,
    user: bool,
}

/// A command that waits until a reconnected keeper's backlog has been read, so it is not decided on an old record.
/// They are taken in the order they came: a stop that came before a message is decided before the message counts.
enum AfterCatchUp {
    Send(String, String, Option<CallKey>, Reply),
    Answer(AnswerParams, String, Option<CallKey>, Reply),
    Interrupt(String, Option<CallKey>, Reply),
}

impl AfterCatchUp {
    fn refuse(self, message: &str) {
        self.refuse_with(err(ErrorCode::NotRunning, message));
    }

    fn refuse_with(self, error: ErrorObject) {
        let (Self::Send(_, _, _, reply)
        | Self::Answer(_, _, _, reply)
        | Self::Interrupt(_, _, reply)) = self;
        let _ = reply.send(Err(error));
    }
}

/// A batch on its way to the event log, with the replies that wait for it to be there.
#[derive(Default)]
struct Job {
    events: Vec<(Timestamp, Event)>,
    cursor: Option<LogCursor>,
    durable: bool,
    force: bool,
    acks: Vec<(Reply, Value)>,
    keys: Vec<KeyOutcome>,
}

impl Job {
    /// Puts a later batch behind this one: the log takes them in order, as one write.
    fn merge(&mut self, later: Job) {
        self.events.extend(later.events);
        if later.cursor.is_some() {
            self.cursor = later.cursor;
        }
        self.durable |= later.durable;
        self.force |= later.force;
        self.acks.extend(later.acks);
        self.keys.extend(later.keys);
    }
}

/// A batch the event log refused (a full or failing disk), held whole until it takes it.
struct Stall {
    job: Job,
    pause: Duration,
    since: tokio::time::Instant,
    retry_at: tokio::time::Instant,
}

/// What a held batch puts off until it is on disk.
enum AfterStall {
    /// The keeper is gone: read its log to the end, then end the session, for this reason, if the log does not.
    LinkClosed(&'static str),
    /// An incompatible keeper was stopped; the notice is what the session's history says.
    IncompatibleEnded(String),
}

/// How many idempotency keys a session remembers; the oldest are forgotten first.
const KEYS_KEPT: usize = 4096;

/// An idempotency key and the fingerprint of the call that used it.
#[derive(Clone)]
pub struct CallKey {
    name: String,
    fingerprint: Option<String>,
}

impl CallKey {
    fn new(name: String, call: Value) -> Self {
        Self {
            name,
            fingerprint: Some(crate::engine::claude::fingerprint(&call)),
        }
    }

    fn outcome(self, value: Value) -> KeyOutcome {
        KeyOutcome {
            key: self.name,
            fingerprint: self.fingerprint,
            value,
        }
    }

    fn check(&self, first: Option<&str>) -> Result<(), ErrorObject> {
        if first.is_some() && self.fingerprint.as_deref() != first {
            return Err(super::key_reused());
        }
        Ok(())
    }
}

struct RunningKey {
    fingerprint: Option<String>,
    waiting: Vec<Reply>,
}

/// What a session's keyed calls came to: a repeat of a key answers its first outcome and does nothing again.
#[derive(Default)]
struct Keys {
    /// The first outcome of each key. `Value::Null` stands for "the session as it is now" (a restart's answer).
    done: std::collections::HashMap<String, KeyOutcome>,
    /// The keys of `done`, oldest first.
    order: VecDeque<String>,
    /// The repeats that came while their key's first call still ran: they get its outcome.
    running: std::collections::HashMap<String, RunningKey>,
}

impl Keys {
    /// Records the first outcome of a call.
    fn remember(&mut self, outcome: KeyOutcome) {
        if !self.done.contains_key(&outcome.key) {
            self.order.push_back(outcome.key.clone());
            self.done.insert(outcome.key.clone(), outcome);
            while self.order.len() > KEYS_KEPT {
                if let Some(oldest) = self.order.pop_front() {
                    self.done.remove(&oldest);
                }
            }
        }
    }
}

/// The idempotency key a client's write to the process carried, and what its call answered, read from the write's
/// tag in the keeper's log: so a write a previous daemon made records its key too.
fn written_key(record: &Record) -> Option<KeyOutcome> {
    if record.channel != Channel::Stdin {
        return None;
    }
    let tag: Value = serde_json::from_slice(&record.tag).ok()?;
    let key = tag.get("key")?.as_str()?.to_owned();
    let outcome = match tag.get("k")?.as_str()? {
        "interrupt" => stopped(InterruptOutcome::Now),
        _ => json!({}),
    };
    Some(KeyOutcome {
        key,
        fingerprint: tag
            .get("keyFingerprint")
            .and_then(Value::as_str)
            .map(str::to_owned),
        value: outcome,
    })
}

fn send_key(name: String, text: &str) -> CallKey {
    CallKey::new(name, json!(["session.send", text]))
}

fn held_key(message: &Held) -> Option<CallKey> {
    message
        .key
        .clone()
        .map(|name| send_key(name, &message.text))
}

/// The keys of held messages that will never be sent. Their sends were answered when they were held, so the keys
/// keep that answer: a repeat is not sent either, and the session's history says why.
fn answered_keys(lost: &[Held]) -> Vec<KeyOutcome> {
    lost.iter()
        .filter_map(|message| held_key(message).map(|key| key.outcome(json!({}))))
        .collect()
}

/// A write's tag as the keeper logs it, with the call's idempotency key in it when it has one. The engine reads the tag
/// as it always did; the key beside it is for [`written_key`].
fn tag_bytes(tag: &Tag, key: Option<&CallKey>) -> Vec<u8> {
    let Some(key) = key else {
        return tag.encode();
    };
    let mut value = serde_json::to_value(tag).unwrap_or(Value::Null);
    if let Some(object) = value.as_object_mut() {
        object.insert("key".to_owned(), Value::from(key.name.as_str()));
        if let Some(fingerprint) = &key.fingerprint {
            object.insert(
                "keyFingerprint".to_owned(),
                Value::from(fingerprint.as_str()),
            );
        }
    }
    serde_json::to_vec(&value).unwrap_or_default()
}

/// The first wait before a refused batch is written again; each wait doubles, up to the second.
const REWRITE_FIRST: Duration = Duration::from_millis(100);
const REWRITE_MOST: Duration = Duration::from_secs(5);

/// The answer to `session.interrupt`.
fn stopped(outcome: InterruptOutcome) -> Value {
    serde_json::to_value(InterruptResult {
        stopped: Some(outcome),
    })
    .unwrap_or(Value::Null)
}

struct Sub {
    cancelled: Arc<AtomicBool>,
    conn_id: u64,
    out: Arc<OutQueue>,
    live: bool,
    buffered: Vec<Arc<str>>,
    buffered_bytes: usize,
    generation: u64,
}

#[derive(Default)]
struct Pending {
    events: Vec<Event>,
    cursor: Option<LogCursor>,
    durable: bool,
    acks: Vec<(Reply, Value)>,
    /// The idempotency keys whose outcome this batch records.
    keys: Vec<KeyOutcome>,
    started: bool,
}

/// How many live events may wait behind a replay before its client is told to resync.
const MAX_BUFFERED: usize = 200_000;
/// How many bytes of live events may wait behind a replay: a reader that stopped cannot pin a big turn.
const MAX_BUFFERED_BYTES: usize = 32 * 1024 * 1024;
/// How many bytes of a replay may wait in a connection's queue at once.
const REPLAY_ROOM: usize = 512 * 1024;
/// How many events a replay reads at once.
const REPLAY_CHUNK: u64 = 500;
/// How many bytes a client may leave unread before its connection is closed.
pub const QUEUE_LIMIT: usize = 32 * 1024 * 1024;
const HANDSHAKE_WAIT: Duration = Duration::from_secs(30);
/// A new session's process is started when its creator first talks to it, or after this long, so that a
/// creator that subscribes right after `session.create` receives every event from seq 1.
const START_GATE: Duration = Duration::from_millis(200);

struct Actor {
    ctx: Arc<Context>,
    dir: SessionDir,
    meta: Meta,
    log: EventLog,
    projection: Projection,
    eng: Eng,
    cursor: LogCursor,
    saved_checkpoint: Value,
    info: Arc<RwLock<SessionInfo>>,
    subs: Vec<Sub>,
    link: Option<Link>,
    link_generation: u64,
    caught_up_to: u64,
    inflight: VecDeque<Inflight>,
    resolving: HashSet<String>,
    held: Vec<Held>,
    stopping: bool,
    after_catch_up: Vec<AfterCatchUp>,
    issued: HashSet<String>,
    env: BTreeMap<String, String>,
    request_counter: u64,
    restart_reply: Option<Reply>,
    start_deadline: Option<tokio::time::Instant>,
    handshake_deadline: Option<tokio::time::Instant>,
    cmd_tx: mpsc::UnboundedSender<Cmd>,
    msg_tx: mpsc::Sender<KeeperMsg>,
    /// The batch the event log refused, held until the disk takes it. Meanwhile nothing more is read from the keeper.
    stall: Option<Stall>,
    /// Why the session cannot write its record, while it cannot.
    record_error: Option<String>,
    /// What waits for the held batch to be written, in order.
    after_stall: Vec<AfterStall>,
    /// What the session's keyed calls came to.
    keys: Keys,
}

fn initial_info(meta: &Meta) -> SessionInfo {
    SessionInfo {
        session_id: meta.session_id.clone(),
        engine: meta.engine,
        title: meta.title.clone(),
        cwd: meta.cwd.clone(),
        created_at: meta.created_at.clone(),
        state: SessionState::Starting,
        last_seq: 0,
        pending_actions: 0,
        pid: None,
        exit: None,
        claude: (meta.engine == Engine::Claude).then(|| ClaudeInfo {
            model: meta.params.claude.as_ref().and_then(|c| c.model.clone()),
            permission_mode: meta
                .params
                .claude
                .as_ref()
                .and_then(|c| c.permission_mode.clone()),
        }),
        account: meta.account.clone(),
        waiting_since: None,
        record_error: None,
    }
}

/// The launch environment a restart can rebuild. Only the account's config folder is kept; a secret
/// that was in the original environment is not, and `None` means the main account.
fn launch_env(meta: &Meta) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    if let Some(dir) = &meta.claude_config_dir {
        env.insert("CLAUDE_CONFIG_DIR".into(), dir.clone());
    }
    env
}

fn resync_line(session_id: &str, last_seq: u64) -> Arc<str> {
    let params = json!({"sessionId": session_id, "lastSeq": last_seq});
    Arc::from(format!(
        r#"{{"jsonrpc":"2.0","method":"session.resync","params":{params}}}"#
    ))
}

/// Reads an item back from the event log.
fn loader(reader: &RangeReader) -> impl Fn(EventPos) -> Option<session_api::Item> + '_ {
    move |pos| match reader.read_at(pos).ok()?.event {
        Event::ItemCompleted { item } => Some(item),
        _ => None,
    }
}

fn notification_line(envelope: &EventEnvelope) -> Arc<str> {
    let params = serde_json::to_string(envelope).unwrap_or_default();
    Arc::from(format!(
        r#"{{"jsonrpc":"2.0","method":"session.event","params":{params}}}"#
    ))
}

/// Creates a session: its directory, its first event and its keeper.
pub async fn create(
    ctx: Arc<Context>,
    params: CreateParams,
    session_id: String,
    short: String,
    created_at: Timestamp,
) -> Result<SessionHandle, ErrorObject> {
    let env = params.env.clone().unwrap_or_default();
    let mut stored = params.clone();
    stored.env = None;
    let meta = Meta {
        session_id: session_id.clone(),
        engine: params.engine,
        title: params
            .title
            .clone()
            .unwrap_or_else(|| default_title(&params)),
        cwd: params.cwd.clone(),
        created_at,
        params: stored,
        env_names: env.keys().cloned().collect(),
        account: params.account.clone(),
        // The account's config folder. Every other value stays out of the record.
        claude_config_dir: env.get("CLAUDE_CONFIG_DIR").cloned(),
        run: 1,
        short,
    };
    let dir = SessionDir::new(&ctx.data_dir, &session_id);
    let internal = |e: std::io::Error| {
        err(
            ErrorCode::Internal,
            format!("cannot create the session's files: {e}"),
        )
    };
    private_dir(&dir.root).map_err(internal)?;
    meta::write(&dir, &meta).map_err(internal)?;
    let (log, _) = EventLog::open(&dir.events(), &session_id, |_| {}).map_err(internal)?;
    let eng = match meta.engine {
        Engine::Claude => Eng::Claude(ClaudeEngine::new(1)),
        Engine::Pty => Eng::Pty(PtyEngine::new()),
    };
    let info = Arc::new(RwLock::new(initial_info(&meta)));
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let (msg_tx, msg_rx) = mpsc::channel(8);
    let mut actor = Actor {
        ctx,
        dir,
        projection: Projection::new(initial_info(&meta)),
        meta,
        log,
        saved_checkpoint: Value::Null,
        cursor: LogCursor { run: 1, offset: 0 },
        eng,
        info: info.clone(),
        subs: Vec::new(),
        link: None,
        link_generation: 0,
        caught_up_to: 0,
        inflight: VecDeque::new(),
        resolving: HashSet::new(),
        held: Vec::new(),
        stopping: false,
        after_catch_up: Vec::new(),
        issued: HashSet::new(),
        env,
        request_counter: 0,
        restart_reply: None,
        start_deadline: None,
        handshake_deadline: None,
        cmd_tx: cmd_tx.clone(),
        msg_tx,
        stall: None,
        record_error: None,
        after_stall: Vec::new(),
        keys: Keys::default(),
    };
    let engine = actor.meta.engine;
    actor.start_deadline = Some(tokio::time::Instant::now() + START_GATE);
    tokio::spawn(actor.run(cmd_rx, msg_rx));
    Ok(SessionHandle {
        id: session_id,
        engine,
        info,
        tx: cmd_tx,
    })
}

fn default_title(params: &CreateParams) -> String {
    match params.engine {
        Engine::Claude => "claude session".to_owned(),
        Engine::Pty => params
            .pty
            .as_ref()
            .and_then(|p| p.command.first())
            .map_or_else(
                || "terminal".to_owned(),
                |c| c.rsplit('/').next().unwrap_or(c).to_owned(),
            ),
    }
}

fn private_dir(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

/// The start of the error for a keeper whose protocol this daemon cannot adopt.
const INCOMPATIBLE: &str = "incompatible";

/// Why connecting to a keeper did not end with a live link.
enum ConnectError {
    /// The keeper is gone, or its hello could not be read. The message is safe to show.
    Failed(String),
    /// The hello names another protocol. `stream` is positioned just after that hello, so the frozen Stop
    /// is the next thing written. The pid in the hello has already been discarded.
    Incompatible { stream: UnixStream, message: String },
}

/// Brings a session back from its directory after a daemon restart.
pub async fn recover(ctx: Arc<Context>, dir: SessionDir) -> anyhow::Result<SessionHandle> {
    let meta = meta::read(&dir)?;
    let mut projection = Projection::new(initial_info(&meta));
    let (log, recovered) =
        EventLog::open_indexed(&dir.events(), &meta.session_id, |envelope, pos| {
            projection.apply_at(envelope, Some(pos))
        })?;
    let cursor = recovered.cursor.unwrap_or(LogCursor {
        run: meta.run,
        offset: 0,
    });
    // A checkpoint part a later runtime wrote keeps its starting value, as an unreadable line is skipped: the session
    // lives on under this runtime (PLAN S30).
    let (eng, unknown_parts) = match (meta.engine, recovered.checkpoint.as_ref()) {
        (Engine::Claude, Some(cp)) => {
            let base = ClaudeEngine::new(cursor.run).checkpoint().clone();
            let (cp, unknown) = lenient(cp, base);
            (Eng::Claude(ClaudeEngine::restore(cp)), unknown)
        }
        (Engine::Claude, None) => (Eng::Claude(ClaudeEngine::new(cursor.run)), Vec::new()),
        (Engine::Pty, Some(cp)) => {
            let (cp, unknown) = lenient(cp, PtyEngine::new().checkpoint().clone());
            (Eng::Pty(PtyEngine::restore(cp)), unknown)
        }
        (Engine::Pty, None) => (Eng::Pty(PtyEngine::new()), Vec::new()),
    };
    let mut later = Vec::new();
    if recovered.unreadable > 0 {
        later.push(format!("{} line(s) of its event log", recovered.unreadable));
    }
    if !unknown_parts.is_empty() {
        later.push(format!("its checkpoint's {}", unknown_parts.join(", ")));
    }
    if !later.is_empty() {
        crate::log!(
            "sessiond: session {}: {} came from a later runtime; they stay on disk and are skipped",
            meta.session_id,
            later.join(" and ")
        );
    }
    let held_messages = held::load(&dir);
    // the keyed calls a previous daemon answered: in the log with what they did, or held for the handshake
    let mut keys = Keys::default();
    for outcome in recovered.keys {
        keys.remember(outcome);
    }
    for message in &held_messages {
        if let Some(key) = held_key(message) {
            keys.remember(key.outcome(json!({})));
        }
    }
    let info = Arc::new(RwLock::new(projection.info()));
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let (msg_tx, msg_rx) = mpsc::channel(8);
    let id = meta.session_id.clone();
    let engine = meta.engine;
    let env = launch_env(&meta);
    let mut actor = Actor {
        ctx,
        dir,
        meta,
        log,
        projection,
        eng,
        cursor,
        saved_checkpoint: recovered.checkpoint.unwrap_or(Value::Null),
        info: info.clone(),
        subs: Vec::new(),
        link: None,
        link_generation: 0,
        caught_up_to: 0,
        inflight: VecDeque::new(),
        resolving: HashSet::new(),
        held: held_messages,
        stopping: false,
        after_catch_up: Vec::new(),
        issued: HashSet::new(),
        env,
        request_counter: 0,
        restart_reply: None,
        start_deadline: None,
        handshake_deadline: None,
        cmd_tx: cmd_tx.clone(),
        msg_tx,
        stall: None,
        record_error: None,
        after_stall: Vec::new(),
        keys,
    };
    actor.reattach().await;
    tokio::spawn(actor.run(cmd_rx, msg_rx));
    Ok(SessionHandle {
        id,
        engine,
        info,
        tx: cmd_tx,
    })
}

impl Actor {
    fn state(&self) -> SessionState {
        self.projection.info().state
    }

    fn is_final(&self) -> bool {
        matches!(self.state(), SessionState::Exited | SessionState::Failed)
    }

    async fn run(
        mut self,
        mut commands: mpsc::UnboundedReceiver<Cmd>,
        mut messages: mpsc::Receiver<KeeperMsg>,
    ) {
        loop {
            let deadline = self.handshake_deadline;
            let gate = self.start_deadline;
            let rewrite = self.stall.as_ref().map(|stall| stall.retry_at);
            tokio::select! {
                () = async { match gate { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } } => {
                    self.start_now().await;
                }
                command = commands.recv() => {
                    let Some(command) = command else { break };
                    if !self.command(command).await {
                        break;
                    }
                }
                () = async { match rewrite { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } } => {
                    self.rewrite();
                }
                // while a batch is held, nothing more is taken from the keeper: its records wait in its log
                message = messages.recv(), if rewrite.is_none() => {
                    let Some(first) = message else { break };
                    let mut batch = vec![first];
                    while batch.len() < 256 {
                        match messages.try_recv() {
                            Ok(more) => batch.push(more),
                            Err(_) => break,
                        }
                    }
                    self.keeper_messages(batch).await;
                }
                () = async { match deadline { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } }, if rewrite.is_none() => {
                    self.handshake_deadline = None;
                    self.answer_restart();
                    if !self.held.is_empty() {
                        let lost = std::mem::take(&mut self.held);
                        let _ = held::save(&self.dir, &[]);
                        let notice = Event::Notice {
                            level: NoticeLevel::Error,
                            text: format!("{} message(s) were never sent: the agent did not finish its handshake", lost.len()),
                        };
                        self.commit(Pending { events: vec![notice], keys: answered_keys(&lost), ..Pending::default() }, false);
                    }
                }
            }
        }
    }

    // ---- starting a run

    async fn start_now(&mut self) {
        if self.start_deadline.take().is_some() {
            self.begin_run(false).await;
        }
    }

    /// Starts the keeper and the process for the current run.
    async fn begin_run(&mut self, resume: bool) {
        let run = self.meta.run;
        let run_dir = self.dir.run(run);
        let socket = launch::keeper_socket(&self.ctx.run_dir, &self.meta.short, run);
        let base = self.ctx.login.base().await;
        // Resolved on the login environment, before the session's own variables are applied.
        // Those choose nothing the daemon executes, and the not-found error must not name them.
        let claude_bin = if self.meta.engine == Engine::Claude {
            match super::login::find_agent(self.ctx.claude_bin.as_deref(), &base) {
                Ok(path) => path,
                Err(message) => {
                    self.fail_start(&message);
                    return;
                }
            }
        } else {
            PathBuf::new()
        };
        let env = super::login::with_session(base, &self.env);
        let resume_id = self
            .meta
            .params
            .claude
            .as_ref()
            .and_then(|c| c.resume.clone());
        let resume = resume || resume_id.is_some();
        let spec = launch::spawn_spec(
            &self.meta.params,
            &self.meta.session_id,
            resume,
            &claude_bin,
            env,
        );
        if let Err(error) =
            launch::launch_keeper(&self.ctx, &self.meta.short, run, &run_dir, &socket).await
        {
            self.fail_start(&format!("cannot start the keeper: {error}"));
            return;
        }
        match self.connect(&socket, 0, Some(spec)).await {
            Ok(()) => {}
            Err(ConnectError::Failed(message)) => self.fail_start(&message),
            Err(ConnectError::Incompatible { stream, message }) => {
                // A keeper this daemon just started speaks its own protocol. If it does not, stop it
                // the same way and fail the run; the session is not left waiting on it.
                self.ask_keeper_to_stop(stream, message.clone(), false);
                self.fail_start(&message);
            }
        }
    }

    /// Sends the frozen Stop on `stream` and waits, off this task, for the keeper to end. When `end_session`
    /// is set, the session ends once that wait is over. The daemon keeps answering other calls meanwhile,
    /// and this keeper is sent nothing else.
    fn ask_keeper_to_stop(&self, stream: UnixStream, message: String, end_session: bool) {
        let socket = launch::keeper_socket(&self.ctx.run_dir, &self.meta.short, self.cursor.run);
        let mode = self.ctx.launch;
        let short = self.meta.short.clone();
        let run = self.cursor.run;
        let tx = self.cmd_tx.clone();
        tokio::spawn(async move {
            let outcome =
                launch::stop_incompatible_keeper(stream, &socket, mode, &short, run).await;
            if end_session {
                let notice = format!(
                    "the session's keeper is incompatible with this daemon ({message}); {outcome}"
                );
                let _ = tx.send(Cmd::IncompatibleEnded { notice });
            }
        });
    }

    /// Records that the process could not be started.
    fn fail_start(&mut self, message: &str) {
        let record = Record::new(Channel::Error, vec![], message.as_bytes().to_vec());
        let before = self.cursor;
        let mut pending = Pending::default();
        self.absorb(before.offset, &record, &mut pending, false);
        // the record is not in any keeper log: it takes no room in one
        self.cursor = before;
        pending.cursor = Some(before);
        pending.started = true;
        self.commit(pending, true);
    }

    /// Connects to a keeper's socket, optionally starts its program, and subscribes from `from`.
    async fn connect(
        &mut self,
        socket: &std::path::Path,
        from: u64,
        spec: Option<SpawnSpec>,
    ) -> Result<(), ConnectError> {
        let mut stream = None;
        for _ in 0..100 {
            match UnixStream::connect(socket).await {
                Ok(s) => {
                    stream = Some(s);
                    break;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
        let mut stream = stream.ok_or_else(|| {
            ConnectError::Failed(format!(
                "the keeper's socket {} never came up",
                socket.display()
            ))
        })?;
        let fresh = spec.is_some();
        let hello =
            tokio::time::timeout(Duration::from_secs(5), FromKeeper::read_from(&mut stream))
                .await
                .map_err(|_| ConnectError::Failed("the keeper did not say hello".to_owned()))?
                .map_err(|e| {
                    ConnectError::Failed(format!("the keeper's hello was unreadable: {e}"))
                })?;
        let Some(FromKeeper::Hello {
            spawned, version, ..
        }) = hello
        else {
            return Err(ConnectError::Failed("the keeper hung up".into()));
        };
        if !crate::keeper::proto::compatible(&version) {
            // The pid in the hello is dropped here on purpose: this daemon never signals it.
            return Err(ConnectError::Incompatible {
                stream,
                message: format!(
                    "{INCOMPATIBLE} keeper protocol {version}: this daemon ({}) speaks keeper protocol {}",
                    crate::VERSION,
                    crate::keeper::proto::KEEPER_PROTOCOL
                ),
            });
        }
        match (spec, spawned) {
            (Some(spec), false) => ToKeeper::Spawn(spec)
                .write_to(&mut stream)
                .await
                .map_err(|e| ConnectError::Failed(e.to_string()))?,
            (Some(_), true) => {
                return Err(ConnectError::Failed(
                    "the keeper already runs a program".into(),
                ));
            }
            (None, false) => {
                return Err(ConnectError::Failed(
                    "the daemon restarted before the program was started".into(),
                ));
            }
            (None, true) => {}
        }
        // the barrier: where the keeper's log ends once everything a dead daemon sent has been logged
        let mut caught_up_to = 0;
        if !fresh {
            ToKeeper::End
                .write_to(&mut stream)
                .await
                .map_err(|e| ConnectError::Failed(e.to_string()))?;
            caught_up_to = loop {
                let frame = tokio::time::timeout(
                    Duration::from_secs(10),
                    FromKeeper::read_from(&mut stream),
                )
                .await
                .map_err(|_| {
                    ConnectError::Failed("the keeper did not answer the barrier".to_owned())
                })?
                .map_err(|e| {
                    ConnectError::Failed(format!("the keeper's answer was unreadable: {e}"))
                })?;
                match frame {
                    Some(FromKeeper::End { offset }) => break offset,
                    Some(_) => continue,
                    None => {
                        return Err(ConnectError::Failed(
                            "the keeper hung up at the barrier".into(),
                        ));
                    }
                }
            };
        }
        ToKeeper::Subscribe { from }
            .write_to(&mut stream)
            .await
            .map_err(|e| ConnectError::Failed(e.to_string()))?;
        self.link_generation += 1;
        let generation = self.link_generation;
        let (mut reader, mut writer) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<ToKeeper>();
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if frame.write_to(&mut writer).await.is_err() {
                    break;
                }
            }
            let _ = writer.shutdown().await;
        });
        let messages = self.msg_tx.clone();
        tokio::spawn(async move {
            loop {
                match FromKeeper::read_from(&mut reader).await {
                    Ok(Some(FromKeeper::Record { offset, record })) => {
                        if messages
                            .send(KeeperMsg::Record {
                                generation,
                                offset,
                                record,
                            })
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    Ok(Some(FromKeeper::SpawnFailed { .. })) => {
                        if messages
                            .send(KeeperMsg::SpawnFailed { generation })
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    Ok(Some(FromKeeper::Hello { .. } | FromKeeper::End { .. })) => {}
                    Ok(None) | Err(_) => {
                        let _ = messages.send(KeeperMsg::Closed { generation }).await;
                        return;
                    }
                }
            }
        });
        self.link = Some(Link { tx });
        self.caught_up_to = caught_up_to;
        self.settle();
        Ok(())
    }

    /// After a daemon restart: find the keeper again and read on from the cursor, or from its log file.
    async fn reattach(&mut self) {
        if matches!(self.state(), SessionState::Exited | SessionState::Failed) {
            return;
        }
        let socket = launch::keeper_socket(&self.ctx.run_dir, &self.meta.short, self.cursor.run);
        let mut tries = 0;
        loop {
            match self.connect_existing(&socket).await {
                Ok(()) => return,
                // A keeper of another protocol cannot be adopted, and asking again will not change what it says.
                // Stop it, off this task, and end the session only once it is gone or the wait has run out.
                Err(ConnectError::Incompatible { stream, message }) => {
                    crate::log!("sessiond: session {}: {message}", self.meta.session_id);
                    self.ask_keeper_to_stop(stream, message, true);
                    return;
                }
                Err(ConnectError::Failed(message)) if tries >= 2 || !socket.exists() => {
                    crate::log!("sessiond: session {}: {message}", self.meta.session_id);
                    break;
                }
                Err(_) => {
                    tries += 1;
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
        // no keeper answers: what its log holds is all there will be
        self.keeper_gone("the process's keeper is gone and left no exit record");
    }

    async fn connect_existing(&mut self, socket: &std::path::Path) -> Result<(), ConnectError> {
        let from = self.cursor.offset;
        self.connect(socket, from, None).await
    }

    /// Ends the session for a keeper that cannot say how its process ended: as failed when the process never
    /// started, otherwise as exited with no code. The records made up here take no room in the keeper's log.
    fn synthetic_end(&mut self, why: &str, in_history: bool) {
        let started = match &self.eng {
            Eng::Claude(e) => e.checkpoint().started,
            Eng::Pty(e) => e.checkpoint().started,
        };
        let record = if started {
            Record::new(
                Channel::Exit,
                vec![],
                br#"{"code":null,"signal":null}"#.to_vec(),
            )
        } else {
            Record::new(Channel::Error, vec![], why.as_bytes().to_vec())
        };
        let before = self.cursor;
        let mut pending = Pending::default();
        if started {
            pending.events.push(Event::Notice {
                level: NoticeLevel::Error,
                text: why.to_owned(),
            });
            if in_history {
                // a note in the conversation too, where a person reading it will find why the session ended
                pending.events.push(Event::ItemCompleted {
                    item: Item::Notice {
                        item_id: format!("keeper:{}", self.cursor.run),
                        text: why.to_owned(),
                        by: None,
                        parent_tool_use_id: None,
                        truncated: false,
                    },
                });
            }
        }
        self.absorb(before.offset, &record, &mut pending, false);
        self.cursor = before;
        pending.cursor = Some(before);
        self.commit(pending, true);
    }

    fn catch_up_from_file(&mut self) {
        let path = self.dir.run(self.cursor.run).join("out.log");
        let Ok(mut reader) = LogReader::open(&path) else {
            return;
        };
        // a held batch stops the reading: the rest waits in the file until the batch is on disk
        while self.stall.is_none() {
            let mut pending = Pending::default();
            let mut count = 0;
            while count < 256 {
                match reader.next(self.cursor.offset) {
                    Ok(Some((record, next))) => {
                        let offset = self.cursor.offset;
                        self.absorb(offset, &record, &mut pending, true);
                        debug_assert_eq!(self.cursor.offset, next);
                        count += 1;
                    }
                    _ => break,
                }
            }
            if count == 0 {
                break;
            }
            self.commit(pending, false);
        }
    }

    // ---- records from the keeper

    async fn keeper_messages(&mut self, messages: Vec<KeeperMsg>) {
        let mut pending = Pending::default();
        let mut closed = false;
        let mut failed = false;
        for message in messages {
            match message {
                KeeperMsg::Record {
                    generation,
                    offset,
                    record,
                } if generation == self.link_generation => {
                    self.absorb(offset, &record, &mut pending, false);
                }
                KeeperMsg::SpawnFailed { generation } if generation == self.link_generation => {
                    failed = true
                }
                KeeperMsg::Closed { generation } if generation == self.link_generation => {
                    closed = true
                }
                _ => {}
            }
        }
        self.commit(pending, false);
        let _ = failed; // the keeper logged why; the record reaches the engine like any other
        if closed {
            self.link_closed();
        }
    }

    /// Feeds one keeper record to the engine and gathers what follows from it.
    fn absorb(&mut self, offset: u64, record: &Record, pending: &mut Pending, from_file: bool) {
        if offset < self.cursor.offset {
            return;
        }
        let now = Timestamp::now();
        if record.channel == Channel::Stdin
            && self
                .inflight
                .front()
                .is_some_and(|f| f.tag == record.tag && f.data == record.data)
            && let Some(flight) = self.inflight.pop_front()
            && let Some(reply) = flight.reply
        {
            pending.acks.push((reply, flight.done));
        }
        if record.channel == Channel::Start {
            pending.started = true;
        }
        if record.channel == Channel::CloseStdin {
            // the input is closed: what was sent but not logged will never be, and nothing more is taken
            for flight in self.inflight.drain(..) {
                if let Some(reply) = flight.reply {
                    let _ = reply.send(Err(err(ErrorCode::NotRunning, "the session is stopping")));
                }
            }
            self.resolving.clear();
        }
        let events = self.eng.feed(offset, record, &now);
        if events.iter().any(|e| {
            matches!(
                e,
                Event::ActionRequested { .. } | Event::ActionResolved { .. } | Event::Exited { .. }
            )
        }) {
            pending.durable = true;
        }
        pending.events.extend(events);
        // a keyed call's write reached the process: its key is kept with what that write made
        if let Some(keyed) = written_key(record) {
            pending.keys.push(keyed);
        }
        let next = offset + record.encode().len() as u64;
        self.cursor.offset = next;
        pending.cursor = Some(self.cursor);
        let _ = from_file;
    }

    /// Writes a batch to the log, folds it into the projection and tells subscribers. A batch the log refuses (a full
    /// or failing disk) is held whole: nothing it carries is answered as done, nothing more is read from the keeper,
    /// and it is written again, with a growing pause, until the disk takes it. A later batch waits behind it.
    fn commit(&mut self, pending: Pending, force: bool) {
        let now = Timestamp::now();
        let job = Job {
            events: pending
                .events
                .into_iter()
                .map(|e| (now.clone(), e))
                .collect(),
            cursor: pending.cursor,
            durable: pending.durable,
            force,
            acks: pending.acks,
            keys: pending.keys,
        };
        if let Some(stall) = &mut self.stall {
            stall.job.merge(job);
            return;
        }
        self.write_job(job);
    }

    fn write_job(&mut self, mut job: Job) {
        let checkpoint = self.eng.checkpoint();
        let checkpoint_changed = checkpoint != self.saved_checkpoint;
        let mut written = Vec::new();
        if !job.events.is_empty() || checkpoint_changed || job.force || !job.keys.is_empty() {
            let mut batch = Batch {
                events: std::mem::take(&mut job.events),
                cursor: job.cursor,
                checkpoint: checkpoint_changed.then(|| checkpoint.clone()),
                durable: job.durable,
            };
            match self.log.append_keyed(&mut batch, &job.keys) {
                Ok(appended) => {
                    self.saved_checkpoint = checkpoint;
                    written.reserve(appended.len());
                    for (envelope, pos) in appended {
                        self.projection.apply_at(&envelope, Some(pos));
                        written.push(envelope);
                    }
                }
                Err(error) => {
                    job.events = batch.events;
                    self.hold(job, &error);
                    return;
                }
            }
        }
        if self.record_error.take().is_some() {
            crate::log!(
                "sessiond: session {}: the event log takes writes again; the session carries on",
                self.meta.session_id
            );
        }
        self.publish_info();
        self.publish(&written);
        self.after_write(job.acks, job.keys, &written);
    }

    /// Keeps a batch the log refused, and says why in the session's record.
    fn hold(&mut self, job: Job, error: &std::io::Error) {
        let why = format!("the session cannot write its record: {error}");
        if self.record_error.is_none() {
            crate::log!(
                "sessiond: session {}: {why}; holding {} event(s), and trying again until the disk takes them",
                self.meta.session_id,
                job.events.len()
            );
            // a message, answer or stop that waited for a keeper's backlog is not carried out while nothing can be
            // recorded: it is refused, and nothing was sent
            for command in std::mem::take(&mut self.after_catch_up) {
                command.refuse_with(err(ErrorCode::Internal, format!("{why}; nothing was sent")));
            }
        }
        self.record_error = Some(why);
        let since = tokio::time::Instant::now();
        self.stall = Some(Stall {
            job,
            pause: REWRITE_FIRST,
            since,
            retry_at: since + REWRITE_FIRST,
        });
        self.publish_info();
    }

    /// Writes the held batch again. Once it is on disk, what waited for it goes on, in order.
    fn rewrite(&mut self) {
        let Some(Stall {
            job, pause, since, ..
        }) = self.stall.take()
        else {
            return;
        };
        // The keeper can have answered already, but we could not read that answer during the hold.
        if let Some(deadline) = &mut self.handshake_deadline {
            *deadline += since.elapsed();
        }
        self.write_job(job);
        if let Some(stall) = &mut self.stall {
            stall.pause = (pause * 2).min(REWRITE_MOST);
            stall.retry_at = tokio::time::Instant::now() + stall.pause;
            return;
        }
        while self.stall.is_none() && !self.after_stall.is_empty() {
            match self.after_stall.remove(0) {
                AfterStall::LinkClosed(why) => self.keeper_gone(why),
                AfterStall::IncompatibleEnded(notice) => self.incompatible_ended(notice),
            }
        }
    }

    /// Starts a call that may carry an idempotency key. A key seen before is answered here with its first outcome, or
    /// waits for its first call still running, and `None` comes back: nothing more is done. Otherwise the call goes on
    /// with the reply to hand it, which records its outcome under the key once it is answered.
    fn keyed(&mut self, key: Option<CallKey>, reply: Reply) -> Option<(Option<CallKey>, Reply)> {
        let Some(key) = key else {
            return Some((None, reply));
        };
        if let Some(running) = self.keys.running.get_mut(&key.name) {
            match key.check(running.fingerprint.as_deref()) {
                Ok(()) => running.waiting.push(reply),
                Err(error) => {
                    let _ = reply.send(Err(error));
                }
            }
            return None;
        }
        if let Some(outcome) = self.first_outcome(Some(&key)) {
            let _ = reply.send(outcome);
            return None;
        }
        self.keys.running.insert(
            key.name.clone(),
            RunningKey {
                fingerprint: key.fingerprint.clone(),
                waiting: Vec::new(),
            },
        );
        let (inner, answered) = oneshot::channel();
        let commands = self.cmd_tx.clone();
        let named = key.clone();
        tokio::spawn(async move {
            let result = answered.await.unwrap_or_else(|_| {
                Err(err(ErrorCode::Internal, "the session dropped the request"))
            });
            let _ = reply.send(result.clone());
            let _ = commands.send(Cmd::KeyOutcome { key: named, result });
        });
        Some((Some(key), inner))
    }

    /// What a key's first call answered, when the session has it: `Value::Null` (a restart) answers the session as it
    /// is now.
    fn first_outcome(&self, key: Option<&CallKey>) -> Option<RpcResult> {
        let key = key?;
        let outcome = self.keys.done.get(&key.name)?;
        Some(key.check(outcome.fingerprint.as_deref()).map(|()| {
            if outcome.value.is_null() {
                json!({"session": self.projection.info()})
            } else {
                outcome.value.clone()
            }
        }))
    }

    /// Answers a keyed call whose outcome is known at once, once the key and that outcome are on disk.
    fn answer_keyed(&mut self, key: Option<CallKey>, reply: Reply, outcome: Value) {
        match key {
            None => {
                let _ = reply.send(Ok(outcome));
            }
            Some(key) => self.commit(
                Pending {
                    keys: vec![key.outcome(outcome.clone())],
                    acks: vec![(reply, outcome)],
                    ..Pending::default()
                },
                false,
            ),
        }
    }

    /// Refuses a call that acts on the session while its record cannot be written: nothing is done.
    fn require_record(&self) -> Result<(), ErrorObject> {
        match &self.record_error {
            Some(why) => Err(err(ErrorCode::Internal, format!("{why}; nothing was done"))),
            None => Ok(()),
        }
    }

    /// The session as `session.get` reports it: its projection, and whether its record can be written.
    fn publish_info(&self) {
        let mut info = self.projection.info();
        info.record_error = self.record_error.clone();
        *self.info.write().unwrap_or_else(|e| e.into_inner()) = info;
    }

    /// What follows from a batch once it is on disk: the replies that waited for it, and the session's next steps.
    fn after_write(
        &mut self,
        acks: Vec<(Reply, Value)>,
        keys: Vec<KeyOutcome>,
        written: &[EventEnvelope],
    ) {
        for (reply, done) in acks {
            let _ = reply.send(Ok(done));
        }
        // the keys are on disk now, with what their calls did: their repeats get that
        for outcome in keys {
            self.keys.remember(outcome);
        }
        self.resolving
            .retain(|id| self.projection.pending().iter().any(|a| &a.action_id == id));
        let is_claude = matches!(self.eng, Eng::Claude(_));
        let up = written.iter().any(|e| {
            if is_claude {
                matches!(e.event, Event::ClaudeReady { .. })
            } else {
                matches!(e.event, Event::Started { .. })
            }
        });
        if up {
            self.answer_restart();
        }
        let exited = written
            .iter()
            .any(|e| matches!(e.event, Event::Exited { .. }));
        if exited || self.is_final() {
            let lost = std::mem::take(&mut self.held);
            let _ = held::save(&self.dir, &[]);
            if !lost.is_empty() {
                let notice = Event::Notice {
                    level: NoticeLevel::Error,
                    text: format!(
                        "{} message(s) were never sent: the session ended first",
                        lost.len()
                    ),
                };
                self.commit(
                    Pending {
                        events: vec![notice],
                        keys: answered_keys(&lost),
                        ..Pending::default()
                    },
                    false,
                );
            }
            self.ended();
        }
        self.release_held();
        self.settle();
    }

    fn publish(&mut self, envelopes: &[EventEnvelope]) {
        if self.subs.is_empty() {
            return;
        }
        let last = self.log.last_seq();
        let session_id = self.meta.session_id.clone();
        for envelope in envelopes {
            let line = notification_line(envelope);
            self.subs.retain_mut(|sub| {
                if sub.out.is_closed() {
                    sub.cancelled.store(true, Ordering::SeqCst);
                    return false;
                }
                if sub.live {
                    return sub.out.push_tagged(line.clone(), sub.generation);
                }
                sub.buffered_bytes += line.len();
                sub.buffered.push(line.clone());
                if sub.buffered.len() < MAX_BUFFERED && sub.buffered_bytes < MAX_BUFFERED_BYTES {
                    return true;
                }
                // too far behind a replay to catch up: say so, then end the subscription
                sub.cancelled.store(true, Ordering::SeqCst);
                sub.out.purge(sub.generation);
                sub.out.push(resync_line(&session_id, last));
                false
            });
        }
    }

    /// The process is over: nothing more can be written to it.
    /// Everything that belonged to the previous run of the process is dropped in one place, so a restart cannot
    /// leave part of the old run behind (a session that reads idle yet refuses messages as "stopping").
    fn reset_for_new_run(&mut self) {
        self.link = None;
        self.stopping = false;
        self.issued.clear();
        self.resolving.clear();
        self.handshake_deadline = None;
        for flight in self.inflight.drain(..) {
            if let Some(reply) = flight.reply {
                let _ = reply.send(Err(err(ErrorCode::NotRunning, "the session was restarted")));
            }
        }
        for command in std::mem::take(&mut self.after_catch_up) {
            command.refuse("the session was restarted");
        }
    }

    fn ended(&mut self) {
        self.link = None;
        self.stopping = false;
        self.handshake_deadline = None;
        for flight in self.inflight.drain(..) {
            if let Some(reply) = flight.reply {
                let _ = reply.send(Err(err(ErrorCode::NotRunning, "the session ended")));
            }
        }
        for command in std::mem::take(&mut self.after_catch_up) {
            command.refuse("the session ended");
        }
        self.resolving.clear();
        self.answer_restart();
    }

    fn answer_restart(&mut self) {
        if let Some(reply) = self.restart_reply.take() {
            let _ = reply.send(Ok(json!({"session": self.projection.info()})));
        }
    }

    /// The keeper hung up. Anything it logged but did not stream is read from its file; if the process is
    /// still not known to have ended, the keeper died with it.
    fn link_closed(&mut self) {
        self.keeper_gone("the process's keeper went away without an exit record");
    }

    /// No keeper answers: its log is read to the end, and a session the log does not end is ended for `why`. While a
    /// batch is held this waits for it, since the end is decided only on what is on disk.
    fn keeper_gone(&mut self, why: &'static str) {
        self.link = None;
        self.catch_up_from_file();
        if self.stall.is_some() {
            self.after_stall.push(AfterStall::LinkClosed(why));
            return;
        }
        if !self.is_final() {
            self.synthetic_end(why, false);
        }
        self.ended();
    }

    /// An incompatible keeper was stopped: what it logged meanwhile is read, then the session ends, unless that log
    /// ended it already. While a batch is held this waits for it.
    fn incompatible_ended(&mut self, notice: String) {
        if self.stall.is_none() {
            self.catch_up_from_file();
        }
        if self.stall.is_some() {
            self.after_stall.push(AfterStall::IncompatibleEnded(notice));
            return;
        }
        // a session already ended by that log does not grow a second exit
        if !matches!(self.state(), SessionState::Exited | SessionState::Failed) {
            self.synthetic_end(&notice, true);
        }
    }

    /// Writes what the process is owed once everything it already has has been read.
    fn settle(&mut self) {
        // nothing more goes to the process while a batch is held: it follows from what is on disk
        if self.stall.is_some() {
            return;
        }
        if self.link.is_none() || self.cursor.offset < self.caught_up_to {
            return;
        }
        if !self.has_unrecorded_send()
            && let Eng::Claude(engine) = &mut self.eng
            && !engine.turn_running()
        {
            // An in-flight send that never made the keeper log cannot be recovered with its stop.
            engine.clear_deferred_interrupt();
        }
        let owed = self.eng.obligations();
        let keys: HashSet<String> = owed.iter().map(|o| format!("{o:?}")).collect();
        self.issued.retain(|key| keys.contains(key));
        for obligation in owed {
            if self.stopping && matches!(obligation, Obligation::Interrupt { .. }) {
                continue;
            }
            let key = format!("{obligation:?}");
            if self.issued.contains(&key) {
                continue;
            }
            let (tag, line) = obligation.line();
            self.issued.insert(key);
            if matches!(obligation, Obligation::Initialize { .. }) {
                self.handshake_deadline = Some(tokio::time::Instant::now() + HANDSHAKE_WAIT);
            }
            self.write(tag, line, None);
        }
        self.flush_after_catch_up();
        self.release_held();
    }

    /// Whether everything the keeper had logged when the link was made has been read.
    fn caught_up(&self) -> bool {
        self.link.is_none() || self.cursor.offset >= self.caught_up_to
    }

    fn has_unrecorded_send(&self) -> bool {
        !self.held.is_empty() || self.inflight.iter().any(|flight| flight.user)
    }

    /// Takes the messages, answers and stops that waited for the catch-up after a restart, in the order they came.
    fn flush_after_catch_up(&mut self) {
        if self.after_catch_up.is_empty() || !self.caught_up() {
            return;
        }
        for command in std::mem::take(&mut self.after_catch_up) {
            match command {
                AfterCatchUp::Send(text, by, key, reply) => self.send(text, by, key, reply),
                AfterCatchUp::Answer(params, by, key, reply) => self.answer(params, by, key, reply),
                AfterCatchUp::Interrupt(by, key, reply) => self.interrupt(by, key, reply),
            }
        }
    }

    fn release_held(&mut self) {
        let ready = matches!(&self.eng, Eng::Claude(e) if e.checkpoint().ready);
        if self.stall.is_some() || !ready || self.held.is_empty() || !self.caught_up() {
            return;
        }
        self.handshake_deadline = None;
        let waiting = std::mem::take(&mut self.held);
        for message in waiting {
            // one a previous daemon already wrote is not written again
            if matches!(&self.eng, Eng::Claude(e) if e.has_sent(&message.uuid)) {
                continue;
            }
            let key = held_key(&message);
            self.write_user(
                &message.text,
                message.by,
                Some(message.uuid),
                key.as_ref(),
                None,
            );
        }
        let _ = held::save(&self.dir, &self.held);
    }

    // ---- writing to the process

    fn write(&mut self, tag: Tag, line: String, reply: Option<Reply>) {
        self.write_answering(tag, line, reply, json!({}), None);
    }

    /// Writes to the process; `reply`, once the write is in the keeper's log, gets `done`. A call's idempotency `key`
    /// goes into the write's tag, so the keeper's log holds it with what reached the process.
    fn write_answering(
        &mut self,
        tag: Tag,
        line: String,
        reply: Option<Reply>,
        done: Value,
        key: Option<&CallKey>,
    ) {
        let Some(link) = &self.link else {
            if let Some(reply) = reply {
                let _ = reply.send(Err(err(
                    ErrorCode::NotRunning,
                    "the session is not running",
                )));
            }
            return;
        };
        let user = matches!(tag, Tag::User { .. });
        let (tag, data) = (tag_bytes(&tag, key), line.into_bytes());
        self.inflight.push_back(Inflight {
            tag: tag.clone(),
            data: data.clone(),
            reply,
            done,
            user,
        });
        if link.tx.send(ToKeeper::Write { tag, data }).is_err()
            && let Some(flight) = self.inflight.pop_back()
            && let Some(reply) = flight.reply
        {
            let _ = reply.send(Err(err(
                ErrorCode::NotRunning,
                "the session is not running",
            )));
        }
    }

    fn write_user(
        &mut self,
        text: &str,
        by: String,
        uuid: Option<String>,
        key: Option<&CallKey>,
        reply: Option<Reply>,
    ) {
        let uuid = uuid.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let frame = json!({"type": "user", "uuid": uuid,
            "message": {"role": "user", "content": text}, "parent_tool_use_id": null, "session_id": ""});
        let line = format!("{frame}\n");
        self.write_answering(Tag::User { by: Some(by) }, line, reply, json!({}), key);
    }

    fn next_request_id(&mut self, prefix: &str) -> String {
        self.request_counter += 1;
        format!("{prefix}-{}-{}", self.cursor.run, self.request_counter)
    }

    fn claude(&self) -> Result<&ClaudeEngine, ErrorObject> {
        match &self.eng {
            Eng::Claude(engine) => Ok(engine),
            Eng::Pty(_) => Err(err(
                ErrorCode::WrongEngine,
                "this method is for claude sessions",
            )),
        }
    }

    fn require_pty(&self) -> Result<(), ErrorObject> {
        match &self.eng {
            Eng::Pty(_) => Ok(()),
            Eng::Claude(_) => Err(err(
                ErrorCode::WrongEngine,
                "this method is for terminal sessions",
            )),
        }
    }

    /// A claude session that takes input: running, not being stopped, its input not closed.
    fn require_open(&self) -> Result<(), ErrorObject> {
        self.require_running()?;
        let closed = matches!(&self.eng, Eng::Claude(e) if e.input_closed());
        if self.stopping || closed {
            return Err(err(ErrorCode::NotRunning, "the session is stopping"));
        }
        Ok(())
    }

    fn require_running(&self) -> Result<(), ErrorObject> {
        if self.is_final() || self.link.is_none() {
            return Err(err(ErrorCode::NotRunning, "the session is not running"));
        }
        Ok(())
    }

    // ---- commands

    /// Handles one command; false when the session is to stop its task.
    async fn command(&mut self, command: Cmd) -> bool {
        if self.start_deadline.is_some()
            && !matches!(
                command,
                Cmd::Subscribe { .. }
                    | Cmd::Unsubscribe { .. }
                    | Cmd::ReplayDone { .. }
                    | Cmd::IncompatibleEnded { .. }
                    | Cmd::KeyOutcome { .. }
            )
        {
            self.start_now().await;
        }
        match command {
            Cmd::Subscribe { conn, id, from_seq } => {
                self.subscribe(conn, id, from_seq);
                self.start_now().await;
            }
            Cmd::Unsubscribe { conn_id } => self.drop_subs(conn_id),
            Cmd::ReplayDone {
                conn_id,
                generation,
            } => {
                if let Some(sub) = self
                    .subs
                    .iter_mut()
                    .find(|s| s.conn_id == conn_id && s.generation == generation)
                {
                    sub.live = true;
                    sub.buffered_bytes = 0;
                    for line in std::mem::take(&mut sub.buffered) {
                        if !sub.out.push_tagged(line, sub.generation) {
                            break;
                        }
                    }
                }
            }
            Cmd::History {
                before,
                limit,
                reply,
            } => {
                let reader = self.log.reader();
                let load = loader(&reader);
                let (items, more) = self
                    .projection
                    .history_with(before.as_deref(), limit, &load);
                let _ = reply.send(Ok(json!({"items": items, "more": more})));
            }
            Cmd::Item { item_id, reply } => {
                let reader = self.log.reader();
                let load = loader(&reader);
                let _ = reply.send(match self.projection.item_with(&item_id, &load) {
                    Some(item) => Ok(json!({"item": item})),
                    None => Err(err(
                        ErrorCode::InvalidParams,
                        format!("there is no item {item_id}"),
                    )),
                });
            }
            Cmd::Action { action_id, reply } => {
                let _ = reply.send(match self.projection.action(&action_id) {
                    Some(action) => Ok(json!({"action": action})),
                    None => Err(err(
                        ErrorCode::ActionGone,
                        "the action is already resolved, withdrawn or unknown",
                    )),
                });
            }
            Cmd::Send {
                text,
                by,
                key,
                reply,
            } => {
                let key = key.map(|name| send_key(name, &text));
                if let Some((key, reply)) = self.keyed(key, reply) {
                    self.send(text, by, key, reply);
                }
            }
            Cmd::Answer {
                mut params,
                by,
                reply,
            } => {
                let key = params
                    .idempotency_key
                    .take()
                    .map(|name| CallKey::new(name, json!(["session.answer", params])));
                if let Some((key, reply)) = self.keyed(key, reply) {
                    self.answer(params, by, key, reply);
                }
            }
            Cmd::Interrupt { by, key, reply } => {
                let key = key.map(|name| CallKey::new(name, json!(["session.interrupt"])));
                if let Some((key, reply)) = self.keyed(key, reply) {
                    self.interrupt(by, key, reply);
                }
            }
            Cmd::KeyOutcome { key, result } => {
                let running = self.keys.running.remove(&key.name);
                if let Ok(outcome) = &result {
                    self.keys.remember(key.outcome(outcome.clone()));
                }
                if let Some(running) = running {
                    for waiting in running.waiting {
                        let _ = waiting.send(result.clone());
                    }
                }
            }
            Cmd::SetModel { model, reply } => {
                let outcome = self
                    .require_record()
                    .and_then(|()| self.claude().map(|_| ()))
                    .and_then(|()| self.require_open());
                match outcome {
                    Err(e) => {
                        let _ = reply.send(Err(e));
                    }
                    Ok(()) => {
                        let id = self.next_request_id("mdl");
                        let frame = json!({"type": "control_request", "request_id": id, "request": {"subtype": "set_model", "model": model}});
                        self.write(
                            Tag::SetModel {
                                request_id: id,
                                model,
                            },
                            format!("{frame}\n"),
                            Some(reply),
                        );
                    }
                }
            }
            Cmd::SetPermissionMode { mode, reply } => {
                let outcome = self
                    .require_record()
                    .and_then(|()| self.claude().map(|_| ()))
                    .and_then(|()| self.require_open());
                match outcome {
                    Err(e) => {
                        let _ = reply.send(Err(e));
                    }
                    Ok(()) => {
                        let id = self.next_request_id("mode");
                        let frame = json!({"type": "control_request", "request_id": id, "request": {"subtype": "set_permission_mode", "mode": mode}});
                        self.write(
                            Tag::SetPermissionMode {
                                request_id: id,
                                mode,
                            },
                            format!("{frame}\n"),
                            Some(reply),
                        );
                    }
                }
            }
            Cmd::Input { data, reply } => {
                let outcome = self.require_pty().and_then(|()| self.require_running());
                let _ = reply.send(outcome.and_then(|()| {
                    let link = self
                        .link
                        .as_ref()
                        .ok_or_else(|| err(ErrorCode::NotRunning, "the session is not running"))?;
                    link.tx
                        .send(ToKeeper::Write {
                            tag: Vec::new(),
                            data,
                        })
                        .map_err(|_| err(ErrorCode::NotRunning, "the session is not running"))?;
                    Ok(json!({}))
                }));
            }
            Cmd::Resize { cols, rows, reply } => {
                let outcome = self.require_pty().and_then(|()| self.require_running());
                let _ = reply.send(outcome.and_then(|()| {
                    let link = self
                        .link
                        .as_ref()
                        .ok_or_else(|| err(ErrorCode::NotRunning, "the session is not running"))?;
                    link.tx
                        .send(ToKeeper::Resize { cols, rows })
                        .map_err(|_| err(ErrorCode::NotRunning, "the session is not running"))?;
                    Ok(json!({}))
                }));
            }
            Cmd::Stop {
                force,
                reason,
                reply,
            } => {
                if let Some(text) = reason.filter(|text| !text.is_empty()) {
                    self.commit(
                        Pending {
                            events: vec![Event::Notice {
                                level: NoticeLevel::Warn,
                                text,
                            }],
                            ..Pending::default()
                        },
                        false,
                    );
                }
                let outcome = self.require_running().and_then(|()| {
                    let link = self
                        .link
                        .as_ref()
                        .ok_or_else(|| err(ErrorCode::NotRunning, "the session is not running"))?;
                    let frame = ToKeeper::Stop {
                        force,
                        term_after_ms: 10_000,
                        kill_after_ms: 5_000,
                    };
                    link.tx
                        .send(frame)
                        .map_err(|_| err(ErrorCode::NotRunning, "the session is not running"))?;
                    Ok(json!({}))
                });
                if outcome.is_ok() {
                    // from here on nothing more is written to the process
                    self.stopping = true;
                }
                let _ = reply.send(outcome);
            }
            // Read what the keeper logged while it was stopping, then end.
            Cmd::IncompatibleEnded { notice } => self.incompatible_ended(notice),
            Cmd::Restart { env, key, reply } => {
                let key = key.map(|name| {
                    let names: Vec<_> = super::environment_names(env.as_ref()).collect();
                    // Keep the null encoding of a restart without environment names.
                    let names = (!names.is_empty()).then_some(names);
                    CallKey::new(name, json!(["session.restart", names]))
                });
                if let Some((key, reply)) = self.keyed(key, reply) {
                    self.restart(env, key, reply).await;
                }
            }
            Cmd::Remove { reply } => {
                if !self.is_final() {
                    let _ = reply.send(Err(err(
                        ErrorCode::Running,
                        "the session is running; stop it first",
                    )));
                } else {
                    let _ = reply.send(Ok(json!({})));
                    return false;
                }
            }
        }
        true
    }

    fn send(&mut self, text: String, by: String, key: Option<CallKey>, reply: Reply) {
        // a call that waited behind a keeper's backlog finds its key there when an earlier daemon wrote it
        if let Some(outcome) = self.first_outcome(key.as_ref()) {
            let _ = reply.send(outcome);
            return;
        }
        if let Err(error) = self.require_record() {
            let _ = reply.send(Err(error));
            return;
        }
        if !self.caught_up() {
            // a stop that came first waits for the backlog too, and must be decided before this message counts
            self.after_catch_up
                .push(AfterCatchUp::Send(text, by, key, reply));
            return;
        }
        let outcome = self.claude().map(|e| e.input_closed()).and_then(|closed| {
            if closed || self.is_final() || self.stopping {
                Err(err(ErrorCode::NotRunning, "the session is not running"))
            } else {
                Ok(())
            }
        });
        if let Err(e) = outcome {
            let _ = reply.send(Err(e));
            return;
        }
        if self.link.is_none() {
            let _ = reply.send(Err(err(
                ErrorCode::NotRunning,
                "the session is not running",
            )));
            return;
        }
        let ready = matches!(&self.eng, Eng::Claude(e) if e.checkpoint().ready);
        if ready && self.held.is_empty() {
            self.write_user(&text, by, None, key.as_ref(), Some(reply));
        } else {
            // accepted now, written once the handshake is over (exactly once); if it never finishes, a notice
            // says the message was not sent
            self.held.push(Held {
                uuid: uuid::Uuid::new_v4().to_string(),
                text,
                by,
                key: key.map(|key| key.name),
            });
            // recorded on disk before it is answered: a daemon restarted meanwhile still delivers it, once
            if let Err(error) = held::save(&self.dir, &self.held) {
                self.held.pop();
                let _ = reply.send(Err(err(
                    ErrorCode::Internal,
                    format!("cannot keep the message: {error}"),
                )));
                return;
            }
            if self.handshake_deadline.is_none() {
                self.handshake_deadline = Some(tokio::time::Instant::now() + HANDSHAKE_WAIT);
            }
            let _ = reply.send(Ok(json!({})));
        }
    }

    fn interrupt(&mut self, by: String, key: Option<CallKey>, reply: Reply) {
        // a call that waited behind a keeper's backlog finds its key there when an earlier daemon wrote it
        if let Some(outcome) = self.first_outcome(key.as_ref()) {
            let _ = reply.send(outcome);
            return;
        }
        if let Err(error) = self.require_record() {
            let _ = reply.send(Err(error));
            return;
        }
        if !self.caught_up() {
            // a turn the keeper logged while no daemon read it must count first: wait until the backlog is read
            self.after_catch_up
                .push(AfterCatchUp::Interrupt(by, key, reply));
            return;
        }
        if let Err(error) = self.require_open() {
            let _ = reply.send(Err(error));
            return;
        }
        let unrecorded = self.has_unrecorded_send();
        let Eng::Claude(engine) = &mut self.eng else {
            let _ = reply.send(Err(err(
                ErrorCode::WrongEngine,
                "this method is for claude sessions",
            )));
            return;
        };
        match engine.stop_plan(unrecorded) {
            StopPlan::Nothing => {
                self.answer_keyed(key, reply, stopped(InterruptOutcome::Nothing));
                return;
            }
            StopPlan::Held => {
                self.answer_keyed(key, reply, stopped(InterruptOutcome::AtStart));
                return;
            }
            StopPlan::Now => {
                let request_id = self.next_request_id("int");
                let (tag, line) = Obligation::Interrupt { request_id, by }.line();
                let now = stopped(InterruptOutcome::Now);
                self.write_answering(tag, line, Some(reply), now, key.as_ref());
                return;
            }
            StopPlan::Hold => {}
        }

        // Record acceptance before replying so a restarted daemon still owes this interrupt.
        engine.defer_interrupt(self.cursor.offset, by);
        let checkpoint = self.eng.checkpoint();
        let keys: Vec<KeyOutcome> = key
            .into_iter()
            .map(|key| key.outcome(stopped(InterruptOutcome::AtStart)))
            .collect();
        let outcome = self.log.append_keyed(
            &mut Batch {
                cursor: Some(self.cursor),
                checkpoint: Some(checkpoint.clone()),
                durable: true,
                ..Batch::default()
            },
            &keys,
        );
        let result = match outcome {
            Ok(_) => {
                self.saved_checkpoint = checkpoint;
                Ok(stopped(InterruptOutcome::AtStart))
            }
            Err(error) => {
                if let Eng::Claude(engine) = &mut self.eng {
                    engine.clear_deferred_interrupt();
                }
                Err(err(
                    ErrorCode::Internal,
                    format!("cannot keep the interrupt: {error}"),
                ))
            }
        };
        let _ = reply.send(result);
    }

    fn answer(&mut self, params: AnswerParams, by: String, key: Option<CallKey>, reply: Reply) {
        if let Some(outcome) = self.first_outcome(key.as_ref()) {
            let _ = reply.send(outcome);
            return;
        }
        if let Err(error) = self.require_record() {
            let _ = reply.send(Err(error));
            return;
        }
        if !self.caught_up() {
            // an answer the keeper logged before a crash must count first: wait until the backlog is read
            self.after_catch_up
                .push(AfterCatchUp::Answer(params, by, key, reply));
            return;
        }
        let gone = || {
            err(
                ErrorCode::ActionGone,
                "the action is already resolved, withdrawn or unknown",
            )
        };
        let outcome = (|| {
            self.claude()?;
            self.require_open()?;
            let action = self
                .projection
                .pending()
                .iter()
                .find(|a| a.action_id == params.action_id)
                .cloned()
                .ok_or_else(gone)?;
            if self.resolving.contains(&params.action_id) {
                return Err(gone());
            }
            match map_answer(&action, &params.answer) {
                Ok(mapped) => Ok((action, mapped)),
                Err(AnswerError::DoesNotFit(message)) => {
                    Err(err(ErrorCode::AnswerMismatch, message))
                }
                Err(AnswerError::Invalid(message)) => Err(err(ErrorCode::InvalidParams, message)),
                Err(AnswerError::NotShown(message)) => {
                    Err(err(ErrorCode::RequestNotShown, message))
                }
            }
        })();
        match outcome {
            Err(e) => {
                let _ = reply.send(Err(e));
            }
            Ok((action, mapped)) => {
                self.resolving.insert(action.action_id.clone());
                let tag = Tag::Answer {
                    action_id: action.action_id.clone(),
                    resolution: mapped.resolution,
                    by: Some(by),
                };
                self.write_answering(tag, mapped.line, Some(reply), json!({}), key.as_ref());
                if self.link.is_none() {
                    self.resolving.remove(&action.action_id);
                }
            }
        }
    }

    /// Starts the process again; the reply is sent once it has started (or failed to).
    async fn restart(
        &mut self,
        env: Option<BTreeMap<String, String>>,
        key: Option<CallKey>,
        reply: Reply,
    ) {
        if let Err(error) = self.require_record() {
            let _ = reply.send(Err(error));
            return;
        }
        if !self.is_final() {
            let _ = reply.send(Err(err(ErrorCode::Running, "the session is running")));
            return;
        }
        let previous = launch::keeper_socket(&self.ctx.run_dir, &self.meta.short, self.meta.run);
        if let Some(name) = launch::old_keeper_blocking_restart(&previous).await {
            let _ = reply.send(Err(err(
                ErrorCode::Running,
                format!("the session's old keeper {name} is still running and did not stop"),
            )));
            return;
        }
        let interrupted = matches!(&self.eng, Eng::Claude(e) if e.turn_interrupted());
        if let Some(env) = env {
            self.env = env;
        }
        let missing: Vec<&String> = self
            .meta
            .env_names
            .iter()
            .filter(|n| !self.env.contains_key(*n))
            .collect();
        let mut pending = Pending::default();
        if !missing.is_empty() {
            let names: Vec<&str> = missing.iter().map(|s| s.as_str()).collect();
            pending.events.push(Event::Notice { level: NoticeLevel::Warn, text: format!("started without the environment variables {}: values are never stored, give them again with the restart", names.join(", ")) });
        }
        self.meta.run += 1;
        if let Err(e) = meta::write(&self.dir, &self.meta) {
            let _ = reply.send(Err(err(ErrorCode::Internal, e.to_string())));
            return;
        }
        self.cursor = LogCursor {
            run: self.meta.run,
            offset: 0,
        };
        self.eng = match self.meta.engine {
            Engine::Claude => Eng::Claude(ClaudeEngine::new(self.meta.run)),
            Engine::Pty => Eng::Pty(PtyEngine::new()),
        };
        self.reset_for_new_run();
        self.saved_checkpoint = Value::Null;
        pending.events.push(Event::State {
            state: SessionState::Starting,
        });
        pending.cursor = Some(self.cursor);
        pending.durable = true;
        // a repeat of the key answers the session as it is then, and starts nothing
        pending.keys.extend(key.map(|key| key.outcome(Value::Null)));
        self.commit(pending, true);
        self.restart_reply = Some(reply);
        let before = self.env.clone();
        if interrupted {
            self.env
                .insert("CLAUDE_CODE_RESUME_INTERRUPTED_TURN".into(), "1".into());
        }
        self.begin_run(true).await;
        self.env = before;
    }

    /// Ends a connection's subscription: a running replay stops and what it queued is taken back.
    fn drop_subs(&mut self, conn_id: u64) {
        self.subs.retain(|sub| {
            if sub.conn_id != conn_id && !sub.out.is_closed() {
                return true;
            }
            sub.cancelled.store(true, Ordering::SeqCst);
            sub.out.purge(sub.generation);
            false
        });
    }

    fn snapshot(&self) -> session_api::SessionSnapshot {
        let reader = self.log.reader();
        let load = loader(&reader);
        self.projection.snapshot_with(&load)
    }

    fn subscribe(&mut self, conn: ConnRef, id: Option<RequestId>, from_seq: Option<u64>) {
        self.drop_subs(conn.id);
        let last = self.log.last_seq();
        let replay = from_seq.map(|n| n.max(1)).filter(|n| *n <= last + 1);
        let result = match replay {
            Some(from) => SubscribeResult {
                mode: SubscribeMode::Replay,
                snapshot: None,
                next_seq: from,
            },
            None => SubscribeResult {
                mode: SubscribeMode::Snapshot,
                snapshot: Some(self.snapshot()),
                next_seq: last + 1,
            },
        };
        let response = Response::ok(id, serde_json::to_value(&result).unwrap_or(Value::Null));
        if !conn.out.push(Arc::from(
            serde_json::to_string(&response).unwrap_or_default(),
        )) {
            return;
        }
        let generation = conn.out.next_tag();
        match replay {
            Some(from) if from <= last => {
                let cancelled = Arc::new(AtomicBool::new(false));
                self.subs.push(Sub {
                    cancelled: cancelled.clone(),
                    conn_id: conn.id,
                    out: conn.out.clone(),
                    live: false,
                    buffered: Vec::new(),
                    buffered_bytes: 0,
                    generation,
                });
                tokio::spawn(replay_task(
                    self.log.reader(),
                    conn,
                    from,
                    last,
                    generation,
                    cancelled,
                    self.cmd_tx.clone(),
                ));
            }
            _ => self.subs.push(Sub {
                cancelled: Arc::new(AtomicBool::new(false)),
                conn_id: conn.id,
                out: conn.out,
                live: true,
                buffered: Vec::new(),
                buffered_bytes: 0,
                generation,
            }),
        }
    }
}

async fn replay_task(
    reader: RangeReader,
    conn: ConnRef,
    from: u64,
    to: u64,
    generation: u64,
    cancelled: Arc<AtomicBool>,
    commands: mpsc::UnboundedSender<Cmd>,
) {
    let mut next = from;
    while next <= to {
        if cancelled.load(Ordering::SeqCst) {
            return;
        }
        let end = (next + REPLAY_CHUNK - 1).min(to);
        let chunk = {
            let reader = reader.clone();
            tokio::task::spawn_blocking(move || reader.read_range(next, end)).await
        };
        let Ok(Ok(envelopes)) = chunk else {
            conn.out.close();
            return;
        };
        for envelope in &envelopes {
            if cancelled.load(Ordering::SeqCst) {
                return;
            }
            if !conn
                .out
                .push_replay(notification_line(envelope), generation, REPLAY_ROOM)
                .await
            {
                return;
            }
        }
        next = end + 1;
    }
    let _ = commands.send(Cmd::ReplayDone {
        conn_id: conn.id,
        generation,
    });
}
