//! The Mac app's sign-in and step-up, on the cockpit contract.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::Present;

/// How long a sign-in lasts, and how fresh a passkey check must be before a command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionPolicy {
    /// How long a sign-in lasts.
    pub stay: String,
    /// How fresh a passkey check must be before a command.
    pub step_up: String,
}

/// The one-time code from the sign-in sheet, its PKCE verifier, and the Mac's name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppTokenRequest {
    /// One-time code from the sign-in sheet.
    pub code: String,
    /// PKCE verifier for that code.
    pub code_verifier: String,
    /// Name the app sent. The hub records the name the person approved on the sheet.
    pub device_name: String,
    /// Install id of this Mac. The same id on a later sign-in replaces that Mac. Absent when the app has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_id: Option<String>,
}

/// The device token, the app endpoint it belongs to, and the hub's access policy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppToken {
    /// Device token. It is shown in this response and nowhere else.
    pub token: String,
    /// The app endpoint this token signs in.
    pub endpoint_id: String,
    /// The hub's access policy.
    pub policy: SessionPolicy,
}

/// The app's state, echoed on the step-up page and in its callback.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct AppStepUpRequest {
    /// State the app sent with the step-up.
    pub state: String,
}

/// The sheet's step-up page for the session that asked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct AppStepUp {
    /// `<hub>/step-up/app?flow=<id>&state=<the app's state>`.
    pub url: String,
}

/// The Mac's own sign-out: its device session has ended, now or before. Signing out again answers the same.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct AppSignOut {
    /// Always true: the session this token named is over.
    pub ok: bool,
}

/// The Mac asks to be signed in by a link: it names itself and receives a link to open on a device that is signed in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppLinkRequest {
    /// Name the person will see when they approve this Mac.
    #[schemars(length(min = 1, max = 80))]
    pub device_name: String,
    /// Install id of this Mac. The same id on a later sign-in replaces that Mac. Absent when the app has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 80))]
    pub install_id: Option<String>,
}

/// A started link sign-in: what the Mac shows, and the secret it keeps to collect the answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppLink {
    /// Identifier of this link sign-in.
    pub link_id: String,
    /// Kept by the Mac and sent to collect the answer. It is shown in this response and nowhere else.
    pub secret: String,
    /// Six digits the person sees on both screens, to know the link they approve is this Mac's.
    #[schemars(regex(pattern = "^[0-9]{6}$"))]
    pub code: String,
    /// The hub's page to open on a device that is signed in.
    #[schemars(extend("format" = "uri"))]
    pub url: String,
    /// Time the link stops working.
    pub expires_at: crate::Timestamp,
}

/// The secret the Mac holds, to ask where its link sign-in stands.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppLinkCollect {
    /// The secret from the start of this link sign-in.
    #[schemars(length(min = 1, max = 200))]
    pub secret: String,
}

/// Where a link sign-in stands. A reader that does not know a state keeps the response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum AppLinkStatus {
    Waiting,
    Approved,
    Collected,
    Denied,
    Expired,
    Cancelled,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// The answer to a collect: the state, and the device token once, in the answer that says approved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppLinkState {
    /// Where the link sign-in stands.
    pub state: AppLinkStatus,
    /// The device token, only with `approved` and only once; null in every other answer.
    pub token: Present<AppToken>,
}
