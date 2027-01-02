#[path = "clock.rs"]
mod system;

pub use system::{admit, retry_at};

pub fn now() -> u64 {
    std::env::var_os("MORNDO_POST_TEST_CLOCK")
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or_else(system::now)
}
