//! S12, S15, S16 and S17, through the daemon binary.
//!
//! `MORNDO_SESSIOND_SOCKET` is the socket file. The login environment is first read when the daemon
//! starts, and the socket is offered without waiting for that read. A missing agent CLI names the
//! directories the lookup searched. A run directory others can enter exits 78.

use std::fs::{self, File};
use std::io::{BufRead, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mround-{}-{name}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

fn private(path: &Path) {
    fs::create_dir_all(path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn executable(path: &Path, body: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

struct Daemon {
    child: Child,
    stderr_log: PathBuf,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Cleanup(PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let needle = self.0.to_string_lossy().into_owned();
        if let Ok(out) = Command::new("ps").args(["-eo", "pid=,args="]).output() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                if !line.contains(&needle) {
                    continue;
                }
                let pid: i32 = line
                    .split_whitespace()
                    .next()
                    .unwrap_or("0")
                    .parse()
                    .unwrap_or(0);
                if pid > 0 {
                    // SAFETY: a signal to a process this test started.
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn wait_until(limit: Duration, mut ready: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if ready() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    ready()
}

struct Client {
    stream: UnixStream,
    reader: std::io::BufReader<UnixStream>,
    next: u64,
}

impl Client {
    fn connect(socket: &Path) -> Self {
        let stream = UnixStream::connect(socket).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let reader = std::io::BufReader::new(stream.try_clone().unwrap());
        let mut client = Self {
            stream,
            reader,
            next: 1,
        };
        client
            .call(
                "initialize",
                json!({"protocolVersion": "1.0", "client": {"name": "round", "version": "1"}}),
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
        let mut line = String::new();
        self.reader.read_line(&mut line).unwrap();
        let message: Value = serde_json::from_str(&line).unwrap();
        if message.get("error").is_some() {
            Err(message["error"].clone())
        } else {
            Ok(message["result"].clone())
        }
    }
}

fn spawn(root: &Path, shell: &Path, extra: &[(&str, &Path)]) -> Daemon {
    let stderr_log = root.join("daemon.err");
    let log_for_thread = stderr_log.clone();
    let mut command = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"));
    command
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", root)
        .env("USER", "person")
        .env("LOGNAME", "person")
        .env("MORNDO_LOGIN_SHELL", shell)
        .env_remove("XDG_RUNTIME_DIR")
        .env_remove("MORNDO_SESSIOND_SOCKET")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut run_dir = false;
    for (flag, value) in extra {
        command.arg(flag).arg(value);
        if *flag == "--run-dir" {
            run_dir = true;
        }
    }
    if !run_dir {
        command.arg("--run-dir").arg(root.join("r"));
    }
    let mut child = command.spawn().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    std::thread::spawn(move || {
        let mut file = File::create(log_for_thread).unwrap();
        let mut buf = [0u8; 1024];
        loop {
            match stderr.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let _ = file.write_all(&buf[..n]);
                }
            }
        }
    });
    Daemon { child, stderr_log }
}

#[test]
fn the_socket_variable_names_the_socket_file() {
    let root = scratch("socket");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("custom"));
    let shell = root.join("shell");
    executable(
        &shell,
        "#!/bin/sh\nprintf '\\n__MORNDO_ENV_BEGIN__\\n'\nenv -0\nprintf '\\n__MORNDO_ENV_END__\\n'\n",
    );
    let socket = root.join("custom/lanes.sock");
    let stderr_log = root.join("daemon.err");
    let log_for_thread = stderr_log.clone();
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &root)
        .env("USER", "person")
        .env("LOGNAME", "person")
        .env("MORNDO_LOGIN_SHELL", &shell)
        .env("MORNDO_SESSIOND_SOCKET", &socket)
        .env_remove("XDG_RUNTIME_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = child.stderr.take().unwrap();
    std::thread::spawn(move || {
        let mut file = File::create(log_for_thread).unwrap();
        let mut buf = [0u8; 1024];
        loop {
            match stderr.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let _ = file.write_all(&buf[..n]);
                }
            }
        }
    });
    let daemon = Daemon { child, stderr_log };
    let ready = wait_until(Duration::from_secs(3), || socket.exists());
    assert!(
        ready,
        "the daemon listens on MORNDO_SESSIOND_SOCKET itself ({}); stderr: {}",
        socket.display(),
        fs::read_to_string(&daemon.stderr_log).unwrap_or_default()
    );
    let _client = Client::connect(&socket);
    drop(daemon);
}

#[test]
fn the_login_environment_is_read_when_the_daemon_starts() {
    let root = scratch("warm");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let marker = root.join("shell-started");
    let shell = root.join("shell");
    executable(
        &shell,
        &format!(
            "#!/bin/sh\ntouch '{}'\nsleep 30\nprintf '\\n__MORNDO_ENV_BEGIN__\\n'\nenv -0\nprintf '\\n__MORNDO_ENV_END__\\n'\n",
            marker.display()
        ),
    );
    let daemon = spawn(&root, &shell, &[]);
    let socket = root.join("r/sessiond.sock");
    assert!(
        wait_until(Duration::from_secs(3), || socket.exists()),
        "the daemon answers while the login shell is still running; stderr: {}",
        fs::read_to_string(&daemon.stderr_log).unwrap_or_default()
    );
    let started = Instant::now();
    let _client = Client::connect(&socket);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "initialize does not wait for the login shell"
    );
    assert!(
        wait_until(Duration::from_secs(3), || marker.exists()),
        "the login shell is started in the background when the daemon starts; stderr: {}",
        fs::read_to_string(&daemon.stderr_log).unwrap_or_default()
    );
}

#[test]
fn a_missing_cli_names_the_path_it_searched() {
    let root = scratch("looked");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let shell = root.join("shell");
    executable(
        &shell,
        "#!/bin/sh\nprintf '\\n__MORNDO_ENV_BEGIN__\\n'\nenv -0\nprintf '\\n__MORNDO_ENV_END__\\n'\n",
    );
    let daemon = spawn(&root, &shell, &[]);
    let socket = root.join("r/sessiond.sock");
    assert!(
        wait_until(Duration::from_secs(3), || socket.exists()),
        "stderr: {}",
        fs::read_to_string(&daemon.stderr_log).unwrap_or_default()
    );
    let mut client = Client::connect(&socket);
    let cwd = root.join("work");
    fs::create_dir_all(&cwd).unwrap();
    let canary = root.join("s16-canary");
    client
        .call(
            "session.create",
            json!({"engine": "claude", "cwd": cwd, "env": {"PATH": canary}}),
        )
        .unwrap();
    let events = root.join("d/sessions");
    let mut text = String::new();
    assert!(
        wait_until(Duration::from_secs(8), || {
            text.clear();
            let Ok(entries) = fs::read_dir(&events) else {
                return false;
            };
            for entry in entries.flatten() {
                if let Ok(body) = fs::read_to_string(entry.path().join("events.jsonl")) {
                    text.push_str(&body);
                }
            }
            text.contains("looked in")
        }),
        "the session never said where it looked: {text}"
    );
    assert!(
        text.contains("s16-canary"),
        "the error names the PATH the session runs with: {text}"
    );
    assert!(
        !text.contains(".local/bin"),
        "a folder that was not searched is not named: {text}"
    );
}

#[test]
fn a_run_directory_others_can_enter_exits_78() {
    let root = scratch("setup");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    let run = root.join("r");
    fs::create_dir_all(&run).unwrap();
    fs::set_permissions(&run, fs::Permissions::from_mode(0o777)).unwrap();
    let shell = root.join("shell");
    executable(&shell, "#!/bin/sh\nexit 0\n");
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(&run)
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .env("HOME", &root)
        .env("MORNDO_LOGIN_SHELL", &shell)
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let status = child.wait().unwrap();
    assert_eq!(
        status.code(),
        Some(78),
        "a run directory others can enter is a setup error (EX_CONFIG), not a crash"
    );
}
