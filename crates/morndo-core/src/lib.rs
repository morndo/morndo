//! The Mac app's core (ADR-0045): the hub client, live feed and session relay, reached from Swift through UniFFI.
//!
//! Swift decodes the JSON bytes with generated cockpit and session types. The live clients read the envelope
//! fields needed to route replies and resume subscriptions.

mod auth;
mod backoff;
mod client;
mod error;
mod feed;
mod link;
mod pin;
mod session_relay;
mod socket;
pub mod unavailable;

pub use auth::{
    AccessPolicy, HubAuthError, TokenExchange, TokenExchangeError, generate_callback_state,
    generate_pkce_verifier, hub_auth_error, pkce_s256_challenge,
};
pub use backoff::Backoff;
pub use client::{HubClient, SheetPage};
pub use error::HubError;
pub use feed::{ConnectionState, FeedListener};
pub use link::{LinkError, LinkSignIn, LinkSignedIn};
pub use pin::HubPin;
pub use session_relay::{SessionRelay, SessionRelayError, SessionRelayListener};

uniffi::setup_scaffolding!();

/// The one async runtime of the process. The clients run on it; Swift only awaits.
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
