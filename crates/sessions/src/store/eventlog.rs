//! A session's event log on disk: one JSON object per line, appended in batches.
//!
//! An event line is `{"seq","at","event"}`. The last line of a batch may also carry `ko`, the keeper log
//! cursor the batch was made from, and `cp`, the engine's checkpoint at that point; a batch without events
//! is one line with only those. Because a batch is one `write`, a crash leaves either all of it or (after
//! power loss) a torn last line, which is cut off at the next open. Seqs start at 1, are never reused and
//! have no gaps.
//!
//! A line may hold a part this runtime cannot read: an event type, an item kind or a state a later runtime wrote,
//! read here after a rollback. The line stays on disk, is counted, and its event is handed out as a notice under the
//! same seq, so the session recovers and a replay has no gap.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use session_api::{Event, EventEnvelope, NoticeLevel, Timestamp};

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
    cp: Option<&'a Value>,
    #[serde(flatten)]
    calls: Option<&'a KeyFields<'a>>,
}

/// The line of a batch without events: only its cursor and checkpoint.
#[derive(Serialize)]
struct LineRef0<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    ko: Option<LogCursor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cp: Option<&'a Value>,
    #[serde(flatten)]
    calls: &'a KeyFields<'a>,
}

/// The first outcome a session recorded for a keyed call.
#[derive(Debug, Clone, PartialEq)]
pub struct KeyOutcome {
    /// The client-provided key.
    pub key: String,
    /// The call's fingerprint, if the writer recorded one.
    pub fingerprint: Option<String>,
    /// The reply the call will replay.
    pub value: Value,
}

// Keep the original pairs readable on rollback. Fingerprints are an optional field on the same line.
#[derive(Serialize)]
struct KeyFields<'a> {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    keys: Vec<(&'a str, &'a Value)>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    key_fingerprints: BTreeMap<&'a str, &'a str>,
}

fn key_outcomes(
    keys: Vec<(String, Value)>,
    mut fingerprints: BTreeMap<String, String>,
) -> Vec<KeyOutcome> {
    keys.into_iter()
        .map(|(key, value)| KeyOutcome {
            fingerprint: fingerprints.remove(&key),
            key,
            value,
        })
        .collect()
}

#[derive(Deserialize)]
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
    #[serde(default)]
    keys: Vec<(String, Value)>,
    #[serde(default)]
    key_fingerprints: BTreeMap<String, String>,
}

/// A line as this runtime reads it.
struct ReadLine {
    seq: Option<u64>,
    at: Option<Timestamp>,
    event: Option<Event>,
    ko: Option<LogCursor>,
    cp: Option<Value>,
    keys: Vec<KeyOutcome>,
    /// Whether a part of the line could not be read (and was skipped).
    unreadable: bool,
}

/// The time given to an event whose own time could not be read.
fn unknown_time() -> Timestamp {
    Timestamp("1970-01-01T00:00:00.000Z".to_owned())
}

/// What stands in for an event this runtime cannot read.
fn skipped(event: &Value) -> Event {
    let kind: String = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("?")
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    Event::Notice {
        level: NoticeLevel::Warn,
        text: format!(
            "an event this runtime cannot read (type {kind}) was skipped; a later runtime wrote it"
        ),
    }
}

