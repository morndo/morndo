//! What the review tests of the session runtime share: scratch folders, a daemon on a real keeper and the scripted
//! CLI, a line client, crafted session folders and the writers' fault seam. Every name, path and text is made up.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

pub const T0: &str = "2026-11-30T10:00:00.000Z";

pub fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from("/tmp").join(format!(
        "mrv-{}-{name}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

pub fn private(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
}

pub fn fake_claude() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fixtures/fake-claude.mjs")
}

/// Processes whose command line mentions `dir` (the keepers this test's daemons started).
fn processes_in(dir: &Path) -> Vec<i32> {
    let out = Command::new("ps")
        .args(["-eo", "pid=,args="])
        .output()
        .unwrap();
    let needle = dir.to_string_lossy().into_owned();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|line| line.contains(&needle))
        .filter_map(|line| line.trim_start().split_once(' ')?.0.parse().ok())
        .collect()
}

/// Ends what still runs from a test's folder (a keeper outlives its daemon by design), then removes the folder.
pub struct Cleanup(pub PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        for pid in processes_in(&self.0) {
            // SAFETY: a signal to a process this test started.
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Daemon(pub Child);

impl Daemon {
    /// Kills the daemon; its keepers and their processes run on.
    pub fn kill(mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// A login shell that prints the environment it was given, so no real shell profile runs.
fn login_shell(root: &Path) -> PathBuf {
    let path = root.join("login.sh");
    std::fs::write(
        &path,
        "#!/bin/sh\nprintf '\\n__MORNDO_ENV_BEGIN__\\n'\n/usr/bin/env -0\nprintf '\\n__MORNDO_ENV_END__\\n'\n",
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// A daemon on `root/d` and `root/r`, with a real keeper and the scripted CLI, once its socket is there. Its stderr goes
/// to `root/daemon.err`.
pub fn start(root: &Path) -> Daemon {
    start_with(root, &fake_claude())
}

pub fn start_with(root: &Path, claude: &Path) -> Daemon {
    let daemon = spawn_with(root, claude);
    let socket = root.join("r/sessiond.sock");
    for _ in 0..200 {
        if socket.exists() {
            return daemon;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("the daemon never listened");
}

/// The daemon of [`start`], started and not waited for.
pub fn spawn(root: &Path) -> Daemon {
    spawn_with(root, &fake_claude())
}

fn spawn_with(root: &Path, claude: &Path) -> Daemon {
    private(&root.join("d"));
    private(&root.join("r"));
    std::fs::create_dir_all(root.join("fake")).unwrap();
    let shell = login_shell(root);
    let errors = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("daemon.err"))
        .unwrap();
    let socket = root.join("r/sessiond.sock");
    let _ = std::fs::remove_file(&socket);
    let child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--claude-bin")
        .arg(claude)
        .arg("--login-shell")
        .arg(&shell)
        .env("FAKE_CLAUDE_LOG", root.join("fake"))
        .env("HOME", root)
        .env_remove("MORNDO_SESSIOND_SOCKET")
        .env_remove("XDG_RUNTIME_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(errors))
        .spawn()
        .unwrap();
    Daemon(child)
}

pub struct Client {
    stream: UnixStream,
    reader: BufReader<UnixStream>,
    next: u64,
    /// Notifications read while waiting for an answer, oldest first.
    pub notes: Vec<Value>,
}

impl Client {
    pub fn connect(root: &Path) -> Self {
        let stream = UnixStream::connect(root.join("r/sessiond.sock")).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        let reader = BufReader::new(stream.try_clone().unwrap());
        let mut client = Self {
            stream,
            reader,
            next: 1,
            notes: Vec::new(),
        };
        client
            .call(
                "initialize",
                json!({"protocolVersion": "1.0", "client": {"name": "ada-review", "version": "1"}}),
            )
            .unwrap();
        client
    }

    pub fn read(&mut self) -> Value {
        let mut line = String::new();
        self.reader
            .read_line(&mut line)
            .unwrap_or_else(|error| panic!("the daemon went quiet: {error}"));
        assert!(!line.is_empty(), "the daemon closed the connection");
        serde_json::from_str(&line).unwrap()
    }

    pub fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next;
        self.next += 1;
        writeln!(
            self.stream,
            "{}",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        )
        .unwrap();
        loop {
            let message = self.read();
            if message["id"] == id {
                return match message.get("error") {
                    Some(error) => Err(error.clone()),
                    None => Ok(message["result"].clone()),
                };
            }
            if message.get("method").is_some() {
                self.notes.push(message);
            }
        }
    }

    pub fn info(&mut self, sid: &str) -> Value {
        self.call("session.get", json!({"sessionId": sid})).unwrap()["session"].clone()
    }

    pub fn wait_state(&mut self, sid: &str, want: &str, seconds: u64) {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < deadline {
            if self.info(sid)["state"] == want {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("the session never reached {want}: {}", self.info(sid));
    }

    /// Subscribes from `from` and returns the first `count` events of the replay.
    pub fn replay(&mut self, sid: &str, from: u64, count: usize) -> Vec<Value> {
        let result = self
            .call(
                "session.subscribe",
                json!({"sessionId": sid, "fromSeq": from}),
            )
            .unwrap();
        assert_eq!(result["mode"], "replay", "{result}");
        let mut events: Vec<Value> = std::mem::take(&mut self.notes)
            .into_iter()
            .filter(|n| n["method"] == "session.event")
            .map(|n| n["params"].clone())
            .collect();
        while events.len() < count {
            let message = self.read();
            if message["method"] == "session.event" {
                events.push(message["params"].clone());
            }
        }
        events
    }

    /// Reads the events of a session this client is subscribed to until one of this type has come.
    pub fn wait_event(&mut self, kind: &str) {
        loop {
            let message = if self.notes.is_empty() {
                self.read()
            } else {
                self.notes.remove(0)
            };
            if message["method"] == "session.event" && message["params"]["event"]["type"] == kind {
                return;
            }
        }
    }

    pub fn create_claude(&mut self, cwd: &Path, extra: Value) -> String {
        let mut params = json!({"engine": "claude", "cwd": cwd, "title": "review lane"});
        if let (Some(target), Value::Object(more)) = (params.as_object_mut(), extra) {
            target.extend(more);
        }
        self.call("session.create", params).unwrap()["session"]["sessionId"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    pub fn user_texts(&mut self, sid: &str) -> Vec<String> {
        self.call("session.history", json!({"sessionId": sid, "limit": 200}))
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["kind"] == "user")
            .map(|item| item["text"].as_str().unwrap_or_default().to_owned())
            .collect()
    }
}

pub fn code(outcome: &Result<Value, Value>) -> Option<i64> {
    outcome
        .as_ref()
        .err()
        .and_then(|error| error["code"].as_i64())
}

pub fn work(root: &Path) -> PathBuf {
    let cwd = root.join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    cwd
}

pub fn ev(seq: u64, event: Value) -> Value {
    json!({"seq": seq, "at": T0, "event": event})
}

/// A session folder as a daemon leaves it behind: `meta.json` and `events.jsonl`.
pub fn craft_session(
    root: &Path,
    id: &str,
    engine: &str,
    cwd: &Path,
    params: Value,
    lines: &[Value],
) {
    let dir = root.join("d/sessions").join(id);
    private(&dir);
    let meta = json!({
        "session_id": id, "engine": engine, "title": format!("crafted {engine}"), "cwd": cwd, "created_at": T0,
        "params": params, "env_names": [], "run": 1, "short": id.replace('-', "")[..8].to_owned(),
    });
    std::fs::write(
        dir.join("meta.json"),
        serde_json::to_vec_pretty(&meta).unwrap(),
    )
    .unwrap();
    let mut text = String::new();
    for line in lines {
        text.push_str(&line.to_string());
        text.push('\n');
    }
    std::fs::write(dir.join("events.jsonl"), text).unwrap();
}

pub fn wait_until(limit: Duration, mut ready: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if ready() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    ready()
}

/// Makes every append to the log at `path` fail as `kind` says (`enospc`, `short` or `sync`), through the writers'
/// test seam: a file named `<log>.fault` beside it, read by debug builds only.
pub fn fault(path: &Path, kind: &str) {
    let mut name = path.file_name().unwrap().to_os_string();
    name.push(".fault");
    std::fs::write(path.with_file_name(name), kind).unwrap();
}

/// Like `fault`, but only an append whose bytes contain `text` fails: a record the test knows, whatever else the writer
/// still has to write when the fault is armed.
pub fn fault_when(path: &Path, kind: &str, text: &str) {
    let mut name = path.file_name().unwrap().to_os_string();
    name.push(".fault");
    std::fs::write(path.with_file_name(name), format!("{kind} {text}")).unwrap();
}

/// Lets the log at `path` take writes again.
pub fn heal(path: &Path) {
    let mut name = path.file_name().unwrap().to_os_string();
    name.push(".fault");
    std::fs::remove_file(path.with_file_name(name)).unwrap();
}
