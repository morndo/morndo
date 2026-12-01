//! S14: a restart waits up to 5 s for any previous run's keeper to stop accepting, then refuses,
//! whatever protocol that keeper speaks.

use std::time::{Duration, Instant};

use tokio::net::UnixListener;

use super::old_keeper_blocking_restart;
use crate::keeper::proto::FromKeeper;

async fn hold_compatible(path: std::path::PathBuf, hold: Duration) {
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path).unwrap();
    let mut held = Vec::new();
    let sleep = tokio::time::sleep(hold);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            _ = &mut sleep => break,
            accepted = listener.accept() => {
                let Ok((mut stream, _)) = accepted else { break };
                let _ = FromKeeper::Hello {
                    version: "1".to_owned(),
                    spawned: true,
                    pid: Some(7),
                }
                .write_to(&mut stream)
                .await;
                held.push(stream);
            }
        }
    }
    drop(held);
    drop(listener);
    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn a_keeper_that_keeps_accepting_blocks_a_restart_after_the_wait() {
    let path = std::env::temp_dir().join(format!(
        "mrestart-stay-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    let task = tokio::spawn(hold_compatible(path.clone(), Duration::from_secs(8)));
    while !path.exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let started = Instant::now();
    let blocking = old_keeper_blocking_restart(&path).await;
    let elapsed = started.elapsed();
    task.abort();
    let _ = std::fs::remove_file(&path);
    assert!(
        blocking.is_some(),
        "a keeper that still accepts, even one of this protocol, holds off a restart"
    );
    assert!(
        elapsed >= Duration::from_secs(4) && elapsed < Duration::from_secs(7),
        "the wait is 5 s, not an immediate refusal and not the stop bound: {elapsed:?}"
    );
}

#[tokio::test]
async fn a_keeper_that_stops_accepting_within_the_wait_lets_the_restart_through() {
    let path = std::env::temp_dir().join(format!(
        "mrestart-go-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    let task = tokio::spawn(hold_compatible(path.clone(), Duration::from_millis(400)));
    while !path.exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let started = Instant::now();
    let blocking = old_keeper_blocking_restart(&path).await;
    let elapsed = started.elapsed();
    let _ = task.await;
    assert!(
        blocking.is_none(),
        "once the keeper has stopped accepting, the restart is not refused"
    );
    assert!(
        elapsed >= Duration::from_millis(250) && elapsed < Duration::from_secs(2),
        "the restart waits for the keeper to go, and does not use the whole 5 s when it does: {elapsed:?}"
    );
}
