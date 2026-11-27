//! A session's event log on disk: one JSON object per line, appended in batches.
//!
//! An event line is `{"seq","at","event"}`. The last line of a batch may also carry `ko`, the keeper log
//! cursor the batch was made from, and `cp`, the engine's checkpoint at that point; a batch without events
//! is one line with only those. Because a batch is one `write`, a crash leaves either all of it or (after
//! power loss) a torn last line, which is cut off at the next open. Seqs start at 1, are never reused and
//! have no gaps.

use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use session_api::{Event, EventEnvelope, Timestamp};

/// How far into a keeper's log a session's events have been made: which run of the process, and the
/// offset after the last record processed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogCursor {
    /// The run (each start of the process is a run, counted from 1).
    pub run: u32,
    /// The offset in that run's keeper log.
    pub offset: u64,
}

/// A [`Line`] that borrows its event, so writing a big one copies nothing.
#[derive(Serialize)]
struct LineRef<'a> {
    seq: u64,
    at: &'a Timestamp,
    event: &'a Event,
    #[serde(skip_serializing_if = "Option::is_none")]
    ko: Option<LogCursor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cp: Option<Value>,
}

#[derive(Serialize, Deserialize)]
struct Line {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    at: Option<Timestamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event: Option<Event>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ko: Option<LogCursor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cp: Option<Value>,
}

/// What to append in one write.
#[derive(Debug, Default)]
pub struct Batch {
    /// The events, with the time each happened.
    pub events: Vec<(Timestamp, Event)>,
    /// The keeper log position after the records these events came from.
    pub cursor: Option<LogCursor>,
    /// The engine checkpoint after them, when it changed.
    pub checkpoint: Option<Value>,
    /// Whether to flush to disk before returning (for events that must not be lost: actions, exits).
    pub durable: bool,
}

/// What opening a log found.
#[derive(Debug, Clone, PartialEq)]
pub struct Recovered {
    /// The seq of the newest event, 0 for an empty log.
    pub last_seq: u64,
    /// The newest keeper cursor.
    pub cursor: Option<LogCursor>,
    /// The newest engine checkpoint.
    pub checkpoint: Option<Value>,
}

/// Where one event's line sits in the log file, so it can be read back alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EventPos {
    /// The byte offset of the line.
    pub offset: u64,
    /// The length of the line, newline included.
    pub len: u32,
}

const INDEX_EVERY: u64 = 256;

/// The log of one session.
#[derive(Debug)]
pub struct EventLog {
    path: PathBuf,
    session_id: String,
    file: File,
    last_seq: u64,
    length: u64,
    index: Vec<(u64, u64)>,
}

