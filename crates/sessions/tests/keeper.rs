//! The keeper: its log format, its frames and a real keeper process.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use sessions::keeper::log::{Channel, ExitRecord, LogReader, LogWriter, Record, StartRecord};
use sessions::keeper::proto::{FromKeeper, SpawnKind, SpawnSpec, ToKeeper};
use tokio::net::UnixStream;

fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from("/tmp").join(format!(
        "mk-{}-{name}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_record_survives_encoding_and_a_torn_one_is_not_read() {
    let record = Record::new(
        Channel::Stdin,
        b"{\"k\":\"user\"}".to_vec(),
        "{\"type\":\"user\"}\n",
    );
    let bytes = record.encode();
    let (back, used) = Record::decode(&bytes).unwrap();
    assert_eq!(back, record);
    assert_eq!(used, bytes.len());
    assert!(
        Record::decode(&bytes[..bytes.len() - 1]).is_none(),
        "one byte short is not a record"
    );
    assert!(Record::decode(&bytes[..3]).is_none());
    let empty = Record::new(Channel::Exit, vec![], vec![]);
    assert_eq!(Record::decode(&empty.encode()).unwrap().0, empty);
}

#[test]
fn the_log_hands_out_offsets_and_reads_on_from_any_of_them() {
    let dir = scratch("log");
    let path = dir.join("out.log");
    let mut writer = LogWriter::open(&path).unwrap();
    let a = writer
        .append(&Record::new(Channel::Stdout, vec![], "one\n"))
        .unwrap();
    let b = writer
        .append(&Record::new(Channel::Stderr, vec![], "two\n"))
        .unwrap();
    let c = writer
        .append(&Record::new(Channel::Stdout, vec![], "three\n"))
        .unwrap();
    assert_eq!(a, 0);
    assert!(b > a && c > b);
    assert_eq!(
        writer.end(),
        c + Record::new(Channel::Stdout, vec![], "three\n")
            .encode()
            .len() as u64
    );
    let mut reader = LogReader::open(&path).unwrap();
    let (first, next) = reader.next(0).unwrap().unwrap();
    assert_eq!(first.data, b"one\n");
    assert_eq!(next, b);
    let (second, next) = reader.next(next).unwrap().unwrap();
    assert_eq!(
        (second.channel, second.data.as_slice()),
        (Channel::Stderr, b"two\n".as_slice())
    );
    let (third, end) = reader.next(next).unwrap().unwrap();
    assert_eq!(third.data, b"three\n");
    assert!(reader.next(end).unwrap().is_none(), "nothing more yet");
    writer
        .append(&Record::new(Channel::Stdout, vec![], "four\n"))
        .unwrap();
    assert_eq!(
        reader.next(end).unwrap().unwrap().0.data,
        b"four\n",
        "a reader sees what is appended later"
    );
}

#[test]
fn a_reader_stops_at_a_torn_tail_and_a_writer_repairs_it() {
    let dir = scratch("torn");
    let path = dir.join("out.log");
    let mut writer = LogWriter::open(&path).unwrap();
    writer
        .append(&Record::new(Channel::Stdout, vec![], "whole\n"))
        .unwrap();
    let whole = writer.end();
    drop(writer);
    let mut bytes = std::fs::read(&path).unwrap();
    bytes.extend_from_slice(&Record::new(Channel::Stdout, vec![], "cut off\n").encode()[..5]);
    std::fs::write(&path, bytes).unwrap();
    let mut reader = LogReader::open(&path).unwrap();
    assert!(reader.next(whole).unwrap().is_none());
    let writer = LogWriter::open(&path).unwrap();
    assert_eq!(writer.end(), whole, "reopening cuts the torn record off");
}

#[tokio::test]
async fn frames_round_trip_in_both_directions() {
    let (mut a, mut b) = tokio::io::duplex(4096);
    let mut env = BTreeMap::new();
    env.insert("EXAMPLE_NAME".to_owned(), "example-value".to_owned());
    let spec = SpawnSpec {
        kind: SpawnKind::Pipe,
        argv: vec!["/bin/echo".into(), "hi".into()],
        cwd: "/tmp".into(),
        env,
        cols: 80,
        rows: 24,
        line_framing: true,
        scrub: vec![],
    };
    let sent = vec![
        ToKeeper::Spawn(spec),
        ToKeeper::Subscribe { from: 12 },
        ToKeeper::Write {
            tag: b"t".to_vec(),
            data: vec![0, 1, 2, 255],
        },
        ToKeeper::CloseStdin { tag: b"c".to_vec() },
        ToKeeper::Resize {
            cols: 100,
            rows: 30,
        },
        ToKeeper::Signal { signal: 15 },
        ToKeeper::Stop {
            force: false,
            term_after_ms: 10_000,
            kill_after_ms: 5_000,
        },
    ];
    for frame in &sent {
        frame.write_to(&mut a).await.unwrap();
    }
    for frame in &sent {
        assert_eq!(&ToKeeper::read_from(&mut b).await.unwrap().unwrap(), frame);
    }
    let replies = vec![
        FromKeeper::Hello {
            version: "1".into(),
            spawned: true,
            pid: Some(77),
        },
        FromKeeper::Record {
            offset: 9,
            record: Record::new(Channel::Stdout, vec![], vec![1, 2, 3]),
        },
        FromKeeper::SpawnFailed {
            message: "no such file".into(),
        },
    ];
    for frame in &replies {
        frame.write_to(&mut b).await.unwrap();
    }
    for frame in &replies {
        assert_eq!(
            &FromKeeper::read_from(&mut a).await.unwrap().unwrap(),
            frame
        );
    }
    drop(a);
    assert!(
        FromKeeper::read_from(&mut b).await.is_err()
            || ToKeeper::read_from(&mut b).await.unwrap().is_none()
    );
}

#[test]
fn a_spawn_spec_never_prints_its_environment_values() {
    let mut env = BTreeMap::new();
    env.insert("EXAMPLE_TOKEN".to_owned(), "do-not-print-me".to_owned());
    let spec = SpawnSpec {
        kind: SpawnKind::Pty,
        argv: vec![],
        cwd: "/".into(),
        env,
        cols: 1,
        rows: 1,
        line_framing: false,
        scrub: vec![],
    };
    let shown = format!("{spec:?}");
    assert!(!shown.contains("do-not-print-me"), "{shown}");
    assert!(shown.contains("EXAMPLE_TOKEN"));
}

struct Keeper {
    child: Child,
    dir: PathBuf,
    socket: PathBuf,
}

impl Keeper {
    fn start(name: &str) -> Self {
        let dir = scratch(name);
        let socket = dir.join("k.sock");
        let child = Command::new(env!("CARGO_BIN_EXE_morndo-keeper"))
            .arg("--dir")
            .arg(&dir)
            .arg("--socket")
            .arg(&socket)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start the keeper");
        Self { child, dir, socket }
    }
    async fn connect(&self) -> UnixStream {
        for _ in 0..100 {
            if let Ok(stream) = UnixStream::connect(&self.socket).await {
                return stream;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the keeper's socket never came up");
    }
    fn log(&self) -> PathBuf {
        self.dir.join("out.log")
    }
}

impl Drop for Keeper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn spec(argv: &[&str], kind: SpawnKind) -> SpawnSpec {
    SpawnSpec {
        kind,
        argv: argv.iter().map(|s| s.to_string()).collect(),
        cwd: "/tmp".into(),
        env: BTreeMap::new(),
        cols: 80,
        rows: 24,
        line_framing: kind == SpawnKind::Pipe,
        scrub: vec![],
    }
}

async fn collect_until_exit(stream: &mut UnixStream) -> Vec<(u64, Record)> {
    let mut seen = Vec::new();
    loop {
        match tokio::time::timeout(Duration::from_secs(10), FromKeeper::read_from(stream))
            .await
            .expect("the keeper went quiet")
        {
            Ok(Some(FromKeeper::Record { offset, record })) => {
                let done = record.channel == Channel::Exit;
                seen.push((offset, record));
                if done {
                    return seen;
                }
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => return seen,
        }
    }
}

fn joined(records: &[(u64, Record)], channel: Channel) -> String {
    String::from_utf8(
        records
            .iter()
            .filter(|(_, r)| r.channel == channel)
            .flat_map(|(_, r)| r.data.clone())
            .collect(),
    )
    .unwrap()
}

#[tokio::test]
async fn a_keeper_runs_a_program_logs_its_output_and_reports_the_exit() {
    let keeper = Keeper::start("run");
    let mut stream = keeper.connect().await;
    match FromKeeper::read_from(&mut stream).await.unwrap().unwrap() {
        FromKeeper::Hello { spawned, .. } => assert!(!spawned),
        other => panic!("{other:?}"),
    }
    ToKeeper::Spawn(spec(
        &[
            "/bin/sh",
            "-c",
            "printf 'one\\ntw'; printf 'o\\n'; echo err >&2; exit 5",
        ],
        SpawnKind::Pipe,
    ))
    .write_to(&mut stream)
    .await
    .unwrap();
    ToKeeper::Subscribe { from: 0 }
        .write_to(&mut stream)
        .await
        .unwrap();
    let records = collect_until_exit(&mut stream).await;
    let start = records
        .iter()
        .find(|(_, r)| r.channel == Channel::Start)
        .expect("a start record");
    let started: StartRecord = serde_json::from_slice(&start.1.data).unwrap();
    assert!(started.pid > 1);
    assert_eq!(
        joined(&records, Channel::Stdout),
        "one\ntwo\n",
        "lines are framed whole"
    );
    assert_eq!(joined(&records, Channel::Stderr), "err\n");
    let exit = records.last().unwrap();
    assert_eq!(exit.1.channel, Channel::Exit);
    let exit: ExitRecord = serde_json::from_slice(&exit.1.data).unwrap();
    assert_eq!((exit.code, exit.signal), (Some(5), None));
    // what the socket streamed is what the file holds, offset for offset
    let mut reader = LogReader::open(&keeper.log()).unwrap();
    let mut at = 0;
    for (offset, record) in &records {
        let (read, next) = reader.next(at).unwrap().unwrap();
        assert_eq!((at, &read), (*offset, record));
        at = next;
    }
}

#[tokio::test]
async fn a_second_connection_reads_on_from_an_offset() {
    let keeper = Keeper::start("resume");
    let mut first = keeper.connect().await;
    FromKeeper::read_from(&mut first).await.unwrap();
    ToKeeper::Spawn(spec(
        &[
            "/bin/sh",
            "-c",
            "echo a; sleep 0.3; echo b; sleep 0.3; echo c; sleep 5",
        ],
        SpawnKind::Pipe,
    ))
    .write_to(&mut first)
    .await
    .unwrap();
    ToKeeper::Subscribe { from: 0 }
        .write_to(&mut first)
        .await
        .unwrap();
    let after_a;
    loop {
        if let Some(FromKeeper::Record { offset, record }) =
            FromKeeper::read_from(&mut first).await.unwrap()
            && record.channel == Channel::Stdout
            && record.data == b"a\n"
        {
            after_a = offset + record.encode().len() as u64;
            break;
        }
    }
    drop(first); // the daemon goes away; the program does not
    tokio::time::sleep(Duration::from_millis(700)).await;
    let mut second = keeper.connect().await;
    match FromKeeper::read_from(&mut second).await.unwrap().unwrap() {
        FromKeeper::Hello { spawned, pid, .. } => assert!(spawned && pid.is_some()),
        other => panic!("{other:?}"),
    }
    ToKeeper::Subscribe { from: after_a }
        .write_to(&mut second)
        .await
        .unwrap();
    let mut text = String::new();
    while !text.contains("c\n") {
        if let Some(FromKeeper::Record { record, .. }) =
            FromKeeper::read_from(&mut second).await.unwrap()
            && record.channel == Channel::Stdout
        {
            text.push_str(&String::from_utf8(record.data).unwrap());
        }
    }
    assert_eq!(
        text, "b\nc\n",
        "what happened while nobody listened is delivered, once, in order"
    );
}

#[tokio::test]
async fn input_is_logged_with_its_tag_and_reaches_the_program() {
    let keeper = Keeper::start("stdin");
    let mut stream = keeper.connect().await;
    FromKeeper::read_from(&mut stream).await.unwrap();
    ToKeeper::Spawn(spec(&["/bin/cat"], SpawnKind::Pipe))
        .write_to(&mut stream)
        .await
        .unwrap();
    ToKeeper::Subscribe { from: 0 }
        .write_to(&mut stream)
        .await
        .unwrap();
    ToKeeper::Write {
        tag: b"{\"k\":\"user\"}".to_vec(),
        data: b"hello\n".to_vec(),
    }
    .write_to(&mut stream)
    .await
    .unwrap();
    ToKeeper::CloseStdin {
        tag: b"closing".to_vec(),
    }
    .write_to(&mut stream)
    .await
    .unwrap();
    let records = collect_until_exit(&mut stream).await;
    let stdin = records
        .iter()
        .find(|(_, r)| r.channel == Channel::Stdin)
        .expect("a stdin record");
    assert_eq!(stdin.1.tag, b"{\"k\":\"user\"}");
    assert_eq!(stdin.1.data, b"hello\n");
    assert!(
        records
            .iter()
            .any(|(_, r)| r.channel == Channel::CloseStdin && r.tag == b"closing")
    );
    assert_eq!(
        joined(&records, Channel::Stdout),
        "hello\n",
        "cat echoed it after its input closed"
    );
    let exit: ExitRecord = serde_json::from_slice(&records.last().unwrap().1.data).unwrap();
    assert_eq!(exit.code, Some(0));
}

#[tokio::test]
async fn a_forced_stop_kills_the_program_and_names_the_signal() {
    let keeper = Keeper::start("kill");
    let mut stream = keeper.connect().await;
    FromKeeper::read_from(&mut stream).await.unwrap();
    ToKeeper::Spawn(spec(&["/bin/sh", "-c", "sleep 60"], SpawnKind::Pipe))
        .write_to(&mut stream)
        .await
        .unwrap();
    ToKeeper::Subscribe { from: 0 }
        .write_to(&mut stream)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    ToKeeper::Stop {
        force: true,
        term_after_ms: 0,
        kill_after_ms: 0,
    }
    .write_to(&mut stream)
    .await
    .unwrap();
    let records = collect_until_exit(&mut stream).await;
    let exit: ExitRecord = serde_json::from_slice(&records.last().unwrap().1.data).unwrap();
    assert_eq!((exit.code, exit.signal.as_deref()), (None, Some("SIGKILL")));
}

#[tokio::test]
async fn a_terminal_program_gets_a_pty_that_can_be_resized() {
    let keeper = Keeper::start("pty");
    let mut stream = keeper.connect().await;
    FromKeeper::read_from(&mut stream).await.unwrap();
    let mut s = spec(
        &["/bin/sh", "-c", "stty size; read x; stty size; exit 7"],
        SpawnKind::Pty,
    );
    s.cols = 100;
    s.rows = 30;
    ToKeeper::Spawn(s).write_to(&mut stream).await.unwrap();
    ToKeeper::Subscribe { from: 0 }
        .write_to(&mut stream)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    ToKeeper::Resize {
        cols: 120,
        rows: 40,
    }
    .write_to(&mut stream)
    .await
    .unwrap();
    ToKeeper::Write {
        tag: vec![],
        data: b"go\r".to_vec(),
    }
    .write_to(&mut stream)
    .await
    .unwrap();
    let records = collect_until_exit(&mut stream).await;
    let text = joined(&records, Channel::Stdout);
    assert!(
        text.contains("30 100") && text.contains("40 120"),
        "{text:?}"
    );
    assert!(records.iter().any(|(_, r)| r.channel == Channel::Resize));
    let exit: ExitRecord = serde_json::from_slice(&records.last().unwrap().1.data).unwrap();
    assert_eq!(exit.code, Some(7));
}

#[tokio::test]
async fn the_account_is_scrubbed_before_a_line_reaches_the_log() {
    let keeper = Keeper::start("scrub");
    let mut stream = keeper.connect().await;
    FromKeeper::read_from(&mut stream).await.unwrap();
    let line = r#"{"type":"control_response","response":{"response":{"account":{"email":"someone@example.test","organization":"Example Org","subscriptionType":"Max"},"n":1}}}"#;
    let mut s = spec(
        &["/bin/sh", "-c", &format!("printf '%s\\n' '{line}'")],
        SpawnKind::Pipe,
    );
    s.scrub = vec![sessions::keeper::proto::ScrubRule {
        path: vec!["response".into(), "response".into(), "account".into()],
        keys: vec!["email".into(), "organization".into()],
    }];
    ToKeeper::Spawn(s).write_to(&mut stream).await.unwrap();
    ToKeeper::Subscribe { from: 0 }
        .write_to(&mut stream)
        .await
        .unwrap();
    let records = collect_until_exit(&mut stream).await;
    let out = joined(&records, Channel::Stdout);
    assert!(
        !out.contains("someone@example.test") && !out.contains("Example Org"),
        "{out}"
    );
    assert!(out.contains("subscriptionType") && out.contains("\"n\":1"));
    let on_disk = String::from_utf8_lossy(&std::fs::read(keeper.log()).unwrap()).into_owned();
    assert!(
        !on_disk.contains("someone@example.test"),
        "the log holds no email either"
    );
}

#[allow(dead_code)]
fn _paths(_: &Path) {}

#[tokio::test]
async fn a_keeper_whose_socket_was_deleted_ends_its_program_and_leaves() {
    let mut keeper = Keeper::start("orphan");
    let mut stream = keeper.connect().await;
    FromKeeper::read_from(&mut stream).await.unwrap();
    ToKeeper::Spawn(spec(&["/bin/sh", "-c", "sleep 60"], SpawnKind::Pipe))
        .write_to(&mut stream)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(stream);
    std::fs::remove_file(&keeper.socket).unwrap(); // the run directory was removed under it
    let start = std::time::Instant::now();
    loop {
        if keeper.child.try_wait().unwrap().is_some() {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(15),
            "the keeper stayed after its socket was deleted"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let mut reader = LogReader::open(&keeper.log()).unwrap();
    let mut at = 0;
    let mut last = None;
    while let Some((record, next)) = reader.next(at).unwrap() {
        at = next;
        last = Some(record);
    }
    let exit: ExitRecord = serde_json::from_slice(&last.expect("records").data).unwrap();
    assert_eq!(exit.signal.as_deref(), Some("SIGKILL"));
}
