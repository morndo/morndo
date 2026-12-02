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

/// The hub proves its identity key for the caller's nonce (`GET /identity`), with the newest statement of the TLS keys
/// that key signs. Nothing re-serializes the statement before the check: its bytes come as they were signed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubIdentityProof {
    /// The hub's Ed25519 identity key, its 32 raw bytes in base64url without padding.
    #[schemars(regex(pattern = "^[A-Za-z0-9_-]{43}$"))]
    pub public_key: String,
    /// SHA-256 of the raw key, in lowercase hex: the fingerprint the console and Settings show.
    #[schemars(regex(pattern = "^[0-9a-f]{64}$"))]
    pub fingerprint: String,
    /// Ed25519 signature, base64url, over the ASCII `morndo-hub-identity:` followed by the nonce's bytes.
    #[schemars(regex(pattern = "^[A-Za-z0-9_-]{86}$"))]
    pub proof: String,
    /// The signed bytes of a `TlsKeyStatement` (UTF-8 JSON), base64url.
    #[schemars(regex(pattern = "^[A-Za-z0-9_-]+$"))]
    pub statement: String,
    /// Ed25519 signature, base64url, over the ASCII `morndo-hub-tls-keys:` followed by the statement's bytes.
    #[schemars(regex(pattern = "^[A-Za-z0-9_-]{86}$"))]
    pub statement_signature: String,
}

/// The TLS keys the hub's identity key vouches for on one origin. A client keeps the newest version it has checked;
/// a lower version, or the same version with other keys, is refused. No key listed: the platform's certificate check
/// decides alone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TlsKeyStatement {
    /// The origin these keys serve (`https://host[:port]`), as the hub's own address names it.
    #[schemars(extend("format" = "uri"))]
    pub origin: String,
    /// Rises with each change to the keys.
    pub version: u64,
    /// The TLS keys a connection to this origin may present.
    pub keys: Vec<TlsKey>,
}

/// One TLS key the statement lists.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TlsKey {
    /// SHA-256 of the certificate's DER SubjectPublicKeyInfo, base64url without padding.
    #[schemars(regex(pattern = "^[A-Za-z0-9_-]{43}$"))]
    pub spki_sha256: String,
    /// Time the hub stops using this key.
    pub until: crate::Timestamp,
}

/// How the challenge was made from the verifier (RFC 7636). Only S256.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum CodeChallengeMethod {
    S256,
}

/// The Mac registers its sign-in before the sheet opens, without a token: the sheet's page then carries only the flow,
/// and the code the person's passkey approves is bound to this challenge, name and install id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppSheetRequest {
    /// S256 PKCE challenge of the Mac's verifier, base64url.
    #[schemars(regex(pattern = "^[A-Za-z0-9_-]{43}$"))]
    pub code_challenge: String,
    /// Always `S256`.
    pub code_challenge_method: CodeChallengeMethod,
    /// The app's state, echoed in the callback.
    #[schemars(length(min = 1, max = 200))]
    pub state: String,
    /// Name the person will see on the sheet, and the device's name once signed in.
    #[schemars(length(min = 1, max = 80))]
    pub device_name: String,
    /// Install id of this Mac. The same id on a later sign-in replaces that Mac. Absent when the app has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 80), regex(pattern = "^[A-Za-z0-9_-]+$"))]
    pub install_id: Option<String>,
}

/// The registered sign-in: the page the sheet opens.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppSheet {
    /// `<hub>/pair/app?flow=<id>`, on the hub's origin. It carries nothing else.
    #[schemars(extend("format" = "uri"))]
    pub url: String,
    /// Time the registration stops working.
    pub expires_at: crate::Timestamp,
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
    /// The hub's page to open on a device that is signed in. The Mac appends `&k=<16 random bytes, base64url>` to its
    /// fragment in the QR it shows: the approving device answers with an HMAC under that key (`AppLinkState.identity`).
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
    /// The hub identity the approving device pinned, and its proof under the QR's `k=`, only with `approved`.
    /// The Mac keeps the token only if the proof matches and the hub then proves that key. Absent from older hubs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<AppLinkIdentity>,
}

/// What the approving device vouches for: the hub identity it pinned, and an HMAC of it under the QR's key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppLinkIdentity {
    /// The fingerprint the approving device pinned, lowercase hex SHA-256 of the hub's identity key.
    #[schemars(regex(pattern = "^[0-9a-f]{64}$"))]
    pub fingerprint: String,
    /// HMAC-SHA256 of the fingerprint under the 16 bytes of the QR's `k=`, base64url.
    pub proof: String,
}
