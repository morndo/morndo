//! The session runtime (ADR-0046): a daemon that runs every lane as a session, a keeper per session that
//! holds the process and outlives the daemon, the engines that turn a process's output into events, and
//! the client the command line uses.

pub mod client;
pub mod daemon;
pub mod engine;
pub mod keeper;
pub mod projection;
pub mod screen;
pub mod store;

/// The version of the runtime, reported in the daemon's ready line and in `initialize`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
