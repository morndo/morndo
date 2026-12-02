use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{InvitationId, PersonId, Timestamp, TopicId};

use crate::present::Present;

/// Actor kind for the cockpit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum ActorKind {
    Person,
    Agent,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// A person or agent, resolved to the record the screens show.
/// Fields a particular card does not carry are null.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Actor {
    /// Membership state, set for invited readers who have not joined.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_state: Option<MembershipState>,
    /// The reader's own pending invitations, set on `WorkspaceView.me` for an invited person and absent
    /// everywhere else. It never names another person's invitation. An accepted or withdrawn invitation is not listed, nor one
    /// whose link lapsed before it was used. `access.accept` takes the `id` of one of these.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_invitations: Vec<PendingInvitation>,
    /// Stable identifier for this record.
    pub id: PersonId,
    /// Name shown to the reader.
    pub name: String,
    /// Short name. Agents show their full name, people their first name, and the viewer reads "You".
    pub short_name: String,
    /// Kind for this record.
    pub kind: ActorKind,
    /// Avatar for this record.
    pub avatar: Present<String>,
    /// Role for this record.
    pub role: Present<String>,
    /// Current state of the record.
    pub state: Present<crate::LaneState>,
    /// Word for this record.
    pub word: Present<String>,
    /// Text shown to the reader.
    pub text: Present<String>,
    /// Skill for this record.
    pub skill: Present<String>,
    /// Engine for this record.
    pub engine: Present<String>,
    /// Record for this record.
    pub record: Present<String>,
}

/// Membership of the person in the workspace.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum MembershipState {
    Active,
    Invited,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// An invitation the reader holds and has not accepted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PendingInvitation {
    /// The invitation, for `access.accept`.
    pub id: InvitationId,
    /// Topic the invitation lets the reader see, or null when it is for the workspace or the reader cannot see the topic.
    pub topic_id: Present<TopicId>,
    /// Name of that topic, or null when there is none to show.
    pub topic_name: Present<String>,
    /// Name of the person who invited the reader.
    pub invited_by_name: String,
    /// Time the invitation was sent.
    pub invited_at: Timestamp,
    /// Time the invitation's link lapses. Present only while the link is unused: once a device has paired with it, the invitation does
    /// not lapse and this is absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Timestamp>,
}
