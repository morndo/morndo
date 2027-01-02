//! Wire shapes for the Manager's overview sheet.

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Serialize};

use crate::{Present, TopicId};

fn date_or_null(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "anyOf": [{ "type": "string", "format": "date" }, { "type": "null" }] })
}

fn steps(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "array", "maxItems": 6, "items": { "type": "string", "minLength": 1, "maxLength": 80 } })
}

fn lede_or_null(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": ["string", "null"], "maxLength": 240 })
}

fn hours_or_null(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "anyOf": [
        { "type": "array", "minItems": 24, "maxItems": 24, "items": { "type": ["number", "null"], "minimum": 0, "maximum": 100 } },
        { "type": "null" }
    ] })
}

fn timestamp(_: &mut SchemaGenerator) -> Schema {
    json_schema!({
        "type": "string",
        "format": "date-time",
        "maxLength": 40,
        "pattern": "T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$"
    })
}

fn version(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "format": "uint64", "minimum": 1 })
}

/// The current sheet as the caller may read it, with its version for whole-office readers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct OverviewView {
    pub sheet: Present<OverviewSheet>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "version")]
    pub version: Option<u64>,
}

/// The complete replacement sheet and the current version, or zero for the first sheet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverviewPut {
    pub expected_version: u64,
    pub sheet: OverviewSheet,
}

/// The version of the saved sheet, or the version a successful dry run would save.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewVersion {
    #[schemars(range(min = 1))]
    pub version: u64,
}

/// The Manager's overview sheet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverviewSheet {
    #[schemars(schema_with = "timestamp")]
    pub at: String,
    #[schemars(schema_with = "lede_or_null")]
    pub lede: Present<String>,
    #[schemars(length(max = 20))]
    pub projects: Vec<OverviewProject>,
    #[schemars(length(max = 60))]
    pub burns: Vec<OverviewBurn>,
    #[schemars(schema_with = "timestamp")]
    pub shipped_since: String,
    #[schemars(length(max = 60))]
    pub shipped: Vec<OverviewShipped>,
    pub work: OverviewWork,
}

/// Project status as of the last Manager review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverviewProject {
    #[schemars(length(min = 1, max = 80))]
    pub id: String,
    #[schemars(length(min = 1, max = 80))]
    pub name: String,
    pub topic_id: Present<TopicId>,
    #[schemars(schema_with = "timestamp")]
    pub at: String,
    pub health: OverviewHealth,
    #[schemars(length(max = 240))]
    pub line: String,
    pub next: OverviewNext,
    pub counts: OverviewCounts,
    #[schemars(length(max = 30))]
    pub strip: Vec<OverviewStrip>,
    #[schemars(schema_with = "steps")]
    pub steps: Vec<String>,
    #[schemars(length(max = 30))]
    pub parts: Vec<OverviewPart>,
    #[schemars(length(max = 6))]
    pub holds: Vec<OverviewHold>,
    #[schemars(length(max = 10))]
    pub done: Vec<OverviewDone>,
    #[schemars(length(max = 6))]
    pub numbers: Vec<OverviewNumber>,
}

/// Project health and its short label.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewHealth {
    pub state: OverviewHealthState,
    #[schemars(length(max = 40))]
    pub word: String,
}

/// Project health state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum OverviewHealthState {
    Ok,
    Warn,
    Bad,
    Idle,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// The next dated or undated project milestone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewNext {
    #[schemars(schema_with = "date_or_null")]
    pub day: Present<String>,
    #[schemars(length(max = 80))]
    pub word: String,
}

/// Counts of work on a project.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewCounts {
    pub live: u64,
    pub dated: u64,
    pub undated: u64,
}

/// A segment of the project strip, expressed as a fraction.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewStrip {
    pub state: OverviewStripState,
    #[schemars(range(min = 0, max = 1))]
    pub share: f64,
}

/// Project strip segment state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum OverviewStripState {
    Live,
    Dated,
    Open,
    Stuck,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// A piece of project work.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewPart {
    #[schemars(length(min = 1, max = 80))]
    pub name: String,
    #[schemars(length(max = 240))]
    pub line: String,
    #[schemars(range(max = 6))]
    pub step: u64,
    #[schemars(schema_with = "date_or_null")]
    pub day: Present<String>,
    #[schemars(length(max = 40))]
    pub word: String,
    pub state: OverviewPartState,
}

/// State of a piece of project work.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(extend("$comment" = "cockpit-reader:enum"))]
pub enum OverviewPartState {
    Live,
    Day,
    None,
    Stuck,
    You,
    Calm,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// A dependency holding up some work.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewHold {
    #[schemars(length(max = 80))]
    pub who: String,
    #[schemars(length(max = 240))]
    pub what: String,
}

/// Finished project work.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewDone {
    #[schemars(length(max = 240))]
    pub what: String,
    #[schemars(length(max = 240))]
    pub line: String,
    #[schemars(schema_with = "timestamp")]
    pub at: String,
}

/// A non-financial project metric.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewNumber {
    #[schemars(length(max = 80))]
    pub label: String,
    #[schemars(length(max = 40))]
    pub value: String,
    #[schemars(length(max = 240))]
    pub sub: String,
}

/// A project issue on the overview.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewBurn {
    #[schemars(length(min = 1, max = 80))]
    pub project: String,
    #[schemars(length(max = 80))]
    pub title: String,
    #[schemars(length(max = 600))]
    pub detail: String,
    #[schemars(schema_with = "timestamp")]
    pub at: String,
}

/// Something a project shipped.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewShipped {
    #[schemars(length(min = 1, max = 80))]
    pub project: String,
    #[schemars(length(max = 240))]
    pub text: String,
    #[schemars(schema_with = "timestamp")]
    pub at: String,
}

/// Hourly agent activity in one time zone, grouped by provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewWork {
    #[schemars(length(min = 1, max = 80))]
    pub zone: String,
    #[schemars(length(max = 6))]
    pub providers: Vec<OverviewWorkProvider>,
}

/// Up to fourteen days of activity for a provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewWorkProvider {
    #[schemars(length(min = 1, max = 80))]
    pub provider: String,
    #[schemars(length(max = 14))]
    pub days: Vec<OverviewWorkDay>,
}

/// Hourly activity as a percentage of the provider's peak, in local clock order.
/// An unknown hour or day is null.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverviewWorkDay {
    #[schemars(extend("format" = "date"))]
    pub date: String,
    #[schemars(schema_with = "hours_or_null")]
    pub hours: Present<Vec<Option<f64>>>,
}
