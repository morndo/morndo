//! Parameters and results of the methods.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::session::{SessionInfo, SessionState};
pub use crate::event::McpServer;

/// The client's name and version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    /// The name; it is what `action.resolved` reports in `by`.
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
}

/// The state a session can be in once it no longer runs.
pub fn is_final(state: SessionState) -> bool {
    matches!(state, SessionState::Exited | SessionState::Failed)
}
