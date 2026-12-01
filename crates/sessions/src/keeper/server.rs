//! The keeper process: spawns the child, logs everything, serves the socket.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{Stream, StreamExt, stream};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::OwnedWriteHalf;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use super::log::{Channel, ExitRecord, LogReader, LogWriter, Record, ResizeRecord, StartRecord};
use super::proto::{FromKeeper, ScrubRule, SpawnKind, SpawnSpec, ToKeeper};
use super::signals;

/// Where the keeper keeps its files and listens.
#[derive(Debug, Clone)]
pub struct Config {
    /// The directory of the log (`out.log`).
    pub dir: PathBuf,
    /// The socket to listen on.
    pub socket: PathBuf,
    /// How long to wait for a `Spawn` before giving up.
    pub idle: Duration,
}

/// What the stdin task does. Writes are logged before delivery; a stop can close stdin during a log outage.
enum StdinMsg {
    Write { data: Vec<u8> },
    Close,
}

struct Child {
    pid: u32,
    kind: SpawnKind,
    stdin: mpsc::UnboundedSender<StdinMsg>,
    master: Option<Arc<Mutex<Box<dyn MasterPty + Send>>>>,
    stopping: AtomicBool,
    /// Whether the child's stdin was closed: what is written after that is dropped, not logged.
    stdin_closed: AtomicBool,
    close_sent: AtomicBool,
    stop_close: Mutex<Option<JoinHandle<()>>>,
}

struct Shared {
    log_path: PathBuf,
    socket: PathBuf,
    log: Mutex<LogWriter>,
    end: watch::Sender<u64>,
    child: Mutex<Option<Arc<Child>>>,
    spawn_lock: tokio::sync::Mutex<bool>,
    exited: AtomicBool,
    connections: std::sync::atomic::AtomicUsize,
    sent: Mutex<Vec<Arc<AtomicU64>>>,
    /// Whether the log is refusing writes, so the outage is said once and its end once.
    failing: AtomicBool,
}

/// How long the first wait is before a record the log refused is tried again; each wait doubles, up to the second.
const RELOG_FIRST: Duration = Duration::from_millis(100);
const RELOG_MOST: Duration = Duration::from_secs(5);

impl Shared {
    /// Appends `record` and, only once it is in the log, runs `then` (what makes it reach the process), under the
    /// log's lock: what reaches the process does so in log order.
    fn try_log(
        &self,
        record: &Record,
        cancelled: &impl Fn() -> bool,
        then: &mut dyn FnMut(),
    ) -> io::Result<bool> {
        let mut log = self.log.lock().unwrap_or_else(|e| e.into_inner());
        if cancelled() {
            return Ok(false);
        }
        log.append(record)?;
        then();
        self.end.send_replace(log.end());
        Ok(true)
    }

    /// Logs `record`, holding it and trying again with a growing pause while the log refuses it (a full disk), so
    /// nothing is lost; then runs `then`. Nothing reaches the process that the log did not take.
    async fn log_then(&self, record: Record, cancelled: impl Fn() -> bool, mut then: impl FnMut()) {
        let mut pause = RELOG_FIRST;
        loop {
            match self.try_log(&record, &cancelled, &mut then) {
                Ok(false) => return,
                Ok(true) => {
                    if self.failing.swap(false, Ordering::SeqCst) {
                        crate::log!("keeper: the log takes writes again");
                    }
                    return;
                }
                Err(error) => {
                    if !self.failing.swap(true, Ordering::SeqCst) {
                        crate::log!(
                            "keeper: cannot write the log ({error}); what was to be logged, and written to the process, waits until it can"
                        );
                    }
                }
            }
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(RELOG_MOST);
        }
    }

    /// Logs `record`, as [`Shared::log_then`] does.
    async fn log(&self, record: Record) {
        self.log_then(record, || false, || {}).await;
    }

