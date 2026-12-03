//! `morndo-sessiond`: the daemon that runs every lane as a session.

pub mod launch;
mod login;
pub mod outq;
pub mod rpc;
pub mod session;
pub mod transport;
pub mod validate;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context as _, bail};
use serde_json::json;
use session_api::{CreateParams, Engine, ErrorCode, ErrorObject, SessionInfo, Timestamp};
use tokio::net::{TcpListener, UnixListener};

use launch::Context;
pub use launch::KeeperLaunch;
use session::{Cmd, SessionHandle};
use store_dir::SessionDir;

use crate::engine::claude::fingerprint;
use crate::store::meta as store_dir;

/// What `morndo-sessiond` is started with.
#[derive(Debug, Clone)]
pub struct Config {
    /// Where sessions are kept.
    pub data_dir: PathBuf,
    /// Where sockets live.
    pub run_dir: PathBuf,
    /// The Claude Code executable. Unset means it is looked up on the login shell's PATH and the fallback folders.
    pub claude_bin: Option<PathBuf>,
    /// The login shell whose environment sessions start from. Unset means the passwd entry's shell.
    pub login_shell: Option<PathBuf>,
    /// The keeper executable; by default `morndo-keeper` next to this one.
    pub keeper_bin: Option<PathBuf>,
    /// The address of the WebSocket gateway.
    pub ws: Option<String>,
    /// The file holding the gateway's bearer token.
    pub token_file: Option<PathBuf>,
    /// How keepers are detached.
    pub keeper_launch: KeeperLaunch,
    /// The socket file `MORNDO_SESSIOND_SOCKET` names. Unset means `run_dir/sessiond.sock`.
    pub socket: Option<PathBuf>,
}

/// The daemon's shared state.
pub struct Daemon {
    ctx: Arc<Context>,
    sessions: tokio::sync::RwLock<BTreeMap<String, SessionHandle>>,
    shorts: std::sync::Mutex<HashSet<String>>,
    create_lock: tokio::sync::Mutex<()>,
    claude_check: tokio::sync::Mutex<()>,
    last_created: std::sync::Mutex<i64>,
    next_connection: AtomicU64,
    /// The session each create key made. The key is kept in that session's `meta.json`, so a daemon restart finds it.
    created: std::sync::Mutex<std::collections::HashMap<String, CreatedSession>>,
}

#[derive(Clone)]
struct CreatedSession {
    id: String,
    fingerprint: String,
}

fn invalid(message: impl Into<String>) -> ErrorObject {
    ErrorCode::InvalidParams.with(message)
}

fn key_reused() -> ErrorObject {
    invalid("the idempotency key was used for a different call")
}

fn environment_names(env: Option<&BTreeMap<String, String>>) -> impl Iterator<Item = &str> {
    env.into_iter()
        .flat_map(|vars| vars.keys().map(String::as_str))
}

/// Uses the same inputs for a new create and for a key rebuilt from the stored metadata.
fn create_fingerprint<'a>(params: &CreateParams, names: impl Iterator<Item = &'a str>) -> String {
    let CreateParams {
        engine,
        cwd,
        title,
        env: _,
        account,
        claude,
        pty,
        idempotency_key: _,
    } = params;
    fingerprint(&json!(["session.create", {
        "engine": engine,
        "cwd": cwd,
        "title": title,
        "envNames": names.collect::<BTreeSet<_>>(),
        "account": account,
        "claude": claude,
        "pty": pty,
    }]))
}

/// Why a terminal size over the caps is refused.
pub(crate) fn too_big() -> String {
    format!(
        "a terminal is at most {} columns by {} rows",
        crate::screen::MAX_COLS,
        crate::screen::MAX_ROWS
    )
}

fn is_uuid(text: &str) -> bool {
    let parts: Vec<&str> = text.split('-').collect();
    parts.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&parts)
            .all(|(n, p)| p.len() == *n && p.chars().all(|c| c.is_ascii_hexdigit()))
}

impl Daemon {
    pub(crate) fn new_connection(&self) -> Arc<rpc::Conn> {
        Arc::new(rpc::Conn {
            id: self.next_connection.fetch_add(1, Ordering::SeqCst),
            out: outq::OutQueue::new(session::QUEUE_LIMIT),
            name: std::sync::Mutex::new("anonymous".to_owned()),
            subscribed: std::sync::Mutex::new(HashSet::new()),
            lanes: std::sync::Mutex::new(std::collections::HashMap::new()),
            inflight: std::sync::atomic::AtomicUsize::new(0),
            idle: tokio::sync::Notify::new(),
        })
    }

