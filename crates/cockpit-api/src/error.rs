use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Stable application code for a failed request. 1.4.0 adds unauthorized (signed out, revoked, or the device token expired) and step_up_required (the command needs a fresh passkey). 1.7.0 adds unavailable (the hub cannot take this now, because it is updating). 1.12.0 adds signInNeeded (the selected node's runtime needs a sign-in before it can start a lane). These additions are reader-fallback values: a reader that does not know one keeps the response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum ErrorCode {
    BadRequest,
    NotFound,
    Forbidden,
    Conflict,
    LimitReached,
    SkillDisabled,
    UnsupportedMediaType,
    PayloadTooLarge,
    MethodNotAllowed,
    Internal,
    IdempotencyKeyReused,
    RateLimited,
    Unauthorized,
    #[serde(rename = "step_up_required")]
    StepUpRequired,
    #[serde(rename = "letter_signature_required")]
    LetterSignatureRequired,
    #[serde(rename = "letter_approval_mismatch")]
    LetterApprovalMismatch,
    Unavailable,
    SignInNeeded,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// A specific field that failed request validation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct FieldError {
    /// JSON Pointer to the field.
    pub path: String,
    /// Explanation of the validation failure.
    pub message: String,
}

/// The runtime account that needs to be signed in before the command can run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SignInTarget {
    pub node: String,
    pub runtime: String,
    pub account: String,
}

/// An RFC 9457 problem details response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ApiError {
    /// URI identifying the problem type.
    #[serde(rename = "type")]
    #[schemars(extend("format" = "uri"))]
    pub problem_type: String,
    /// Short description of the problem type.
    pub title: String,
    /// HTTP response status.
    pub status: u16,
    /// Explanation specific to this request.
    pub detail: String,
    /// Stable application code.
    pub code: ErrorCode,
    /// Field-level validation failures, if any.
    pub errors: Vec<FieldError>,
    #[serde(default, rename = "signIn", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "SignInTarget")]
    pub sign_in: Option<SignInTarget>,
}
