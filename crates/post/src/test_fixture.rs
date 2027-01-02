//! Test-only executable for integration tests that advance the clock.

#[cfg(debug_assertions)]
#[path = "fixture_clock.rs"]
mod clock;
#[cfg(debug_assertions)]
include!("application.rs");

#[cfg(not(debug_assertions))]
fn main() -> std::process::ExitCode {
    eprintln!("the post test fixture requires a debug test build");
    std::process::ExitCode::FAILURE
}
