//! The core's feed: frames in order, connection state, resume, reset, close.

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{FeedStep, Mock, Recorder, until};
use morndo_core::{Backoff, ConnectionState, HubClient};

fn fast() -> Backoff {
    Backoff {
        initial: Duration::from_millis(20),
        max: Duration::from_millis(80),
    }
}

fn frame(seq: u64) -> String {
    format!(
        r#"{{"type":"lane.changed","laneId":"l{seq}","seq":{seq},"at":"2026-11-16T07:15:00+01:00"}}"#
    )
}

#[tokio::test]
async fn frames_arrive_in_order_and_the_state_is_connected() {
    let mock = Mock::start().await;
    mock.script(vec![
        FeedStep::Send(frame(1)),
        FeedStep::Send(frame(2)),
        FeedStep::Send(frame(3)),
    ]);
    let client = HubClient::with_backoff(mock.url.clone(), None, fast()).unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("three frames", || recorder.frames().len() == 3).await;
    assert_eq!(recorder.frames(), [frame(1), frame(2), frame(3)]);
    assert_eq!(recorder.states().last(), Some(&ConnectionState::Connected));
    assert_eq!(mock.feeds(), ["/api/cockpit/feed"]);
    client.close();
}

#[tokio::test]
async fn the_viewer_rides_on_the_feed_url() {
    let mock = Mock::start().await;
    let client =
        HubClient::with_backoff(mock.url.clone(), Some("lea-brandt".into()), fast()).unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("a connection", || !mock.feeds().is_empty()).await;
    assert_eq!(mock.feeds(), ["/api/cockpit/feed?as=lea-brandt"]);
    client.close();
}

#[tokio::test]
async fn a_dropped_connection_reconnects_and_resumes_after_the_last_seq() {
    let mock = Mock::start().await;
    mock.script(vec![
        FeedStep::Send(frame(1)),
        FeedStep::Send(frame(2)),
        FeedStep::Drop,
    ]);
    mock.script(vec![FeedStep::Send(frame(3))]);
    let client =
        HubClient::with_backoff(mock.url.clone(), Some("lea-brandt".into()), fast()).unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("the replayed frame", || recorder.frames().len() == 3).await;
    assert_eq!(recorder.frames(), [frame(1), frame(2), frame(3)]);
    assert_eq!(
        mock.feeds(),
        [
            "/api/cockpit/feed?as=lea-brandt",
            "/api/cockpit/feed?as=lea-brandt&after=2"
        ]
    );
    let states = recorder.states();
    assert!(
        states.contains(&ConnectionState::Reconnecting),
        "reported the loss: {states:?}"
    );
    assert_eq!(states.last(), Some(&ConnectionState::Connected));
    client.close();
}

#[tokio::test]
async fn after_a_reset_the_next_connection_asks_for_no_cursor() {
    let mock = Mock::start().await;
    mock.script(vec![
        FeedStep::Send(frame(5)),
        FeedStep::Send(r#"{"type":"feed.reset"}"#.into()),
        FeedStep::Drop,
    ]);
    mock.script(vec![]);
    let client = HubClient::with_backoff(mock.url.clone(), None, fast()).unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("the second connection", || mock.feeds().len() == 2).await;
    assert_eq!(mock.feeds(), ["/api/cockpit/feed", "/api/cockpit/feed"]);
    assert!(
        recorder.frames().iter().any(|f| f.contains("feed.reset")),
        "the reset reaches the app"
    );
    client.close();
}

#[tokio::test]
async fn an_unreachable_hub_goes_reconnecting_then_offline_and_recovers_on_its_own() {
    // Nothing listens at first: reserve a port, free it, start the hub on it later.
    let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = probe.local_addr().unwrap();
    drop(probe);
    let client = HubClient::with_backoff(format!("http://{addr}"), None, fast()).unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("offline", || {
        recorder.states().contains(&ConnectionState::Offline)
    })
    .await;
    assert_eq!(
        recorder.states().first(),
        Some(&ConnectionState::Reconnecting)
    );
    // The hub comes up on that port.
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    let state = Arc::new(std::sync::Mutex::new(common::State::default()));
    state
        .lock()
        .unwrap()
        .scripts
        .push(vec![FeedStep::Send(frame(1))]);
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let state = state.clone();
            tokio::spawn(async move { common::serve_for_tests(stream, state).await });
        }
    });
    until("connected again", || {
        recorder.states().last() == Some(&ConnectionState::Connected)
    })
    .await;
    until("its frame", || recorder.frames().len() == 1).await;
    client.close();
}

