//! A sealed API key the Mac made for one node (ADR-0052). The hub carries these bytes and does not open them.
use schemars::{JsonSchema, Schema, SchemaGenerator};
use serde::{Deserialize, Deserializer, Serialize, de};

const SEALED_MIN: usize = 4;
const SEALED_MAX: usize = 16_384;

/// The seal, plus the transfer id in the clear so the fleet can bind its approval to this transfer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiKeyTransfer {
    /// `kt-` and up to 64 unreserved characters.
    #[schemars(schema_with = "transfer_id_schema")]
    #[serde(deserialize_with = "transfer_id")]
    pub id: String,
    /// Base64 of the encapsulation.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub enc: String,
    /// Base64 of the ciphertext. The key text is only inside it.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub ciphertext: String,
    /// Base64 of the context the seal was made under.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub context: String,
    /// Base64 of the Mac's ML-DSA public key.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub mldsa_public: String,
    /// Base64 of the Mac's P-256 public key.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub p256_public: String,
    /// Base64 of the ML-DSA signature.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub mldsa_signature: String,
    /// Base64 of the P-256 signature.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub p256_signature: String,
}

pub(crate) fn node_name_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({
        "type": "string",
        "minLength": 1,
        "maxLength": 32,
        "pattern": "^[a-z0-9-]{1,32}$"
    })
}

pub(crate) fn node_name<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if (1..=32).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        Ok(value)
    } else {
        Err(de::Error::custom("expected a node name"))
    }
}

fn transfer_id_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({
        "type": "string",
        "minLength": 4,
        "maxLength": 67,
        "pattern": "^kt-[A-Za-z0-9_-]{1,64}$"
    })
}

fn transfer_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    let Some(rest) = value.strip_prefix("kt-") else {
        return Err(de::Error::custom("expected a transfer id"));
    };
    if (1..=64).contains(&rest.len())
        && rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        Ok(value)
    } else {
        Err(de::Error::custom("expected a transfer id"))
    }
}

fn sealed_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({
        "type": "string",
        "minLength": SEALED_MIN,
        "maxLength": SEALED_MAX,
        "pattern": "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$"
    })
}

fn sealed_field<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    let unpadded = value.trim_end_matches('=');
    if (SEALED_MIN..=SEALED_MAX).contains(&value.len())
        && value.len().is_multiple_of(4)
        && value.len() - unpadded.len() <= 2
        && unpadded.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
    {
        Ok(value)
    } else {
        Err(de::Error::custom("expected base64"))
    }
}
