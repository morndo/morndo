//! A hub that is updating (contract 1.7.0, hub RL9) answers a write 503 with the code `unavailable` and a Retry-After,
//! and on the session relay -32053. Nothing ran, so the same call is sent again, with the same key, after the wait the
//! hub asked for: at most five seconds each, a minute in all. Any other answer is returned as it came.

use std::future::Future;
use std::time::Duration;

use tokio::time::Instant;

use crate::HubError;

/// The longest the core waits between two sends.
pub const WAIT_CEILING: Duration = Duration::from_secs(5);
/// How long, from the first send, the core keeps sending again before it returns the 503.
pub const BUDGET: Duration = Duration::from_secs(60);
/// The wait when the hub gave no Retry-After.
pub const DEFAULT_WAIT: Duration = Duration::from_secs(1);

/// One send's answer, with the wait the hub asked for (its Retry-After) when it asked for one.
pub struct Attempt<T> {
    pub result: Result<T, HubError>,
    pub retry_after: Option<Duration>,
}

/// Whether a problem body names the code `unavailable`.
pub(crate) fn names_unavailable(problem: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(problem)
        .ok()
        .is_some_and(|value| value["code"] == "unavailable")
}

/// A Retry-After of delay-seconds (RFC 9110, 10.2.3); a date or anything else is no hint.
pub(crate) fn retry_after(value: &str) -> Option<Duration> {
    value.trim().parse::<u64>().ok().map(Duration::from_secs)
}

/// Sends again while the answer is 503 `unavailable` and the budget allows another wait; then returns the last answer.
pub async fn resend_while_unavailable<T, F, Fut>(mut send: F) -> Result<T, HubError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Attempt<T>>,
{
    let started = Instant::now();
    loop {
        let attempt = send().await;
        let unavailable = matches!(
            &attempt.result,
            Err(HubError::Http { status: 503, problem }) if names_unavailable(problem)
        );
        if !unavailable {
            return attempt.result;
        }
        let wait = attempt
            .retry_after
            .unwrap_or(DEFAULT_WAIT)
            .min(WAIT_CEILING);
        if started.elapsed() + wait > BUDGET {
            return attempt.result;
        }
        tokio::time::sleep(wait).await;
    }
}
