//! Starting keepers and building what they run.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use session_api::{ClaudeOptions, CreateParams, Engine};
use tokio::net::UnixStream;

use crate::keeper::proto::{FromKeeper, ScrubRule, SpawnKind, SpawnSpec, ToKeeper};

/// How a keeper is detached from the daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeeperLaunch {
    /// The keeper calls `setsid()`: it leaves the daemon's session and process group. For launchd and plain use.
    Setsid,
    /// The keeper runs as a transient systemd user unit, so stopping the daemon's unit does not take it along.
    Systemd,
}

/// What every session needs to know about the daemon around it.
#[derive(Debug, Clone)]
pub struct Context {
    /// Where sessions are kept.
    pub data_dir: PathBuf,
    /// Where sockets live.
    pub run_dir: PathBuf,
    /// The Claude Code executable, when `--claude-bin` named one. Otherwise it is looked up on the session's PATH.
    pub claude_bin: Option<PathBuf>,
    /// The person's login environment, resolved as sessions start.
    pub(super) login: std::sync::Arc<super::login::LoginEnv>,
    /// The keeper executable.
    pub keeper_bin: PathBuf,
    /// How keepers are detached.
    pub launch: KeeperLaunch,
}

/// The longest keeper socket name: `k-<12 hex>-<4 digits>.sock`.
pub const LONGEST_SOCKET_NAME: &str = "k-123456789abc-9999.sock";

/// The most bytes a Unix socket path may have on this platform, terminator excluded.
pub const SOCKET_PATH_LIMIT: usize = if cfg!(target_os = "macos") { 103 } else { 107 };

/// Checks that keeper sockets fit under `run_dir`.
pub fn check_run_dir(run_dir: &Path) -> Result<(), String> {
    let longest = run_dir.join(LONGEST_SOCKET_NAME);
    let length = longest.as_os_str().len();
    if length > SOCKET_PATH_LIMIT {
        return Err(format!(
            "the run directory {} is too long: a keeper socket path would take {length} bytes and this platform allows {SOCKET_PATH_LIMIT}; use a shorter --run-dir",
            run_dir.display()
        ));
    }
    Ok(())
}

/// A keeper's socket path.
pub fn keeper_socket(run_dir: &Path, short: &str, run: u32) -> PathBuf {
    run_dir.join(format!("k-{short}-{run}.sock"))
}

/// The transient user unit a keeper is, derived here and nowhere from the keeper's own word.
pub(super) fn keeper_unit(short: &str, run: u32) -> String {
    format!("morndo-keeper-{short}-{run}.service")
}

/// Whether something is still accepting connections on a keeper's socket. A timeout, a full backlog or any
/// other uncertain result counts as yes, so a second CLI is not started beside one that may still be there.
pub(super) async fn keeper_socket_accepts(socket: &Path) -> bool {
    if !socket.exists() {
        return false;
    }
    let result =
        tokio::time::timeout(Duration::from_millis(100), UnixStream::connect(socket)).await;
    !matches!(
        result,
        Ok(Err(error))
            if error.kind() == io::ErrorKind::NotFound
                || error.kind() == io::ErrorKind::ConnectionRefused
    )
}

/// The name of the keeper at `socket` when a restart must wait for it: it still accepts, and it is not a
/// keeper of this protocol winding down after its own exit. A compatible hello is that wind-down (the
/// socket stays up for a moment after the exit record), and a restart may go ahead. Anything else still
/// accepting — an incompatible hello, or no readable hello — is the old keeper, and a second CLI must not
/// start beside it. Nothing is written, and the pid in the hello is not signalled.
pub(super) async fn old_keeper_blocking_restart(socket: &Path) -> Option<String> {
    let name = socket
        .file_name()
        .map(|file| file.to_string_lossy().into_owned())
        .unwrap_or_else(|| "keeper".to_owned());
    if !keeper_socket_accepts(socket).await {
        return None;
    }
    let Ok(Ok(mut stream)) =
        tokio::time::timeout(Duration::from_millis(200), UnixStream::connect(socket)).await
    else {
        return Some(name);
    };
    let hello = tokio::time::timeout(
        Duration::from_millis(500),
        FromKeeper::read_from(&mut stream),
    )
    .await;
    match hello {
        Ok(Ok(Some(FromKeeper::Hello { version, .. })))
            if crate::keeper::proto::compatible(&version) =>
        {
            None
        }
        _ => Some(name),
    }
}

