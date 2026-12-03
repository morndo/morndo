//! The environment a session starts with: the person's interactive login shell, not the daemon's.
//!
//! Values stay in memory. Nothing here writes one to a log, an error or a notice; a failure names
//! what happened, and a missing CLI names the directories that were searched.

use std::collections::BTreeMap;
use std::ffi::CStr;
use std::io::{self, ErrorKind};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;

/// How long a resolved shell environment may be reused. The next session start after this reads it again.
const FRESH_FOR: Duration = Duration::from_secs(10 * 60);
/// The shell is killed if it has not finished by then. A hang must not stop the daemon.
const BOUND: Duration = Duration::from_secs(10);
/// More than this on stdout is not an environment. It is discarded and the fallback is used.
const MAX_OUTPUT: usize = 1024 * 1024;

const BEGIN: &[u8] = b"\n__MORNDO_ENV_BEGIN__\n";
const END: &[u8] = b"\n__MORNDO_ENV_END__\n";

/// Printed by the shell between the markers. `printf` turns `\n` into newlines; `env -0` is null-separated,
/// so noise on either side of the markers cannot become a variable.
const CAPTURE: &str =
    "printf '\\n__MORNDO_ENV_BEGIN__\\n'\nenv -0\nprintf '\\n__MORNDO_ENV_END__\\n'\n";

/// A cached reading of the login shell. `shell` is `None` when the last read failed and the fallback is in use.
struct Cache {
    at: Instant,
    shell: Option<Arc<BTreeMap<String, String>>>,
    last_read: Option<Arc<BTreeMap<String, String>>>,
}

/// Resolves and remembers the login environment.
pub(super) struct LoginEnv {
    /// Set for tests. Empty means the passwd entry's shell, then `SHELL`, then `/bin/sh`.
    shell: Option<PathBuf>,
    cache: Mutex<Option<Cache>>,
    logged_fallback: AtomicBool,
    /// One shell read at a time, shared by the start-up read and the first session.
    flight: tokio::sync::Mutex<()>,
}

impl std::fmt::Debug for LoginEnv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoginEnv")
            .field("shell", &self.shell)
            .finish()
    }
}

impl LoginEnv {
    pub(super) fn new(shell: Option<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            shell,
            cache: Mutex::new(None),
            logged_fallback: AtomicBool::new(false),
            flight: tokio::sync::Mutex::new(()),
        })
    }

    /// Starts the login-shell read when the daemon starts, on its own thread so the process is
    /// created even while this runtime is still binding its socket. The daemon answers while it runs.
    pub(super) fn warm(self: &Arc<Self>) {
        let login = Arc::clone(self);
        let handle = tokio::runtime::Handle::current();
        std::thread::spawn(move || {
            handle.block_on(async move {
                let _ = login.base().await;
            });
        });
    }

    /// The base environment for a session, before the session's own variables. Reused for ten minutes.
    pub(super) async fn base(&self) -> BTreeMap<String, String> {
        let _flight = self.flight.lock().await;
        let daemon = daemon_env();
        if let Some(ready) = self.cached(&daemon) {
            return ready;
        }
        let shell = match read_shell(self.shell.as_deref()).await {
            Ok(env) => Some(env),
            Err(why) => {
                self.note_fallback(&why);
                None
            }
        };
        let env = apply(shell.as_ref(), &daemon);
        self.store(shell);
        env
    }

    /// The last successful shell read, even while a session is refreshing the cache.
    pub(super) fn last_base(&self) -> Option<BTreeMap<String, String>> {
        let shell = self
            .cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()?
            .last_read
            .clone()?;
        Some(apply(Some(&shell), &daemon_env()))
    }

    fn cached(&self, daemon: &BTreeMap<String, String>) -> Option<BTreeMap<String, String>> {
        let guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let cache = guard.as_ref()?;
        if !still_fresh(cache.at, Instant::now()) {
            return None;
        }
        Some(apply(cache.shell.as_deref(), daemon))
    }

    fn store(&self, shell: Option<BTreeMap<String, String>>) {
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let shell = shell.map(Arc::new);
        let last_read = shell
            .clone()
            .or_else(|| guard.as_ref().and_then(|cache| cache.last_read.clone()));
        *guard = Some(Cache {
            at: Instant::now(),
            shell,
            last_read,
        });
    }

    fn note_fallback(&self, why: &str) {
        if self.logged_fallback.swap(true, Ordering::SeqCst) {
            return;
        }
        crate::log!(
            "sessiond: the login shell's environment could not be read ({why}); sessions use the service PATH and the usual install folders"
        );
    }
}