    fn child(&self) -> Option<Arc<Child>> {
        self.child.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn quit(&self) -> ! {
        let _ = std::fs::remove_file(&self.socket);
        std::process::exit(0)
    }

    /// Waits until every subscriber has been sent everything, or a few seconds pass, then ends the process.
    async fn linger_and_quit(self: Arc<Self>) -> ! {
        for _ in 0..150 {
            let end = *self.end.borrow();
            let all = self
                .sent
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .all(|sent| sent.load(Ordering::SeqCst) >= end);
            if all {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
        self.quit()
    }
}

/// Runs the keeper until its child has ended and its subscribers have everything.
pub async fn run(config: Config) -> anyhow::Result<()> {
    let _ = rustix::process::setsid();
    std::fs::create_dir_all(&config.dir)?;
    let log_path = config.dir.join("out.log");
    let log = LogWriter::open(&log_path)?;
    let (end, _) = watch::channel(log.end());
    let _ = std::fs::remove_file(&config.socket);
    let listener = UnixListener::bind(&config.socket)?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&config.socket, std::fs::Permissions::from_mode(0o600))?;
    }
    let shared = Arc::new(Shared {
        log_path,
        socket: config.socket.clone(),
        log: Mutex::new(log),
        end,
        child: Mutex::new(None),
        spawn_lock: tokio::sync::Mutex::new(false),
        exited: AtomicBool::new(false),
        connections: std::sync::atomic::AtomicUsize::new(0),
        sent: Mutex::new(Vec::new()),
        failing: AtomicBool::new(false),
    });
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut hup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    let idle = tokio::time::sleep(config.idle);
    tokio::pin!(idle);
    let mut watchdog = tokio::time::interval(Duration::from_secs(5));
    watchdog.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let waiting = !*shared.spawn_lock.lock().await;
        tokio::select! {
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) => { tokio::spawn(connection(stream, shared.clone())); }
                    Err(error) => crate::log!("keeper: accept failed: {error}"),
                }
            }
            _ = &mut idle, if waiting => {
                crate::log!("keeper: nobody asked it to start a program; leaving");
                shared.quit();
            }
            _ = watchdog.tick() => {
                // a keeper whose socket was deleted (its run directory is gone) can never be found again
                if !shared.socket.exists() {
                    crate::log!("keeper: my socket {} is gone; nobody can reach me, so I am ending my program", shared.socket.display());
                    if shared.child().is_none() {
                        shared.quit();
                    }
                    stop(&shared, true, 0, 0);
                }
            }
            _ = hup.recv() => {}
            _ = term.recv() => {
                if shared.child().is_none() {
                    shared.quit();
                }
                stop(&shared, false, 3_000, 2_000);
            }
        }
    }
}

/// Counts a connection while it is being read.
struct Open(Arc<Shared>);

