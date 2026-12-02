use std::fmt;
use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::header::HeaderValue;
use serde::Deserialize;
use sha2::{Digest, Sha256};

/// The hub's access policy for the device session.
#[derive(Clone, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct AccessPolicy {
    pub stay: String,
    pub step_up: String,
}

/// The exchange response keeps the credential behind an explicit accessor, including across UniFFI.
#[derive(Deserialize, uniffi::Object)]
#[serde(rename_all = "camelCase")]
pub struct TokenExchange {
    token: String,
    endpoint_id: String,
    policy: AccessPolicy,
}

impl fmt::Debug for TokenExchange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenExchange").finish_non_exhaustive()
    }
}

#[uniffi::export]
impl TokenExchange {
    pub fn token(&self) -> String {
        self.token.clone()
    }

    pub fn endpoint_id(&self) -> String {
        self.endpoint_id.clone()
    }

    pub fn policy(&self) -> AccessPolicy {
        self.policy.clone()
    }
}

impl TokenExchange {
    pub(crate) fn decode(body: &[u8]) -> Result<Arc<Self>, TokenExchangeError> {
        serde_json::from_slice(body)
            .map(Arc::new)
            .map_err(|_| TokenExchangeError::InvalidResponse)
    }
}

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum TokenExchangeError {
    #[error("the hub refused the sign-in code (HTTP {status})")]
    Refused { status: u16 },
    #[error("the hub could not be reached for sign-in")]
    Unavailable,
    #[error("the hub returned an invalid sign-in response")]
    InvalidResponse,
    /// The hub did not prove the pinned identity key (as `HubError::IdentityMismatch`): the code was not sent.
    #[error("the hub did not prove the identity key this Mac pinned")]
    IdentityMismatch { pinned: String, presented: String },
}

impl From<crate::HubError> for TokenExchangeError {
    /// What stopped a sign-in before its answer: a hub that did not prove its key, or one that could not be reached.
    fn from(error: crate::HubError) -> Self {
        match error {
            crate::HubError::IdentityMismatch { pinned, presented } => {
                Self::IdentityMismatch { pinned, presented }
            }
            _ => Self::Unavailable,
        }
    }
}

/// Authentication failures the app can handle independently of transport and connection state.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum HubAuthError {
    #[error("sign in to the hub again")]
    Unauthorized,
    #[error("confirm with a fresh passkey")]
    StepUpRequired,
    #[error("the device session ended")]
    SessionEnded,
    #[error("invalid device token")]
    InvalidToken,
    /// The feed or relay stopped because the hub did not prove the pinned key (as `HubError::IdentityMismatch`).
    #[error("the hub did not prove the identity key this Mac pinned")]
    IdentityMismatch { pinned: String, presented: String },
}

/// Classifies the fields of an existing HubError.Http without changing that error's Swift cases.
#[uniffi::export]
pub fn hub_auth_error(status: u16, problem: Vec<u8>) -> Option<HubAuthError> {
    http_auth_error(status, &problem)
}

pub(crate) fn http_auth_error(status: u16, body: &[u8]) -> Option<HubAuthError> {
    #[derive(Deserialize)]
    struct Problem {
        code: String,
    }
    if !matches!(status, 401 | 403) {
        return None;
    }
    let problem: Problem = serde_json::from_slice(body).ok()?;
    match (status, problem.code.as_str()) {
        (401, "unauthorized") => Some(HubAuthError::Unauthorized),
        (403, "step_up_required") => Some(HubAuthError::StepUpRequired),
        _ => None,
    }
}

#[derive(PartialEq, Eq)]
pub(crate) struct Bearer(HeaderValue);

impl Bearer {
    pub(crate) fn new(token: &str) -> Result<Self, HubAuthError> {
        if token.is_empty()
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
        {
            return Err(HubAuthError::InvalidToken);
        }
        let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| HubAuthError::InvalidToken)?;
        value.set_sensitive(true);
        Ok(Self(value))
    }

    pub(crate) fn header(&self) -> HeaderValue {
        self.0.clone()
    }

    fn secret(&self) -> &str {
        &self.0.to_str().expect("ASCII bearer")[7..]
    }

    pub(crate) fn redact_message(&self, message: &str) -> String {
        message.replace(self.secret(), "[redacted]")
    }

    pub(crate) fn redact_problem(&self, body: Vec<u8>) -> Vec<u8> {
        let token = self.secret().as_bytes();
        if body.windows(token.len()).any(|bytes| bytes == token) {
            self.redact_message(&String::from_utf8_lossy(&body))
                .into_bytes()
        } else {
            body
        }
    }
}

#[uniffi::export]
pub fn generate_pkce_verifier() -> String {
    // RFC 7636 recommends encoding 32 bytes of entropy as 43 unreserved characters.
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

#[uniffi::export]
pub fn pkce_s256_challenge(verifier: String) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

#[uniffi::export]
pub fn generate_callback_state() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}
