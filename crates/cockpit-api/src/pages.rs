use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{PageSlug, Timestamp};

/// A page's entry in the owner's list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageSummary {
    pub slug: PageSlug,
    /// The page's one-line title.
    pub title: String,
    /// Display name of the agent that last filed the page.
    pub by: String,
    pub updated_at: Timestamp,
}

/// The owner's pages, newest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PagesView {
    pub items: Vec<PageSummary>,
}

/// One page with the HTML to open in the app's isolated view.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageView {
    pub slug: PageSlug,
    /// The page's one-line title.
    pub title: String,
    /// Display name of the agent that last filed the page.
    pub by: String,
    pub updated_at: Timestamp,
    /// The complete, untrusted HTML document, up to 4 MiB in UTF-8.
    pub html: String,
}
