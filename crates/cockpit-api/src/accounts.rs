use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{Meter, Present, Timestamp};

/// A login on one node, with its usage and the lanes using it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountItem {
    /// Stable identifier for this login on its node.
    pub id: String,
    /// Kind of account the node found.
    pub kind: AccountKind,
    /// Provider name shown to the reader.
    pub provider: String,
    /// Name of the login on its node.
    pub name: String,
    /// Node which reported the login.
    pub node: String,
    /// Login email, when known.
    pub email: Present<String>,
    /// Login organization, when known.
    pub org: Present<String>,
    /// Plan attached to the login, when known.
    pub plan: Present<String>,
    /// Last four characters of an API key, when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    /// Current availability of the login.
    pub state: AccountState,
    /// Other login IDs with the same kind, known email and organization.
    pub same_as: Vec<String>,
    /// Count of lanes using this login now.
    pub lanes: i64,
    /// Usage windows and their resets.
    pub meters: Vec<Meter>,
}

/// Accounts reported by the workspace's nodes and visible to its owner.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountsView {
    /// Time of this account view.
    pub at: Timestamp,
    /// Logins ordered by kind, node and name.
    pub accounts: Vec<AccountItem>,
}

/// Kind of login or credential reported by a node.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum AccountKind {
    Claude,
    Codex,
    Cursor,
    Mistral,
    ApiKey,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// Whether a login can be used. Unknown means the node could not determine the sign-in state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum AccountState {
    SignedIn,
    SignedOut,
    Retired,
    Limit,
    #[serde(other)]
    Unknown,
}
