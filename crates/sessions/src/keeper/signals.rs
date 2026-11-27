//! Signal names.

use rustix::process::Signal;

/// The conventional name of a signal number, such as `SIGKILL`.
pub fn name(number: i32) -> String {
    let known = [
        (1, "SIGHUP"),
        (2, "SIGINT"),
        (3, "SIGQUIT"),
        (4, "SIGILL"),
        (5, "SIGTRAP"),
        (6, "SIGABRT"),
        (8, "SIGFPE"),
        (9, "SIGKILL"),
        (11, "SIGSEGV"),
        (13, "SIGPIPE"),
        (14, "SIGALRM"),
        (15, "SIGTERM"),
    ];
    if let Some((_, name)) = known.iter().find(|(n, _)| *n == number) {
        return (*name).to_owned();
    }
    // SIGBUS, SIGUSR1, SIGUSR2 and SIGCHLD differ between Linux and macOS
    #[cfg(target_os = "linux")]
    let platform = [(7, "SIGBUS"), (10, "SIGUSR1"), (12, "SIGUSR2")];
    #[cfg(not(target_os = "linux"))]
    let platform = [(10, "SIGBUS"), (30, "SIGUSR1"), (31, "SIGUSR2")];
    platform
        .iter()
        .find(|(n, _)| *n == number)
        .map_or_else(|| format!("SIG{number}"), |(_, name)| (*name).to_owned())
}

/// The signal a description such as `Killed` or `Terminated: 15` (what `strsignal` says) stands for.
pub fn from_description(description: &str) -> String {
    let head = description.split(':').next().unwrap_or(description).trim();
    let table = [
        ("Hangup", "SIGHUP"),
        ("Interrupt", "SIGINT"),
        ("Quit", "SIGQUIT"),
        ("Illegal instruction", "SIGILL"),
        ("Trace/BPT trap", "SIGTRAP"),
        ("Aborted", "SIGABRT"),
        ("Abort trap", "SIGABRT"),
        ("Floating point exception", "SIGFPE"),
        ("Killed", "SIGKILL"),
        ("Bus error", "SIGBUS"),
        ("Segmentation fault", "SIGSEGV"),
        ("Broken pipe", "SIGPIPE"),
        ("Alarm clock", "SIGALRM"),
        ("Terminated", "SIGTERM"),
        ("User defined signal 1", "SIGUSR1"),
        ("User defined signal 2", "SIGUSR2"),
    ];
    table
        .iter()
        .find(|(text, _)| *text == head)
        .map_or_else(|| head.to_owned(), |(_, name)| (*name).to_owned())
}

/// Sends `signal` to the process group `pid` leads; false when there is no such group.
pub fn kill_group(pid: u32, signal: i32) -> bool {
    let (Some(pid), Some(signal)) = (
        rustix::process::Pid::from_raw(pid as i32),
        Signal::from_named_raw(signal),
    ) else {
        return false;
    };
    rustix::process::kill_process_group(pid, signal).is_ok()
}

/// Sends `signal` to one process; false when there is no such process.
pub fn kill_one(pid: u32, signal: i32) -> bool {
    let (Some(pid), Some(signal)) = (
        rustix::process::Pid::from_raw(pid as i32),
        Signal::from_named_raw(signal),
    ) else {
        return false;
    };
    rustix::process::kill_process(pid, signal).is_ok()
}

/// SIGHUP.
pub const SIGHUP: i32 = 1;
/// SIGTERM.
pub const SIGTERM: i32 = 15;
/// SIGKILL.
pub const SIGKILL: i32 = 9;
