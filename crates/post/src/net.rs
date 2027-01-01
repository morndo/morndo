//! Calls to the mailbox. Errors describe the operation using local wording.

use serde::{Serialize, de::DeserializeOwned};

use crate::fail::{Fail, Result};
use crate::limits::{CALL_TIMEOUT, FETCH_TIMEOUT, MAX_REPLY};

pub fn valid_url(url: &str) -> bool {
    let Ok(uri) = url.parse::<ureq::http::Uri>() else {
        return false;
    };
    uri.scheme_str() == Some("http")
        && uri.authority().is_some_and(|a| !a.as_str().contains('@'))
        && uri.path() == "/"
        && uri.query().is_none()
}

pub fn call<T: DeserializeOwned>(url: &str, path: &str, body: &impl Serialize) -> Result<T> {
    let down = || {
        Fail::new(
            76,
            "the mailbox could not be reached or gave an invalid reply",
        )
    };
    let body = serde_json::to_value(body).map_err(|_| down())?;
    let timeout = if path == "/fetch" {
        FETCH_TIMEOUT
    } else {
        CALL_TIMEOUT
    };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(timeout))
        .build()
        .into();
    let bytes = serde_json::to_vec(&body).map_err(|_| down())?;
    let mut request = agent
        .post(format!("{}{path}", url.trim_end_matches('/')))
        .header("Content-Type", "application/json");
    if let Some(token) = body["token"].as_str() {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    let mut reply = request.send(&bytes[..]).map_err(|_| down())?;
    let status = reply.status().as_u16();
    let bytes = reply
        .body_mut()
        .with_config()
        .limit(MAX_REPLY as u64)
        .read_to_vec()
        .map_err(|_| down())?;
    match status {
        200 => serde_json::from_slice(&bytes).map_err(|_| down()),
        403 => {
            let mut error = Fail::refused("the mailbox refused the address or its credentials");
            error.join_refused = path == "/join"
                && serde_json::from_slice::<serde_json::Value>(&bytes)
                    .is_ok_and(|v| v["error"] == crate::wire::DENIED);
            Err(error)
        }
        404 => Err(Fail::refused(
            "the mailbox does not know that correspondent",
        )),
        413 => Err(Fail::input("the sealed envelope is too large")),
        410 => Err(Fail::refused(
            "no one-time keys are available for that correspondent",
        )),
        429 => {
            let retry = serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .and_then(|v| v["retry_at"].as_u64())
                .ok_or_else(down)?;
            Err(Fail::new(
                77,
                format!("the mailbox's daily limit was reached; retry at Unix time {retry}"),
            ))
        }
        503 if serde_json::from_slice::<serde_json::Value>(&bytes)
            .is_ok_and(|v| v["error"] == "mailbox stopped") =>
        {
            Err(Fail::stopped())
        }
        503 | 507 => Err(Fail::new(
            75,
            "the mailbox has no room for this request yet",
        )),
        _ => Err(down()),
    }
}
