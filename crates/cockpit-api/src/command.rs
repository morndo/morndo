use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{
    ActionId, DecisionId, LaneId, MessageId, PersonId, PinId, SessionEngine, SkillId, ThreadId,
    TopicId,
};

use crate::access::AccessGrantInput;
use crate::api_key;
use crate::event::FeedEvent;
use crate::input::{self, Known};
use crate::present::Present;
use crate::settings::{ChatMode, DailyLimit, Decider, DecisionRule, LayoutPatch, ThemePatch};
use crate::signin::{self, SignInState};
use crate::thread::{LabelKind, Message};
use crate::{CommentId, CommentPage, CommentTarget, CommentView};
use crate::{
    ConnectionId, InvitationId, ModelId, ModuleId, PullId, SignInId, SignInTarget, Target,
};

/// A file or link dropped onto a topic, or attached to a filed lane.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// Name shown to the reader.
    #[schemars(length(min = 1, max = 200))]
    pub name: String,
    /// The hub serves attachments over HTTPS. The local stand-in also returns its loopback upload URL.
    #[schemars(schema_with = "input::attachment_schema")]
    #[serde(deserialize_with = "input::attachment_url")]
    pub url: String,
}

/// File or link supplied with a new request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AttachmentInput {
    /// Name shown to the reader.
    #[schemars(length(min = 1, max = 200))]
    #[serde(deserialize_with = "input::name")]
    pub name: String,
    /// Supply an HTTPS URL to the hub. The local stand-in also accepts its own loopback upload URL.
    #[schemars(schema_with = "input::attachment_schema")]
    #[serde(deserialize_with = "input::attachment_url")]
    pub url: String,
}

