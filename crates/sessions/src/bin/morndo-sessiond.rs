//! `morndo-sessiond`: runs every lane as a session (ADR-0046).

use std::path::PathBuf;

use clap::{Parser, ValueEnum};
use sessions::daemon::{Config, KeeperLaunch};

#[derive(Clone, Copy, ValueEnum)]
enum Launch {
    Setsid,
    Systemd,
}

/// The session daemon: one per machine. It listens on `RUN_DIR/sessiond.sock` and, with `--ws`, on a
/// token-guarded WebSocket gateway, and prints one JSON line to stdout when it is ready.
#[derive(Parser)]
#[command(name = "morndo-sessiond", version = sessions::VERSION)]
struct Args {
    /// Where sessions are kept (created with mode 0700); default `~/.local/share/morndo-sessions`.
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Where sockets live (created with mode 0700); keep the path short. Default: the folder of the default socket
    /// (`$XDG_RUNTIME_DIR/morndo-sessions`, see `morndo-session --help`), where clients look for it.
    #[arg(long)]
    run_dir: Option<PathBuf>,
    /// The Claude Code executable. Without it, `claude` is looked up on the login shell's PATH.
    #[arg(long)]
    claude_bin: Option<PathBuf>,
    /// The login shell whose environment sessions start from. The default is the passwd entry's shell.
    #[arg(long)]
    login_shell: Option<PathBuf>,
    /// The keeper executable (default: morndo-keeper next to this one).
    #[arg(long)]
    keeper_bin: Option<PathBuf>,
    /// The gateway's address, for example 127.0.0.1:7600 (port 0 picks one).
    #[arg(long, requires = "token_file")]
    ws: Option<String>,
    /// A file holding the gateway's bearer token.
    #[arg(long, requires = "ws")]
    token_file: Option<PathBuf>,
    /// How keepers are detached from the daemon.
    #[arg(long, value_enum, default_value = "setsid")]
    keeper_launch: Launch,
}

/// glibc raises its mmap threshold as large blocks are freed, after which megabyte-sized buffers (a tool result
/// passing through) are carved from the heap and the process keeps the pages. Fixing the threshold keeps big
/// buffers as mappings that are returned when freed, so memory follows what is live.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn keep_big_buffers_returnable() {
    // SAFETY: mallopt only sets allocator tunables and is called before any other thread exists.
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 128 * 1024);
        libc::mallopt(libc::M_TRIM_THRESHOLD, 512 * 1024);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn keep_big_buffers_returnable() {}

fn main() -> std::process::ExitCode {
    keep_big_buffers_returnable();
    run()
}

#[tokio::main]
async fn run() -> std::process::ExitCode {
    let args = Args::parse();
    let data_dir = match args.data_dir.or_else(sessions::client::default_data_dir) {
        Some(dir) => dir,
        None => {
            sessions::log!("morndo-sessiond: no --data-dir and no HOME to put the sessions under");
            return std::process::ExitCode::from(78);
        }
    };
    let socket = std::env::var_os("MORNDO_SESSIOND_SOCKET")
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from);
    let run_dir = args.run_dir.unwrap_or_else(|| {
        socket
            .as_ref()
            .and_then(|path| path.parent().map(std::path::Path::to_path_buf))
            .or_else(|| {
                sessions::client::default_socket()
                    .parent()
                    .map(std::path::Path::to_path_buf)
            })
            .unwrap_or_default()
    });
    let config = Config {
        data_dir,
        run_dir,
        claude_bin: args.claude_bin,
        login_shell: args
            .login_shell
            .or_else(|| std::env::var_os("MORNDO_LOGIN_SHELL").map(std::path::PathBuf::from)),
        keeper_bin: args.keeper_bin,
        ws: args.ws,
        token_file: args.token_file,
        keeper_launch: match args.keeper_launch {
            Launch::Setsid => KeeperLaunch::Setsid,
            Launch::Systemd => KeeperLaunch::Systemd,
        },
        socket,
    };
    match sessions::daemon::run(config).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            sessions::log!("morndo-sessiond: {error:#}");
            let code = if sessions::daemon::is_setup_error(&error) {
                78
            } else {
                1
            };
            std::process::ExitCode::from(code)
        }
    }
}
