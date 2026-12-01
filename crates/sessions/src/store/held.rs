//! Messages a client sent while the process was still starting. The daemon answers such a send at once, so the
//! message is kept here, on disk, until it has been written to the process; a daemon that restarts in between
//! writes it exactly once (the engine remembers the `uuid` of every message it has written).

use std::io::{self, Write};

use serde::{Deserialize, Serialize};

use super::meta::SessionDir;

/// One message waiting for the process's handshake.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Held {
    /// The `uuid` the message will carry to the process.
    pub uuid: String,
    /// The message.
    pub text: String,
    /// The client name of the connection that sent it.
    pub by: String,
    /// The send's idempotency key, when it had one: a repeat of it finds this message and holds no second copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

fn path(dir: &SessionDir) -> std::path::PathBuf {
    dir.root.join("held.json")
}

/// Writes the waiting messages atomically; an empty list removes the file.
pub fn save(dir: &SessionDir, held: &[Held]) -> io::Result<()> {
    if held.is_empty() {
        return match std::fs::remove_file(path(dir)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
    }
    let tmp = dir.root.join("held.json.tmp");
    let mut file = std::fs::File::create(&tmp)?;
    file.write_all(&serde_json::to_vec(held).map_err(io::Error::other)?)?;
    file.sync_data()?;
    std::fs::rename(tmp, path(dir))
}

/// The waiting messages, none when there are none.
pub fn load(dir: &SessionDir) -> Vec<Held> {
    std::fs::read(path(dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}
