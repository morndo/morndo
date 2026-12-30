#![forbid(unsafe_code)]

mod documents;
pub mod edge;
mod forms;
mod refusals;
mod settings;
mod storage;

pub use documents::{Envelope, verify};
pub use forms::list_text;
pub use settings::{Settings, Slot, talk_at};
pub use storage::{Agent, Hooks, Relay};

use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("Relay storage is unavailable.")]
    Storage(#[from] rusqlite::Error),
    #[error("Relay could not access a local file.")]
    Io(#[from] std::io::Error),
    #[error("Relay could not encode data.")]
    Json(#[from] serde_json::Error),
    #[error("Relay could not obtain random bytes.")]
    Random,
    #[error("Relay settings are invalid.")]
    Settings,
    #[error("Set the relay folder to mode 700 and its files to mode 600.")]
    Permissions,
    #[error("Supply a valid signed document.")]
    Document,
    #[error("Confirm the start on the relay machine.")]
    Confirmation,
    #[error("Supply a current start document for this stop number.")]
    Start,
    #[error("Supply a current lease for this stop number.")]
    Lease,
    #[error("Relay was closed because the database is an old copy.")]
    OldState,
    #[error("Relay is closed.")]
    Closed,
    #[error("Use the current agent key.")]
    Unauthorized,
    #[error("Wait before calling Relay again.")]
    RateLimit,
    #[error("Call during the permitted talk window.")]
    Window,
    #[error("This agent cannot send that kind of message.")]
    Direction,
    #[error("Send a message that matches the required form.")]
    InvalidForm,
    #[error("Wait for the preceding message.")]
    Order,
    #[error("This question ended before it was lent.")]
    QuestionEnded,
    #[error("The talk has been closed by the asker.")]
    TalkClosed,
    #[error("The message id already has different content.")]
    DifferentContent,
    #[error("Supply a current approval for this exact question and report.")]
    Approval,
    #[error("Fetch the current delivery before confirming.")]
    StaleDelivery,
    #[error("Relay storage has reached its send limit.")]
    Full,
    #[error("Relay is temporarily unavailable.")]
    Internal,
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Storage(_) | Self::Io(_) | Self::Json(_) | Self::Random | Self::Internal => {
                "internal"
            }
            Self::Settings => "settings",
            Self::Permissions => "permissions",
            Self::Document => "document",
            Self::Confirmation => "confirmation",
            Self::Start => "start",
            Self::Lease => "lease",
            Self::OldState => "old_state",
            Self::Closed => "closed",
            Self::Unauthorized => "unauthorized",
            Self::RateLimit => "rate_limit",
            Self::Window => "window",
            Self::Direction => "direction",
            Self::InvalidForm => "invalid_form",
            Self::Order => "order",
            Self::QuestionEnded => "question_ended",
            Self::TalkClosed => "talk_closed",
            Self::DifferentContent => "different_content",
            Self::Approval => "approval",
            Self::StaleDelivery => "stale_delivery",
            Self::Full => "full",
        }
    }

    pub fn refusal(&self) -> serde_json::Value {
        serde_json::json!({"error": self.code(), "say": self.to_string()})
    }
}