/// A user request accepted by the cockpit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Command {
    #[serde(rename = "comment.create")]
    CommentCreate {
        page: CommentPage,
        target: CommentTarget,
        #[serde(default)]
        recipient_id: Option<PersonId>,
        #[schemars(schema_with = "input::text_schema")]
        #[serde(deserialize_with = "input::text")]
        text: String,
    },
    #[serde(rename = "comment.reply")]
    CommentReply {
        comment_id: CommentId,
        #[schemars(schema_with = "input::text_schema")]
        #[serde(deserialize_with = "input::text")]
        text: String,
    },
    #[serde(rename = "comment.resolve")]
    CommentResolve { comment_id: CommentId },
    #[serde(rename = "comment.reopen")]
    CommentReopen { comment_id: CommentId },
    #[serde(rename = "decision.later")]
    DecisionLater {
        decision_id: DecisionId,
        choice: crate::decision::LaterChoice,
    },
    #[serde(rename = "decision.bringBack")]
    DecisionBringBack { decision_id: DecisionId },
    #[serde(rename = "decision.approve")]
    DecisionApprove {
        /// Identifier of the associated decision.
        decision_id: DecisionId,
    },
    #[serde(rename = "decision.decline")]
    DecisionDecline {
        /// Identifier of the associated decision.
        decision_id: DecisionId,
    },
    #[serde(rename = "decision.undo")]
    DecisionUndo {
        /// Identifier of the associated decision.
        decision_id: DecisionId,
    },
    #[serde(rename = "decision.choose")]
    DecisionChoose {
        /// Identifier of the associated decision.
        decision_id: DecisionId,
        /// Key of the option chosen, from the decision's `options`.
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::name")]
        option: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        letter_approval: Option<crate::decision::LetterApproval>,
    },
    #[serde(rename = "decision.change")]
    DecisionChange {
        /// Identifier of the associated decision.
        decision_id: DecisionId,
        /// Text shown to the reader.
        #[schemars(length(min = 1, max = 4000))]
        #[serde(deserialize_with = "input::text")]
        text: String,
    },
    #[serde(rename = "agentAction.undo")]
    AgentActionUndo {
        /// Identifier of the associated action.
        action_id: ActionId,
    },
    #[serde(rename = "agentAction.redo")]
    AgentActionRedo {
        /// Identifier of the associated action.
        action_id: ActionId,
    },
    #[serde(rename = "lane.file")]
    LaneFile {
        /// Start the lane with this session engine when a host is connected.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "input::optional_known"
        )]
        #[schemars(with = "SessionEngine")]
        engine: Option<SessionEngine>,
        /// To manager for this record.
        #[serde(default)]
        to_manager: bool,
        /// Model for this record.
        #[serde(default)]
        model: Option<ModelId>,
        /// Text shown to the reader.
        #[schemars(length(min = 1, max = 4000))]
        #[serde(deserialize_with = "input::text")]
        text: String,
        /// Identifier of the associated topic.
        #[serde(default)]
        topic_id: Option<TopicId>,
        /// Identifier of the associated lead.
        #[serde(default)]
        lead_id: Option<PersonId>,
        /// Attachment for this record.
        #[serde(default)]
        attachment: Option<AttachmentInput>,
    },
    #[serde(rename = "lane.move")]
    LaneMove {
        /// Identifier of the associated lane.
        lane_id: LaneId,
        /// Identifier of the associated topic.
        topic_id: TopicId,
    },
    #[serde(rename = "lane.undoFile")]
    LaneUndoFile {
        /// Identifier of the associated lane.
        lane_id: LaneId,
    },
    #[serde(rename = "lane.act")]
    LaneAct {
        /// Identifier of the associated lane.
        lane_id: LaneId,
        /// Act for this record.
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::name")]
        act: String,
    },
    #[serde(rename = "person.remind")]
    PersonRemind {
        /// Identifier of the associated lane.
        lane_id: LaneId,
        /// Identifier of the associated person.
        person_id: PersonId,
    },
    #[serde(rename = "goal.ask")]
    GoalAsk {
        /// Identifier of the associated topic.
        topic_id: TopicId,
    },
    #[serde(rename = "message.send")]
    MessageSend {
        /// IDs returned by the existing upload route, for Manager window messages.
        #[serde(default)]
        upload_ids: Option<Vec<String>>,
        /// Failed Manager message to retry as the same row.
        #[serde(default)]
        retry_message_id: Option<crate::MessageId>,
        /// Status viewer receiving a private reply from the owner.
        #[serde(default)]
        recipient_id: Option<PersonId>,
        /// Stage to post in when the thread covers several stages.
        #[serde(default)]
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::optional_name")]
        stage: Option<String>,
        /// Attachment for this record.
        #[serde(default)]
        attachment: Option<AttachmentInput>,
        /// Page for this record.
        #[serde(default)]
        page: Option<TargetInput>,
        /// Model for this record.
        #[serde(default)]
        model: Option<ModelId>,
        /// Identifier of the associated thread.
        thread_id: ThreadId,
        /// Text shown to the reader.
        #[schemars(length(min = 1, max = 4000))]
        #[serde(deserialize_with = "input::text")]
        text: String,
    },
    #[serde(rename = "message.relabel")]
    MessageRelabel {
        /// Identifier of the associated message.
        message_id: MessageId,
        /// Label for this record.
        label: Known<LabelKind>,
    },
    #[serde(rename = "since.edit")]
    SinceEdit {
        /// Identifier of the associated thread.
        thread_id: ThreadId,
        /// Lines for this record.
        #[schemars(schema_with = "input::since_lines_schema")]
        #[serde(deserialize_with = "input::since_lines")]
        lines: Vec<String>,
    },
    #[serde(rename = "pin.add")]
    PinAdd {
        /// Identifier of the associated pin.
        pin_id: PinId,
    },
    #[serde(rename = "pin.remove")]
    PinRemove {
        /// Identifier of the associated pin.
        pin_id: PinId,
    },
    #[serde(rename = "prefs.set")]
    PrefsSet {
        /// Identifier of the associated device.
        #[serde(default)]
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::optional_name")]
        device_id: Option<String>,
        /// Theme for this record.
        #[serde(default)]
        theme: Option<ThemePatch>,
        /// Sizes of the cockpit panes.
        #[serde(default)]
        layout: Option<LayoutPatch>,
        /// Chat mode for this record.
        #[serde(default)]
        chat_mode: Option<Known<ChatMode>>,
        /// Briefs per day for this record.
        #[serde(default)]
        #[schemars(range(min = 1, max = 3))]
        #[serde(deserialize_with = "input::optional_range::<_, 1, 3>")]
        briefs_per_day: Option<i64>,
        /// Interrupt only urgent for this record.
        #[serde(default)]
        interrupt_only_urgent: Option<bool>,
    },
    #[serde(rename = "decisionRight.set")]
    DecisionRightSet {
        /// Person authorized to exercise the decision right.
        #[serde(default)]
        person_id: Option<PersonId>,
        /// Rule for this record.
        rule: Known<DecisionRule>,
        /// Who for this record.
        who: Known<Decider>,
        /// Daily limit for this record.
        #[serde(default)]
        daily_limit: Option<DailyLimit>,
    },
    #[serde(rename = "skill.run")]
    SkillRun {
        /// Explicit destination when the skill is run from shared work.
        #[serde(default)]
        topic_id: Option<TopicId>,
        /// Model for this record.
        #[serde(default)]
        model: Option<ModelId>,
        /// Skill for this record.
        skill: SkillId,
        /// What to ask the skill. Without it the hub runs the skill's default ask.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(schema_with = "input::text_schema")]
        #[serde(deserialize_with = "input::optional_text")]
        text: Option<String>,
    },
    #[serde(rename = "access.set")]
    AccessSet {
        /// Identifier of the associated topic.
        topic_id: TopicId,
        /// Identifier of the associated person.
        person_id: PersonId,
        /// Access for this record.
        access: AccessGrantInput,
    },
    #[serde(rename = "access.invite")]
    AccessInvite {
        /// Identifier of the associated topic.
        topic_id: TopicId,
        /// Name or email for this record.
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::name")]
        name_or_email: String,
    },
    #[serde(rename = "pin.move")]
    PinMove {
        /// Identifier of the associated pin.
        pin_id: PinId,
        /// To for this record.
        to: u8,
    },
    #[serde(rename = "topic.seen")]
    TopicSeen {
        /// Identifier of the associated topic.
        topic_id: TopicId,
    },
    #[serde(rename = "stage.assign")]
    StageAssign {
        /// Identifier of the associated topic.
        topic_id: TopicId,
        /// Stage for this record.
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::name")]
        stage: String,
        /// Identifier of the associated person.
        person_id: PersonId,
    },
    #[serde(rename = "access.revoke")]
    AccessRevoke {
        /// Identifier of the associated invitation.
        invitation_id: InvitationId,
    },
    #[serde(rename = "access.accept")]
    AccessAccept {
        /// Invitation accepted by its recipient.
        invitation_id: InvitationId,
    },
    #[serde(rename = "access.statusLink")]
    AccessStatusLink {
        /// Enable the link or revoke it. Omission enables it.
        #[serde(default = "enabled_by_default")]
        enabled: bool,
        /// Identifier of the associated topic.
        topic_id: TopicId,
    },
    #[serde(rename = "skill.create")]
    SkillCreate {
        /// Description for this record.
        #[schemars(length(min = 1, max = 4000))]
        #[serde(deserialize_with = "input::text")]
        description: String,
    },
    #[serde(rename = "guardrail.set")]
    GuardrailSet {
        /// Guardrail to switch. The name is still accepted without it.
        #[serde(default)]
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::optional_name")]
        id: Option<String>,
        /// Name shown to the reader.
        #[schemars(length(min = 1, max = 200))]
        #[serde(deserialize_with = "input::name")]
        name: String,
        /// On for this record.
        on: bool,
    },
    #[serde(rename = "pull.hold")]
    PullHold {
        /// Identifier of the associated pull.
        pull_id: PullId,
    },
    #[serde(rename = "pull.unhold")]
    PullUnhold {
        /// Auto-merge pull request whose hold is lifted.
        pull_id: PullId,
    },
    #[serde(rename = "connection.connect")]
    ConnectionConnect {
        /// Identifier of the associated connection.
        connection_id: ConnectionId,
    },
    #[serde(rename = "account.signIn.start")]
    AccountSignInStart {
        #[serde(flatten)]
        target: SignInTarget,
    },
    #[serde(rename = "account.signIn.code")]
    AccountSignInCode {
        sign_in_id: SignInId,
        /// Base64 of the code sealed to the sign-in's age recipient.
        #[schemars(schema_with = "signin::sealed_code_schema")]
        #[serde(deserialize_with = "signin::sealed_code")]
        sealed: String,
    },
    #[serde(rename = "account.signIn.cancel")]
    AccountSignInCancel { sign_in_id: SignInId },
    /// Read one node's key-transport public key. The Mac's introduction is both public keys and both signatures.
    #[serde(rename = "account.apiKey.transport")]
    AccountApiKeyTransport {
        /// The node whose key-transport key is read.
        #[schemars(schema_with = "api_key::node_name_schema")]
        #[serde(deserialize_with = "api_key::node_name")]
        node: String,
        /// Base64 of the Mac's ML-DSA public key.
        #[schemars(schema_with = "api_key::sealed_schema")]
        #[serde(deserialize_with = "api_key::sealed_field")]
        mldsa_public: String,
        /// Base64 of the Mac's P-256 public key.
        #[schemars(schema_with = "api_key::sealed_schema")]
        #[serde(deserialize_with = "api_key::sealed_field")]
        p256_public: String,
        /// Base64 of the ML-DSA signature over the introduction.
        #[schemars(schema_with = "api_key::sealed_schema")]
        #[serde(deserialize_with = "api_key::sealed_field")]
        mldsa_signature: String,
        /// Base64 of the P-256 signature over the introduction.
        #[schemars(schema_with = "api_key::sealed_schema")]
        #[serde(deserialize_with = "api_key::sealed_field")]
        p256_signature: String,
    },
    /// Carry one sealed API key to a node (ADR-0052). The hub does not open the seal.
    #[serde(rename = "account.apiKey.transfer")]
    AccountApiKeyTransfer {
        /// The node the sealed transfer is for.
        #[schemars(schema_with = "api_key::node_name_schema")]
        #[serde(deserialize_with = "api_key::node_name")]
        node: String,
        /// The seal, and the transfer id in the clear.
        transfer: api_key::ApiKeyTransfer,
    },
    #[serde(rename = "module.switch")]
    ModuleSwitch {
        /// Identifier of the associated module.
        module_id: Known<ModuleId>,
    },
    #[serde(rename = "handover.confirm")]
    HandoverConfirm {
        /// Identifier of the associated lane.
        lane_id: LaneId,
    },
    #[serde(rename = "recent.visit")]
    RecentVisit {
        /// Page the reader just opened.
        target: TargetInput,
    },
}

