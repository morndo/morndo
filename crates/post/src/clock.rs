use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DAY: u64 = 86_400;
pub const RETENTION: u64 = 30 * DAY;
pub const LIMIT: usize = 20;

pub fn now() -> u64 {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("MORNDO_POST_TEST_CLOCK")
        && let Ok(text) = std::fs::read_to_string(path)
        && let Ok(time) = text.trim().parse()
    {
        return time;
    }
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

/// Reserves one place in the preceding 24 hours, or returns when a place opens.
pub fn admit(times: &mut VecDeque<u64>, now: u64) -> Result<(), u64> {
    while times
        .front()
        .is_some_and(|time| time.saturating_add(DAY) <= now)
    {
        times.pop_front();
    }
    if let Some(retry_at) = retry_at(times) {
        return Err(retry_at);
    }
    times.push_back(now);
    Ok(())
}

pub fn retry_at(times: &VecDeque<u64>) -> Option<u64> {
    (times.len() >= LIMIT).then(|| times[0].saturating_add(DAY))
}
