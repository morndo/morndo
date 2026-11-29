#![cfg(target_os = "linux")]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use session_api::{Engine, Event, SessionState, Timestamp};
use sessions::store::eventlog::{Batch, EventLog};
use sessions::store::meta::{self, Meta, SessionDir};

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn systemctl(args: &[&str]) -> std::io::Result<Output> {
    Command::new("systemctl").arg("--user").args(args).output()
}

struct Unit(String);

impl Unit {
    fn is_gone(&self) -> bool {
        let result = systemctl(&["list-units", "--all", "--no-legend", &self.0]).unwrap();
        assert!(result.status.success(), "systemctl list-units failed");
        result.stdout.is_empty()
    }
}

impl Drop for Unit {
    fn drop(&mut self) {
        let _ = systemctl(&["kill", "--signal=SIGKILL", &self.0]);
        let _ = systemctl(&["stop", &self.0]);
    }
}

fn wait_for(why: &str, limit: Duration, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + limit;
    while !ready() {
        assert!(Instant::now() < deadline, "{why}");
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn call(reader: &mut BufReader<UnixStream>, method: &str, params: Value) -> Value {
    writeln!(
        reader.get_mut(),
        "{}",
        json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    )
    .unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    response
        .get("result")
        .unwrap_or_else(|| panic!("{method} failed: {response}"))
        .clone()
}

fn seed_session(data: &Path, cwd: &Path, id: &str, short: &str) {
    let dir = SessionDir::new(data, id);
    fs::create_dir_all(&dir.root).unwrap();
    let created_at = Timestamp("2026-01-01T00:00:00Z".into());
    meta::write(
        &dir,
        &Meta {
            session_id: id.into(),
            engine: Engine::Pty,
            title: "Example terminal".into(),
            cwd: cwd.to_str().unwrap().into(),
            created_at: created_at.clone(),
            params: serde_json::from_value(json!({"engine": "pty", "cwd": cwd})).unwrap(),
            env_names: Vec::new(),
            account: None,
            claude_config_dir: None,
            run: 1,
            short: short.into(),
        },
    )
    .unwrap();
    let (mut log, _) = EventLog::open(&dir.events(), id, |_| {}).unwrap();
    log.append(Batch {
        events: vec![(
            created_at,
            Event::State {
                state: SessionState::Running,
            },
        )],
        checkpoint: Some(json!({"started": true, "exited": false})),
        durable: true,
        ..Batch::default()
    })
    .unwrap();
}

#[test]
fn an_incompatible_keeper_under_systemd_is_killed_with_its_child() {
    if !systemctl(&["show", "--property=Version", "--value"]).is_ok_and(|out| out.status.success())
    {
        eprintln!("skipping systemd keeper test: systemctl --user cannot reach a user manager");
        return;
    }

    let id = uuid::Uuid::new_v4().to_string();
    let short = &id[..8];
    let root = Scratch(Path::new("/tmp").join(format!("morndo-unit-{id}")));
    fs::create_dir(&root.0).unwrap();
    let run = root.0.join("r");
    let data = root.0.join("d");
    let mut private = fs::DirBuilder::new();
    private.mode(0o700);
    private.create(&run).unwrap();
    private.create(&data).unwrap();
    seed_session(&data, &root.0, &id, short);
    let socket = run.join(format!("k-{short}-1.sock"));
    let unit_name = format!("morndo-keeper-{short}-1.service");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stubborn-keeper.mjs");
    let pids = root.0.join("pids");
    let launch = Command::new("systemd-run")
        .args([
            "--user",
            "--collect",
            "--quiet",
            "--unit",
            &unit_name,
            "--",
            "node",
        ])
        .args([fixture, root.0.clone(), socket.clone()])
        .output()
        .unwrap();
    assert!(
        launch.status.success(),
        "systemd-run failed: {}",
        String::from_utf8_lossy(&launch.stderr)
    );
    let unit = Unit(unit_name);
    wait_for(
        "the old keeper never started",
        Duration::from_secs(5),
        || pids.exists(),
    );
    let proc_paths: Vec<_> = fs::read_to_string(pids)
        .unwrap()
        .split_whitespace()
        .map(|pid| Path::new("/proc").join(pid.parse::<u32>().unwrap().to_string()))
        .collect();
    assert_eq!(proc_paths.len(), 2);
    assert!(proc_paths.iter().all(|path| path.exists()));
    assert!(!unit.is_gone());

    let started = Instant::now();
    let _daemon = Daemon(
        Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
            .args(["--keeper-launch", "systemd", "--data-dir"])
            .arg(&data)
            .arg("--run-dir")
            .arg(&run)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let daemon_socket = run.join("sessiond.sock");
    wait_for("the daemon never listened", Duration::from_secs(5), || {
        daemon_socket.exists()
    });
    let stream = UnixStream::connect(daemon_socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    call(
        &mut reader,
        "initialize",
        json!({"protocolVersion": "1.0", "client": {"name": "systemd-test", "version": "1"}}),
    );
    let initialized_after = started.elapsed();

    let params = json!({"sessionId": id});
    wait_for("the session did not exit", Duration::from_secs(15), || {
        call(&mut reader, "session.get", params.clone())["session"]["state"] == "exited"
    });
    let frames = fs::read(root.0.join("frames")).unwrap_or_default();
    assert_eq!(
        frames.first(),
        Some(&7),
        "the daemon sent the incompatible keeper the frozen Stop"
    );
    assert_eq!(frames.len(), 22, "the daemon sent only the frozen Stop");
    assert!(
        initialized_after < Duration::from_secs(5),
        "the daemon answered while stopping its keeper"
    );
    assert!(
        started.elapsed() >= Duration::from_secs(9),
        "systemd gave the keeper time to honour Stop"
    );
    assert!(
        UnixStream::connect(&socket).is_err(),
        "the old keeper no longer accepts"
    );
    wait_for(
        "the unit and both processes must be gone",
        Duration::from_secs(5),
        || proc_paths.iter().all(|path| !path.exists()) && unit.is_gone(),
    );
    let history = call(&mut reader, "session.history", params).to_string();
    assert!(
        history.contains("systemd") && history.contains(&unit.0),
        "{history}"
    );
    println!("systemd removed the old keeper's unit, keeper process, and detached child");
}
