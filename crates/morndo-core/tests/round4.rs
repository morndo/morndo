mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{Recorder, until};
use morndo_core::{Backoff, ConnectionState, HubClient};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn request(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    loop {
        let mut input = [0; 1024];
        let n = stream.read(&mut input).await.unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&input[..n]);
        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&bytes[..end]);
            let length = head
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
            if bytes.len() >= end + 4 + length {
                return head.into_owned();
            }
        }
    }
}

// The value of a request's idempotency-key header, exactly as it was sent.
fn key_of(headers: &str) -> Option<String> {
    headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("idempotency-key")
            .then(|| value.trim().to_owned())
    })
}

async fn answer(stream: &mut TcpStream, status: u16) {
    stream
        .write_all(
            format!("HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn a_refused_upgrade_keeps_its_http_status_when_the_feed_goes_offline() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = HubClient::with_backoff(
        format!("http://{}", server.local_addr().unwrap()),
        None,
        Backoff {
            initial: Duration::from_millis(10),
            max: Duration::from_millis(30),
        },
    )
    .unwrap();
    let server = tokio::spawn(async move {
        loop {
            let (mut stream, _) = server.accept().await.unwrap();
            assert!(
                request(&mut stream)
                    .await
                    .starts_with("GET /api/cockpit/feed ")
            );
            answer(&mut stream, 404).await;
        }
    });
    let recorder = Arc::new(Recorder::default());
    client.subscribe(recorder.clone());
    until("offline", || {
        recorder.states().contains(&ConnectionState::Offline)
    })
    .await;
    assert_eq!(client.feed_upgrade_status(), Some(404));
    client.close();
    server.abort();
}

#[tokio::test]
async fn a_transport_retry_of_a_press_carries_the_identical_key() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = HubClient::new(format!("http://{}", server.local_addr().unwrap()), None).unwrap();
    let server = tokio::spawn(async move {
        let (mut first, _) = server.accept().await.unwrap();
        let first_headers = request(&mut first).await;
        drop(first);
        let (mut second, _) = server.accept().await.unwrap();
        let second_headers = request(&mut second).await;
        answer(&mut second, 204).await;
        let keys = [key_of(&first_headers), key_of(&second_headers)];
        assert_eq!(
            keys[0].as_deref(),
            Some("example-press"),
            "the first attempt carries the press's key, exactly"
        );
        assert_eq!(
            keys[0], keys[1],
            "the transport's retry carries the identical key"
        );
    });
    let reply = client
        .act_keyed(b"{}".to_vec(), "example-press".into())
        .await;
    assert!(
        reply.is_ok(),
        "the transport retries the unanswered press: {reply:?}"
    );
    server.await.unwrap();
}
