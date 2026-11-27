use std::time::Duration;

/// How long to wait before the next connection attempt: doubling from `initial` up to `max`, with jitter so that
/// many clients do not come back at the same moment.
#[derive(Clone, Copy, Debug)]
pub struct Backoff {
    pub initial: Duration,
    pub max: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff {
            initial: Duration::from_millis(500),
            max: Duration::from_secs(15),
        }
    }
}

impl Backoff {
    /// The delay before attempt number `attempt` (0 for the first retry): somewhere between half the ceiling and the
    /// ceiling, where the ceiling is `initial` doubled `attempt` times and capped at `max`.
    pub fn delay(&self, attempt: u32) -> Duration {
        let ceiling = self
            .initial
            .saturating_mul(2u32.saturating_pow(attempt.min(10)))
            .min(self.max);
        let half = ceiling / 2;
        half + (ceiling - half).mul_f64(rand::random::<f64>())
    }
}
