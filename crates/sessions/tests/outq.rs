//! A connection's outgoing queue: live pushes never wait, an overflow closes the connection, a replay waits.

use std::sync::Arc;
use std::time::Duration;

use sessions::daemon::outq::OutQueue;

fn line(size: usize) -> Arc<str> {
    Arc::from("x".repeat(size))
}

#[tokio::test]
async fn lines_come_out_in_order_in_batches() {
    let queue = OutQueue::new(1024);
    assert!(queue.push(Arc::from("a")));
    assert!(queue.push(Arc::from("b")));
    let batch = queue.pop_all().await.unwrap();
    assert_eq!(
        batch.iter().map(|l| &**l).collect::<Vec<_>>(),
        vec!["a", "b"]
    );
    assert!(queue.push(Arc::from("c")));
    assert_eq!(&*queue.pop_all().await.unwrap()[0], "c");
}

#[tokio::test]
async fn a_queue_that_overflows_closes_and_drops_what_it_held() {
    let queue = OutQueue::new(100);
    assert!(queue.push(line(60)));
    assert!(!queue.push(line(60)), "the second line passes the bound");
    assert!(queue.is_closed());
    assert!(queue.pop_all().await.is_none());
    tokio::time::timeout(Duration::from_secs(1), queue.closed())
        .await
        .expect("closed() resolves once closed");
    assert!(!queue.push(Arc::from("late")));
}

#[tokio::test]
async fn a_replay_waits_for_room_instead_of_overflowing() {
    let queue = OutQueue::new(400);
    for _ in 0..4 {
        assert!(queue.push(line(30)));
    }
    let waiting = {
        let queue = queue.clone();
        tokio::spawn(async move { queue.push_replay(line(30), 7, 100).await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !waiting.is_finished(),
        "no room yet: more than a quarter of the bound is queued"
    );
    assert_eq!(queue.pop_all().await.unwrap().len(), 4);
    assert!(
        tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap()
            .unwrap()
    );
    assert_eq!(queue.pop_all().await.unwrap().len(), 1);
}

#[tokio::test]
async fn closing_wakes_a_reader_and_a_waiting_pusher() {
    let queue = OutQueue::new(100);
    let reader = {
        let queue = queue.clone();
        tokio::spawn(async move { queue.pop_all().await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    queue.close();
    assert!(
        tokio::time::timeout(Duration::from_secs(1), reader)
            .await
            .unwrap()
            .unwrap()
            .is_none()
    );
    assert!(!queue.push_replay(Arc::from("x"), 7, 100).await);
}
