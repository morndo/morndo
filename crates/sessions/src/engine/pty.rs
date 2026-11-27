//! The terminal engine: a terminal program's output as events.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use session_api::{Event, NoticeLevel, SessionState};

use crate::keeper::log::{Channel, ExitRecord, Record, ResizeRecord, StartRecord};

/// What the engine must remember across a daemon restart.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checkpoint {
    /// Whether the program started.
    pub started: bool,
    /// Whether the program ended.
    pub exited: bool,
}

/// Turns a keeper's records into events for a terminal session.
#[derive(Debug, Default)]
pub struct PtyEngine {
    cp: Checkpoint,
}

impl PtyEngine {
    /// A new engine.
    pub fn new() -> Self {
        Self::default()
    }

    /// An engine continuing from a checkpoint.
    pub fn restore(cp: Checkpoint) -> Self {
        Self { cp }
    }

    /// What to save.
    pub fn checkpoint(&self) -> &Checkpoint {
        &self.cp
    }

    /// The events a record makes. The first `resized` of a run states the terminal's initial size.
    pub fn feed(&mut self, record: &Record) -> Vec<Event> {
        match record.channel {
            Channel::Start => {
                let Ok(start) = serde_json::from_slice::<StartRecord>(&record.data) else {
                    return Vec::new();
                };
                self.cp.started = true;
                vec![
                    Event::Resized {
                        cols: start.cols,
                        rows: start.rows,
                    },
                    Event::Started { pid: start.pid },
                    Event::State {
                        state: SessionState::Running,
                    },
                ]
            }
            Channel::Stdout => vec![Event::Output {
                data: base64::engine::general_purpose::STANDARD.encode(&record.data),
            }],
            Channel::Resize => match serde_json::from_slice::<ResizeRecord>(&record.data) {
                Ok(size) => vec![Event::Resized {
                    cols: size.cols,
                    rows: size.rows,
                }],
                Err(_) => Vec::new(),
            },
            Channel::Exit => {
                let exit =
                    serde_json::from_slice::<ExitRecord>(&record.data).unwrap_or(ExitRecord {
                        code: None,
                        signal: None,
                    });
                self.cp.exited = true;
                vec![
                    Event::Exited {
                        code: exit.code,
                        signal: exit.signal,
                    },
                    Event::State {
                        state: SessionState::Exited,
                    },
                ]
            }
            Channel::Error => {
                let mut events = vec![Event::Notice {
                    level: NoticeLevel::Error,
                    text: String::from_utf8_lossy(&record.data).into_owned(),
                }];
                if !self.cp.started {
                    events.push(Event::State {
                        state: SessionState::Failed,
                    });
                }
                events
            }
            Channel::Stderr | Channel::Stdin | Channel::CloseStdin => Vec::new(),
        }
    }
}
