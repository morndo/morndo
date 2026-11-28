//! Ship slice S1: the runtime reports Morndo's version when the release builds it with `MORNDO_VERSION` set, and
//! the crate version when it is built without (a local build). The updater's health probe compares the version the
//! socket reports with the Version it installed, so a binary that says `0.1.0` forever is unhealthy at once.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{Value, json};

const BINS: [&str; 3] = ["morndo-sessiond", "morndo-keeper", "morndo-session"];

fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from("/tmp").join(format!(
        "mv-{}-{name}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn version_line(bin: &Path) -> String {
    let out = Command::new(bin).arg("--version").output().unwrap();
    assert!(out.status.success(), "{} --version failed", bin.display());
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

/// The version `initialize` and the ready line report, from a daemon started on `bin`.
fn reported(bin: &Path, keeper: &Path) -> (String, String) {
    let dir = scratch("d");
    let mut child = Command::new(bin)
        .arg("--data-dir")
        .arg(dir.join("d"))
        .arg("--run-dir")
        .arg(dir.join("r"))
        .arg("--keeper-bin")
        .arg(keeper)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    let ready: Value = serde_json::from_str(&ready).expect("the ready line is one JSON line");
    let stream = UnixStream::connect(dir.join("r/sessiond.sock")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    let mut writer = stream.try_clone().unwrap();
    writeln!(
        writer,
        "{}",
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
               "params": {"protocolVersion": "1.0", "client": {"name": "version-test", "version": "1"}}})
    )
    .unwrap();
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).unwrap();
    let answer: Value = serde_json::from_str(&line).unwrap();
    let from_initialize = answer["result"]["server"]["version"]
        .as_str()
        .unwrap()
        .to_owned();
    let from_ready = ready["version"].as_str().unwrap().to_owned();
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);
    (from_initialize, from_ready)
}

#[test]
fn a_plain_build_reports_the_crate_version() {
    let expected = option_env!("MORNDO_VERSION")
        .filter(|v| !v.is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"));
    let sessiond = PathBuf::from(env!("CARGO_BIN_EXE_morndo-sessiond"));
    assert!(version_line(&sessiond).ends_with(expected));
    let (initialize, ready) = reported(&sessiond, Path::new(env!("CARGO_BIN_EXE_morndo-keeper")));
    assert_eq!((initialize.as_str(), ready.as_str()), (expected, expected));
}

/// Builds the three binaries with `MORNDO_VERSION` set to `value` into a target directory of their own per label (inside the
/// workspace's target directory, so its dependencies are built once and kept), and returns that directory's `debug`.
fn build_with(label: &str, value: Option<&str>) -> PathBuf {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("../../target"))
        .join(format!("morndo-version-check-{label}"));
    let mut cargo = Command::new(std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into()));
    cargo
        .args(["build", "--locked", "-p", "sessions"])
        .env("CARGO_TARGET_DIR", &target)
        .current_dir(manifest);
    match value {
        Some(v) => cargo.env("MORNDO_VERSION", v),
        None => cargo.env_remove("MORNDO_VERSION"),
    };
    let built = cargo.output().unwrap();
    assert!(
        built.status.success(),
        "{}",
        String::from_utf8_lossy(&built.stderr)
    );
    target.join("debug")
}

#[test]
fn a_build_with_morndo_version_reports_it_from_every_binary_and_from_the_socket() {
    let debug = build_with("set", Some("7.3.1-ship"));
    for name in BINS {
        let line = version_line(&debug.join(name));
        assert!(
            line.ends_with("7.3.1-ship"),
            "{name} --version said {line:?}"
        );
    }
    let (initialize, ready) =
        reported(&debug.join("morndo-sessiond"), &debug.join("morndo-keeper"));
    assert_eq!(initialize, "7.3.1-ship", "initialize's server.version");
    assert_eq!(ready, "7.3.1-ship", "the ready line's version");
}

#[test]
fn an_empty_morndo_version_falls_back_to_the_crate_version() {
    let debug = build_with("empty", Some(""));
    let line = version_line(&debug.join("morndo-sessiond"));
    assert!(line.ends_with(env!("CARGO_PKG_VERSION")), "{line:?}");
    let (initialize, _) = reported(&debug.join("morndo-sessiond"), &debug.join("morndo-keeper"));
    assert_eq!(initialize, env!("CARGO_PKG_VERSION"));
}
