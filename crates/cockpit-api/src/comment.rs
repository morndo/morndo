use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{Actor, CommentId, CommentMessageId, DecisionId, LaneId, Timestamp, TopicId, input};

/// A page with its own list of comments.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum CommentPage {
    Brief {},
    Manager {},
    Drafts {},
    Pulls {},
    Decisions {},
    Topic { id: TopicId },
    Lane { id: LaneId },
    Decision { id: DecisionId },
}

/// The kind of item shown on a commentable page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CommentItemKind {
    Deal,
    Task,
    Decision,
    Draft,
    Step,
    Chart,
    Pull,
    BriefLine,
    Lane,
    Check,
    Blocker,
}

/// An item as identified on its page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommentItem {
    pub kind: CommentItemKind,
    #[schemars(length(min = 1, max = 200))]
    #[serde(deserialize_with = "input::name")]
    pub id: String,
    /// The item's visible label when the comment was written.
    #[schemars(length(min = 1, max = 200))]
    #[serde(deserialize_with = "input::name")]
    pub label: String,
}

/// Words selected within a named text field on an item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommentWords {
    #[schemars(regex(pattern = "^[a-zA-Z][a-zA-Z0-9]{0,63}$"))]
    pub field: String,
    /// Inclusive UTF-16 offset in the field.
    #[schemars(range(max = 4294967295_u64))]
    pub start: u32,
    /// Exclusive UTF-16 offset in the field.
    #[schemars(range(max = 4294967295_u64))]
    pub end: u32,
    #[schemars(schema_with = "input::text_schema")]
    #[serde(deserialize_with = "input::text")]
    pub quote: String,
}

/// What the comment points at, also usable when the item has since moved or changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CommentTarget {
    Item {
        item: CommentItem,
    },
    Words {
        item: CommentItem,
        words: CommentWords,
    },
    Section {
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::name")]
        section_id: String,
        /// The section heading when the comment was written.
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::name")]
        label: String,
    },
}

/// Whether a comment's thread is open to replies or resolved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CommentState {
    Open,
    Resolved,
}

/// One turn by a person or agent, in the order it was added to the thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommentMessage {
    pub id: CommentMessageId,
    pub author: Actor,
    pub at: Timestamp,
    pub text: String,
    /// True for a notice authored by the hub, which uses the existing agent kind with id `hub`.
    /// Older writers omit this field. Added in 1.8.0.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<bool>,
}

/// A comment with its complete thread. The first message is the original comment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommentView {
    pub id: CommentId,
    pub page: CommentPage,
    pub target: CommentTarget,
    pub author: Actor,
    pub at: Timestamp,
    pub recipient: Actor,
    pub state: CommentState,
    /// The selected field changed or disappeared since the comment was created.
    pub words_changed: bool,
    pub messages: Vec<CommentMessage>,
}

/// A page's comments, open first and newest first within each state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommentsView {
    pub page: CommentPage,
    pub items: Vec<CommentView>,
}
