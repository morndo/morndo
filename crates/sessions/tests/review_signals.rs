//! A stop the moment the daemon's socket appears (review round 01, item 8). The socket file is what a test, systemd or
//! anyone takes as ready, so once it exists a SIGTERM stops the daemon cleanly (exit 0), never by the signal's default
//! action. A session the daemon is still recovering when it binds the socket (its keeper gone: about 5 s of connect
//! tries) holds the time between the bind and the daemon's readiness open, so each stop below lands in it. Every name
//! here is made up.

mod support;

use std::time::{Duration, Instant};

use serde_json::json;
use support::*;

#[test]
fn a_sigterm_the_moment_the_socket_appears_stops_the_daemon_cleanly() {
    for round in 0..3 {
        let root = scratch("stop-at-bind");
        let _cleanup = Cleanup(root.clone());
        let cwd = work(&root);
        // a lane the previous daemon ran: its keeper is gone, so recovering it takes a while
        craft_session(
            &root,
            "2c3d4e5f-0000-4000-8000-0000000000c1",
            "claude",
            &cwd,
            json!({"engine": "claude", "cwd": cwd}),
            &[
                ev(1, json!({"type": "state", "state": "starting"})),
                ev(2, json!({"type": "started", "pid": 4242})),
                json!({"seq": 3, "at": T0, "event": {"type": "state", "state": "running"}, "ko": {"run": 1, "offset": 0}}),
            ],
        );
        let mut daemon = spawn(&root);
        let socket = root.join("r/sessiond.sock");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !socket.exists() {
            assert!(
                Instant::now() < deadline,
                "the daemon never bound its socket"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        // SAFETY: a signal to the daemon this test started.
        unsafe { libc::kill(daemon.0.id() as i32, libc::SIGTERM) };
        let deadline = Instant::now() + Duration::from_secs(30);
        let status = loop {
            if let Some(status) = daemon.0.try_wait().unwrap() {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "round {round}: the daemon did not stop"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(
            status.code(),
            Some(0),
            "round {round}: a SIGTERM once the socket exists stops the daemon cleanly: {status:?}"
        );
    }
}
