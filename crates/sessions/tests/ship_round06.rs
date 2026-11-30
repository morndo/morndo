//! S26, S27 and S28.
//!
//! The not-found error names the folders the lookup searched. A socket named by
//! MORNDO_SESSIOND_SOCKET sits in a folder held to the run folder's rule. A gateway address that is
//! not loopback, and a token file others can read, are setup errors. The socket is offered when the
//! daemon is ready, not after a fixed wait.

use std::fs;
use std::io::{BufRead, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mround6-{}-{name}",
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
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

struct Cleanup(PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn wait_until(limit: Duration, mut ready: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if ready() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    ready()
}

fn exit_code(child: &mut Child) -> Option<i32> {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status.code();
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn the_not_found_error_names_only_the_folders_the_lookup_searched() {
    let root = scratch("looked");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let shell = root.join("shell");
    executable(
        &shell,
        "#!/bin/sh\nprintf '\\n__MORNDO_ENV_BEGIN__\\n'\nenv -0\nprintf '\\n__MORNDO_ENV_END__\\n'\n",
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .current_dir(&root)
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--login-shell")
        .arg(&shell)
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &root)
        .env("USER", "person")
        .env("LOGNAME", "person")
        .env_remove("XDG_RUNTIME_DIR")
        .env_remove("MORNDO_SESSIOND_SOCKET")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let socket = root.join("r/sessiond.sock");
    assert!(
        wait_until(Duration::from_secs(3), || socket.exists()),
        "the daemon did not listen"
    );
    let stream = UnixStream::connect(&socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
    let mut write = |method: &str, id: u64, params: Value| {
        writeln!(
            stream.try_clone().unwrap(),
            "{}",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        )
        .unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        line
    };
    let _ = write(
        "initialize",
        1,
        json!({"protocolVersion": "1.0", "client": {"name": "round", "version": "1"}}),
    );
    let cwd = root.join("work");
    fs::create_dir_all(&cwd).unwrap();
    let _ = write("session.create", 2, json!({"engine": "claude", "cwd": cwd}));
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
        text.contains(".local/bin"),
        "the error names a fallback folder the lookup searched: {text}"
    );
    assert!(
        text.contains("/usr/bin") && text.contains("/bin"),
        "the error names the folders the lookup searched: {text}"
    );
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn a_socket_folder_others_can_enter_exits_78() {
    let root = scratch("sockdir");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let open = root.join("open");
    fs::create_dir_all(&open).unwrap();
    fs::set_permissions(&open, fs::Permissions::from_mode(0o755)).unwrap();
    let shell = root.join("shell");
    executable(&shell, "#!/bin/sh\nexit 0\n");
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--login-shell")
        .arg(&shell)
        .env("HOME", &root)
        .env("PATH", "/usr/bin:/bin")
        .env("MORNDO_SESSIOND_SOCKET", open.join("sessiond.sock"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    assert_eq!(
        exit_code(&mut child),
        Some(78),
        "a socket folder others can enter is a setup error"
    );
}

#[test]
fn a_gateway_that_is_not_loopback_exits_78() {
    let root = scratch("ws");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let token = root.join("token");
    fs::write(&token, "0000000000000000").unwrap();
    fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
    let shell = root.join("shell");
    executable(&shell, "#!/bin/sh\nexit 0\n");
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--login-shell")
        .arg(&shell)
        .arg("--ws")
        .arg("192.0.2.1:7600")
        .arg("--token-file")
        .arg(&token)
        .env("HOME", &root)
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    assert_eq!(
        exit_code(&mut child),
        Some(78),
        "a gateway address that is not loopback is a setup error"
    );
}

#[test]
fn a_token_file_others_can_read_exits_78() {
    let root = scratch("token");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let token = root.join("token");
    fs::write(&token, "0000000000000000").unwrap();
    fs::set_permissions(&token, fs::Permissions::from_mode(0o644)).unwrap();
    let shell = root.join("shell");
    executable(&shell, "#!/bin/sh\nexit 0\n");
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--login-shell")
        .arg(&shell)
        .arg("--ws")
        .arg("127.0.0.1:9")
        .arg("--token-file")
        .arg(&token)
        .env("HOME", &root)
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    assert_eq!(
        exit_code(&mut child),
        Some(78),
        "a token file others can read is a setup error"
    );
}

#[test]
fn the_socket_is_offered_without_waiting_for_the_login_shell() {
    let root = scratch("nowait");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let shell = root.join("shell");
    executable(&shell, "#!/bin/sh\nsleep 60\n");
    let started = Instant::now();
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--login-shell")
        .arg(&shell)
        .env("HOME", &root)
        .env("PATH", "/usr/bin:/bin")
        .env_remove("XDG_RUNTIME_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let socket = root.join("r/sessiond.sock");
    let up = wait_until(Duration::from_secs(2), || socket.exists());
    let elapsed = started.elapsed();
    let _ = child.kill();
    let _ = child.wait();
    assert!(up, "the daemon never offered the socket");
    assert!(
        elapsed < Duration::from_millis(400),
        "the socket waited {elapsed:?} after the process started; it is offered when the daemon is ready"
    );
}