    pub(crate) async fn connection_closed(&self, conn: &rpc::Conn) {
        conn.out.finish();
        conn.lanes.lock().unwrap_or_else(|e| e.into_inner()).clear();
        let subscribed: Vec<String> = conn
            .subscribed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .collect();
        let sessions = self.sessions.read().await;
        for id in subscribed {
            if let Some(handle) = sessions.get(&id) {
                let _ = handle.tx.send(Cmd::Unsubscribe { conn_id: conn.id });
            }
        }
    }

    /// The session with this id.
    pub async fn get(&self, id: &str) -> Result<SessionHandle, ErrorObject> {
        self.sessions
            .read()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| ErrorCode::UnknownSession.with(format!("there is no session {id}")))
    }

    /// Whether a session with this id exists.
    pub async fn exists(&self, id: &str) -> bool {
        self.sessions.read().await.contains_key(id)
    }

    /// Every session, oldest first.
    pub async fn list(&self) -> Vec<SessionInfo> {
        let mut all: Vec<SessionInfo> = self
            .sessions
            .read()
            .await
            .values()
            .map(SessionHandle::info)
            .collect();
        all.sort_by(|a, b| (&a.created_at, &a.session_id).cmp(&(&b.created_at, &b.session_id)));
        all
    }

    async fn engine_status(&self, engine: &str) -> session_api::EngineReadiness {
        use session_api::EngineReadiness;

        if engine != "claude" {
            return EngineReadiness::Unknown;
        }
        // A single auth command is enough even if multiple clients ask at once.
        let Ok(_check) = self.claude_check.try_lock() else {
            return EngineReadiness::Unknown;
        };
        launch::claude_readiness(&self.ctx).await
    }

    /// The session a create key made, while it exists.
    async fn created_by(
        &self,
        key: Option<&(String, String)>,
    ) -> Result<Option<SessionInfo>, ErrorObject> {
        let Some((name, fingerprint)) = key else {
            return Ok(None);
        };
        let created = self
            .created
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(name)
            .cloned();
        let Some(created) = created else {
            return Ok(None);
        };
        let Ok(handle) = self.get(&created.id).await else {
            return Ok(None);
        };
        if created.fingerprint != *fingerprint {
            return Err(key_reused());
        }
        Ok(Some(handle.info()))
    }

    /// Creates a session. A repeat of a create key answers the session the first create made, and makes none.
    pub async fn create(&self, mut params: CreateParams) -> Result<SessionInfo, ErrorObject> {
        let cwd = std::path::absolute(&params.cwd)
            .map_err(|e| invalid(format!("cwd is not a path: {e}")))?;
        params.cwd = cwd.to_string_lossy().into_owned();
        let key = params.idempotency_key.clone().map(|name| {
            let fingerprint = create_fingerprint(&params, environment_names(params.env.as_ref()));
            (name, fingerprint)
        });
        if let Some(info) = self.created_by(key.as_ref()).await? {
            return Ok(info);
        }
        if !cwd.is_dir() {
            return Err(invalid(format!(
                "the working directory {} does not exist",
                cwd.display()
            )));
        }
        for name in params.env.iter().flat_map(|env| env.keys()) {
            if name.is_empty() || name.contains(['=', '\0']) {
                return Err(invalid(format!(
                    "{name:?} is not a valid environment variable name"
                )));
            }
        }
        match params.engine {
            Engine::Claude => {
                if let Some(options) = &params.claude {
                    launch::check_claude_options(options).map_err(invalid)?;
                }
                if let Some(resume) = params.claude.as_ref().and_then(|c| c.resume.as_deref())
                    && !is_uuid(resume)
                {
                    return Err(invalid("claude.resume must be a session id (a UUID)"));
                }
            }
            Engine::Pty => {
                let Some(pty) = &params.pty else {
                    return Err(invalid("a pty session needs pty options"));
                };
                if pty.command.is_empty() || pty.command[0].is_empty() {
                    return Err(invalid("pty.command needs a program"));
                }
                if pty.cols == 0 || pty.rows == 0 {
                    return Err(invalid("a terminal needs at least one column and one row"));
                }
                if !crate::screen::size_fits(pty.cols, pty.rows) {
                    return Err(invalid(too_big()));
                }
            }
        }
        let _creating = self.create_lock.lock().await;
        // a repeat that came while the first create of its key was running
        if let Some(info) = self.created_by(key.as_ref()).await? {
            return Ok(info);
        }
        let id = match params
            .claude
            .as_ref()
            .and_then(|c| c.resume.clone())
            .filter(|_| params.engine == Engine::Claude)
        {
            Some(resume) => resume.to_ascii_lowercase(),
            None => uuid::Uuid::new_v4().to_string(),
        };
        if self.sessions.read().await.contains_key(&id) {
            return Err(invalid(format!("session {id} already exists")));
        }
        let hex: String = id.chars().filter(|c| *c != '-').collect();
        let short = {
            let mut shorts = self.shorts.lock().unwrap_or_else(|e| e.into_inner());
            let short = [8, 12]
                .iter()
                .map(|n| hex[..*n].to_owned())
                .find(|s| !shorts.contains(s))
                .ok_or_else(|| ErrorCode::Internal.with("no free short id"))?;
            shorts.insert(short.clone());
            short
        };
        // creation times are strictly increasing, so the list order is the creation order
        let created_at = {
            let mut last = self.last_created.lock().unwrap_or_else(|e| e.into_inner());
            let now = Timestamp::now().millis().unwrap_or(0);
            *last = now.max(*last + 1);
            Timestamp::from_millis(*last).unwrap_or_else(Timestamp::now)
        };
        match session::create(
            self.ctx.clone(),
            params,
            id.clone(),
            short.clone(),
            created_at,
        )
        .await
        {
            Ok(handle) => {
                let info = handle.info();
                if let Some((key, fingerprint)) = key {
                    self.created
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(
                            key,
                            CreatedSession {
                                id: id.clone(),
                                fingerprint,
                            },
                        );
                }
                self.sessions.write().await.insert(id, handle);
                Ok(info)
            }
            Err(e) => {
                self.shorts
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&short);
                Err(e)
            }
        }
    }

    /// Removes an ended session and its files.
    pub async fn remove(&self, id: &str) -> Result<(), ErrorObject> {
        let handle = self.get(id).await?;
        handle.call(|reply| Cmd::Remove { reply }).await?;
        let handle = self.sessions.write().await.remove(id);
        if let Some(handle) = handle {
            self.created
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|_, made| made.id != id);
            let dir = SessionDir::new(&self.ctx.data_dir, &handle.id);
            if let Ok(meta) = store_dir::read(&dir) {
                self.shorts
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&meta.short);
            }
            std::fs::remove_dir_all(&dir.root).map_err(|e| {
                ErrorCode::Internal.with(format!("cannot delete the session's files: {e}"))
            })?;
        }
        Ok(())
    }
}