impl Open {
    fn new(shared: &Arc<Shared>) -> Self {
        shared.connections.fetch_add(1, Ordering::SeqCst);
        Self(shared.clone())
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        self.0.connections.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn connection(stream: UnixStream, shared: Arc<Shared>) {
    let _open = Open::new(&shared);
    let (reader, writer) = stream.into_split();
    let writer = Arc::new(tokio::sync::Mutex::new(writer));
    let hello = {
        let spawned = *shared.spawn_lock.lock().await;
        FromKeeper::Hello {
            version: super::proto::KEEPER_PROTOCOL.into(),
            spawned,
            pid: shared.child().map(|c| c.pid),
        }
    };
    if hello.write_to(&mut *writer.lock().await).await.is_err() {
        return;
    }
    // Keep an incomplete frame read across retries so a stop can pass a stalled input without losing framing.
    let frames = stream::unfold(reader, |mut reader| async {
        let frame = ToKeeper::read_from(&mut reader).await.ok()??;
        Some((frame, reader))
    })
    .fuse();
    tokio::pin!(frames);
    let mut frames = frames.as_mut();
    let mut deferred = VecDeque::new();
    let mut subscription: Option<JoinHandle<()>> = None;
    loop {
        let frame = match deferred.pop_front() {
            Some(frame) => frame,
            None => match frames.next().await {
                Some(frame) => frame,
                None => break,
            },
        };
        match frame {
            ToKeeper::Spawn(spec) => {
                let mut spawned = shared.spawn_lock.lock().await;
                if *spawned {
                    continue;
                }
                let result = match spec.kind {
                    SpawnKind::Pipe => spawn_pipe(&shared, &spec).await,
                    SpawnKind::Pty => spawn_pty(&shared, &spec).await,
                };
                match result {
                    Ok(()) => *spawned = true,
                    Err(error) => {
                        let message = format!(
                            "cannot start {}: {error}",
                            spec.argv.first().map(String::as_str).unwrap_or("(nothing)")
                        );
                        shared
                            .log(Record::new(
                                Channel::Error,
                                vec![],
                                message.clone().into_bytes(),
                            ))
                            .await;
                        let _ = FromKeeper::SpawnFailed { message }
                            .write_to(&mut *writer.lock().await)
                            .await;
                        let shared = shared.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            shared.quit();
                        });
                    }
                }
            }
            ToKeeper::Subscribe { from } => {
                if let Some(old) = subscription.take() {
                    old.abort();
                }
                subscription = Some(tokio::spawn(stream_records(
                    shared.clone(),
                    writer.clone(),
                    from,
                )));
            }
            ToKeeper::Write { tag, data } => {
                if let Some(child) = shared.child() {
                    // logged here, in the order frames arrive, so a barrier after this connection ends covers it
                    if child.stdin_closed.load(Ordering::SeqCst)
                        || child.stopping.load(Ordering::SeqCst)
                    {
                        continue;
                    }
                    if child.kind == SpawnKind::Pipe {
                        // Only a stop can pass a waiting write. Other frames keep their order.
                        let record = Record::new(Channel::Stdin, tag, data.clone());
                        let mut data = Some(data);
                        let logging = shared.log_then(
                            record,
                            || {
                                child.stopping.load(Ordering::SeqCst)
                                    || shared.exited.load(Ordering::SeqCst)
                            },
                            || {
                                if let Some(data) = data.take() {
                                    let _ = child.stdin.send(StdinMsg::Write { data });
                                }
                            },
                        );
                        log_input(&shared, logging, &mut frames, &mut deferred).await;
                    } else {
                        let _ = child.stdin.send(StdinMsg::Write { data });
                    }
                }
            }
            ToKeeper::CloseStdin { tag } => {
                if let Some(child) = shared.child() {
                    if child.kind == SpawnKind::Pipe
                        && !child.stdin_closed.swap(true, Ordering::SeqCst)
                    {
                        let record = Record::new(Channel::CloseStdin, tag, vec![]);
                        let logging = shared.log_then(
                            record,
                            || child.stopping.load(Ordering::SeqCst),
                            || {
                                child.close_sent.store(true, Ordering::SeqCst);
                                let _ = child.stdin.send(StdinMsg::Close);
                            },
                        );
                        log_input(&shared, logging, &mut frames, &mut deferred).await;
                    } else {
                        let _ = child.stdin.send(StdinMsg::Close);
                    }
                }
            }
            ToKeeper::Resize { cols, rows } => {
                if let Some(child) = shared.child()
                    && let Some(master) = &child.master
                {
                    let size = PtySize {
                        rows,
                        cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    };
                    let data = serde_json::to_vec(&ResizeRecord { cols, rows }).unwrap_or_default();
                    let logging = shared.log_then(
                        Record::new(Channel::Resize, vec![], data),
                        || {
                            child.stopping.load(Ordering::SeqCst)
                                || shared.exited.load(Ordering::SeqCst)
                        },
                        || {
                            if let Err(error) = master
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .resize(size)
                            {
                                crate::log!("keeper: could not resize the terminal: {error}");
                            }
                        },
                    );
                    log_input(&shared, logging, &mut frames, &mut deferred).await;
                }
            }
            ToKeeper::Signal { signal } => {
                if let Some(child) = shared.child()
                    && !shared.exited.load(Ordering::SeqCst)
                {
                    signals::kill_group(child.pid, signal);
                }
            }
            ToKeeper::End => {
                // every other connection is read to its end first: what a daemon that died had sent is logged
                for _ in 0..300 {
                    if shared.connections.load(Ordering::SeqCst) <= 1 {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let offset = *shared.end.borrow();
                if (FromKeeper::End { offset })
                    .write_to(&mut *writer.lock().await)
                    .await
                    .is_err()
                {
                    break;
                }
            }
            ToKeeper::Stop {
                force,
                term_after_ms,
                kill_after_ms,
            } => stop(&shared, force, term_after_ms, kill_after_ms),
        }
    }
    if let Some(task) = subscription {
        task.abort();
    }
}

/// Try the append first. While it waits for the disk, catch a stop and cancel the append. Frames read
/// along the way are still handled in order, and EOF still waits for the append (the reconnect barrier).
async fn log_input(
    shared: &Arc<Shared>,
    logging: impl Future<Output = ()>,
    frames: &mut (impl Stream<Item = ToKeeper> + Unpin),
    deferred: &mut VecDeque<ToKeeper>,
) {
    tokio::pin!(logging);
    if futures_util::poll!(&mut logging).is_ready() {
        return;
    }
    loop {
        tokio::select! {
            biased;
            frame = frames.next() => match frame {
                Some(ToKeeper::Stop { force, term_after_ms, kill_after_ms }) => {
                    stop(shared, force, term_after_ms, kill_after_ms);
                    return;
                }
                Some(frame) => deferred.push_back(frame),
                None => {
                    logging.await;
                    return;
                }
            },
            () = &mut logging => return,
        }
    }
}

async fn stream_records(
    shared: Arc<Shared>,
    writer: Arc<tokio::sync::Mutex<OwnedWriteHalf>>,
    from: u64,
) {
    let sent = Arc::new(AtomicU64::new(from));
    let _gone = Gone(sent.clone());
    shared
        .sent
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(sent.clone());
    let result = async {
        let mut reader = LogReader::open(&shared.log_path)?;
        let mut end = shared.end.subscribe();
        let mut at = from;
        loop {
            if let Some((record, next)) = reader.next(at)? {
                let frame = FromKeeper::Record { offset: at, record };
                frame.write_to(&mut *writer.lock().await).await?;
                at = next;
                sent.store(at, Ordering::SeqCst);
                continue;
            }
            let known = *end.borrow_and_update();
            if known > at {
                tokio::time::sleep(Duration::from_millis(5)).await;
                continue;
            }
            if end.changed().await.is_err() {
                return Ok::<(), io::Error>(());
            }
        }
    }
    .await;
    if let Err(error) = result {
        crate::log!("keeper: a subscriber went away: {error}");
    }
}

/// Marks a subscriber as caught up for good when its task ends, however it ends (an aborted task included),
/// so a subscriber that is gone never holds the keeper back from leaving.
struct Gone(Arc<AtomicU64>);

impl Drop for Gone {
    fn drop(&mut self) {
        self.0.store(u64::MAX, Ordering::SeqCst);
    }
}

fn stop(shared: &Arc<Shared>, force: bool, term_after_ms: u64, kill_after_ms: u64) {
    let Some(child) = shared.child() else { return };
    if shared.exited.load(Ordering::SeqCst) {
        return;
    }
    // Serialize the stop with logging and delivery of input, so no held input reaches the child after the stop.
    let was_stopping = {
        let _log = shared.log.lock().unwrap_or_else(|e| e.into_inner());
        child.stopping.swap(true, Ordering::SeqCst)
    };
    if force {
        signals::kill_group(child.pid, signals::SIGKILL);
        return;
    }
    if was_stopping {
        return;
    }
    match child.kind {
        SpawnKind::Pipe => {
            child.stdin_closed.store(true, Ordering::SeqCst);
            if !child.close_sent.load(Ordering::SeqCst) {
                let record = Record::new(Channel::CloseStdin, b"stop".to_vec(), vec![]);
                if shared.try_log(&record, &|| false, &mut || {}).is_err() {
                    let mut close = child.stop_close.lock().unwrap_or_else(|e| e.into_inner());
                    let shared = shared.clone();
                    *close = Some(tokio::spawn(async move { shared.log(record).await }));
                }
                let _ = child.stdin.send(StdinMsg::Close);
            }
        }
        SpawnKind::Pty => {
            signals::kill_group(child.pid, signals::SIGHUP);
        }
    }
    let shared = shared.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(term_after_ms)).await;
        if shared.exited.load(Ordering::SeqCst) {
            return;
        }
        signals::kill_group(child.pid, signals::SIGTERM);
        tokio::time::sleep(Duration::from_millis(kill_after_ms)).await;
        if !shared.exited.load(Ordering::SeqCst) {
            signals::kill_group(child.pid, signals::SIGKILL);
        }
    });
}