/// Adds the session's own variables. They win over the shell and over the service.
pub(super) fn with_session(
    mut base: BTreeMap<String, String>,
    session: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    for (name, value) in session {
        base.insert(name.clone(), value.clone());
    }
    base
}

/// `claude` on the login environment's PATH and then the fallback folders, or `explicit` when
/// `--claude-bin` named one. `env` is that base environment: a session's own variables are not
/// on it, so they choose nothing this runs and never reach the error. The error names the
/// directories that were searched, and no directory that was not.
pub(super) fn find_agent(
    explicit: Option<&Path>,
    env: &BTreeMap<String, String>,
) -> Result<PathBuf, String> {
    if let Some(path) = explicit {
        return Ok(path.to_path_buf());
    }
    let mut looked = Vec::new();
    let path = env.get("PATH").map(String::as_str).unwrap_or("");
    for dir in path.split(':').filter(|dir| !dir.is_empty()) {
        if !looked.iter().any(|have: &String| have == dir) {
            looked.push(dir.to_owned());
        }
    }
    for dir in usual_dirs(env.get("HOME").map(String::as_str)) {
        if !looked.iter().any(|have| have == &dir) {
            looked.push(dir);
        }
    }
    for dir in &looked {
        let candidate = Path::new(dir).join("claude");
        if executable_file(&candidate) {
            return Ok(candidate);
        }
    }
    let where_ = if looked.is_empty() {
        "(no PATH)".to_owned()
    } else {
        looked.join(", ")
    };
    Err(format!(
        "the agent CLI claude was not found; looked in {where_}"
    ))
}

fn apply(
    shell: Option<&BTreeMap<String, String>>,
    daemon: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    match shell {
        Some(shell) => {
            let mut env: BTreeMap<String, String> = shell
                .iter()
                .filter(|(name, _)| !terminal_only(name))
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect();
            for (name, value) in daemon {
                if service_name(name) {
                    env.insert(name.clone(), value.clone());
                }
            }
            env
        }
        None => fallback(daemon),
    }
}

fn fallback(daemon: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = daemon
        .iter()
        .filter(|(name, _)| !terminal_only(name))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    env.insert(
        "PATH".to_owned(),
        extend_path(
            daemon.get("PATH").map(String::as_str),
            daemon.get("HOME").map(String::as_str),
        ),
    );
    env
}

fn extend_path(service: Option<&str>, home: Option<&str>) -> String {
    let mut dirs = Vec::new();
    if let Some(path) = service {
        for dir in path.split(':').filter(|dir| !dir.is_empty()) {
            if !dirs.iter().any(|have: &String| have == dir) {
                dirs.push(dir.to_owned());
            }
        }
    }
    for dir in usual_dirs(home) {
        if !dirs.iter().any(|have| have == &dir) {
            dirs.push(dir);
        }
    }
    dirs.join(":")
}

fn usual_dirs(home: Option<&str>) -> Vec<String> {
    let mut dirs = Vec::new();
    if let Some(home) = home {
        dirs.push(format!("{home}/.local/bin"));
        dirs.push(format!("{home}/.claude/local"));
    }
    dirs.push("/usr/local/bin".to_owned());
    dirs.push("/opt/homebrew/bin".to_owned());
    dirs
}

fn terminal_only(name: &str) -> bool {
    name.starts_with("TERM_PROGRAM")
        || matches!(
            name,
            "TERM"
                | "COLORTERM"
                | "PS1"
                | "PS2"
                | "PS3"
                | "PS4"
                | "PROMPT_COMMAND"
                | "SHLVL"
                | "PWD"
                | "OLDPWD"
                | "_"
                | "TMUX"
                | "TMUX_PANE"
                | "STY"
                | "WINDOW"
                | "SSH_TTY"
                | "SSH_CONNECTION"
                | "SSH_CLIENT"
        )
}

