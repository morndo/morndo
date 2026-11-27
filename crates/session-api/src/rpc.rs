//! JSON-RPC 2.0 envelopes and the error codes this protocol uses.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The id of a request: a string, a number or null, echoed in the response.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum RequestId {
    /// A string id.
    Text(String),
    /// A numeric id.
    Number(i64),
}

/// A request or, without an `id`, a notification sent by a client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Request {
    /// Always `"2.0"`.
    pub jsonrpc: String,
    /// The id to echo in the response; absent for a notification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<RequestId>,
    /// The method name, for example `session.create`.
    pub method: String,
    /// The method's parameters, an object.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

/// An error object inside a response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ErrorObject {
    /// One of the codes in [`ErrorCode`].
    pub code: i32,
    /// A short sentence for people.
    pub message: String,
    /// Extra detail for programs, when there is some.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// A response to a request: a `result` or an `error`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Response {
    /// Always `"2.0"`.
    pub jsonrpc: String,
    /// The id of the request this answers; null when the request could not be read.
    pub id: Option<RequestId>,
    /// The result of a successful call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// The error of a failed call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorObject>,
}

/// A notification sent by the server, such as `session.event`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Notification<T> {
    /// Always `"2.0"`.
    pub jsonrpc: String,
    /// The notification's method name.
    pub method: String,
    /// The notification's parameters.
    pub params: T,
}

impl Response {
    /// A successful response.
    pub fn ok(id: Option<RequestId>, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }

    /// A failed response.
    pub fn err(id: Option<RequestId>, error: ErrorObject) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(error),
        }
    }
}

/// The error codes. The first five are JSON-RPC's own; the rest belong to this protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    /// The line is not valid JSON.
    ParseError,
    /// The JSON is not a valid request.
    InvalidRequest,
    /// The method does not exist.
    MethodNotFound,
    /// The parameters are missing, malformed or do not fit.
    InvalidParams,
    /// The server failed while handling a valid request.
    Internal,
    /// No session has this id.
    UnknownSession,
    /// The method does not fit the session's engine.
    WrongEngine,
    /// The session is not running.
    NotRunning,
    /// The session is running (for `session.remove`).
    Running,
    /// The action is already resolved, withdrawn or unknown.
    ActionGone,
    /// The answer does not fit the action.
    AnswerMismatch,
    /// An allow of a request that is cut in some view, without the fingerprint of the whole request.
    RequestNotShown,
}

impl ErrorCode {
    /// The numeric code.
    pub const fn code(self) -> i32 {
        match self {
            Self::ParseError => -32700,
            Self::InvalidRequest => -32600,
            Self::MethodNotFound => -32601,
            Self::InvalidParams => -32602,
            Self::Internal => -32603,
            Self::UnknownSession => -32001,
            Self::WrongEngine => -32002,
            Self::NotRunning => -32003,
            Self::Running => -32004,
            Self::ActionGone => -32010,
            Self::AnswerMismatch => -32011,
            Self::RequestNotShown => -32012,
        }
    }

    /// An error object with this code.
    pub fn with(self, message: impl Into<String>) -> ErrorObject {
        ErrorObject {
            code: self.code(),
            message: message.into(),
            data: None,
        }
    }
}
