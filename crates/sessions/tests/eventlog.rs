//! The event log: seqs, atomic batches, recovery after a crash.

use std::io::Write;
use std::path::PathBuf;

use serde_json::json;
use session_api::{Event, EventEnvelope, SessionState, Timestamp};
use sessions::store::eventlog::{Batch, EventLog, LogCursor};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "msess-test-{}-{name}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("events.jsonl")
}

fn state(state: SessionState) -> (Timestamp, Event) {
    (Timestamp::now(), Event::State { state })
}

fn open(
    path: &std::path::Path,
) -> (
    EventLog,
    Vec<EventEnvelope>,
    sessions::store::eventlog::Recovered,
) {
    let mut seen = Vec::new();
    let (log, recovered) =
        EventLog::open(path, "s1", |envelope| seen.push(envelope.clone())).unwrap();
    (log, seen, recovered)
}

#[test]
fn a_new_log_starts_at_seq_one_without_gaps() {
    let path = scratch("fresh");
    let (mut log, seen, recovered) = open(&path);
    assert!(seen.is_empty());
    assert_eq!(recovered.last_seq, 0);
    let first = log
        .append(Batch {
            events: vec![state(SessionState::Starting), state(SessionState::Idle)],
            ..Batch::default()
        })
        .unwrap();
    assert_eq!(first.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(first[0].session_id, "s1");
    let second = log
        .append(Batch {
            events: vec![state(SessionState::Running)],
            ..Batch::default()
        })
        .unwrap();
    assert_eq!(second[0].seq, 3);
    assert_eq!(log.last_seq(), 3);
}

#[test]
fn reopening_recovers_seq_cursor_and_checkpoint() {
    let path = scratch("reopen");
    {
        let (mut log, _, _) = open(&path);
        log.append(Batch {
            events: vec![state(SessionState::Starting)],
            cursor: Some(LogCursor { run: 1, offset: 40 }),
            checkpoint: Some(json!({"initWritten": true})),
            durable: true,
        })
        .unwrap();
        log.append(Batch {
            events: vec![state(SessionState::Idle)],
            cursor: Some(LogCursor { run: 1, offset: 90 }),
            ..Batch::default()
        })
        .unwrap();
    }
    let (mut log, seen, recovered) = open(&path);
    assert_eq!(seen.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(recovered.last_seq, 2);
    assert_eq!(recovered.cursor, Some(LogCursor { run: 1, offset: 90 }));
    assert_eq!(recovered.checkpoint, Some(json!({"initWritten": true})));
    let next = log
        .append(Batch {
            events: vec![state(SessionState::Running)],
            ..Batch::default()
        })
        .unwrap();
    assert_eq!(next[0].seq, 3, "seqs continue and are never reused");
}

#[test]
fn a_cursor_only_batch_advances_the_cursor_without_a_seq() {
    let path = scratch("cursor-only");
    let (mut log, _, _) = open(&path);
    log.append(Batch {
        events: vec![],
        cursor: Some(LogCursor { run: 2, offset: 7 }),
        checkpoint: Some(json!({"a": 1})),
        durable: false,
    })
    .unwrap();
    drop(log);
    let (log, seen, recovered) = open(&path);
    assert!(seen.is_empty());
    assert_eq!(log.last_seq(), 0);
    assert_eq!(recovered.cursor, Some(LogCursor { run: 2, offset: 7 }));
    assert_eq!(recovered.checkpoint, Some(json!({"a": 1})));
}

#[test]
fn a_torn_last_line_is_cut_off_and_nothing_else_is_lost() {
    let path = scratch("torn");
    {
        let (mut log, _, _) = open(&path);
        log.append(Batch {
            events: vec![state(SessionState::Starting), state(SessionState::Idle)],
            ..Batch::default()
        })
        .unwrap();
    }
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    file.write_all(br#"{"seq":3,"at":"2026-11-27T10:00:00Z","event":{"type":"sta"#)
        .unwrap();
    drop(file);
    let (mut log, seen, recovered) = open(&path);
    assert_eq!(seen.len(), 2);
    assert_eq!(recovered.last_seq, 2);
    let next = log
        .append(Batch {
            events: vec![state(SessionState::Running)],
            ..Batch::default()
        })
        .unwrap();
    assert_eq!(next[0].seq, 3);
    drop(log);
    let (_, seen, _) = open(&path);
    assert_eq!(
        seen.iter().map(|e| e.seq).collect::<Vec<_>>(),
        vec![1, 2, 3],
        "the file is whole again"
    );
}

#[test]
fn ranges_are_read_back_from_disk_in_order() {
    let path = scratch("range");
    let (mut log, _, _) = open(&path);
    for _ in 0..20 {
        let events = (0..50)
            .map(|i| {
                (
                    Timestamp::now(),
                    Event::ItemDelta {
                        item_id: "m:0".into(),
                        text: i.to_string(),
                    },
                )
            })
            .collect();
        log.append(Batch {
            events,
            ..Batch::default()
        })
        .unwrap();
    }
    assert_eq!(log.last_seq(), 1000);
    let middle = log.read_range(498, 503).unwrap();
    assert_eq!(
        middle.iter().map(|e| e.seq).collect::<Vec<_>>(),
        vec![498, 499, 500, 501, 502, 503]
    );
    let tail = log.read_range(990, u64::MAX).unwrap();
    assert_eq!(tail.len(), 11);
    assert!(log.read_range(1001, u64::MAX).unwrap().is_empty());
    assert_eq!(log.read_range(1, 1).unwrap()[0].seq, 1);
}