fn service_name(name: &str) -> bool {
    matches!(name, "HOME" | "USER" | "LOGNAME" | "XDG_RUNTIME_DIR") || name.starts_with("MORNDO_")
}

fn daemon_env() -> BTreeMap<String, String> {
    std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect()
}

fn executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    meta.is_file() && meta.permissions().mode() & 0o111 != 0
}

fn chosen_shell(override_shell: Option<&Path>) -> PathBuf {
    if let Some(shell) = override_shell {
        return shell.to_path_buf();
    }
    if let Some(shell) = passwd_shell()
        && shell.exists()
    {
        return shell;
    }
    if let Some(shell) = std::env::var_os("SHELL") {
        let shell = PathBuf::from(shell);
        if shell.exists() {
            return shell;
        }
    }
    PathBuf::from("/bin/sh")
}

fn passwd_shell() -> Option<PathBuf> {
    let uid = rustix::process::getuid().as_raw();
    let mut buf = vec![0u8; 16 * 1024];
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut result = std::ptr::null_mut();
    // SAFETY: getpwuid_r writes the password entry into `pwd` and `buf`, which this function owns,
    // and sets `result` to that entry or null. The shell path is copied before either is dropped.
    let rc = unsafe {
        libc::getpwuid_r(
            uid,
            pwd.as_mut_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
            &mut result,
        )
    };
    if rc != 0 || result.is_null() {
        return None;
    }
    // SAFETY: a null result was rejected. `result` points at `pwd`, which getpwuid_r initialised,
    // and `pw_shell` is a C string in `buf`. The path is copied before either is dropped.
    let text = unsafe {
        let shell = (*result).pw_shell;
        if shell.is_null() {
            return None;
        }
        CStr::from_ptr(shell).to_string_lossy().into_owned()
    };
    if text.is_empty() {
        return None;
    }
    Some(PathBuf::from(text))
}

async fn read_shell(override_shell: Option<&Path>) -> Result<BTreeMap<String, String>, String> {
    let shell = chosen_shell(override_shell);
    let null = match std::fs::File::open("/dev/null") {
        Ok(file) => file,
        Err(_) => return Err("it could not be started".to_owned()),
    };
    let mut command = tokio::process::Command::new(&shell);
    command
        .args(["-l", "-i", "-c", CAPTURE])
        .stdin(Stdio::from(null))
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // SAFETY: runs in the forked child before exec. setsid gives that child its own session, so it has
    // no controlling terminal and a prompt cannot attach to the daemon's.
    unsafe {
        command.pre_exec(|| {
            let _ = libc::setsid();
            Ok(())
        });
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(_) => return Err("it could not be started".to_owned()),
    };
    let pid = child.id();
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "it could not be started".to_owned())?;
    let read = async move {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            if buf.len() > MAX_OUTPUT {
                return Err(io::Error::new(ErrorKind::InvalidData, "too large"));
            }
            let n = stdout.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok(buf)
    };
    let read = tokio::time::timeout(BOUND, read).await;
    let buf = match read {
        Ok(Ok(buf)) => buf,
        _ => {
            end_shell(pid);
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
            return Err(match read {
                Err(_) => "it did not finish within 10 seconds".to_owned(),
                _ => "it failed".to_owned(),
            });
        }
    };
    let status = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
    match status {
        Ok(Ok(status)) if status.success() => parse_marked(&buf)
            .ok_or_else(|| "its output had no environment between the markers".to_owned()),
        // The process has been reaped. Its pid may be reused, so it must not be signalled.
        Ok(Ok(_)) => Err("it failed".to_owned()),
        _ => {
            end_shell(pid);
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
            Err("it failed".to_owned())
        }
    }
}

fn end_shell(pid: Option<u32>) {
    let Some(pid) = pid.and_then(|pid| i32::try_from(pid).ok()) else {
        return;
    };
    if pid <= 0 {
        return;
    }
    // SAFETY: `pid` is the login shell this daemon spawned. pre_exec called setsid, so the negative
    // pid is that shell's process group and not any other session.
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
}

