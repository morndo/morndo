//! S4.1: a session's environment is the person's interactive login shell, not the daemon's own PATH.
//!
//! `MORNDO_LOGIN_SHELL` names the shell these tests stand in for. The default stays the passwd entry's shell.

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
        "mlogin-{}-{name}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn executable(path: &Path, body: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// A stand-in CLI. It records that it ran and the environment it was given, then exits.
fn claude_stub(path: &Path, ran: &Path, env_out: &Path) {
    // Publish the dump by rename, so a waiter that sees the file sees all of it.
    let partial = env_out.with_extension("part");
    executable(
        path,
        &format!(
            "#!/bin/sh\nenv -0 > {partial}\nmv {partial} {out}\nprintf 'ran\\n' > {ran}\nexit 0\n",
            partial = shell_quote(&partial),
            out = shell_quote(env_out),
            ran = shell_quote(ran),
        ),
    );
}

fn shell_quote(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "'\\''"))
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

fn spawn_daemon(root: &Path, shell: &Path, home: &Path) -> Daemon {
    let stderr_log = root.join("daemon.err");
    let log_for_thread = stderr_log.clone();
    let mut child = Command::new(env!("CARGO_BIN_EXE_morndo-sessiond"))
        .arg("--data-dir")
        .arg(root.join("d"))
        .arg("--run-dir")
        .arg(root.join("r"))
        .arg("--keeper-bin")
        .arg(env!("CARGO_BIN_EXE_morndo-keeper"))
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", home)
        .env("USER", "person")
        .env("LOGNAME", "person")
        .env("MORNDO_LOGIN_SHELL", shell)
        .env("MORNDO_SERVICE_MARK", "from-the-daemon")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("XDG_DATA_HOME")
        .env_remove("MORNDO_SESSIOND_SOCKET")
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
                    let _ = file.flush();
                }
            }
        }
    });
    Daemon { child, stderr_log }
}

fn wait_until(limit: Duration, mut ready: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if ready() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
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
            .set_read_timeout(Some(Duration::from_secs(20)))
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
                json!({"protocolVersion": "1.0", "client": {"name": "login-env", "version": "1"}}),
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
                panic!("no answer to {method} ({error}): the daemon is stuck")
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
}

fn create_session(client: &mut Client, cwd: &Path, env: Value) -> String {
    client
        .call(
            "session.create",
            json!({"engine": "claude", "cwd": cwd, "env": env}),
        )
        .unwrap()["session"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn events_text(root: &Path) -> String {
    let sessions = root.join("d/sessions");
    let mut text = String::new();
    let Ok(entries) = fs::read_dir(sessions) else {
        return text;
    };
    for entry in entries.flatten() {
        let path = entry.path().join("events.jsonl");
        if let Ok(body) = fs::read_to_string(path) {
            text.push_str(&body);
        }
    }
    text
}

fn contains_name(dump: &str, name: &str) -> bool {
    dump.split('\0')
        .any(|entry| entry.split_once('=').is_some_and(|(key, _)| key == name))
}

fn value_of<'a>(dump: &'a str, name: &str) -> Option<&'a str> {
    dump.split('\0').find_map(|entry| {
        let (key, value) = entry.split_once('=')?;
        (key == name).then_some(value)
    })
}

/// A shell that behaves as an rc file: it adds one folder to PATH, then runs the `-c` script.
fn rc_shell(path: &Path, tools: &Path, args_out: &Path, tty_out: &Path) {
    executable(
        path,
        &format!(
            r#"#!/bin/sh
printf '%s\n' "$*" > {args}
if [ -t 0 ]; then printf 'tty\n' > {tty}; else printf 'notty\n' > {tty}; fi
script=
prev=
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then script=$arg; fi
  prev=$arg
done
export PATH="{tools}:$PATH"
export FROM_LOGIN_RC=from-login-canary
export HOME=/shell-home-should-lose
export TERM=term-should-be-stripped
export TERM_PROGRAM_VERSION=program-should-be-stripped
export MORNDO_SERVICE_MARK=from-the-shell
if [ -z "$script" ]; then exit 1; fi
eval "$script"
"#,
            args = shell_quote(args_out),
            tty = shell_quote(tty_out),
            tools = tools.display(),
        ),
    );
}