#[tokio::test]
async fn close_stops_the_feed_for_good() {
    let mock = Mock::start().await;
    mock.script(vec![FeedStep::Send(frame(1)), FeedStep::Drop]);
    let client = HubClient::with_backoff(
        mock.url.clone(),
        None,
        Backoff {
            initial: Duration::from_millis(200),
            max: Duration::from_millis(200),
        },
    )
    .unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("the first frame", || recorder.frames().len() == 1).await;
    client.close();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(mock.feeds().len(), 1, "no reconnect after close");
}

#[test]
fn backoff_grows_stays_under_its_cap_and_is_jittered() {
    let backoff = Backoff {
        initial: Duration::from_millis(500),
        max: Duration::from_secs(15),
    };
    for attempt in 0..40 {
        let ceiling = (backoff.initial * 2u32.saturating_pow(attempt.min(10))).min(backoff.max);
        for _ in 0..50 {
            let delay = backoff.delay(attempt);
            assert!(
                delay <= ceiling,
                "attempt {attempt}: {delay:?} over {ceiling:?}"
            );
        }
    }
    let spread: std::collections::HashSet<u128> =
        (0..50).map(|_| backoff.delay(6).as_millis()).collect();
    assert!(spread.len() > 5, "delays vary");
}

#[tokio::test]
async fn a_hub_address_with_a_path_opens_the_prefixed_feed() {
    let mock = Mock::start().await;
    let client = HubClient::with_backoff(
        format!("{}/prefix/", mock.url),
        Some("lea-brandt".into()),
        fast(),
    )
    .unwrap();
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("a connection", || !mock.feeds().is_empty()).await;
    assert_eq!(mock.feeds(), ["/prefix/api/cockpit/feed?as=lea-brandt"]);
    client.close();
}

/// A listener that is slow with its first frame, as an app busy on its main thread is.
struct Slow {
    inner: Recorder,
    first: std::sync::atomic::AtomicBool,
}

impl morndo_core::FeedListener for Slow {
    fn on_frame(&self, frame: Vec<u8>) {
        if !self.first.swap(true, std::sync::atomic::Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(600));
        }
        self.inner.on_frame(frame);
    }
    fn on_state(&self, state: ConnectionState) {
        self.inner.on_state(state);
    }
}

#[tokio::test]
async fn a_backlog_collapses_into_one_read_everything_again() {
    let mock = Mock::start().await;
    // The first frame is handed over before the backlog arrives: on a busy machine the whole burst could otherwise
    // collapse into a reset before anything was handed over, and there would be nothing to keep first.
    let mut steps = vec![FeedStep::Send(frame(1)), FeedStep::Wait(250)];
    steps.extend((2..=500).map(|n| FeedStep::Send(frame(n))));
    mock.script(steps);
    let client = HubClient::with_backoff(mock.url.clone(), None, fast()).unwrap();
    let slow = Arc::new(Slow {
        inner: Recorder::default(),
        first: std::sync::atomic::AtomicBool::new(false),
    });
    client.subscribe(slow.clone());
    until("the listener has caught up", || {
        slow.inner.frames().iter().any(|f| f.contains("feed.reset"))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let frames = slow.inner.frames();
    assert!(
        frames.len() < 200,
        "the queue is bounded: {} frames reached a listener that was slow",
        frames.len()
    );
    assert!(
        frames.iter().filter(|f| f.contains("feed.reset")).count() >= 1,
        "the backlog became a reset"
    );
    assert_eq!(
        frames[0],
        frame(1),
        "what was already handed over still comes first"
    );
    client.close();
}

#[tokio::test]
async fn a_session_end_close_never_opens_a_second_feed() {
    let mock = Mock::start().await;
    mock.script(vec![FeedStep::EndSession]);
    let client = HubClient::with_backoff(mock.url.clone(), None, fast()).unwrap();
    client.subscribe(Arc::new(Recorder::default()));
    until("the feed upgrade", || !mock.feeds().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(mock.feeds(), ["/api/cockpit/feed"]);
}
