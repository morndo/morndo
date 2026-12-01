//! A session's `meta.json`: what the daemon needs to find it again after a restart. It holds the
//! account's config folder (`CLAUDE_CONFIG_DIR`) and no other environment value.

use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use session_api::{CreateParams, Engine, Timestamp};

/// The stored description of a session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Meta {
    /// The session's id.
    pub session_id: String,
    /// The engine.
    pub engine: Engine,
    /// The title.
    pub title: String,
    /// The working directory.
    pub cwd: String,
    /// When it was created.
    pub created_at: Timestamp,
    /// The options it was created with, minus the environment values.
    pub params: CreateParams,
    /// The names (never the values) of the environment variables it was given.
    pub env_names: Vec<String>,
    /// The account it was created for. `None` on a record from before this was stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// `CLAUDE_CONFIG_DIR` at create: the account's config folder. `None` is the main account, which has
    /// none. This path is not a secret; every other environment value stays out of this file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_config_dir: Option<String>,
    /// How many times its process has been started; the latest run's files are `run-<n>`.
    pub run: u32,
    /// The short id its keeper's socket is named by.
    pub short: String,
}

/// The layout of a session's directory.
#[derive(Debug, Clone)]
pub struct SessionDir {
    /// The session's directory, `<data>/sessions/<id>`.
    pub root: PathBuf,
}

impl SessionDir {
    /// The directory of session `id` under the data directory.
    pub fn new(data_dir: &Path, id: &str) -> Self {
        Self {
            root: data_dir.join("sessions").join(id),
        }
    }

    /// `meta.json`.
    pub fn meta(&self) -> PathBuf {
        self.root.join("meta.json")
    }

    /// The event log.
    pub fn events(&self) -> PathBuf {
        self.root.join("events.jsonl")
    }

    /// The directory of a run, holding the keeper's log.
    pub fn run(&self, run: u32) -> PathBuf {
        self.root.join(format!("run-{run}"))
    }
}

/// Writes `meta` atomically.
pub fn write(dir: &SessionDir, meta: &Meta) -> io::Result<()> {
    let tmp = dir.root.join("meta.json.tmp");
    let mut file = std::fs::File::create(&tmp)?;
    file.write_all(&serde_json::to_vec_pretty(meta).map_err(io::Error::other)?)?;
    file.sync_data()?;
    std::fs::rename(tmp, dir.meta())
}

/// Reads `meta`.
pub fn read(dir: &SessionDir) -> io::Result<Meta> {
    serde_json::from_slice(&std::fs::read(dir.meta())?).map_err(io::Error::other)
}
