//! RFC 3339 timestamps.

use std::borrow::Cow;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// A point in time, written as an RFC 3339 string in UTC with exactly three fractional digits.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Timestamp(pub String);

impl Timestamp {
    /// The current time.
    pub fn now() -> Self {
        Self::from_datetime(OffsetDateTime::now_utc())
    }

    /// A timestamp from a datetime. The fraction always has exactly three digits, so timestamps sort as text.
    pub fn from_datetime(at: OffsetDateTime) -> Self {
        let at = at.to_offset(time::UtcOffset::UTC);
        Self(format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            at.year(),
            u8::from(at.month()),
            at.day(),
            at.hour(),
            at.minute(),
            at.second(),
            at.millisecond()
        ))
    }

    /// A timestamp from milliseconds since the Unix epoch, if they are in range.
    pub fn from_millis(millis: i64) -> Option<Self> {
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(millis) * 1_000_000)
            .ok()
            .map(Self::from_datetime)
    }

    /// The milliseconds since the Unix epoch, if the string parses.
    pub fn millis(&self) -> Option<i64> {
        let at = OffsetDateTime::parse(&self.0, &Rfc3339).ok()?;
        i64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok()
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
