//! The Mac app's sign-in and step-up, on the cockpit contract.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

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
