//! Sessions: what a client creates, lists and subscribes to.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::action::PendingAction;
use crate::event::Item;
use crate::time::Timestamp;

/// Which engine runs a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Engine {
    /// Claude Code in its structured stream-json mode, over pipes.
    Claude,
    /// Any program in a pseudo-terminal, with a screen model for snapshots.
    Pty,
}

/// Where a session is in its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum SessionState {
    /// The process is being started or has not answered its handshake yet.
    Starting,
    /// A claude session between turns.
    Idle,
    /// A turn is running, or a terminal program is running.
    Running,
    /// One or more actions are open and need an answer.
    Waiting,
    /// The process ended; the record stays until the session is removed.
    Exited,
    /// The process could not be started.
    Failed,
}

/// How a session's process ended.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExitInfo {
    /// The exit code, when the process exited by itself.
    pub code: Option<i32>,
    /// The signal name, such as `SIGKILL`, when a signal ended it.
    pub signal: Option<String>,
    /// When the exit was noticed.
    pub at: Timestamp,
}

/// What the Claude Code process reports about itself.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeInfo {
    /// The model in use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The permission mode in force.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
}

/// A session as `session.list`, `session.get` and `session.create` describe it. It never names an
/// environment value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    /// The session's id, a UUID. For a claude session it is also Claude Code's session id.
    pub session_id: String,
    /// The engine running it.
    pub engine: Engine,
    /// A name for people.
    pub title: String,
    /// The working directory of the process.
    pub cwd: String,
    /// When the session was created.
    pub created_at: Timestamp,
    /// Where the session is in its life.
    pub state: SessionState,
    /// The sequence number of the newest event, 0 before the first.
    pub last_seq: u64,
    /// How many actions are open.
    pub pending_actions: u32,
    /// The process id of the running process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    /// How the process ended, once it has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<ExitInfo>,
    /// The claude engine's details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<ClaudeInfo>,
    /// The account the session was created for (`main`, or a named account). Absent on a record from before
    /// this was stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// When the session entered `waiting`, and still is. Cleared when it leaves that state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_since: Option<Timestamp>,
    /// Set while the daemon cannot write the session's record (a full or failing disk), and why. Meanwhile nothing the
    /// session did is answered as done, nothing more is read from its process, and a message, an answer, an interrupt,
    /// a model or mode change and a restart are refused; it carries on by itself once the disk takes the record again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_error: Option<String>,
}

/// Options for a claude session.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeOptions {
    /// `--model`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// `--permission-mode`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// A Claude Code session id to continue (`--resume`); it becomes the session's id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<String>,
    /// `--append-system-prompt`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub append_system_prompt: Option<String>,
    /// `--allowedTools`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    /// `--disallowedTools`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disallowed_tools: Option<Vec<String>>,
    /// `--setting-sources`, for example `user,project`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setting_sources: Option<String>,
    /// `--add-dir`, once per folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub add_dirs: Option<Vec<String>>,
    /// `--effort`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// Options for a terminal session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PtyOptions {
    /// The program and its arguments.
    pub command: Vec<String>,
    /// Terminal width in columns.
    pub cols: u16,
    /// Terminal height in rows.
    pub rows: u16,
}

/// What `session.create` takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateParams {
    /// The engine to run.
    pub engine: Engine,
    /// The working directory; it must exist.
    pub cwd: String,
    /// A name for people.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Environment variables added to the daemon's for the process. The values reach the process and
    /// nothing else: they are not stored and never sent to a client. `CLAUDE_CONFIG_DIR` is the exception
    /// the daemon keeps: it is the account's config folder, not a secret, and a restart needs it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    /// The account this session belongs to. `main` names the default config folder (no `CLAUDE_CONFIG_DIR`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Options of the claude engine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<ClaudeOptions>,
    /// Options of the terminal engine; required for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty: Option<PtyOptions>,
    /// Names this call. A repeat with the same parameters returns the session the first call made, also after a daemon
    /// restart. Different parameters return InvalidParams. Only environment variable names count toward the match.
    /// At most 512 bytes, no control characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

/// How `session.subscribe` served the client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum SubscribeMode {
    /// Every event from the requested `fromSeq` follows, then live ones.
    Replay,
    /// A snapshot of the state up to `nextSeq - 1` came first; events from `nextSeq` follow.
    Snapshot,
}

/// The cursor position of a screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    /// Zero-based row.
    pub row: u16,
    /// Zero-based column.
    pub col: u16,
}

/// The state of a terminal session's screen.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSnapshot {
    /// Width in columns.
    pub cols: u16,
    /// Height in rows.
    pub rows: u16,
    /// Base64 of the escape codes that redraw the screen with its colours and attributes.
    pub vt: String,
    /// The plain text of the screen, one line per row.
    pub text: String,
    /// Where the cursor is.
    pub cursor: Cursor,
    /// Whether the alternate screen is in use.
    pub alternate: bool,
    /// The window title the program set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// The state of a session at one sequence number.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    /// The session.
    pub session: SessionInfo,
    /// The newest items of the conversation (claude sessions), as many as fit a bound of a few MiB; any item
    /// text over 64 KiB is cut and marked `truncated`. `session.history` and `session.item` give the rest.
    pub items: Vec<Item>,
    /// Whether the conversation holds items older than the first of `items`.
    #[serde(default)]
    pub older_items: bool,
    /// The open actions.
    pub pending_actions: Vec<PendingAction>,
    /// The screen (terminal sessions).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen: Option<ScreenSnapshot>,
}

/// What `session.subscribe` returns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeResult {
    /// How the client was served.
    pub mode: SubscribeMode,
    /// The snapshot, in `snapshot` mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<SessionSnapshot>,
    /// The sequence number of the first event that follows.
    pub next_seq: u64,
}