/// Logs the start, before any of the child's output is read.
async fn record_start(shared: &Shared, pid: u32, spec: &SpawnSpec) {
    let start = StartRecord {
        pid,
        cols: spec.cols,
        rows: spec.rows,
    };
    shared
        .log(Record::new(
            Channel::Start,
            vec![],
            serde_json::to_vec(&start).unwrap_or_default(),
        ))
        .await;
}

fn exit_record(code: Option<i32>, signal: Option<String>) -> Record {
    Record::new(
        Channel::Exit,
        vec![],
        serde_json::to_vec(&ExitRecord { code, signal }).unwrap_or_default(),
    )
}

async fn finish(shared: Arc<Shared>, readers: Vec<JoinHandle<()>>, record: Record) -> ! {
    for reader in readers {
        let _ = tokio::time::timeout(Duration::from_secs(2), reader).await;
    }
    shared.exited.store(true, Ordering::SeqCst);
    let close = shared.child().and_then(|child| {
        child
            .stop_close
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    });
    if let Some(close) = close {
        let _ = close.await;
    }
    shared.log(record).await;
    shared.linger_and_quit().await
}

async fn spawn_pipe(shared: &Arc<Shared>, spec: &SpawnSpec) -> io::Result<()> {
    let (program, args) = spec
        .argv
        .split_first()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "empty command"))?;
    let mut command = tokio::process::Command::new(program);
    command
        .env_clear()
        .args(args)
        .current_dir(&spec.cwd)
        .envs(&spec.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let mut child = command.spawn()?;
    let pid = child.id().unwrap_or(0);
    record_start(shared, pid, spec).await;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, rx) = mpsc::unbounded_channel();
    *shared.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(Child {
        pid,
        kind: SpawnKind::Pipe,
        stdin: tx,
        master: None,
        stopping: AtomicBool::new(false),
        stdin_closed: AtomicBool::new(false),
        close_sent: AtomicBool::new(false),
        stop_close: Mutex::new(None),
    }));
    if let Some(stdin) = stdin {
        tokio::spawn(pipe_stdin(stdin, rx));
    }
    let mut readers = Vec::new();
    if let Some(stdout) = stdout {
        readers.push(tokio::spawn(pump(
            shared.clone(),
            stdout,
            Channel::Stdout,
            spec.line_framing,
            spec.scrub.clone(),
        )));
    }
    if let Some(stderr) = stderr {
        readers.push(tokio::spawn(pump(
            shared.clone(),
            stderr,
            Channel::Stderr,
            spec.line_framing,
            Vec::new(),
        )));
    }
    let shared = shared.clone();
    tokio::spawn(async move {
        let record = match child.wait().await {
            Ok(status) => exit_record(status.code(), status.signal().map(signals::name)),
            Err(error) => {
                shared
                    .log(Record::new(
                        Channel::Error,
                        vec![],
                        format!("waiting for the child failed: {error}").into_bytes(),
                    ))
                    .await;
                exit_record(None, None)
            }
        };
        finish(shared, readers, record).await
    });
    Ok(())
}

