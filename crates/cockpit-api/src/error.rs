use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Stable application code for a failed request. 1.4.0 adds unauthorized (signed out, revoked, or the device token expired) and step_up_required (the command needs a fresh passkey). 1.7.0 adds unavailable (the hub cannot take this now, because it is updating). All three are reader-fallback values: a reader that does not know one keeps the response.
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
    Unavailable,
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
}
