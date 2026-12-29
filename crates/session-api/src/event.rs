//! Events: the record of a session, numbered by sequence.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::action::{PendingAction, Resolution};
use crate::session::SessionState;
use crate::time::Timestamp;

/// An event with its place in the session's record. It is the params of every `session.event`
/// notification.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EventEnvelope {
    /// The session.
    pub session_id: String,
    /// The event's sequence number: 1 for the first, never reused, no gaps.
    pub seq: u64,
    /// When the event was recorded.
    pub at: Timestamp,
    /// The event.
    pub event: Event,
}

/// The kind of an item that is being streamed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ItemKind {
    /// Text of the assistant.
    Assistant,
    /// Reasoning of the assistant.
    Thinking,
}

fn not(value: &bool) -> bool {
    !*value
}

/// One entry of a conversation. Every item names the tool call it happened under (`parentToolUseId`, null for the
/// main conversation), so a subagent's work nests under its call. `truncated` is set on an item whose text or
/// input was cut to 64 KiB for a snapshot or a history page; `session.item` returns it whole.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Item {
    /// A message a client sent, or a subagent's prompt.
    User {
        /// The item's id.
        item_id: String,
        /// The message.
        text: String,
        /// The client name of the connection that sent it; null for a subagent's prompt and anything else Claude
        /// Code wrote. It comes from the connection's own identity, never from a parameter.
        by: Option<String>,
        /// The hub's send receipt for an owner message echoed through the Manager session relay.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        manager_receipt_tag: Option<String>,
        /// The tool call it happened under.
        parent_tool_use_id: Option<String>,
        /// Whether the text was cut.
        #[serde(default, skip_serializing_if = "not")]
        truncated: bool,
    },
    /// Text of the assistant. `itemId` is `<message id>:<block index>`, the same while it streams.
    Assistant {
        /// The item's id.
        item_id: String,
        /// The text so far, or all of it when `complete`.
        text: String,
        /// Whether the text is final.
        complete: bool,
        /// The tool call it happened under.
        parent_tool_use_id: Option<String>,
        /// Whether the text was cut.
        #[serde(default, skip_serializing_if = "not")]
        truncated: bool,
    },
    /// Reasoning of the assistant.
    Thinking {
        /// The item's id.
        item_id: String,
        /// The text so far, or all of it when `complete`.
        text: String,
        /// Whether the text is final.
        complete: bool,
        /// The tool call it happened under.
        parent_tool_use_id: Option<String>,
        /// Whether the text was cut.
        #[serde(default, skip_serializing_if = "not")]
        truncated: bool,
    },
    /// A tool call.
    ToolUse {
        /// The item's id.
        item_id: String,
        /// The tool.
        tool_name: String,
        /// The call's id.
        tool_use_id: String,
        /// The call's input; when cut, a string holding its first 64 KiB.
        input: Value,
        /// The tool call it happened under.
        parent_tool_use_id: Option<String>,
        /// Whether the input was cut.
        #[serde(default, skip_serializing_if = "not")]
        truncated: bool,
    },
    /// The result of a tool call.
    ToolResult {
        /// The item's id.
        item_id: String,
        /// The call this answers.
        tool_use_id: String,
        /// The result as text.
        text: String,
        /// Whether the tool failed.
        is_error: bool,
        /// The tool call it happened under.
        parent_tool_use_id: Option<String>,
        /// Whether the text was cut.
        #[serde(default, skip_serializing_if = "not")]
        truncated: bool,
    },
    /// Something Claude Code said outside the conversation, such as "[Request interrupted by user]".
    Notice {
        /// The item's id.
        item_id: String,
        /// What it said, without the CLI's command tags.
        text: String,
        /// For the CLI's interruption notice, the client name of the connection that interrupted; otherwise null.
        by: Option<String>,
        /// The tool call it happened under.
        parent_tool_use_id: Option<String>,
        /// Whether the text was cut.
        #[serde(default, skip_serializing_if = "not")]
        truncated: bool,
    },
    /// The conversation was compacted: the earlier part is replaced by a summary.
    Compaction {
        /// The item's id.
        item_id: String,
        /// What started it: `manual` or `auto`.
        trigger: String,
        /// The summary Claude Code kept.
        text: String,
        /// The tool call it happened under.
        parent_tool_use_id: Option<String>,
        /// Whether the text was cut.
        #[serde(default, skip_serializing_if = "not")]
        truncated: bool,
    },
}

impl Item {
    /// The item's id.
    pub fn id(&self) -> &str {
        match self {
            Item::User { item_id, .. }
            | Item::Assistant { item_id, .. }
            | Item::Thinking { item_id, .. }
            | Item::ToolUse { item_id, .. }
            | Item::ToolResult { item_id, .. }
            | Item::Notice { item_id, .. }
            | Item::Compaction { item_id, .. } => item_id,
        }
    }
}

/// How serious a notice is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum NoticeLevel {
    /// For the record.
    Info,
    /// Something unexpected the session survived.
    Warn,
    /// Something failed.
    Error,
}

/// A model the Claude Code process offers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerModel {
    /// The value to pass to `session.setModel`.
    pub value: String,
    /// A name for people.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

/// One rate-limit window of the subscription.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindow {
    /// The window, such as `seven_day`.
    pub name: String,
    /// The share of the window used, 0 to 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utilization: Option<f64>,
    /// When the window resets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<Timestamp>,
    /// The window's status.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

