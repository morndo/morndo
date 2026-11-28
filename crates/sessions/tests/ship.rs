//! Ship slice S4 and S7, the runtime's half: what the service unit relies on (a daemon that starts from its flag
//! alone), where keepers come from (the `current` link of a release folder, not the Version the daemon happens to run
//! from), and a keeper from another protocol (said so, and its session offered a restart, not broken).

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{Value, json};
use sessions::keeper::proto::{FromKeeper, ToKeeper};

fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from("/tmp").join(format!(
        "msh-{}-{name}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn fake_claude() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fixtures/fake-claude.mjs")
}

/// Processes whose command line mentions `dir` (a keeper, the scripted CLI), as (pid, command line).
fn processes_in(dir: &Path) -> Vec<(i32, String)> {
    let out = Command::new("ps")
        .args(["-eo", "pid=,args="])
        .output()
        .unwrap();
    let needle = dir.to_string_lossy().into_owned();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|line| line.contains(&needle))
        .filter_map(|line| {
            let line = line.trim_start();
            let (pid, rest) = line.split_once(' ')?;
            Some((pid.parse().ok()?, rest.trim_start().to_owned()))
        })
        .collect()
}

/// Ends whatever still runs from `dir` (a keeper outlives its daemon by design), then removes it.
fn clean(dir: &Path) {
    for (pid, _) in processes_in(dir) {
        // SAFETY: a signal to a process this test started.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    let _ = std::fs::remove_dir_all(dir);
}

/// Removes a test's folder and ends what still runs from it, whether the test passed or panicked.
struct Cleanup(PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        clean(&self.0);
    }
}

