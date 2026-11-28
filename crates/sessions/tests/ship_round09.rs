//! S29. A `claude` that exists only on a session's own PATH is not the program the daemon runs.
//! The lookup uses the login shell's PATH and then the fallback folders.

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
        "mround9-{}-{name}",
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

struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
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
        std::thread::sleep(Duration::from_millis(20));
    }
    ready()
}

#[test]
fn a_claude_on_the_sessions_path_is_not_run() {
    let root = scratch("choose");
    let _cleanup = Cleanup(root.clone());
    private(&root.join("d"));
    private(&root.join("r"));
    let login_ran = root.join("login-ran");
    let session_ran = root.join("session-ran");
    let login_bin = root.join("login-bin");
    let session_bin = root.join("session-only");
    executable(
        &login_bin.join("claude"),
        &format!(
            "#!/bin/sh\n/usr/bin/touch '{}'\nexit 0\n",
            login_ran.display()
        ),
    );
    executable(
        &session_bin.join("claude"),
        &format!(
            "#!/bin/sh\n/usr/bin/touch '{}'\nexit 0\n",
            session_ran.display()
        ),
    );
    let shell = root.join("shell");
    executable(
        &shell,
        "#!/bin/sh\nprintf '\\n__MORNDO_ENV_BEGIN__\\n'\n/usr/bin/env -0\nprintf '\\n__MORNDO_ENV_END__\\n'\n",
    );
    let child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .current_dir(&root)
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .arg("--login-shell")
        .arg(&shell)
        .env("PATH", &login_bin)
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
    let daemon = Daemon(child);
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
    let _ = write(
        "session.create",
        2,
        json!({"engine": "claude", "cwd": cwd, "env": {"PATH": session_bin}}),
    );
    assert!(
        wait_until(Duration::from_secs(8), || {
            login_ran.exists() || session_ran.exists()
        }),
        "neither CLI ran"
    );
    assert!(
        !session_ran.exists(),
        "the CLI on the session's PATH was run"
    );
    assert!(
        login_ran.exists(),
        "the CLI on the login shell's PATH was not the one run"
    );
    drop(daemon);
}
