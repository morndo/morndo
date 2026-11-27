//! The session runtime's protocol: the types `morndo-sessiond` and its clients exchange.
//!
//! Messages are JSON-RPC 2.0 (see [`rpc`]). Over a Unix socket each message is one line of UTF-8 JSON;
//! over the WebSocket gateway each message is one text frame. JSON is camelCase. A field that may be
//! absent is left out rather than sent as null. The Rust types are the source of the protocol:
//! `export-session-schema` writes them to `schema/session.schema.json`.

pub mod action;
pub mod event;
pub mod methods;
pub mod rpc;
pub mod schema;
pub mod session;
pub mod time;

pub use action::{
    ActionKind, Answer, AnswerParams, AnswerValue, PendingAction, Question, QuestionOption,
    Resolution,
};
pub use event::{
    Event, EventEnvelope, Item, ItemKind, NoticeLevel, RateLimitWindow, ServerModel,
};
pub use methods::*;
pub use rpc::{ErrorCode, ErrorObject, Notification, Request, RequestId, Response};
pub use session::{
    ClaudeInfo, ClaudeOptions, CreateParams, Cursor, Engine, ExitInfo, PtyOptions, ScreenSnapshot,
    SessionInfo, SessionSnapshot, SessionState, SubscribeMode, SubscribeResult,
};
pub use time::Timestamp;

/// The protocol version this crate describes. Servers answer `initialize` with it; the major number
/// changes only with an incompatible change.
pub const PROTOCOL_VERSION: &str = "1.0.0";