/// Reads one whole line; `None` when it is not a JSON object at all (a damaged line).
fn read_line(text: &str) -> Option<ReadLine> {
    // every part known: the usual case, read in one pass
    if let Ok(line) = serde_json::from_str::<Line>(text) {
        return Some(ReadLine {
            seq: line.seq,
            at: line.at,
            event: line.event,
            ko: line.ko,
            cp: line.cp,
            keys: key_outcomes(line.keys, line.key_fingerprints),
            unreadable: false,
        });
    }
    let Ok(Value::Object(mut object)) = serde_json::from_str::<Value>(text) else {
        return None;
    };
    let mut unreadable = false;
    let mut part = |name: &str| object.remove(name).filter(|value| !value.is_null());
    let seq = match part("seq") {
        None => None,
        Some(value) => Some(value.as_u64()?),
    };
    let at = part("at").map(|value| {
        serde_json::from_value::<Timestamp>(value).unwrap_or_else(|_| {
            unreadable = true;
            unknown_time()
        })
    });
    let event = part("event").map(|value| {
        serde_json::from_value::<Event>(value.clone()).unwrap_or_else(|_| {
            unreadable = true;
            skipped(&value)
        })
    });
    let ko = part("ko").and_then(|value| {
        let cursor = serde_json::from_value::<LogCursor>(value).ok();
        unreadable |= cursor.is_none();
        cursor
    });
    let cp = part("cp");
    let keys = part("keys").map_or_else(Vec::new, |value| {
        serde_json::from_value::<Vec<(String, Value)>>(value).unwrap_or_else(|_| {
            unreadable = true;
            Vec::new()
        })
    });
    let fingerprints = part("key_fingerprints").map_or_else(BTreeMap::new, |value| {
        serde_json::from_value(value).unwrap_or_else(|_| {
            unreadable = true;
            BTreeMap::new()
        })
    });
    Some(ReadLine {
        seq,
        at,
        event,
        ko,
        cp,
        keys: key_outcomes(keys, fingerprints),
        unreadable,
    })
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
    /// How many lines hold a part this runtime cannot read (a later runtime wrote them). They stay on disk; their
    /// events were handed to `visit` as notices.
    pub unreadable: u64,
    /// The idempotency keys the batches carried, oldest first, each with what its call answered.
    pub keys: Vec<KeyOutcome>,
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
    /// A failed write could not be cut back off the file: the next append cuts it first.
    torn: bool,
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
            unreadable: 0,
            keys: Vec::new(),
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
                read_line(text.trim_end())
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
            if line.unreadable {
                recovered.unreadable += 1;
            }
            if let (Some(seq), Some(event)) = (line.seq, line.event) {
                let time = line.at.unwrap_or_else(unknown_time);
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
            recovered.keys.extend(line.keys);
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
            torn: false,
        };
        Ok((log, recovered))
    }

    /// The seq of the newest event.
    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// Appends a batch in one write and returns its events with their seqs. A write that fails leaves the file as it
    /// was and spends no seq.
    pub fn append(&mut self, mut batch: Batch) -> io::Result<Vec<EventEnvelope>> {
        Ok(self
            .append_kept(&mut batch)?
            .into_iter()
            .map(|(envelope, _)| envelope)
            .collect())
    }

    /// Like [`EventLog::append`], and tells where each event's line was written.
    pub fn append_indexed(
        &mut self,
        mut batch: Batch,
    ) -> io::Result<Vec<(EventEnvelope, EventPos)>> {
        self.append_kept(&mut batch)
    }

    /// Like [`EventLog::append_indexed`], and a batch the write fails for is left whole in `batch`, to be written
    /// again. A failed write is cut back off the file, so a short write never leaves a torn line behind; when even
    /// that fails, the next append cuts it first and writes nothing until it has.
    pub fn append_kept(&mut self, batch: &mut Batch) -> io::Result<Vec<(EventEnvelope, EventPos)>> {
        self.append_keyed(batch, &[])
    }

    /// Like [`EventLog::append_kept`], and the batch carries the idempotency keys of the calls whose outcome it
    /// records, each with what the call answered, so they outlive the daemon.
    pub fn append_keyed(
        &mut self,
        batch: &mut Batch,
        keys: &[KeyOutcome],
    ) -> io::Result<Vec<(EventEnvelope, EventPos)>> {
        if self.torn {
            self.file.set_len(self.length)?;
            self.torn = false;
        }
        let mut bytes = Vec::new();
        let mut places = Vec::with_capacity(batch.events.len());
        let calls = KeyFields {
            keys: keys
                .iter()
                .map(|outcome| (outcome.key.as_str(), &outcome.value))
                .collect(),
            key_fingerprints: keys
                .iter()
                .filter_map(|outcome| Some((outcome.key.as_str(), outcome.fingerprint.as_deref()?)))
                .collect(),
        };
        let count = batch.events.len();
        let mut seq = self.last_seq;
        let mut new_index = Vec::new();
        for (i, (at, event)) in batch.events.iter().enumerate() {
            seq += 1;
            let start = bytes.len();
            if seq % INDEX_EVERY == 1 {
                new_index.push((seq, self.length + start as u64));
            }
            let last = i + 1 == count;
            let line = LineRef {
                seq,
                at,
                event,
                ko: if last { batch.cursor } else { None },
                cp: if last {
                    batch.checkpoint.as_ref()
                } else {
                    None
                },
                calls: last.then_some(&calls),
            };
            serde_json::to_writer(&mut bytes, &line).map_err(io::Error::other)?;
            bytes.push(b'\n');
            places.push(EventPos {
                offset: self.length + start as u64,
                len: (bytes.len() - start) as u32,
            });
        }
        if count == 0 && (batch.cursor.is_some() || batch.checkpoint.is_some() || !keys.is_empty())
        {
            serde_json::to_writer(
                &mut bytes,
                &LineRef0 {
                    ko: batch.cursor,
                    cp: batch.checkpoint.as_ref(),
                    calls: &calls,
                },
            )
            .map_err(io::Error::other)?;
            bytes.push(b'\n');
        }
        if bytes.is_empty() {
            return Ok(Vec::new());
        }
        if let Err(error) = crate::disk::append(&self.file, &self.path, &bytes, batch.durable) {
            // part of the batch may be in the file: take it back off, so the next write starts on a whole line
            self.torn = self.file.set_len(self.length).is_err();
            return Err(error);
        }
        self.length += bytes.len() as u64;
        let first = self.last_seq + 1;
        self.last_seq = seq;
        self.index.extend(new_index);
        Ok(std::mem::take(&mut batch.events)
            .into_iter()
            .zip(places)
            .enumerate()
            .map(|(i, ((at, event), pos))| {
                (
                    EventEnvelope {
                        session_id: self.session_id.clone(),
                        seq: first + i as u64,
                        at,
                        event,
                    },
                    pos,
                )
            })
            .collect())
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
        let line = std::str::from_utf8(&buffer)
            .ok()
            .and_then(|text| read_line(text.trim_end()));
        match line.map(|line| (line.seq, line.at, line.event)) {
            Some((Some(seq), at, Some(event))) => Ok(EventEnvelope {
                session_id: self.session_id.clone(),
                seq,
                at: at.unwrap_or_else(unknown_time),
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
            let Some(line) = read_line(text.trim_end()) else {
                break;
            };
            if let (Some(seq), Some(event)) = (line.seq, line.event) {
                if seq > to {
                    break;
                }
                if seq >= from {
                    out.push(EventEnvelope {
                        session_id: self.session_id.clone(),
                        seq,
                        at: line.at.unwrap_or_else(unknown_time),
                        event,
                    });
                }
            }
        }
        Ok(out)
    }
}
