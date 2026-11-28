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
    /// Name of the Mac.
    pub device_name: String,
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