struct Daemon {
    child: Child,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn wait_for(path: &Path) {
    for _ in 0..200 {
        if path.exists() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("{} never appeared", path.display());
}

struct Client {
    stream: UnixStream,
    reader: BufReader<UnixStream>,
    next: u64,
}

impl Client {
    fn connect(socket: &Path) -> Self {
        let stream = UnixStream::connect(socket).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        let reader = BufReader::new(stream.try_clone().unwrap());
        let mut client = Self {
            stream,
            reader,
            next: 1,
        };
        client
            .call(
                "initialize",
                json!({"protocolVersion": "1.0", "client": {"name": "ship-test", "version": "1"}}),
            )
            .unwrap();
        client
    }
    fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next;
        self.next += 1;
        writeln!(
            self.stream,
            "{}",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        )
        .unwrap();
        loop {
            let mut line = String::new();
            self.reader.read_line(&mut line).unwrap_or_else(|error| {
                panic!("no answer to {method} within the 20 s read timeout ({error}): the daemon is stuck")
            });
            let message: Value = serde_json::from_str(&line).unwrap();
            if message["id"] == id {
                return if message.get("error").is_some() {
                    Err(message["error"].clone())
                } else {
                    Ok(message["result"].clone())
                };
            }
        }
    }
    fn state(&mut self, sid: &str) -> String {
        self.call("session.get", json!({"sessionId": sid})).unwrap()["session"]["state"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    fn wait_state(&mut self, sid: &str, want: &str, seconds: u64) {
        for _ in 0..seconds * 20 {
            if self.state(sid) == want {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("the session never reached {want}; it is {}", self.state(sid));
    }
}

fn copy_exec(from: &str, to: &Path) {
    std::fs::create_dir_all(to.parent().unwrap()).unwrap();
    std::fs::copy(from, to).unwrap();
    std::fs::set_permissions(to, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn a_daemon_started_with_only_its_keeper_launch_flag_uses_the_per_user_folders() {
    // The service unit's ExecStart is `morndo-sessiond --keeper-launch systemd` and nothing else.
    let root = scratch("defaults");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("h");
    let run = root.join("x");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&run).unwrap();
    std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o700)).unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .args(["--keeper-launch", "systemd"])
        .env("HOME", &home)
        .env("XDG_RUNTIME_DIR", &run)
        .env_remove("XDG_DATA_HOME")
        .env_remove("MORNDO_SESSIOND_SOCKET")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _daemon = Daemon { child };
    let socket = run.join("morndo-sessions/sessiond.sock");
    wait_for(&socket);
    let mut client = Client::connect(&socket);
    assert!(client.call("session.list", json!({})).is_ok());
    let data = home.join(".local/share/morndo-sessions");
    assert!(data.is_dir(), "the sessions are kept under {}", data.display());
    assert_eq!(
        std::fs::metadata(&data).unwrap().permissions().mode() & 0o777,
        0o700
    );
}

/// A release folder as the updater keeps it: `1.0.0/bin/...` and `current -> 1.0.0`.
fn release_folder(root: &Path) -> PathBuf {
    let releases = root.join("rel");
    let bin = releases.join("1.0.0/bin");
    copy_exec(env!("CARGO_BIN_EXE_morndo-sessiond"), &bin.join("morndo-sessiond"));
    copy_exec(env!("CARGO_BIN_EXE_morndo-keeper"), &bin.join("morndo-keeper"));
    std::os::unix::fs::symlink("1.0.0", releases.join("current")).unwrap();
    releases
}

fn spawn_daemon(exe: &Path, root: &Path, keeper: Option<&Path>) -> Daemon {
    let mut command = Command::new(exe);
    command
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--claude-bin")
        .arg(fake_claude())
        .env("FAKE_CLAUDE_LOG", root.join("fake"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(keeper) = keeper {
        command.arg("--keeper-bin").arg(keeper);
    }
    Daemon {
        child: command.spawn().unwrap(),
    }
}

#[test]
fn keepers_are_started_from_the_current_link_not_from_the_version_the_daemon_runs_from() {
    let root = scratch("current");
    let _cleanup = Cleanup(root.clone());
    std::fs::create_dir_all(root.join("fake")).unwrap();
    let releases = release_folder(&root);
    // the daemon runs from the Version's own folder, as a process started through the link does (its executable is
    // the resolved path); no --keeper-bin
    let _daemon = spawn_daemon(&releases.join("1.0.0/bin/morndo-sessiond"), &root, None);
    let socket = root.join("r/sessiond.sock");
    wait_for(&socket);
    let cwd = root.join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    let mut client = Client::connect(&socket);
    let sid = client
        .call("session.create", json!({"engine": "claude", "cwd": cwd}))
        .unwrap()["session"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    client
        .call("session.send", json!({"sessionId": sid, "text": "hello"}))
        .unwrap();
    client.wait_state(&sid, "idle", 20);
    let keepers: Vec<String> = processes_in(&root)
        .into_iter()
        .map(|(_, args)| args)
        .filter(|args| args.contains("morndo-keeper") && args.contains("--socket"))
        .collect();
    assert_eq!(keepers.len(), 1, "one keeper runs: {keepers:?}");
    let program = keepers[0].split_whitespace().next().unwrap();
    assert_eq!(
        program,
        releases.join("current/bin/morndo-keeper").to_string_lossy(),
        "the keeper is started through the current link, so a later Version's swap moves what the next keeper is"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_whose_keeper_speaks_another_protocol_is_said_to_be_incompatible_and_can_be_restarted() {
    let root = scratch("compat");
    let _cleanup = Cleanup(root.clone());
    std::fs::create_dir_all(root.join("fake")).unwrap();
    let keeper_bin = PathBuf::from(env!("CARGO_BIN_EXE_morndo-keeper"));
    let daemon_bin = PathBuf::from(env!("CARGO_BIN_EXE_morndo-sessiond"));
    let socket = root.join("r/sessiond.sock");
    let cwd = root.join("work");
    std::fs::create_dir_all(&cwd).unwrap();

    // a daemon starts a session on a real keeper and the scripted CLI, then the daemon and the keeper are gone
    let sid = {
        let _first = spawn_daemon(&daemon_bin, &root, Some(&keeper_bin));
        wait_for(&socket);
        let mut client = Client::connect(&socket);
        let sid = client
            .call("session.create", json!({"engine": "claude", "cwd": cwd}))
            .unwrap()["session"]["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        client
            .call("session.send", json!({"sessionId": sid, "text": "hello"}))
            .unwrap();
        client.wait_state(&sid, "idle", 20);
        sid
    };
    for (pid, _) in processes_in(&root) {
        // SAFETY: a signal to a process this test started.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    std::thread::sleep(Duration::from_millis(300));
    let keeper_socket = std::fs::read_dir(root.join("r"))
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("k-") && n.ends_with(".sock"))
        })
        .expect("the first run left a keeper socket");
    let _ = std::fs::remove_file(&keeper_socket);
    let _ = std::fs::remove_file(&socket);

    // in the keeper's place: something that answers the hello as a keeper of another protocol, and then listens
    let listener = tokio::net::UnixListener::bind(&keeper_socket).unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let hello = FromKeeper::Hello {
                    version: "0-old".into(),
                    spawned: true,
                    pid: Some(1),
                };
                if hello.write_to(&mut stream).await.is_err() {
                    return;
                }
                while let Ok(Some(_frame)) = ToKeeper::read_from(&mut stream).await {}
            });
        }
    });

    let socket2 = socket.clone();
    let sid2 = sid.clone();
    let cwd2 = cwd.clone();
    tokio::task::spawn_blocking(move || {
        let _second = spawn_daemon(&daemon_bin, &root_of(&socket2), Some(&keeper_bin));
        wait_for(&socket2);
        let mut client = Client::connect(&socket2);
        // it does not hang and does not vanish: it ends, and says so
        client.wait_state(&sid2, "exited", 15);
        let history = client
            .call("session.history", json!({"sessionId": sid2}))
            .unwrap()
            .to_string()
            .to_lowercase();
        assert!(
            history.contains("keeper") && (history.contains("incompatible") || history.contains("protocol")),
            "an incompatible keeper is said so in the session's history: {history}"
        );
        // and a restart is the way on: a keeper of this Version, the conversation resumed, messages answered
        client
            .call("session.restart", json!({"sessionId": sid2}))
            .unwrap();
        client.wait_state(&sid2, "idle", 20);
        client
            .call("session.send", json!({"sessionId": sid2, "text": "after the restart"}))
            .unwrap();
        client.wait_state(&sid2, "idle", 20);
        let _ = cwd2;
    })
    .await
    .unwrap();
}

fn root_of(socket: &Path) -> PathBuf {
    socket.parent().unwrap().parent().unwrap().to_owned()
}