async fn pipe_stdin(
    mut stdin: tokio::process::ChildStdin,
    mut rx: mpsc::UnboundedReceiver<StdinMsg>,
) {
    while let Some(message) = rx.recv().await {
        match message {
            StdinMsg::Write { data } => {
                if stdin.write_all(&data).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
            StdinMsg::Close => break,
        }
    }
    drop(stdin);
}

/// Reads a pipe and logs what comes out, whole lines at a time when asked.
async fn pump<R: AsyncRead + Unpin>(
    shared: Arc<Shared>,
    mut reader: R,
    channel: Channel,
    lines: bool,
    scrub: Vec<ScrubRule>,
) {
    let mut buffer = vec![0u8; 64 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let read = match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let chunk = &buffer[..read];
        let ready = if lines {
            pending.extend_from_slice(chunk);
            match pending.iter().rposition(|b| *b == b'\n') {
                Some(last) => pending.drain(..=last).collect::<Vec<u8>>(),
                None => continue,
            }
        } else {
            chunk.to_vec()
        };
        let ready = if scrub.is_empty() {
            ready
        } else {
            scrub_lines(&scrub, ready)
        };
        // while the log refuses it, the child's output waits in its pipe: nothing it printed is lost
        shared.log(Record::new(channel, vec![], ready)).await;
    }
    if !pending.is_empty() {
        let rest = if scrub.is_empty() {
            pending
        } else {
            scrub_lines(&scrub, pending)
        };
        shared.log(Record::new(channel, vec![], rest)).await;
    }
}

/// Applies the scrub rules to every line of `data` that could be affected.
pub fn scrub_lines(rules: &[ScrubRule], data: Vec<u8>) -> Vec<u8> {
    let markers: Vec<Vec<u8>> = rules
        .iter()
        .filter_map(|r| r.path.last().map(|last| format!("\"{last}\"").into_bytes()))
        .collect();
    if !markers
        .iter()
        .any(|m| data.windows(m.len()).any(|w| w == m.as_slice()))
    {
        return data;
    }
    let mut out = Vec::with_capacity(data.len());
    for line in data.split_inclusive(|b| *b == b'\n') {
        out.extend_from_slice(&scrub_line(rules, line));
    }
    out
}

fn scrub_line(rules: &[ScrubRule], line: &[u8]) -> Vec<u8> {
    let (body, newline) = match line.strip_suffix(b"\n") {
        Some(body) => (body, true),
        None => (line, false),
    };
    let Ok(mut value) = serde_json::from_slice::<Value>(body) else {
        return line.to_vec();
    };
    let mut changed = false;
    for rule in rules {
        let mut node = Some(&mut value);
        for key in &rule.path {
            node = node.and_then(|n| n.get_mut(key.as_str()));
        }
        if let Some(Value::Object(object)) = node {
            for key in &rule.keys {
                changed |= object.remove(key.as_str()).is_some();
            }
        }
    }
    if !changed {
        return line.to_vec();
    }
    let mut out = serde_json::to_vec(&value).unwrap_or_else(|_| line.to_vec());
    if newline {
        out.push(b'\n');
    }
    out
}

async fn spawn_pty(shared: &Arc<Shared>, spec: &SpawnSpec) -> io::Result<()> {
    if spec.argv.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "empty command"));
    }
    let size = PtySize {
        rows: spec.rows.max(1),
        cols: spec.cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    };
    let pair = native_pty_system()
        .openpty(size)
        .map_err(io::Error::other)?;
    let mut command = CommandBuilder::from_argv(spec.argv.iter().map(OsString::from).collect());
    command.cwd(&spec.cwd);
    command.env_clear();
    command.env("TERM", "xterm-256color");
    for (name, value) in &spec.env {
        command.env(name, value);
    }
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(io::Error::other)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(io::Error::other)?;
    let mut writer = pair.master.take_writer().map_err(io::Error::other)?;
    let pid = child.process_id().unwrap_or(0);
    record_start(shared, pid, spec).await;
    let master = Arc::new(Mutex::new(pair.master));
    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<StdinMsg>();
    *shared.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(Child {
        pid,
        kind: SpawnKind::Pty,
        stdin: input_tx,
        master: Some(master),
        stopping: AtomicBool::new(false),
        stdin_closed: AtomicBool::new(false),
        close_sent: AtomicBool::new(false),
        stop_close: Mutex::new(None),
    }));

    // the terminal's blocking ends run on threads; keystrokes are not logged
    std::thread::spawn(move || {
        while let Some(message) = input_rx.blocking_recv() {
            if let StdinMsg::Write { data, .. } = message
                && writer
                    .write_all(&data)
                    .and_then(|()| writer.flush())
                    .is_err()
            {
                break;
            }
        }
    });
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buffer = vec![0u8; 32 * 1024];
        while let Ok(n) = reader.read(&mut buffer) {
            if n == 0 || out_tx.send(buffer[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let log_shared = shared.clone();
    let logger = tokio::spawn(async move {
        while let Some(mut chunk) = out_rx.recv().await {
            while chunk.len() < 64 * 1024 {
                match out_rx.try_recv() {
                    Ok(more) => chunk.extend_from_slice(&more),
                    Err(_) => break,
                }
            }
            log_shared
                .log(Record::new(Channel::Stdout, vec![], chunk))
                .await;
        }
    });
    let (done_tx, done_rx) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = done_tx.send(child.wait());
    });
    let shared = shared.clone();
    tokio::spawn(async move {
        let record = match done_rx.await {
            Ok(Ok(status)) => match status.signal() {
                Some(description) => {
                    exit_record(None, Some(signals::from_description(description)))
                }
                None => exit_record(Some(status.exit_code() as i32), None),
            },
            _ => exit_record(None, None),
        };
        finish(shared, vec![logger], record).await
    });
    Ok(())
}
