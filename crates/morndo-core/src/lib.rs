//! The Mac app's core (ADR-0045): the hub client and the live feed, reached from Swift through UniFFI.
//!
//! The bridge stays small and stable: bytes in, bytes out, and a listener for the feed. Swift decodes the bytes with
//! the types it generates from the cockpit schema; this crate knows nothing of the contract beyond the feed's frame
//! header (`seq`, and the reset signal), which it needs to resume.

mod backoff;
mod client;
mod error;
mod feed;

pub use backoff::Backoff;
pub use client::HubClient;
pub use error::HubError;
pub use feed::{ConnectionState, FeedListener};

uniffi::setup_scaffolding!();

/// The one async runtime of the process. HTTP and the feed run on it; Swift only awaits.
pub(crate) fn runtime() -> &'static tokio::runtime::Runtime {
    use std::sync::OnceLock;
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("morndo-core")
            .enable_all()
            .build()
            .expect("the core's async runtime starts")
    })
}
