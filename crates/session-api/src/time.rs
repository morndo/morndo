//! RFC 3339 timestamps.

use std::borrow::Cow;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// A point in time, written as an RFC 3339 string in UTC with millisecond precision.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Timestamp(pub String);

impl Timestamp {
    /// The current time.
    pub fn now() -> Self {
        Self::from_datetime(OffsetDateTime::now_utc())
    }

    /// A timestamp from a datetime.
    pub fn from_datetime(at: OffsetDateTime) -> Self {
        let at = at.to_offset(time::UtcOffset::UTC);
        let at = at
            .replace_nanosecond(at.nanosecond() / 1_000_000 * 1_000_000)
            .unwrap_or(at);
        Self(
            at.format(&Rfc3339)
                .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_owned()),
        )
    }

    /// A timestamp from seconds since the Unix epoch (fractions allowed), if they are in range.
    pub fn from_unix(seconds: f64) -> Option<Self> {
        if !seconds.is_finite() {
            return None;
        }
        let nanos = (seconds * 1e9) as i128;
        OffsetDateTime::from_unix_timestamp_nanos(nanos)
            .ok()
            .map(Self::from_datetime)
    }

    /// The timestamp as a string.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Whether the string parses as RFC 3339.
    pub fn is_valid(&self) -> bool {
        OffsetDateTime::parse(&self.0, &Rfc3339).is_ok()
    }
}

impl JsonSchema for Timestamp {
    fn schema_name() -> Cow<'static, str> {
        Cow::Borrowed("Timestamp")
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({
            "description": "A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.",
            "type": "string",
            "format": "date-time"
        })
    }
}
