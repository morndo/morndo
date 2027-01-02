//! The cockpit API: the views, commands and events the screens share.
//!
//! JSON is camelCase. A field that is sometimes absent is still sent, as null, so every client
//! sees the same keys. Commands are the exception: a field the caller may leave out is an `Option`
//! with `#[serde(default)]`.

pub mod access;
pub mod accounts;
pub mod actor;
mod api_key;
pub mod auth;
pub mod brief;
pub mod command;
pub mod comment;
pub mod decision;
pub mod drafts;
pub mod error;
pub mod event;
pub mod lane;
pub mod manager;
pub mod overview;
pub mod pages;
pub mod present;
pub mod pulls;
pub mod records;
pub mod route;
pub mod search;
pub mod settings;
pub mod sidebar;
pub mod signin;
pub mod skills;
pub mod thread;
pub mod topic;
pub mod usage;
pub mod workspace;

pub use access::{
    AccessGrant, AccessKind, AccessPerson, AccessView, Invitation, Member, MembersView,
    OtherTopicAccess,
};
pub use accounts::{AccountItem, AccountKind, AccountState, AccountsView};
pub use actor::{Actor, ActorKind, PendingInvitation};
pub use api_key::{
    ApiKeyAnswer, ApiKeyAnswerAccepted, ApiKeyAnswerTransport, ApiKeyCap, ApiKeyProvider,
    ApiKeyRules, ApiKeyStored,
};
pub use auth::{
    AppLink, AppLinkCollect, AppLinkIdentity, AppLinkRequest, AppLinkState, AppLinkStatus,
    AppSheet, AppSheetRequest, AppSignOut, AppStepUp, AppStepUpRequest, AppToken, AppTokenRequest,
    CodeChallengeMethod, HubIdentityProof, SessionPolicy, TlsKey, TlsKeyStatement,
};
pub use brief::{
    Artwork, BriefArchive, BriefDecision, BriefTopic, BriefView, Burn, DraftsSummary, OutcomeKind,
    OvernightAction, OvernightOutcome, SpendLine, WrittenBrief, WrittenBriefBlock,
    WrittenBriefState,
};
pub use command::{Attachment, Command, CommandResult, InvitationLink};
pub use comment::{
    CommentItem, CommentItemKind, CommentMessage, CommentPage, CommentState, CommentTarget,
    CommentView, CommentWords, CommentsView,
};
pub use decision::{
    BudgetChange, DecisionBlock, DecisionContextKind, DecisionFigure, DecisionOption,
    DecisionQueueView, DecisionSection, DecisionSide, DecisionState, DecisionView, GoalChange,
    GoalField, GuardrailChange, NextStep, PriorityChange, Proof, Provenance, QueueItem, Scenario,
    Stat,
};
pub use drafts::{Draft, DraftsView};
pub use error::{ApiError, ErrorCode, FieldError, SignInTarget};
pub use event::{Event, FeedEvent};
pub use extras::MadeRecordView;
pub use lane::{
    AskedMeta, Handover, LaneAct, LaneSession, LaneState, LaneView, MadeItem, SessionEngine,
    SessionState, Standing, Step, StepKind, Thumb,
};
pub use manager::{Ask, ManagerLane, ManagerView, SharedResource};
pub use overview::{OverviewPut, OverviewVersion, OverviewView};
pub use pages::{PageSummary, PageView, PagesView};
pub use present::Present;
pub use pulls::{Gate, GateState, PullRequest, PullsView};
pub use records::{
    CheckView, Report, ReportState, ReportView, Schedule, ScheduleKind, SpotCheck, SpotCheckKind,
    SpotCheckOutcome,
};
pub use route::RoutePreview;
pub use search::{Answer, SearchKind, SearchResult, SearchView};
pub use settings::{
    ChatMode, Decider, DecisionRight, DecisionRule, Layout, LayoutPatch, ModuleCard, SettingsView,
    Theme, ThemeId, ThemePatch,
};
pub use sidebar::{
    GroupKind, ManagerKind, ManagerRef, Pin, PinKind, SidebarGroup, SidebarLane, SidebarView,
};
pub use signin::{SignInPhase, SignInState};
pub use skills::{
    Connection, ConnectionScope, ConnectionState, GuardrailAction, GuardrailSwitch, Skill,
    SkillsView,
};
pub use thread::{
    AgentsStrip, LabelKind, Message, MessageAction, MessageLabel, PinState, PinnedDecision,
    ReadBack, SinceSummary, StripItem, ThreadCard, ThreadView,
};
pub use topic::{
    AgentSpend, Blocker, CheckResult, Deal, DealAlt, Fact, Figure, Funnel, FunnelStep, Gap, Goal,
    GoalDecision, GuardrailItem, Guardrails, Health, HealthState, HistoryDay, HistoryEntry,
    HistoryPage, Job, LadderRung, NightStat, Plan, RowsHeading, SeriesPoint, Stage, StageAlt,
    StageRow, StuckAction, StuckReport, TaskRow, Tick, TopicKind, TopicLane, TopicMeta, TopicView,
    Trajectory, Verdict,
};
pub use usage::{Meter, UsageAccount, UsageView};
pub use workspace::{ModuleId, ModuleInfo, WorkspaceInfo, WorkspaceView};

pub mod wire;
pub use wire::*;

pub mod routes;

pub mod models;
pub use models::{Model, ModelState, ModelsView};

pub mod input;

pub mod extras;