fn corrupt(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

impl EventLog {
    /// Opens (creating) the log, calling `visit` for every event in it in order, and repairing a torn tail.
    pub fn open(
        path: &Path,
        session_id: &str,
        mut visit: impl FnMut(&EventEnvelope),
    ) -> io::Result<(Self, Recovered)> {
        Self::open_indexed(path, session_id, |envelope, _| visit(envelope))
    }

    /// Like [`EventLog::open`], and tells `visit` where each event's line sits.
    pub fn open_indexed(
        path: &Path,
        session_id: &str,
        mut visit: impl FnMut(&EventEnvelope, EventPos),
    ) -> io::Result<(Self, Recovered)> {
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(path)?;
        let total = file.metadata()?.len();
        let mut reader = BufReader::new(File::open(path)?);
        let mut recovered = Recovered {
            last_seq: 0,
            cursor: None,
            checkpoint: None,
        };
        let mut index = Vec::new();
        let mut at = 0u64;
        let mut text = String::new();
        loop {
            text.clear();
            let read = reader.read_line(&mut text)? as u64;
            if read == 0 {
                break;
            }
            let whole = text.ends_with('\n');
            let parsed = if whole {
                serde_json::from_str::<Line>(text.trim_end()).ok()
            } else {
                None
            };
            let Some(line) = parsed else {
                if at + read >= total {
                    break; // a torn last line
                }
                return Err(corrupt(format!(
                    "{}: unreadable line at byte {at}",
                    path.display()
                )));
            };
            if let (Some(seq), Some(time), Some(event)) =
                (line.seq, line.at.clone(), line.event.clone())
            {
                if seq != recovered.last_seq + 1 {
                    return Err(corrupt(format!(
                        "{}: seq {seq} follows {}",
                        path.display(),
                        recovered.last_seq
                    )));
                }
                if seq % INDEX_EVERY == 1 {
                    index.push((seq, at));
                }
                recovered.last_seq = seq;
                visit(
                    &EventEnvelope {
                        session_id: session_id.to_owned(),
                        seq,
                        at: time,
                        event,
                    },
                    EventPos {
                        offset: at,
                        len: read as u32,
                    },
                );
            }
            if line.ko.is_some() {
                recovered.cursor = line.ko;
            }
            if line.cp.is_some() {
                recovered.checkpoint = line.cp;
            }
            at += read;
        }
        if at < total {
            file.set_len(at)?;
        }
        let log = Self {
            path: path.to_owned(),
            session_id: session_id.to_owned(),
            file,
            last_seq: recovered.last_seq,
            length: at,
            index,
        };
        Ok((log, recovered))
    }

    /// The seq of the newest event.
    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// Appends a batch in one write and returns its events with their seqs.
    pub fn append(&mut self, batch: Batch) -> io::Result<Vec<EventEnvelope>> {
        Ok(self
            .append_indexed(batch)?
            .into_iter()
            .map(|(envelope, _)| envelope)
            .collect())
    }

    /// Like [`EventLog::append`], and tells where each event's line was written.
    pub fn append_indexed(&mut self, batch: Batch) -> io::Result<Vec<(EventEnvelope, EventPos)>> {
        let mut bytes = Vec::new();
        let mut envelopes = Vec::with_capacity(batch.events.len());
        let count = batch.events.len();
        let mut cursor = batch.cursor;
        let mut checkpoint = batch.checkpoint;
        let mut seq = self.last_seq;
        let mut new_index = Vec::new();
        for (i, (at, event)) in batch.events.into_iter().enumerate() {
            seq += 1;
            let start = bytes.len();
            if seq % INDEX_EVERY == 1 {
                new_index.push((seq, self.length + start as u64));
            }
            let last = i + 1 == count;
            let line = LineRef {
                seq,
                at: &at,
                event: &event,
                ko: if last { cursor.take() } else { None },
                cp: if last { checkpoint.take() } else { None },
            };
            serde_json::to_writer(&mut bytes, &line).map_err(io::Error::other)?;
            bytes.push(b'\n');
            let pos = EventPos {
                offset: self.length + start as u64,
                len: (bytes.len() - start) as u32,
            };
            envelopes.push((
                EventEnvelope {
                    session_id: self.session_id.clone(),
                    seq,
                    at,
                    event,
                },
                pos,
            ));
        }
        if cursor.is_some() || checkpoint.is_some() {
            serde_json::to_writer(
                &mut bytes,
                &Line {
                    seq: None,
                    at: None,
                    event: None,
                    ko: cursor,
                    cp: checkpoint,
                },
            )
            .map_err(io::Error::other)?;
            bytes.push(b'\n');
        }
        if bytes.is_empty() {
            return Ok(envelopes);
        }
        (&self.file).write_all(&bytes)?;
        if batch.durable {
            self.file.sync_data()?;
        }
        self.length += bytes.len() as u64;
        self.last_seq = seq;
        self.index.extend(new_index);
        Ok(envelopes)
    }

    /// The events with seqs from `from` to `to`, both included, read back from disk.
    pub fn read_range(&self, from: u64, to: u64) -> io::Result<Vec<EventEnvelope>> {
        self.reader().read_range(from, to)
    }

    /// A handle that reads ranges without borrowing the log; it sees what was appended so far.
    pub fn reader(&self) -> RangeReader {
        RangeReader {
            path: self.path.clone(),
            session_id: self.session_id.clone(),
            index: self.index.clone(),
            length: self.length,
            last_seq: self.last_seq,
        }
    }
}

/// Reads ranges of a log's events; cheap to clone and send to another task.
#[derive(Debug, Clone)]
pub struct RangeReader {
    path: PathBuf,
    session_id: String,
    index: Vec<(u64, u64)>,
    length: u64,
    last_seq: u64,
}

impl RangeReader {
    /// The one event whose line sits at `pos`.
    pub fn read_at(&self, pos: EventPos) -> io::Result<EventEnvelope> {
        use std::os::unix::fs::FileExt;
        let file = File::open(&self.path)?;
        let mut buffer = vec![0u8; pos.len as usize];
        file.read_exact_at(&mut buffer, pos.offset)?;
        let line: Line = serde_json::from_slice(&buffer).map_err(io::Error::other)?;
        match (line.seq, line.at, line.event) {
            (Some(seq), Some(at), Some(event)) => Ok(EventEnvelope {
                session_id: self.session_id.clone(),
                seq,
                at,
                event,
            }),
            _ => Err(corrupt(format!("no event at byte {}", pos.offset))),
        }
    }

    /// The events with seqs from `from` to `to`, both included.
    pub fn read_range(&self, from: u64, to: u64) -> io::Result<Vec<EventEnvelope>> {
        let from = from.max(1);
        if from > self.last_seq || from > to {
            return Ok(Vec::new());
        }
        let start = self
            .index
            .iter()
            .rev()
            .find(|(seq, _)| *seq <= from)
            .map_or(0, |(_, offset)| *offset);
        let mut file = File::open(&self.path)?;
        file.seek(SeekFrom::Start(start))?;
        let mut reader = BufReader::new(file);
        let mut out = Vec::new();
        let mut text = String::new();
        let mut read_so_far = start;
        loop {
            text.clear();
            let read = reader.read_line(&mut text)?;
            read_so_far += read as u64;
            if read == 0 || read_so_far > self.length {
                break;
            }
            let Ok(line) = serde_json::from_str::<Line>(text.trim_end()) else {
                break;
            };
            if let (Some(seq), Some(at), Some(event)) = (line.seq, line.at, line.event) {
                if seq > to {
                    break;
                }
                if seq >= from {
                    out.push(EventEnvelope {
                        session_id: self.session_id.clone(),
                        seq,
                        at,
                        event,
                    });
                }
            }
        }
        Ok(out)
    }
}