/// A setup the unit must not restart: a folder others can enter, a path that cannot be used, a flag value that is not a file.
#[derive(Debug)]
pub struct SetupError(pub String);

impl std::fmt::Display for SetupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SetupError {}

pub fn is_setup_error(err: &anyhow::Error) -> bool {
    err.chain()
        .any(|cause| cause.downcast_ref::<SetupError>().is_some())
}

fn setup(message: impl Into<String>) -> anyhow::Error {
    SetupError(message.into()).into()
}

/// Creates `path` with mode 0700 when missing; refuses one another user owns or that others can enter.
fn private_dir(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .map_err(|e| setup(format!("cannot create {}: {e}", path.display())))?;
    let meta = std::fs::metadata(path)
        .map_err(|e| setup(format!("cannot read {}: {e}", path.display())))?;
    let mode = meta.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(setup(format!(
            "{} has mode {mode:o}: it must not be accessible to group or others (chmod 700 it)",
            path.display()
        )));
    }
    if meta.uid() != rustix::process::geteuid().as_raw() {
        return Err(setup(format!("{} belongs to another user", path.display())));
    }
    Ok(())
}

fn absolute(path: &Path) -> anyhow::Result<PathBuf> {
    std::path::absolute(path).with_context(|| format!("{} is not a usable path", path.display()))
}

/// Runs the daemon until it is told to stop. Sessions and their keepers keep running when it does.
/// The keeper executable when none is named. A release folder keeps every Version in `<releases>/<version>/` and the one
/// that runs behind the link `<releases>/current`; a daemon running from `<releases>/<version>/bin` starts its keepers
/// through `<releases>/current/bin/morndo-keeper`, so a keeper is never tied to a Version's folder (an update moves
/// `current`, and the Version it leaves can be removed once its keepers have ended). Anywhere else (a build folder), the
/// keeper next to the daemon.
fn default_keeper_bin() -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let beside = exe.with_file_name("morndo-keeper");
    let releases = exe.parent().and_then(Path::parent).and_then(Path::parent);
    if let Some(releases) = releases {
        let current = releases.join("current/bin/morndo-keeper");
        if current.is_file() {
            return Ok(current);
        }
    }
    Ok(beside)
}

