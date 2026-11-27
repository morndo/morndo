//! Starting keepers and building what they run.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use session_api::{ClaudeOptions, CreateParams, Engine};

use crate::keeper::proto::{ScrubRule, SpawnKind, SpawnSpec};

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
    /// The Claude Code executable.
    pub claude_bin: PathBuf,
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

/// The arguments Claude Code is started with.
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
    args.push(if resume { "--resume" } else { "--session-id" }.to_owned());
    args.push(session_id.to_owned());
    let mut pair = |flag: &str, value: &Option<String>| {
        if let Some(value) = value {
            args.push(flag.to_owned());
            args.push(value.clone());
        }
    };
    pair("--model", &options.model);
    pair("--permission-mode", &options.permission_mode);
    pair("--append-system-prompt", &options.append_system_prompt);
    pair("--setting-sources", &options.setting_sources);
    pair("--effort", &options.effort);
    let mut list = |flag: &str, values: &Option<Vec<String>>| {
        if let Some(values) = values.as_ref().filter(|v| !v.is_empty()) {
            args.push(flag.to_owned());
            args.extend(values.iter().cloned());
        }
    };
    list("--allowedTools", &options.allowed_tools);
    list("--disallowedTools", &options.disallowed_tools);
    list("--add-dir", &options.add_dirs);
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

/// What the keeper runs for a session. `env` is the daemon's environment with the session's added.
pub fn spawn_spec(
    ctx: &Context,
    params: &CreateParams,
    session_id: &str,
    resume: bool,
    env: BTreeMap<String, String>,
) -> SpawnSpec {
    match params.engine {
        Engine::Claude => {
            let options = params.claude.clone().unwrap_or_default();
            let mut argv = vec![ctx.claude_bin.to_string_lossy().into_owned()];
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
                .arg(format!("--unit=morndo-keeper-{short}-{run}"))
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
