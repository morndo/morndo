//! The keeper: one small process per session that owns the child's pipes or terminal, writes everything
//! the child prints (and everything written to it) to an append-only log with offsets, and serves a
//! socket the daemon reconnects to after a restart. It knows nothing about any agent protocol.

pub mod log;
pub mod proto;
pub mod server;
pub mod signals;