async fn systemctl(args: &[&str]) -> bool {
    let mut command = tokio::process::Command::new("systemctl");
    command
        .arg("--user")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    tokio::time::timeout(Duration::from_secs(3), command.status())
        .await
        .is_ok_and(|result| result.is_ok_and(|status| status.success()))
}

/// How long a daemon waits for an incompatible keeper to end after the frozen Stop (S7.2), before the systemd fallback.
const INCOMPATIBLE_STOP_BOUND: Duration = Duration::from_secs(10);
/// The Stop it sends: stdin closed at once, SIGTERM after 3 s, SIGKILL 2 s after that. A real keeper lingers up to about
/// 3 s for its subscribers once its child has ended, so it is gone well inside the bound, and the agent CLI gets its
/// SIGTERM (time to finish writing its conversation) before any fallback.
const INCOMPATIBLE_TERM_AFTER_MS: u64 = 3_000;
const INCOMPATIBLE_KILL_AFTER_MS: u64 = 2_000;

/// Sends the frozen Stop, with the timings above, and waits at most `INCOMPATIBLE_STOP_BOUND`
/// for the keeper to end: this connection closes and the socket no longer accepts. Nothing else is
/// written. The pid in the hello is never used. With systemd, a keeper still answering after the bound
/// is ended through the unit name this daemon derives: its processes are killed, then the unit is stopped.
pub(super) async fn stop_incompatible_keeper(
    mut stream: UnixStream,
    socket: &Path,
    launch: KeeperLaunch,
    short: &str,
    run: u32,
) -> String {
    let keeper = socket
        .file_name()
        .map(|file| file.to_string_lossy().into_owned())
        .unwrap_or_else(|| "keeper".to_owned());
    let stop = ToKeeper::Stop {
        force: false,
        term_after_ms: INCOMPATIBLE_TERM_AFTER_MS,
        kill_after_ms: INCOMPATIBLE_KILL_AFTER_MS,
    };
    let _ = stop.write_to(&mut stream).await;
    let watched = socket.to_path_buf();
    let ended = tokio::time::timeout(INCOMPATIBLE_STOP_BOUND, async move {
        let drain = async {
            let _ = tokio::io::copy(&mut stream, &mut tokio::io::sink()).await;
        };
        let gone = async {
            loop {
                if !keeper_socket_accepts(&watched).await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        tokio::join!(drain, gone);
    })
    .await
    .is_ok();
    if ended {
        return format!("keeper {keeper} stopped");
    }
    if launch == KeeperLaunch::Systemd {
        let unit = keeper_unit(short, run);
        let killed = systemctl(&["kill", "--kill-who=all", "--signal=SIGKILL", &unit]).await;
        let stopped = systemctl(&["stop", &unit]).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while keeper_socket_accepts(socket).await && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if (killed || stopped) && !keeper_socket_accepts(socket).await {
            return format!("systemd ended keeper unit {unit} and its processes");
        }
        return format!(
            "keeper {keeper} did not stop within 10 seconds and systemd could not end unit {unit}"
        );
    }
    format!("keeper {keeper} did not stop within 10 seconds")
}

/// Refuses option values that could pass for flags of their own: a tool rule or a directory that starts with a dash.
/// (Claude Code reads `--allowedTools`, `--disallowedTools` and `--add-dir` as lists, so a value such as
/// `--permission-mode` would become an option.)
pub fn check_claude_options(options: &ClaudeOptions) -> Result<(), String> {
    let lists = [
        ("allowedTools", &options.allowed_tools),
        ("disallowedTools", &options.disallowed_tools),
        ("addDirs", &options.add_dirs),
    ];
    for (name, list) in lists {
        for value in list.iter().flatten() {
            if value.is_empty() || value.starts_with('-') {
                return Err(format!(
                    "claude.{name} values must not be empty or start with \"-\": {value:?}"
                ));
            }
        }
    }
    if let Some(model) = &options.model {
        super::validate::model(model)?;
    }
    if let Some(mode) = &options.permission_mode {
        super::validate::permission_mode(mode)?;
    }
    Ok(())
}

/// The environment a session's process gets: the daemon's, with the session's added. A variable whose name or
/// value is not UTF-8 cannot travel in the spawn frame and is left out rather than stopping the session.
pub fn child_env(
    daemon: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    session: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = daemon
        .into_iter()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect();
    env.extend(session.clone());
    env
}

/// The arguments Claude Code is started with. Every value is passed as one `--flag=value` argument, so no value
/// can be read as a flag.
pub fn claude_args(session_id: &str, resume: bool, options: &ClaudeOptions) -> Vec<String> {
    let mut args: Vec<String> = [
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
        "--permission-prompt-tool=stdio",
        "--include-partial-messages",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    args.push(format!(
        "--{}={session_id}",
        if resume { "resume" } else { "session-id" }
    ));
    let mut one = |flag: &str, value: &Option<String>| {
        if let Some(value) = value {
            args.push(format!("--{flag}={value}"));
        }
    };
    one("model", &options.model);
    one("permission-mode", &options.permission_mode);
    one("append-system-prompt", &options.append_system_prompt);
    one("setting-sources", &options.setting_sources);
    one("effort", &options.effort);
    for (flag, values) in [
        ("allowedTools", &options.allowed_tools),
        ("disallowedTools", &options.disallowed_tools),
        ("add-dir", &options.add_dirs),
    ] {
        for value in values.iter().flatten() {
            args.push(format!("--{flag}={value}"));
        }
    }
    args
}

/// Keys of Claude Code's account object that never leave the keeper.
const ACCOUNT_KEYS: [&str; 7] = [
    "email",
    "emailAddress",
    "organization",
    "organizationName",
    "organizationUuid",
    "accountUuid",
    "organization_name",
];

/// What the keeper runs for a session. `env` is the person's environment with the session's variables added.
/// `claude_bin` is the agent CLI; a terminal session does not use it.
pub fn spawn_spec(
    params: &CreateParams,
    session_id: &str,
    resume: bool,
    claude_bin: &Path,
    env: BTreeMap<String, String>,
) -> SpawnSpec {
    match params.engine {
        Engine::Claude => {
            let options = params.claude.clone().unwrap_or_default();
            let mut argv = vec![claude_bin.to_string_lossy().into_owned()];
            argv.extend(claude_args(session_id, resume, &options));
            SpawnSpec {
                kind: SpawnKind::Pipe,
                argv,
                cwd: params.cwd.clone(),
                env,
                cols: 0,
                rows: 0,
                line_framing: true,
                scrub: vec![ScrubRule {
                    path: vec!["response".into(), "response".into(), "account".into()],
                    keys: ACCOUNT_KEYS.iter().map(|k| (*k).to_owned()).collect(),
                }],
            }
        }
        Engine::Pty => {
            let pty = params.pty.clone().unwrap_or(session_api::PtyOptions {
                command: Vec::new(),
                cols: 80,
                rows: 24,
            });
            SpawnSpec {
                kind: SpawnKind::Pty,
                argv: pty.command,
                cwd: params.cwd.clone(),
                env,
                cols: pty.cols,
                rows: pty.rows,
                line_framing: false,
                scrub: Vec::new(),
            }
        }
    }
}

/// Starts a keeper for a run; it listens on `socket` and logs to `run_dir/out.log`.
pub async fn launch_keeper(
    ctx: &Context,
    short: &str,
    run: u32,
    run_dir: &Path,
    socket: &Path,
) -> io::Result<()> {
    std::fs::create_dir_all(run_dir)?;
    let errors = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(run_dir.join("keeper.err"))?;
    let mut command = match ctx.launch {
        KeeperLaunch::Setsid => tokio::process::Command::new(&ctx.keeper_bin),
        KeeperLaunch::Systemd => {
            let mut command = tokio::process::Command::new("systemd-run");
            command
                .args(["--user", "--collect", "--quiet"])
                .arg(format!("--unit={}", keeper_unit(short, run)))
                .arg("--description=Morndo session keeper")
                .arg(format!(
                    "--property=StandardError=append:{}",
                    run_dir.join("keeper.err").display()
                ))
                .arg("--")
                .arg(&ctx.keeper_bin);
            command
        }
    };
    command
        .arg("--dir")
        .arg(run_dir)
        .arg("--socket")
        .arg(socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(errors));
    let mut child = command.spawn()?;
    // reap it when it ends; a keeper that outlives the daemon is adopted by init
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}

#[cfg(test)]
#[path = "restart_wait.rs"]
mod restart_wait;