/// Something that happened in a session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum Event {
    /// The session's state changed.
    #[serde(rename = "state")]
    State {
        /// The new state.
        state: SessionState,
    },
    /// The process started.
    #[serde(rename = "started")]
    Started {
        /// Its process id.
        pid: u32,
    },
    /// The process ended.
    #[serde(rename = "exited")]
    Exited {
        /// The exit code, when it exited by itself.
        code: Option<i32>,
        /// The signal name, when a signal ended it.
        signal: Option<String>,
    },
    /// The assistant began a text or reasoning block.
    #[serde(rename = "item.started")]
    ItemStarted {
        /// The item's id.
        item_id: String,
        /// Its kind.
        kind: ItemKind,
    },
    /// More text for a streaming item.
    #[serde(rename = "item.delta")]
    ItemDelta {
        /// The item's id.
        item_id: String,
        /// The added text.
        text: String,
    },
    /// An item is complete.
    #[serde(rename = "item.completed")]
    ItemCompleted {
        /// The item.
        item: Item,
    },
    /// Claude Code finished its handshake.
    #[serde(rename = "claude.ready")]
    ClaudeReady {
        /// The Claude Code version.
        claude_code_version: Option<String>,
        /// Its capability flags.
        capabilities: Vec<String>,
        /// The models it offers.
        models: Vec<ServerModel>,
        /// The account's plan, such as `Claude Max`. The account's email and organisation are dropped.
        subscription_type: Option<String>,
        /// The permission mode in force.
        permission_mode: Option<String>,
    },
    /// Claude Code announced a turn (`system/init`).
    #[serde(rename = "claude.init")]
    ClaudeInit {
        /// The model.
        model: String,
        /// The permission mode.
        permission_mode: String,
        /// The Claude Code version.
        claude_code_version: String,
        /// Its capability flags.
        capabilities: Vec<String>,
        /// The tools available.
        tools: Vec<String>,
        /// The MCP servers and their status.
        mcp_servers: Vec<McpServer>,
        /// The account's plan.
        subscription_type: Option<String>,
    },
    /// A client interrupted the turn.
    #[serde(rename = "interrupted")]
    Interrupted {
        /// The client name of the connection that asked; from its own identity, never from a parameter.
        by: Option<String>,
    },
    /// The model or permission mode changed.
    #[serde(rename = "claude.settings")]
    ClaudeSettings {
        /// The new model.
        model: Option<String>,
        /// The new permission mode.
        permission_mode: Option<String>,
    },
    /// Claude Code's status line, such as `requesting`.
    #[serde(rename = "claude.status")]
    ClaudeStatus {
        /// The status.
        status: String,
    },
    /// Claude Code is retrying an API call.
    #[serde(rename = "claude.retry")]
    ClaudeRetry {
        /// The attempt number.
        attempt: u32,
        /// The most attempts it will make.
        max_retries: u32,
        /// The wait before the next attempt, in milliseconds.
        delay_ms: u64,
        /// The HTTP status of the failure.
        error_status: Option<u32>,
        /// The failure.
        error: Option<String>,
    },
    /// The subscription's rate-limit state.
    #[serde(rename = "claude.rateLimit")]
    ClaudeRateLimit {
        /// `allowed`, `allowed_warning` or `rejected`.
        status: String,
        /// The window the status is about, such as `seven_day`.
        rate_limit_type: Option<String>,
        /// The share of that window used, 0 to 1.
        utilization: Option<f64>,
        /// When that window resets.
        resets_at: Option<Timestamp>,
        /// Every window Claude Code reported.
        windows: Vec<RateLimitWindow>,
    },
    /// A turn is over.
    #[serde(rename = "turn.completed")]
    TurnCompleted {
        /// Whether the turn failed or was interrupted.
        is_error: bool,
        /// Claude Code's result subtype, such as `success`.
        subtype: String,
        /// The final text, when there is one.
        result: Option<String>,
        /// Why the turn stopped.
        terminal_reason: Option<String>,
        /// The session's total cost so far, in US dollars.
        cost_usd: f64,
        /// How long the turn took, in milliseconds.
        duration_ms: u64,
        /// How many model turns it took.
        num_turns: u32,
        /// Token usage as Claude Code reported it.
        usage: Value,
        /// The tool uses that were denied.
        denials: Vec<Value>,
    },
    /// An action needs an answer.
    #[serde(rename = "action.requested")]
    ActionRequested {
        /// The action.
        action: PendingAction,
    },
    /// An action is over.
    #[serde(rename = "action.resolved")]
    ActionResolved {
        /// The action.
        action_id: String,
        /// How it ended.
        resolution: Resolution,
        /// The name of the client that answered, when a client did.
        by: Option<String>,
    },
    /// A note for the record: a frame Claude Code sent that this version does not know, a line that was
    /// not JSON, or something the runtime did.
    #[serde(rename = "notice")]
    Notice {
        /// How serious it is.
        level: NoticeLevel,
        /// What happened.
        text: String,
    },
    /// Output of a terminal program.
    #[serde(rename = "output")]
    Output {
        /// The bytes, base64.
        data: String,
    },
    /// A terminal was resized.
    #[serde(rename = "resized")]
    Resized {
        /// Width in columns.
        cols: u16,
        /// Height in rows.
        rows: u16,
    },
}

/// An MCP server and whether it connected.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    /// The server's name.
    pub name: String,
    /// Its status, such as `connected`.
    pub status: String,
}
