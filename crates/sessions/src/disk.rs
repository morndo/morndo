//! One append to a log file (the daemon's event log, a keeper's log), and the test seam that makes an append fail.
//!
//! The seam exists in debug builds only: while a file named `<log>.fault` sits beside a log, every append to that log
//! fails as the file's first word says: `enospc` before anything is written, `short` after half the bytes are written
//! (a short write), `sync` once everything is written, at the flush (EIO). Text after the first word narrows the fault to
//! appends whose bytes contain that text (`short SCENARIO permission`), so a test can arm a fault that only one record
//! meets, whatever else the writer still has to write. A release build has no seam.

use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

/// How the seam makes an append fail. A release build never makes one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(debug_assertions), allow(dead_code))]
enum Fault {
    NoSpace,
    Short,
    Sync,
}

#[cfg(debug_assertions)]
fn injected(log: &Path, bytes: &[u8]) -> Option<Fault> {
    let mut name = log.file_name()?.to_os_string();
    name.push(".fault");
    let text = std::fs::read_to_string(log.with_file_name(name)).ok()?;
    let text = text.trim();
    let (kind, only_with) = match text.split_once(char::is_whitespace) {
        Some((kind, rest)) => (kind, rest.trim()),
        None => (text, ""),
    };
    if !only_with.is_empty()
        && !bytes
            .windows(only_with.len())
            .any(|w| w == only_with.as_bytes())
    {
        return None;
    }
    match kind {
        "enospc" => Some(Fault::NoSpace),
        "short" => Some(Fault::Short),
        "sync" => Some(Fault::Sync),
        _ => None,
    }
}

#[cfg(not(debug_assertions))]
fn injected(_: &Path, _: &[u8]) -> Option<Fault> {
    None
}

/// Writes `bytes` at the end of `file`, the log at `path`, and with `durable` flushes them to the disk. An error may
/// leave part of `bytes` written: the caller cuts the file back.
pub(crate) fn append(file: &File, path: &Path, bytes: &[u8], durable: bool) -> io::Result<()> {
    let mut file = file;
    match injected(path, bytes) {
        Some(Fault::NoSpace) => return Err(io::Error::from_raw_os_error(libc::ENOSPC)),
        Some(Fault::Short) => {
            file.write_all(&bytes[..bytes.len() / 2])?;
            return Err(io::Error::from_raw_os_error(libc::ENOSPC));
        }
        Some(Fault::Sync) => {
            file.write_all(bytes)?;
            return Err(io::Error::from_raw_os_error(libc::EIO));
        }
        None => {}
    }
    file.write_all(bytes)?;
    if durable {
        file.sync_data()?;
    }
    Ok(())
}