fn signed_out_claude(path: &Path) {
    executable(
        path,
        "#!/bin/sh\n[ \"$*\" = 'auth status --json' ] || exit 2\nprintf '%s\\n' '{\"loggedIn\":false}'\nexit 1\n",
    );
}

#[test]
fn first_engine_status_waits_for_the_startup_login_read() {
    let root = scratch("warm");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let tools = root.join("tools");
    signed_out_claude(&tools.join("claude"));
    let started = root.join("shell-started");
    let release = root.join("release-shell");
    let shell = root.join("login-shell");
    executable(
        &shell,
        &format!(
            "#!/bin/sh\n: > {started}\nwhile [ ! -f {release} ]; do sleep 0.05; done\nexport PATH={tools}:$PATH\neval \"$4\"\n",
            started = shell_quote(&started),
            release = shell_quote(&release),
            tools = shell_quote(&tools),
        ),
    );
    let _daemon = spawn_daemon(&root, &shell, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(wait_until(Duration::from_secs(15), || {
        socket.exists() && started.is_file()
    }));
    let mut client = Client::connect(&socket);
    let (send, receive) = std::sync::mpsc::channel();
    let ask = std::thread::spawn(move || {
        send.send(client.call("engine.status", json!({"engine":"claude"})))
            .unwrap();
    });
    let early = receive.recv_timeout(Duration::from_secs(1));
    fs::write(&release, "").unwrap();
    ask.join().unwrap();
    let first = early.unwrap_or_else(|_| receive.recv().unwrap());
    assert_eq!(first, Ok(json!({"readiness":"missing"})));
}

#[test]
fn engine_status_uses_fallback_when_the_login_shell_cannot_be_read() {
    let root = scratch("broken");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    signed_out_claude(&home.join(".local/bin/claude"));
    let shell = root.join("broken-shell");
    executable(&shell, "#!/bin/sh\nexit 1\n");
    let daemon = spawn_daemon(&root, &shell, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(wait_until(Duration::from_secs(15), || {
        socket.exists()
            && fs::read_to_string(&daemon.stderr_log)
                .is_ok_and(|log| log.contains("the login shell's environment could not be read"))
    }));
    let mut client = Client::connect(&socket);
    assert_eq!(
        client.call("engine.status", json!({"engine":"claude"})),
        Ok(json!({"readiness":"missing"}))
    );
}

#[test]
fn engine_status_uses_login_auth_and_bounds_the_cli() {
    let root = scratch("status");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let tools = root.join("tools");
    let shell = root.join("login-shell");
    rc_shell(
        &shell,
        &tools,
        &root.join("shell-args"),
        &root.join("shell-tty"),
    );
    let profile = root.join("login-profile");
    executable(
        &profile,
        &format!(
            "#!/bin/sh\nexport ANTHROPIC_API_KEY=fixture-value\nexec {} \"$@\"\n",
            shell_quote(&shell)
        ),
    );
    let cli = tools.join("claude");
    executable(
        &cli,
        r#"#!/bin/sh
[ "$#" -eq 3 ] && [ "$1" = auth ] && [ "$2" = status ] && [ "$3" = --json ] || exit 2
if [ "$ANTHROPIC_API_KEY" = fixture-value ]; then
  printf '%s\n' '{"loggedIn":true,"email":"ada@example.test"}'
else
  printf '%s\n' '{"loggedIn":false}'
  exit 1
fi
"#,
    );
    let daemon = spawn_daemon(&root, &profile, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(wait_until(Duration::from_secs(5), || socket.exists()));
    let mut client = Client::connect(&socket);
    let mut status = |engine| client.call("engine.status", json!({"engine": engine}));

    let mut result = status("claude");
    // A slow start-up read is waited for by the request itself; the limit only covers a loaded machine.
    assert!(
        wait_until(Duration::from_secs(30), || {
            if result == Ok(json!({"readiness":"unknown"})) {
                result = status("claude");
            }
            result == Ok(json!({"readiness":"ok"}))
        }),
        "unexpected Claude readiness: {result:?}"
    );
    assert_eq!(status("pty"), Ok(json!({"readiness":"unknown"})));

    executable(
        &cli,
        "#!/bin/sh\nprintf '%s\\n' '{\"loggedIn\":false}'\nexit 1\n",
    );
    assert_eq!(status("claude"), Ok(json!({"readiness":"missing"})));

    let pid_path = root.join("cli-pid");
    executable(
        &cli,
        &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$$\" > {}\nprintf '%s\\n' '{{\"loggedIn\":true}}'\nexec sleep 15\n",
            shell_quote(&pid_path)
        ),
    );
    let started = Instant::now();
    assert_eq!(status("claude"), Ok(json!({"readiness":"unknown"})));
    assert!(started.elapsed() < Duration::from_secs(13));
    let pid: i32 = fs::read_to_string(pid_path)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    // SAFETY: Signal 0 only queries the process the fixture started.
    assert_eq!(
        unsafe { libc::kill(pid, 0) },
        -1,
        "the timed-out CLI is alive"
    );
    let logged = fs::read_to_string(&daemon.stderr_log).unwrap_or_default();
    assert!(!logged.contains("fixture-value") && !logged.contains("ada@example.test"));
}

#[test]
fn a_daemon_whose_path_lacks_the_login_shell_folder_finds_the_cli_there() {
    let root = scratch("found");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    let tools = root.join("tools");
    let cwd = root.join("work");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    let ran = root.join("ran");
    let env_out = root.join("child-env");
    claude_stub(&tools.join("claude"), &ran, &env_out);
    let shell = root.join("login-shell");
    let args_out = root.join("shell-args");
    let tty_out = root.join("shell-tty");
    rc_shell(&shell, &tools, &args_out, &tty_out);
    let daemon = spawn_daemon(&root, &shell, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(
        wait_until(Duration::from_secs(5), || socket.exists()),
        "the daemon never listened"
    );
    let opened = Instant::now();
    let mut client = Client::connect(&socket);
    assert!(
        opened.elapsed() < Duration::from_secs(3),
        "the daemon did not answer"
    );
    let _sid = create_session(
        &mut client,
        &cwd,
        json!({"FROM_THE_SESSION": "session-canary"}),
    );
    assert!(
        wait_until(Duration::from_secs(8), || ran.is_file()),
        "the daemon's own PATH lacks the folder the login shell adds, and the CLI there was not started"
    );
    let dump = fs::read_to_string(&env_out).unwrap();
    assert!(
        contains_name(&dump, "FROM_LOGIN_RC"),
        "the session did not receive the login shell's environment"
    );
    assert_eq!(
        value_of(&dump, "FROM_THE_SESSION"),
        Some("session-canary"),
        "the session's own variable did not win"
    );
    assert_eq!(
        value_of(&dump, "HOME"),
        Some(home.to_str().unwrap()),
        "the service's HOME did not win over the shell"
    );
    assert_eq!(
        value_of(&dump, "MORNDO_SERVICE_MARK"),
        Some("from-the-daemon"),
        "the daemon's MORNDO_ name did not win over the shell"
    );
    let path = value_of(&dump, "PATH").unwrap_or("");
    assert!(
        path.split(':').any(|dir| dir == tools.to_str().unwrap()),
        "the login shell's PATH was not the session's PATH"
    );
    assert!(
        !dump.contains("term-should-be-stripped"),
        "a terminal name leaked into the session environment"
    );
    assert!(
        !dump.contains("program-should-be-stripped"),
        "a TERM_PROGRAM name leaked into the session environment"
    );
    let args = fs::read_to_string(&args_out).unwrap_or_default();
    assert!(
        args.split_whitespace().any(|arg| arg == "-l")
            && args.split_whitespace().any(|arg| arg == "-i")
            && args.split_whitespace().any(|arg| arg == "-c"),
        "the login shell was not run as an interactive login shell"
    );
    assert_eq!(
        fs::read_to_string(&tty_out).unwrap_or_default().trim(),
        "notty",
        "the login shell was given a controlling terminal"
    );
    let logged = fs::read_to_string(&daemon.stderr_log).unwrap_or_default();
    assert!(
        !logged.contains("from-login-canary") && !logged.contains("session-canary"),
        "a log line contains an environment value"
    );
    assert!(client.call("session.list", json!({})).is_ok());
}

#[test]
fn a_hanging_login_shell_does_not_stop_the_daemon_or_leak() {
    let root = scratch("hang");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    let cwd = root.join("work");
    fs::create_dir_all(home.join(".local/bin")).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    let ran = root.join("ran");
    let env_out = root.join("child-env");
    claude_stub(&home.join(".local/bin/claude"), &ran, &env_out);
    let started = root.join("shell-started");
    let shell = root.join("hang-shell");
    executable(
        &shell,
        &format!(
            "#!/bin/sh\nprintf 'started\\n' > {}\nsleep 30\nexport LEAKED_AFTER_HANG=after-the-bound\nexit 0\n",
            shell_quote(&started)
        ),
    );
    let daemon = spawn_daemon(&root, &shell, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(wait_until(Duration::from_secs(5), || socket.exists()));
    let mut client = Client::connect(&socket);
    let _sid = create_session(&mut client, &cwd, json!({}));
    assert!(
        wait_until(Duration::from_secs(3), || started.is_file()),
        "the daemon did not run the login shell, so a hang past the bound is not bounded"
    );
    assert!(
        client.call("session.list", json!({})).is_ok(),
        "the daemon stopped answering while the login shell hung"
    );
    assert!(
        wait_until(Duration::from_secs(15), || env_out.is_file()),
        "after the bound the daemon did not fall back and start the session"
    );
    let dump = fs::read_to_string(&env_out).unwrap();
    assert!(
        !contains_name(&dump, "LEAKED_AFTER_HANG"),
        "a variable set after the bound leaked into the session environment"
    );
    assert!(client.call("session.list", json!({})).is_ok());
    let logged = fs::read_to_string(&daemon.stderr_log).unwrap_or_default();
    assert!(
        !logged.contains("after-the-bound"),
        "a log line contains an environment value"
    );
}

#[test]
fn noise_around_the_markers_does_not_enter_the_environment() {
    let root = scratch("noise");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    let tools = root.join("tools");
    let cwd = root.join("work");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    let ran = root.join("ran");
    let env_out = root.join("child-env");
    claude_stub(&tools.join("claude"), &ran, &env_out);
    let shell = root.join("noisy-shell");
    executable(
        &shell,
        &format!(
            r#"#!/bin/sh
printf 'NOISE_BEFORE\n'
printf 'NOISE_VAR_BEFORE=leak-before\n'
script=
prev=
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then script=$arg; fi
  prev=$arg
done
export PATH="{tools}:$PATH"
export FROM_LOGIN_RC=from-login-canary
if [ -n "$script" ]; then eval "$script"; fi
printf 'NOISE_AFTER\n'
printf 'NOISE_VAR_AFTER=leak-after\n'
"#,
            tools = tools.display(),
        ),
    );
    let daemon = spawn_daemon(&root, &shell, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(wait_until(Duration::from_secs(5), || socket.exists()));
    let mut client = Client::connect(&socket);
    let _sid = create_session(&mut client, &cwd, json!({}));
    assert!(
        wait_until(Duration::from_secs(8), || env_out.is_file()),
        "noise on the login shell's stdout stopped the session from receiving its environment"
    );
    let dump = fs::read_to_string(&env_out).unwrap();
    assert!(
        contains_name(&dump, "FROM_LOGIN_RC"),
        "the session did not receive the environment between the markers"
    );
    for noise in ["NOISE_BEFORE", "NOISE_AFTER", "leak-before", "leak-after"] {
        assert!(
            !dump.contains(noise),
            "stdout noise leaked into the session environment ({noise})"
        );
    }
    let logged = fs::read_to_string(&daemon.stderr_log).unwrap_or_default();
    assert!(
        !logged.contains("from-login-canary") && !logged.contains("leak-before"),
        "a log line contains an environment value"
    );
    assert!(client.call("session.list", json!({})).is_ok());
}

#[test]
fn the_usual_install_folders_stand_in_when_the_shell_cannot_be_read() {
    let root = scratch("fallback");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    let cwd = root.join("work");
    fs::create_dir_all(home.join(".local/bin")).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    let ran = root.join("ran");
    let env_out = root.join("child-env");
    claude_stub(&home.join(".local/bin/claude"), &ran, &env_out);
    let shell = root.join("broken-shell");
    executable(&shell, "#!/bin/sh\nexit 1\n");
    let daemon = spawn_daemon(&root, &shell, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(wait_until(Duration::from_secs(5), || socket.exists()));
    let mut client = Client::connect(&socket);
    let _sid = create_session(&mut client, &cwd, json!({}));
    assert!(
        wait_until(Duration::from_secs(8), || ran.is_file()),
        "when the login shell cannot be read, claude in the usual install folders was not started"
    );
    let dump = fs::read_to_string(&env_out).unwrap();
    let path = value_of(&dump, "PATH").unwrap_or("");
    let dirs: Vec<&str> = path.split(':').collect();
    for folder in [
        "/usr/bin",
        "/bin",
        home.join(".local/bin").to_str().unwrap(),
        home.join(".claude/local").to_str().unwrap(),
        "/usr/local/bin",
        "/opt/homebrew/bin",
    ] {
        assert!(
            dirs.contains(&folder),
            "the fallback PATH is missing a folder that should stand in ({folder})"
        );
    }
    let _second = create_session(&mut client, &cwd, json!({}));
    std::thread::sleep(Duration::from_millis(500));
    let logged = fs::read_to_string(&daemon.stderr_log).unwrap_or_default();
    let mentions = logged.matches("login shell").count();
    assert_eq!(
        mentions, 1,
        "the daemon should log the fallback once, not on every session"
    );
    assert!(
        !logged.contains("from-the-daemon"),
        "a log line contains an environment value"
    );
}

#[test]
fn a_missing_agent_cli_fails_naming_the_folders_it_looked_in() {
    let root = scratch("missing");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    let cwd = root.join("work");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    let shell = root.join("broken-shell");
    executable(&shell, "#!/bin/sh\nexit 1\n");
    let daemon = spawn_daemon(&root, &shell, &home);
    let socket = root.join("r/sessiond.sock");
    assert!(wait_until(Duration::from_secs(5), || socket.exists()));
    let mut client = Client::connect(&socket);
    let sid = create_session(
        &mut client,
        &cwd,
        json!({"SECRET_CANARY": "value-that-must-not-be-shown"}),
    );
    let mut state = String::new();
    assert!(
        wait_until(Duration::from_secs(8), || {
            state = client
                .call("session.get", json!({"sessionId": sid}))
                .unwrap()["session"]["state"]
                .as_str()
                .unwrap_or("")
                .to_owned();
            state == "failed"
        }),
        "the session did not fail at once when claude was nowhere; it is {state}"
    );
    let text = events_text(&root);
    for folder in [
        "/usr/bin",
        "/bin",
        home.join(".local/bin").to_str().unwrap(),
        home.join(".claude/local").to_str().unwrap(),
        "/usr/local/bin",
        "/opt/homebrew/bin",
    ] {
        assert!(
            text.contains(folder),
            "the error does not name a folder that was searched ({folder})"
        );
    }
    assert!(
        !text.contains("value-that-must-not-be-shown"),
        "the error contains an environment value"
    );
    let logged = fs::read_to_string(&daemon.stderr_log).unwrap_or_default();
    assert!(
        !logged.contains("value-that-must-not-be-shown"),
        "a log line contains an environment value"
    );
}

/// The account's config folder is part of the session's record. A daemon restart, then session.restart,
/// launches the CLI with the same CLAUDE_CONFIG_DIR. A secret in the original environment is not kept.
#[test]
fn a_restart_after_the_daemon_restarts_uses_the_stored_config_folder() {
    let root = scratch("relaunch");
    let _cleanup = Cleanup(root.clone());
    let home = root.join("home");
    let tools = root.join("tools");
    let cwd = root.join("work");
    let config = root.join("accounts").join("work");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    fs::create_dir_all(&config).unwrap();
    let runs = root.join("runs");
    executable(
        &tools.join("claude"),
        &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$CLAUDE_CONFIG_DIR\" >> {}\nexit 0\n",
            shell_quote(&runs)
        ),
    );
    let shell = root.join("login-shell");
    let args_out = root.join("shell-args");
    let tty_out = root.join("shell-tty");
    rc_shell(&shell, &tools, &args_out, &tty_out);
    let socket = root.join("r/sessiond.sock");
    let start = || spawn_daemon(&root, &shell, &home);
    let mut daemon = start();
    assert!(wait_until(Duration::from_secs(5), || socket.exists()));
    let mut client = Client::connect(&socket);
    let sid = client
        .call(
            "session.create",
            json!({
                "engine": "claude",
                "cwd": cwd,
                "account": "work",
                "env": {"CLAUDE_CONFIG_DIR": config, "SECRET_CANARY": "do-not-keep"},
                "claude": {"model": "sonnet-test", "permissionMode": "default"}
            }),
        )
        .unwrap()["session"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        wait_until(Duration::from_secs(8), || {
            fs::read_to_string(&runs)
                .map(|t| t.lines().count() >= 1)
                .unwrap_or(false)
        }),
        "the first launch did not record its config folder"
    );
    assert!(
        wait_until(Duration::from_secs(8), || {
            matches!(
                client
                    .call("session.get", json!({"sessionId": sid}))
                    .unwrap()["session"]["state"]
                    .as_str(),
                Some("exited" | "failed")
            )
        }),
        "the scripted CLI did not finish"
    );
    let _ = daemon.child.kill();
    let _ = daemon.child.wait();
    drop(daemon);
    let _ = fs::remove_file(&socket);
    let daemon = start();
    assert!(wait_until(Duration::from_secs(5), || socket.exists()));
    let mut client = Client::connect(&socket);
    let session = client
        .call("session.get", json!({"sessionId": sid}))
        .unwrap();
    assert_eq!(session["session"]["account"], "work");
    assert_eq!(session["session"]["claude"]["model"], "sonnet-test");
    assert_eq!(session["session"]["claude"]["permissionMode"], "default");
    client
        .call("session.restart", json!({"sessionId": sid}))
        .expect("session.restart");
    assert!(
        wait_until(Duration::from_secs(8), || {
            fs::read_to_string(&runs)
                .map(|t| t.lines().count() >= 2)
                .unwrap_or(false)
        }),
        "the restart after the daemon came back did not launch the CLI"
    );
    let lines: Vec<String> = fs::read_to_string(&runs)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(lines[0], config.to_str().unwrap());
    assert_eq!(lines[1], config.to_str().unwrap());
    let text = events_text(&root);
    assert!(
        !text.contains("do-not-keep"),
        "a secret from the create environment was stored"
    );
    drop(daemon);
}
