//! The session runtime (ADR-0046): a daemon that runs every lane as a session, a keeper per session that
//! holds the process and outlives the daemon, the engines that turn a process's output into events, and
//! the client the command line uses.

/// Writes a line to stderr and never panics: a daemon or a keeper whose stderr was closed (a parent that went
/// away, a pipe that was shut) must go on, and `eprintln!` would kill it with a panic nobody can read.
#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

pub mod client;
pub mod daemon;
pub mod engine;
pub mod keeper;
pub mod projection;
pub mod screen;
pub mod store;

/// The version of the runtime, reported in the daemon's ready line and in `initialize`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
