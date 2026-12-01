//! The daemon's socket path exists only once the daemon accepts connections there. A client, a service manager or a
//! test that connects the instant the file appears is never refused. Every name here is made up.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use support::*;

#[test]
fn a_connect_the_instant_the_socket_path_appears_is_never_refused() {
    for round in 0..40 {
        let root = scratch("socket-ready");
        let _cleanup = Cleanup(root.clone());
        let daemon = spawn(&root);
        let socket = root.join("r/sessiond.sock");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !socket.exists() {
            assert!(
                Instant::now() < deadline,
                "round {round}: the daemon never offered its socket"
            );
        }
        let connected = UnixStream::connect(&socket);
        assert!(
            connected.is_ok(),
            "round {round}: the path existed but a connect failed: {:?}",
            connected.err()
        );
        let mode = std::fs::metadata(&socket).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o600,
            "round {round}: the socket is private to its user"
        );
        drop(connected);
        daemon.kill();
    }
}

#[test]
fn a_stale_socket_file_is_replaced_and_no_temporary_name_is_left() {
    let root = scratch("socket-stale");
    let _cleanup = Cleanup(root.clone());
    let run = root.join("r");
    std::fs::create_dir_all(&run).unwrap();
    private(&run);
    std::fs::write(run.join("sessiond.sock"), b"left over").unwrap();
    let daemon = spawn(&root);
    let socket = run.join("sessiond.sock");
    assert!(
        wait_until(Duration::from_secs(10), || UnixStream::connect(&socket)
            .is_ok()),
        "the daemon did not replace the stale file"
    );
    let names: Vec<String> = std::fs::read_dir(&run)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        !names
            .iter()
            .any(|n| n.contains("tmp") || n.starts_with(".sock")),
        "a temporary socket name was left behind: {names:?}"
    );
    daemon.kill();
}
