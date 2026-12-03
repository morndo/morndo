//! Parameters and results of the methods.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub use crate::event::McpServer;
use crate::session::{SessionInfo, SessionState};

/// The client's name and version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    /// The name; it is what `action.resolved` reports in `by`. On the socket it is the client's own word; a relay
    /// that serves several people (the hub) sets it to the person who answered.
    pub name: String,
    /// The version.
    pub version: String,
}

/// The server's name and version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    /// The name.
    pub name: String,
    /// The version.
    pub version: String,
}

/// `initialize` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    /// The protocol version the client speaks; the major number must match the server's.
    pub protocol_version: String,
    /// The client.
    pub client: ClientInfo,
}

/// `initialize` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    /// The protocol version the server speaks.
    pub protocol_version: String,
    /// The server.
    pub server: ServerInfo,
    /// The engines it offers.
    pub engines: Vec<String>,
}

/// `engine.status` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct EngineStatusParams {
    /// The engine to check. Engines without a readiness check answer unknown.
    pub engine: String,
}

/// Whether the engine is ready to start a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum EngineReadiness {
    Ok,
    Missing,
    Unknown,
}

/// `engine.status` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct EngineStatusResult {
    /// Readiness in the daemon's session launch environment.
    pub readiness: EngineReadiness,
}

/// `session.list` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListResult {
    /// Every session, oldest first.
    pub sessions: Vec<SessionInfo>,
}

/// Params of the methods that take only a session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionParams {
    /// The session.
    pub session_id: String,
}

/// A result that holds one session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionResult {
    /// The session.
    pub session: SessionInfo,
}

/// `session.subscribe` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeParams {
    /// The session.
    pub session_id: String,
    /// The first sequence number wanted. Without it, or when the daemon no longer holds it, the client
    /// gets a snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_seq: Option<u64>,
}

/// `session.send` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SendParams {
    /// The session.
    pub session_id: String,
    /// The message.
    pub text: String,
    /// Names this call. A repeat of a key the session has seen returns the first outcome and sends nothing again, also
    /// after a daemon restart; the key is kept with the message it sent (the newest 4096 keys of a session). At most
    /// 512 bytes, no control characters. Reusing the key for a different method or parameters returns InvalidParams.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

/// `session.interrupt` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InterruptParams {
    /// The session.
    pub session_id: String,
    /// Names this call, as `session.send`'s does: a repeat returns the first outcome and stops nothing again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

/// `session.interrupt` result: what the stop did.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InterruptResult {
    /// What the stop did. Every server of protocol 1.4.0 or later sends it; an earlier one answered `{}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<InterruptOutcome>,
}

/// What a `session.interrupt` did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum InterruptOutcome {
    /// A turn was running, and the interrupt went to it now. A message queued behind it runs next.
    Now,
    /// A sent message's turn had not started and no other turn was running. The stop is kept and goes to that turn the
    /// moment it starts; a second stop for the same turn changes nothing.
    AtStart,
    /// No turn was running and no sent message was waiting for its turn. Nothing was sent, and no `interrupted` event
    /// was made.
    Nothing,
}

/// `session.setModel` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetModelParams {
    /// The session.
    pub session_id: String,
    /// The model.
    pub model: String,
}

/// `session.setPermissionMode` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetPermissionModeParams {
    /// The session.
    pub session_id: String,
    /// The mode, such as `acceptEdits`, `plan` or `default`.
    pub mode: String,
}

/// `session.input` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InputParams {
    /// The session.
    pub session_id: String,
    /// The bytes to type, base64.
    pub data: String,
}

/// `session.resize` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResizeParams {
    /// The session.
    pub session_id: String,
    /// Width in columns.
    pub cols: u16,
    /// Height in rows.
    pub rows: u16,
}

/// `session.stop` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopParams {
    /// The session.
    pub session_id: String,
    /// Kill the process at once instead of asking it to finish.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force: Option<bool>,
    /// Why the session is stopping. Written into its history before the process is asked to end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `session.restart` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RestartParams {
    /// The session.
    pub session_id: String,
    /// Environment variables for the new process. Values are never stored, so after a daemon restart
    /// the client must give them again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<std::collections::BTreeMap<String, String>>,
    /// Names this call, as `session.send`'s does: a repeat returns the session as it is now and starts nothing again.
    /// Only environment variable names count toward the match.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

/// `session.history` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HistoryParams {
    /// The session.
    pub session_id: String,
    /// Return the items before this one (an `itemId`); without it, the newest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    /// At most this many items (default 50, most 200).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// `session.history` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HistoryResult {
    /// The items, oldest first; item text over 64 KiB is cut and marked `truncated`.
    pub items: Vec<crate::event::Item>,
    /// Whether there are items older than the first returned.
    pub more: bool,
}

/// `session.item` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ItemParams {
    /// The session.
    pub session_id: String,
    /// The item.
    pub item_id: String,
}

/// `session.item` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ItemResult {
    /// The item, whole.
    pub item: crate::event::Item,
}

/// The params of a `session.resync` notification: the subscription to this session ended because the client
/// fell too far behind; subscribe again (with a `fromSeq` it still holds, or for a snapshot).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResyncNotice {
    /// The session.
    pub session_id: String,
    /// The sequence number of the newest event at that moment.
    pub last_seq: u64,
}

/// `session.action` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActionParams {
    /// The session.
    pub session_id: String,
    /// The open action.
    pub action_id: String,
}

/// `session.action` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    /// The open action, whole: nothing cut.
    pub action: crate::action::PendingAction,
}

/// The state a session can be in once it no longer runs.
pub fn is_final(state: SessionState) -> bool {
    matches!(state, SessionState::Exited | SessionState::Failed)
}