/// Receipt and sequenced updates produced by an accepted command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    /// Updated thread, present for a comment command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<CommentView>,
    /// The link that lets the invited person sign in, present only in the answer to the access.invite that made it. The
    /// hub shows it once: a repeat of the command answers without it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invitation: Option<InvitationLink>,
    /// State of a CLI sign-in, present only in answers to account.signIn.start, account.signIn.code and
    /// account.signIn.cancel. A repeat answers with a null link and user code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<SignInState>,
    /// The node's answer to an API-key command: its key and whether the Mac is trusted, or the last four of a stored key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<api_key::ApiKeyAnswer>,
    /// Receipt for this record.
    pub receipt: Present<Receipt>,
    /// Ok for this record.
    pub ok: bool,
    /// Events for this record.
    pub events: Vec<FeedEvent>,
    /// Identifier of the associated lane.
    pub lane_id: Present<LaneId>,
    /// Message for this record.
    pub message: Present<Message>,
}

/// The link and the code that let an invited person sign in, shown once to the person who invited them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitationLink {
    /// The invitation this link belongs to.
    pub invitation_id: crate::InvitationId,
    /// The hub's pair page, with the invitation's token in the fragment (which a browser never sends to the hub).
    #[schemars(extend("format" = "uri"))]
    pub url: String,
    /// Six digits to read out when the link is passed on by voice.
    #[schemars(regex(pattern = "^[0-9]{6}$"))]
    pub code: String,
    /// Time the link stops working.
    pub expires_at: crate::Timestamp,
}

/// Context supplied by a composer when sending a message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TargetInput {
    /// Kind for this record.
    pub kind: Known<crate::TargetKind>,
    /// Stable identifier for this record.
    #[schemars(schema_with = "input::target_id_schema")]
    #[serde(deserialize_with = "input::target_id")]
    pub id: Present<String>,
}

/// Where the Manager filed a request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    /// Action addressable by Undo, when this receipt records a reversible action.
    pub action_id: Present<ActionId>,
    /// Text shown to the reader.
    pub text: String,
    /// Filed under for this record.
    pub filed_under: Present<Target>,
    /// Lead for this record.
    pub lead: crate::Actor,
    /// Chain for this record.
    pub chain: bool,
    /// Identifier of the associated lane.
    pub lane_id: LaneId,
    /// Lanes filed together when the ask was split into independent parts. Empty when it was not split.
    pub group_lane_ids: Vec<LaneId>,
}

fn enabled_by_default() -> bool {
    true
}