pub async fn run(config: Config) -> anyhow::Result<()> {
    // A stop is caught from the start: once the socket exists (what a service manager or a client takes as ready), a
    // SIGTERM or SIGINT stops the daemon cleanly, after what it is doing at start, never by the signal's default action.
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut int = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    // every refusal at start says what is wrong, before anything is created
    let gateway_address = config
        .ws
        .as_deref()
        .map(check_gateway_address)
        .transpose()
        .map_err(setup)?;
    let data_dir = absolute(&config.data_dir).map_err(|e| setup(format!("{e:#}")))?;
    let run_dir = absolute(&config.run_dir).map_err(|e| setup(format!("{e:#}")))?;
    private_dir(&data_dir)?;
    private_dir(&run_dir)?;
    launch::check_run_dir(&run_dir).map_err(setup)?;
    let keeper_bin = match &config.keeper_bin {
        Some(path) => {
            let path = absolute(path).map_err(|e| setup(format!("{e:#}")))?;
            if !path.is_file() {
                return Err(setup(format!(
                    "{}: --keeper-bin is not a file",
                    path.display()
                )));
            }
            path
        }
        None => default_keeper_bin()?,
    };
    let login_shell = match &config.login_shell {
        Some(path) => {
            let path = absolute(path).map_err(|e| setup(format!("{e:#}")))?;
            if !path.is_file() {
                return Err(setup(format!(
                    "{}: --login-shell is not a file",
                    path.display()
                )));
            }
            Some(path)
        }
        None => None,
    };
    let claude_bin = match &config.claude_bin {
        Some(path) if path.components().count() > 1 => Some(absolute(path)?),
        Some(path) => Some(path.clone()),
        None => None,
    };

    // one daemon per run directory
    let lock_path = run_dir.join("sessiond.lock");
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)?;
    if rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive).is_err() {
        bail!(
            "another morndo-sessiond already runs with the run directory {}",
            run_dir.display()
        );
    }
    {
        use std::io::Write;
        let mut file = &lock;
        let _ = file.set_len_zero();
        let _ = write!(file, "{}", std::process::id());
    }

    let login = login::LoginEnv::new(login_shell);
    login.warm();
    let socket_path = config
        .socket
        .clone()
        .unwrap_or_else(|| run_dir.join("sessiond.sock"));
    // A socket named outside the run directory is held to the same rule: the folder is this user's, and
    // group and others cannot enter it. The socket is offered as soon as that check has passed.
    if let Some(parent) = socket_path.parent()
        && !parent.as_os_str().is_empty()
    {
        private_dir(parent)?;
    }
    // The final path appears only once the socket listens: bind and listen on a temporary name beside it, give it
    // its mode, then rename it over any stale file. A client that connects the instant the path exists is accepted.
    let staging = socket_path.with_file_name(format!(".sessiond-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&staging);
    let listener = UnixListener::bind(&staging)
        .with_context(|| format!("cannot listen on {}", socket_path.display()))?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&staging, &socket_path)
        .with_context(|| format!("cannot listen on {}", socket_path.display()))?;

    let gateway = match (&config.ws, &config.token_file) {
        (Some(_), Some(token_file)) => {
            let token = read_token(token_file)?;
            let address = gateway_address.ok_or_else(|| anyhow::anyhow!("no gateway address"))?;
            let tcp = TcpListener::bind(address)
                .await
                .with_context(|| format!("cannot listen on {address}"))?;
            Some((tcp, token))
        }
        (Some(_), None) => bail!("--ws needs --token-file"),
        (None, Some(_)) => bail!("--token-file needs --ws"),
        (None, None) => None,
    };

    let ctx = Arc::new(Context {
        data_dir: data_dir.clone(),
        run_dir: run_dir.clone(),
        claude_bin,
        keeper_bin,
        launch: config.keeper_launch,
        login,
    });
    let daemon = Arc::new(Daemon {
        ctx: ctx.clone(),
        sessions: tokio::sync::RwLock::new(BTreeMap::new()),
        shorts: std::sync::Mutex::new(HashSet::new()),
        create_lock: tokio::sync::Mutex::new(()),
        claude_check: tokio::sync::Mutex::new(()),
        last_created: std::sync::Mutex::new(0),
        next_connection: AtomicU64::new(1),
        created: std::sync::Mutex::new(std::collections::HashMap::new()),
    });
    daemon.recover_all().await;

    let ws_address = match &gateway {
        Some((tcp, _)) => Some(tcp.local_addr()?.to_string()),
        None => None,
    };
    if let Some((tcp, token)) = gateway {
        tokio::spawn(transport::serve_ws(daemon.clone(), tcp, token));
    }
    tokio::spawn(transport::serve_unix(daemon.clone(), listener));

    {
        // a closed stdout must not end the daemon
        use std::io::Write as _;
        let ready = json!({"ready": true, "socket": socket_path, "ws": ws_address, "pid": std::process::id(), "version": crate::VERSION});
        let _ = writeln!(std::io::stdout(), "{ready}");
        let _ = std::io::stdout().flush();
    }

    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
    crate::log!("sessiond: stopping; sessions and their keepers keep running");
    let _ = std::fs::remove_file(&socket_path);
    drop(lock);
    Ok(())
}

