use schemars::{JsonSchema, Schema, SchemaGenerator};
use serde::{Deserialize, Deserializer, Serialize, de};

use crate::{Present, SignInId, SignInTarget};

/// Phase of a CLI sign-in. Readers keep the state when a newer hub adds a phase.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum SignInPhase {
    Waiting,
    Checking,
    Done,
    Failed,
    Expired,
    Cancelled,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// The live or redacted state of a node's CLI sign-in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct SignInState {
    pub id: SignInId,
    #[serde(flatten)]
    pub target: SignInTarget,
    pub phase: SignInPhase,
    /// CLI approval link. Present while waiting, redacted on command replay.
    pub link: Present<String>,
    /// User code displayed by the CLI, if any. Redacted on command replay.
    pub user_code: Present<String>,
    /// Whether the CLI expects the client to submit a code.
    pub needs_code: bool,
    /// Public age X25519 recipient the client seals the code to.
    #[schemars(schema_with = "recipient_schema")]
    pub recipient: Present<String>,
    /// Time the sign-in expires, in whole milliseconds since the Unix epoch.
    pub expires_at: u64,
    /// Reason the sign-in failed, when available.
    pub problem: Present<String>,
}

fn recipient_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({ "anyOf": [
        { "type": "string", "pattern": "^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$" },
        { "type": "null" }
    ] })
}

const SEALED_MIN: usize = 4;
const SEALED_MAX: usize = 4096;

pub(crate) fn sealed_code_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({
        "type": "string",
        "minLength": SEALED_MIN,
        "maxLength": SEALED_MAX,
        "pattern": "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$"
    })
}

pub(crate) fn sealed_code<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    let unpadded = value.trim_end_matches('=');
    if !(SEALED_MIN..=SEALED_MAX).contains(&value.len())
        || !value.len().is_multiple_of(4)
        || value.len() - unpadded.len() > 2
        || !unpadded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
    {
        return Err(de::Error::custom("expected a base64-encoded sealed code"));
    }
    Ok(value)
}
