//! `morndo-keeper`: holds one session's child process. Started by the daemon, one per session.
//!
//! usage: morndo-keeper --dir DIR --socket PATH [--idle-secs N]

use std::path::PathBuf;
use std::time::Duration;

use clap::Parser;

/// Holds a session's child process, logs its output and serves a socket for the daemon.
#[derive(Parser)]
#[command(name = "morndo-keeper", version = sessions::VERSION)]
struct Args {
    /// The directory of the log.
    #[arg(long)]
    dir: PathBuf,
    /// The Unix socket to listen on.
    #[arg(long)]
    socket: PathBuf,
    /// Seconds to wait for the daemon to ask for a program before leaving.
    #[arg(long, default_value_t = 60)]
    idle_secs: u64,
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let args = Args::parse();
    let config = sessions::keeper::server::Config {
        dir: args.dir,
        socket: args.socket,
        idle: Duration::from_secs(args.idle_secs),
    };
    match sessions::keeper::server::run(config).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            sessions::log!("morndo-keeper: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
