//! The session runtime (ADR-0046): a daemon that runs every lane as a session, a keeper per session that
//! holds the process and outlives the daemon, the engines that turn a process's output into events, and
//! the client the command line uses.

/// Writes a line to stderr and never panics: a daemon or a keeper whose stderr was closed (a parent that went
/// away, a pipe that was shut) must go on, and `eprintln!` would kill it with a panic nobody can read.
#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let mut err = std::io::stderr();
        let _ = writeln!(err, $($arg)*);
        let _ = err.flush();
    }};
}

pub mod client;
pub mod daemon;
mod disk;
pub mod engine;
pub mod keeper;
pub mod projection;
pub mod screen;
pub mod store;

/// The version of the runtime, reported in the daemon's ready line, in `initialize` and by `--version`: the Release's
/// Version when the build set `MORNDO_VERSION` (scripts/release/build-native.sh), else the crate's own.
pub const VERSION: &str = match option_env!("MORNDO_VERSION") {
    Some(version) if !version.is_empty() => version,
    _ => env!("CARGO_PKG_VERSION"),
};