trait SetLenZero {
    fn set_len_zero(&mut self) -> std::io::Result<()>;
}

impl SetLenZero for &std::fs::File {
    fn set_len_zero(&mut self) -> std::io::Result<()> {
        (**self).set_len(0)
    }
}

impl Daemon {
    /// Finds the sessions a previous daemon left and brings them back.
    async fn recover_all(self: &Arc<Self>) {
        let root = self.ctx.data_dir.join("sessions");
        let Ok(entries) = std::fs::read_dir(&root) else {
            return;
        };
        let mut tasks = Vec::new();
        for entry in entries.flatten() {
            let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let dir = SessionDir::new(&self.ctx.data_dir, &id);
            if !dir.meta().exists() {
                continue;
            }
            if let Ok(meta) = store_dir::read(&dir) {
                if let Some(key) = meta.params.idempotency_key.clone() {
                    let fingerprint =
                        create_fingerprint(&meta.params, meta.env_names.iter().map(String::as_str));
                    self.created
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(
                            key,
                            CreatedSession {
                                id: meta.session_id,
                                fingerprint,
                            },
                        );
                }
                self.shorts
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(meta.short);
            }
            let ctx = self.ctx.clone();
            tasks.push(tokio::spawn(async move {
                (id, session::recover(ctx, dir).await)
            }));
        }
        for task in tasks {
            match task.await {
                Ok((id, Ok(handle))) => {
                    if let Some(ms) = handle.info().created_at.millis() {
                        let mut last = self.last_created.lock().unwrap_or_else(|e| e.into_inner());
                        *last = (*last).max(ms);
                    }
                    self.sessions.write().await.insert(id, handle);
                }
                Ok((id, Err(error))) => {
                    crate::log!("sessiond: cannot recover session {id}: {error:#}")
                }
                Err(error) => crate::log!("sessiond: recovery task failed: {error}"),
            }
        }
    }
}

/// Reads the gateway's bearer token. The file must be the caller's own and closed to group and others, and the
/// token at least 16 characters.
pub fn read_token(path: &Path) -> anyhow::Result<String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let metadata = std::fs::metadata(path).map_err(|e| {
        setup(format!(
            "cannot read the token file {}: {e}",
            path.display()
        ))
    })?;
    let mode = metadata.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(setup(format!(
            "the token file {} has mode {mode:o}: it must not be readable by group or others (chmod 600 it)",
            path.display()
        )));
    }
    if metadata.uid() != rustix::process::geteuid().as_raw() {
        return Err(setup(format!(
            "the token file {} belongs to another user",
            path.display()
        )));
    }
    let token = std::fs::read_to_string(path).map_err(|e| {
        setup(format!(
            "cannot read the token file {}: {e}",
            path.display()
        ))
    })?;
    let token = token.trim().to_owned();
    if token.len() < 16 {
        return Err(setup(format!(
            "the gateway token in {} is too short: use at least 16 characters",
            path.display()
        )));
    }
    Ok(token)
}

/// The gateway speaks plain `ws://` with a bearer token, so it listens on this machine only: any address that is
/// not loopback is refused. Remote access belongs behind an authenticated, encrypted channel.
pub fn check_gateway_address(address: &str) -> Result<std::net::SocketAddr, String> {
    let parsed: std::net::SocketAddr = address.parse().map_err(|_| {
        format!("--ws wants a loopback address and a port such as 127.0.0.1:7600, not {address:?}")
    })?;
    if !parsed.ip().is_loopback() {
        return Err(format!(
            "--ws {address}: the gateway listens on this machine only (a loopback address such as 127.0.0.1:7600), because it speaks plain ws:// with a bearer token; put an authenticated, encrypted channel in front of it for remote access"
        ));
    }
    Ok(parsed)
}
