//! Pending actions: every permission, question and plan approval, and the answers to them.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::time::Timestamp;

fn not(value: &bool) -> bool {
    !*value
}

/// What an action asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ActionKind {
    /// Permission to use a tool.
    Permission,
    /// Questions for the person (`AskUserQuestion`).
    Question,
    /// Approval of a plan (`ExitPlanMode`).
    Plan,
}

/// One choice of a question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    /// The text to show and to answer with.
    pub label: String,
    /// What the choice means.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// One question of an `AskUserQuestion` action.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    /// The question; it is also the key of its answer.
    pub question: String,
    /// A short label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    /// The choices.
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    /// Whether several choices may be given.
    #[serde(default)]
    pub multi_select: bool,
}

/// How an action ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Resolution {
    /// A permission was granted.
    Allowed,
    /// A permission or question was declined.
    Denied,
    /// Questions were answered.
    Answered,
    /// A plan was approved.
    Approved,
    /// A plan was rejected.
    Rejected,
    /// Claude Code withdrew the request.
    Withdrawn,
    /// The session ended with the action open.
    Cancelled,
}

/// Something a session waits for a person to decide.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PendingAction {
    /// The action's id (Claude Code's request id); stable across daemon restarts.
    pub action_id: String,
    /// What it asks for.
    pub kind: ActionKind,
    /// The tool concerned.
    pub tool_name: String,
    /// The tool call concerned.
    pub tool_use_id: String,
    /// A short title for people, the tool's display name.
    pub title: String,
    /// What the tool is about to do, such as a file name or a command's purpose.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Why Claude Code asks, with escape codes stripped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The tool's input, exactly as Claude Code sent it.
    pub input: Value,
    /// The questions of a question action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<Question>>,
    /// The plan, markdown, of a plan action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// Permission rules Claude Code suggests remembering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestions: Option<Vec<Value>>,
    /// Whether "no" should be the preselected answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_to_no: Option<bool>,
    /// Whether remembering the decision is not offered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suppress_always_allow: Option<bool>,
    /// Whether the person must decide; no automatic answer fits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_user_interaction: Option<bool>,
    /// The hex SHA-256 of the whole input as the daemon holds it (its JSON text). An `allow` or `approvePlan` of an
    /// action whose input is cut anywhere (over 64 KiB) must carry it back, which proves the whole request was
    /// fetched (`session.action`) and shown.
    #[serde(default)]
    pub input_sha256: String,
    /// Whether `input` (and `plan`) were cut to 64 KiB for this view. The live `action.requested` event carries
    /// them whole, and answering hands Claude Code the original.
    #[serde(default, skip_serializing_if = "not")]
    pub truncated: bool,
    /// The subagent that asks, when Claude Code names one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// When the action was requested.
    pub requested_at: Timestamp,
}

/// The answer to one question: free text or a list of chosen labels.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum AnswerValue {
    /// One answer, a label or free text.
    One(String),
    /// Several answers, for a multi-select question.
    Many(Vec<String>),
}

/// A person's answer to a pending action.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Answer {
    /// Grant a permission, optionally with an edited input and a request to remember it.
    Allow {
        /// An input to use instead of the original.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        updated_input: Option<Value>,
        /// Whether to apply the suggested rules.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        remember: Option<bool>,
        /// The action's `inputSha256`, required when the action's input is cut anywhere.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_sha256: Option<String>,
    },
    /// Decline a permission or a question, with words for Claude.
    Deny {
        /// What to tell Claude.
        message: String,
    },
    /// Answer every question, by question text.
    Answers {
        /// The answers.
        answers: BTreeMap<String, AnswerValue>,
    },
    /// Approve a plan.
    ApprovePlan {
        /// The action's `inputSha256`, required when the plan is cut anywhere.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_sha256: Option<String>,
    },
    /// Reject a plan with feedback.
    RejectPlan {
        /// What to change.
        feedback: String,
    },
}

/// What `session.answer` takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnswerParams {
    /// The session.
    pub session_id: String,
    /// The action to answer.
    pub action_id: String,
    /// The answer.
    pub answer: Answer,
    /// Names this call, as `session.send`'s does: a repeat returns the first outcome and answers nothing again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}
