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
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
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
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        Ok(value)
    } else {
        Err(de::Error::custom("expected a transfer id"))
    }
}

pub(crate) fn sealed_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({
        "type": "string",
        "minLength": SEALED_MIN,
        "maxLength": SEALED_MAX,
        "pattern": "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$"
    })
}

pub(crate) fn sealed_field<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    let unpadded = value.trim_end_matches('=');
    if (SEALED_MIN..=SEALED_MAX).contains(&value.len())
        && value.len().is_multiple_of(4)
        && value.len() - unpadded.len() <= 2
        && unpadded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
    {
        Ok(value)
    } else {
        Err(de::Error::custom("expected base64"))
    }
}

/// What the sheet may offer: the providers, the pool-name rule, the cap, and each provider's terms revision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiKeyRules {
    /// Providers that can be added, in id order.
    pub providers: Vec<ApiKeyProvider>,
    /// The pattern a pool name has to match.
    #[schemars(length(min = 1, max = 200))]
    pub pool_name: String,
    /// The cap is a positive finite amount.
    pub cap: ApiKeyCap,
}

/// One provider the sheet can add a key for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiKeyProvider {
    /// Catalog id.
    #[schemars(length(min = 1, max = 64))]
    pub id: String,
    /// Name shown on the sheet.
    #[schemars(length(min = 1, max = 80))]
    pub label: String,
    /// This provider is added to a key pool.
    pub pool: bool,
    /// The terms line the sheet shows.
    #[schemars(length(min = 1, max = 1500))]
    pub terms: String,
    /// The catalog's current terms revision for this provider.
    #[schemars(length(min = 1, max = 64))]
    pub terms_revision: String,
}

/// The spending cap's bounds. The amount the owner types has to be greater than `greaterThan` and finite.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiKeyCap {
    /// The cap must be greater than this.
    pub greater_than: u8,
    /// The cap must be finite.
    pub finite: bool,
}

/// The node's answer. Transport is tried first: it carries the key, and an accepted key carries the last four.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum ApiKeyAnswer {
    /// The node's key-transport key, and whether this Mac is already trusted.
    Transport(ApiKeyAnswerTransport),
    /// The last four of a key the node stored.
    Accepted(ApiKeyAnswerAccepted),
}

/// The node's key-transport public key, its fingerprint, and whether this Mac is already trusted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiKeyAnswerTransport {
    /// The node that answered.
    #[schemars(schema_with = "node_name_schema")]
    #[serde(deserialize_with = "node_name")]
    pub node: String,
    /// Base64 of the node's key-transport public key.
    #[schemars(schema_with = "sealed_schema")]
    #[serde(deserialize_with = "sealed_field")]
    pub public_key: String,
    /// The node's fingerprint, computed from that key.
    #[schemars(schema_with = "fingerprint_schema")]
    #[serde(deserialize_with = "fingerprint")]
    pub fingerprint: String,
    /// Whether this Mac is already trusted on that node.
    pub mac_trusted: bool,
}

/// A key the node stored. The key text is not in the answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiKeyAnswerAccepted {
    /// The node that stored the key.
    #[schemars(schema_with = "node_name_schema")]
    #[serde(deserialize_with = "node_name")]
    pub node: String,
    /// The node stored the key.
    pub outcome: ApiKeyStored,
    /// The last four characters of the key.
    #[schemars(schema_with = "last_four_schema")]
    #[serde(deserialize_with = "last_four")]
    pub last_four: String,
}

/// The only outcome an accepted transfer answers with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum ApiKeyStored {
    #[serde(rename = "accepted")]
    Accepted,
}

fn fingerprint_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({
        "type": "string",
        "minLength": 44,
        "maxLength": 44,
        "pattern": "^[0-9a-f]{8}( [0-9a-f]{8}){4}$"
    })
}

fn fingerprint<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    let groups: Vec<&str> = value.split(' ').collect();
    if groups.len() == 5
        && groups.iter().all(|group| {
            group.len() == 8
                && group
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        })
    {
        Ok(value)
    } else {
        Err(de::Error::custom("expected a fingerprint"))
    }
}

fn last_four_schema(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({
        "type": "string",
        "minLength": 4,
        "maxLength": 4,
        "pattern": "^[!-~]{4}$"
    })
}

fn last_four<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if value.len() == 4 && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte)) {
        Ok(value)
    } else {
        Err(de::Error::custom("expected the last four"))
    }
}