fn parse_marked(buf: &[u8]) -> Option<BTreeMap<String, String>> {
    let start = find(buf, BEGIN)? + BEGIN.len();
    let rest = buf.get(start..)?;
    let end = find(rest, END)?;
    let body = rest.get(..end)?;
    let mut env = BTreeMap::new();
    for entry in body.split(|byte| *byte == 0) {
        let Some(eq) = entry.iter().position(|byte| *byte == b'=') else {
            continue;
        };
        let Ok(name) = std::str::from_utf8(&entry[..eq]) else {
            continue;
        };
        let Ok(value) = std::str::from_utf8(&entry[eq + 1..]) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        env.insert(name.to_owned(), value.to_owned());
    }
    (!env.is_empty()).then_some(env)
}

fn still_fresh(at: Instant, now: Instant) -> bool {
    now.saturating_duration_since(at) < FRESH_FOR
}

fn find(buf: &[u8], needle: &[u8]) -> Option<usize> {
    buf.windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::launch::{Context, KeeperLaunch, claude_readiness};
    use session_api::EngineReadiness;

    #[tokio::test]
    async fn readiness_reuses_an_expired_login_environment_without_running_the_shell() {
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = Scratch(std::env::temp_dir().join(format!("mread-{}", uuid::Uuid::new_v4())));
        std::fs::create_dir(&root.0).unwrap();
        let runs = root.0.join("shell-runs");
        let shell = root.0.join("login-shell");
        let quoted_runs = runs.display().to_string().replace('\'', "'\\''");
        std::fs::write(
            &shell,
            format!("#!/bin/sh\nprintf 'read\\n' >> '{quoted_runs}'\nexport SAMPLE_LOGIN=ready\neval \"$4\"\n"),
        )
        .unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cli = root.0.join("claude");
        std::fs::write(
            &cli,
            r#"#!/bin/sh
if [ "$SAMPLE_LOGIN" = ready ]; then
  printf '%s\n' '{"loggedIn":true}'
else
  printf '%s\n' '{"loggedIn":false}'
fi
"#,
        )
        .unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let login = LoginEnv::new(Some(shell));
        let ctx = Context {
            data_dir: root.0.clone(),
            run_dir: root.0.clone(),
            claude_bin: Some(cli),
            keeper_bin: root.0.join("keeper"),
            launch: KeeperLaunch::Setsid,
            login: login.clone(),
        };
        assert_eq!(
            login.base().await.get("SAMPLE_LOGIN").map(String::as_str),
            Some("ready")
        );
        login.cache.lock().unwrap().as_mut().unwrap().at = Instant::now() - FRESH_FOR;

        assert_eq!(claude_readiness(&ctx).await, EngineReadiness::Ok);
        assert_eq!(claude_readiness(&ctx).await, EngineReadiness::Ok);
        assert_eq!(
            std::fs::read_to_string(&runs).unwrap(),
            "read\n",
            "readiness ran the shell"
        );

        let _read_in_progress = login.flight.lock().await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), claude_readiness(&ctx))
                .await
                .unwrap(),
            EngineReadiness::Ok
        );
        login.cache.lock().unwrap().take();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), claude_readiness(&ctx))
                .await
                .unwrap(),
            EngineReadiness::Unknown
        );
        assert_eq!(std::fs::read_to_string(runs).unwrap(), "read\n");
    }

    #[test]
    fn markers_keep_noise_out_and_a_missing_pair_is_not_an_environment() {
        let mut buf = b"\nNOISE_BEFORE\nbefore=leak\n".to_vec();
        buf.extend_from_slice(BEGIN);
        buf.extend_from_slice(b"KEEP=yes\0not-a-pair\0TERM=drop-me\0\n");
        buf.extend_from_slice(END);
        buf.extend_from_slice(b"\nNOISE_AFTER\nafter=leak\n");
        let env = parse_marked(&buf).unwrap();
        assert_eq!(env.get("KEEP").map(String::as_str), Some("yes"));
        assert!(!env.keys().any(|name| name.contains("NOISE")));
        assert!(parse_marked(b"no markers here").is_none());
    }

    #[test]
    fn service_names_win_terminal_names_go_and_the_session_wins_last() {
        let mut shell = BTreeMap::new();
        shell.insert("PATH".into(), "/from-shell".into());
        shell.insert("HOME".into(), "/from-shell".into());
        shell.insert("TERM".into(), "drop-me".into());
        shell.insert("TERM_PROGRAM_VERSION".into(), "drop-me".into());
        shell.insert("PS1".into(), "drop-me".into());
        shell.insert("SSH_CONNECTION".into(), "drop-me".into());
        shell.insert("MORNDO_SERVICE_MARK".into(), "from-shell".into());
        shell.insert("FROM_LOGIN_RC".into(), "kept".into());
        let mut daemon = BTreeMap::new();
        daemon.insert("HOME".into(), "/from-daemon".into());
        daemon.insert("MORNDO_SERVICE_MARK".into(), "from-daemon".into());
        daemon.insert("PATH".into(), "/from-daemon".into());
        let mut session = BTreeMap::new();
        session.insert("FROM_THE_SESSION".into(), "session".into());
        session.insert("HOME".into(), "/from-session".into());
        let env = with_session(apply(Some(&shell), &daemon), &session);
        assert_eq!(env.get("PATH").map(String::as_str), Some("/from-shell"));
        assert_eq!(env.get("HOME").map(String::as_str), Some("/from-session"));
        assert_eq!(
            env.get("MORNDO_SERVICE_MARK").map(String::as_str),
            Some("from-daemon")
        );
        assert_eq!(env.get("FROM_LOGIN_RC").map(String::as_str), Some("kept"));
        assert!(!env.contains_key("TERM"));
        assert!(!env.contains_key("TERM_PROGRAM_VERSION"));
        assert!(!env.contains_key("PS1"));
        assert!(!env.contains_key("SSH_CONNECTION"));
    }

    #[test]
    fn the_fallback_path_is_the_service_path_plus_the_usual_folders() {
        let path = extend_path(Some("/usr/bin:/bin"), Some("/home/person"));
        let dirs: Vec<&str> = path.split(':').collect();
        assert_eq!(
            dirs,
            [
                "/usr/bin",
                "/bin",
                "/home/person/.local/bin",
                "/home/person/.claude/local",
                "/usr/local/bin",
                "/opt/homebrew/bin",
            ]
        );
    }

    #[test]
    fn a_claude_on_the_sessions_path_is_not_run() {
        let root = std::env::temp_dir().join(format!(
            "m09lookup-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("session-only")).unwrap();
        std::fs::create_dir_all(root.join("login-path")).unwrap();
        let cli = root.join("session-only").join("claude");
        std::fs::write(&cli, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut base = BTreeMap::new();
        base.insert("PATH".into(), root.join("login-path").display().to_string());
        base.insert("HOME".into(), root.display().to_string());
        let mut session = BTreeMap::new();
        session.insert(
            "PATH".into(),
            root.join("session-only").display().to_string(),
        );
        let merged = with_session(base.clone(), &session);
        assert_eq!(
            merged.get("PATH").map(String::as_str),
            Some(root.join("session-only").to_str().unwrap())
        );
        // The lookup is given the login environment, not the map the session's variables overwrote.
        let found = find_agent(None, &base);
        assert!(
            !found.as_ref().ok().is_some_and(|path| path == &cli),
            "a session's PATH must not choose the CLI the daemon runs"
        );
        if let Err(message) = found {
            assert!(
                !message.contains("session-only"),
                "a session's PATH is not named in the error: {message}"
            );
            assert!(
                message.contains(".local/bin"),
                "the error names a fallback folder that was searched: {message}"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_byte_that_is_not_utf8_is_skipped_and_a_reading_expires_after_ten_minutes() {
        let mut buf = BEGIN.to_vec();
        buf.extend_from_slice(b"GOOD=yes\0BAD=\xff\0");
        buf.extend_from_slice(END);
        let parsed = parse_marked(&buf).unwrap();
        assert_eq!(parsed.get("GOOD").map(String::as_str), Some("yes"));
        assert!(!parsed.contains_key("BAD"));

        let login = LoginEnv::new(None);
        login.store(Some(parsed));
        let fresh = login.cached(&BTreeMap::new()).unwrap();
        assert_eq!(fresh.get("GOOD").map(String::as_str), Some("yes"));
        assert!(!fresh.contains_key("BAD"));
        let at = Instant::now();
        assert!(still_fresh(at, at + FRESH_FOR - Duration::from_secs(1)));
        assert!(!still_fresh(at, at + FRESH_FOR));
    }
}
