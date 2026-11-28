//! The core's HTTP half against a mock hub: bytes in, bytes out, typed errors.

mod common;

use common::Mock;
use morndo_core::{HubClient, HubError};

#[tokio::test]
async fn get_returns_the_body_bytes() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/brief", 200, r#"{"title":"The Monday Brief"}"#);
    let client = HubClient::new(mock.url.clone(), None).unwrap();
    let body = client.get("/api/cockpit/brief".into()).await.unwrap();
    assert_eq!(body, br#"{"title":"The Monday Brief"}"#);
}

#[tokio::test]
async fn a_viewer_is_added_as_the_as_parameter() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/brief?as=lea-brandt", 200, "{}");
    mock.route("/api/cockpit/search?q=x&as=lea-brandt", 200, "{}");
    let client = HubClient::new(mock.url.clone(), Some("lea-brandt".into())).unwrap();
    client.get("/api/cockpit/brief".into()).await.unwrap();
    client.get("/api/cockpit/search?q=x".into()).await.unwrap();
    let targets: Vec<String> = mock.requests().into_iter().map(|r| r.target).collect();
    assert_eq!(
        targets,
        [
            "/api/cockpit/brief?as=lea-brandt",
            "/api/cockpit/search?q=x&as=lea-brandt"
        ]
    );
}

#[tokio::test]
async fn an_http_error_carries_the_status_and_the_problem_json() {
    let mock = Mock::start().await;
    mock.route(
        "/api/cockpit/decisions/zz",
        404,
        r#"{"code":"notFound","status":404}"#,
    );
    let client = HubClient::new(mock.url.clone(), None).unwrap();
    match client.get("/api/cockpit/decisions/zz".into()).await {
        Err(HubError::Http { status, problem }) => {
            assert_eq!(status, 404);
            assert_eq!(problem, br#"{"code":"notFound","status":404}"#);
        }
        other => panic!("expected an Http error, got {other:?}"),
    }
}

#[tokio::test]
async fn act_posts_the_command_with_an_idempotency_key() {
    let mock = Mock::start().await;
    mock.route(
        "/api/cockpit/actions?as=tom-ahrens",
        200,
        r#"{"ok":true,"events":[]}"#,
    );
    let client = HubClient::new(mock.url.clone(), Some("tom-ahrens".into())).unwrap();
    let command = br#"{"type":"decision.approve","decisionId":"d1"}"#.to_vec();
    let reply = client.act(command.clone()).await.unwrap();
    assert_eq!(reply, br#"{"ok":true,"events":[]}"#);
    let seen = &mock.requests()[0];
    assert_eq!(seen.method, "POST");
    assert_eq!(seen.body, command);
    assert_eq!(
        seen.headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
    assert!(
        seen.headers
            .get("idempotency-key")
            .is_some_and(|k| k.len() >= 16),
        "a key is sent"
    );
}

#[tokio::test]
async fn two_acts_use_two_keys() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/actions", 200, r#"{"ok":true,"events":[]}"#);
    let client = HubClient::new(mock.url.clone(), None).unwrap();
    client.act(b"{}".to_vec()).await.unwrap();
    client.act(b"{}".to_vec()).await.unwrap();
    let keys: Vec<_> = mock
        .requests()
        .iter()
        .map(|r| r.headers["idempotency-key"].clone())
        .collect();
    assert_ne!(keys[0], keys[1]);
}

#[tokio::test]
async fn an_unreachable_hub_is_a_network_error() {
    let client = HubClient::new("http://127.0.0.1:1".into(), None).unwrap();
    match client.get("/api/cockpit/brief".into()).await {
        Err(HubError::Network { .. }) => {}
        other => panic!("expected a Network error, got {other:?}"),
    }
}

#[test]
fn a_bad_base_url_is_refused_at_once() {
    assert!(matches!(
        HubClient::new("not a url".into(), None),
        Err(HubError::InvalidUrl { .. })
    ));
    assert!(matches!(
        HubClient::new("ftp://example.test".into(), None),
        Err(HubError::InvalidUrl { .. })
    ));
}

#[tokio::test]
async fn the_hub_clock_is_read_from_the_date_header() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/brief", 200, "{}");
    let client = HubClient::new(mock.url.clone(), None).unwrap();
    assert_eq!(
        client.clock_offset_millis(),
        None,
        "unknown before the first answer"
    );
    // The hub's clock runs on 16 November 2026; the device's does not.
    mock.set_date("Mon, 16 Nov 2026 08:45:00 GMT");
    client.get("/api/cockpit/brief".into()).await.unwrap();
    let offset = client
        .clock_offset_millis()
        .expect("an offset after an answer with a Date header");
    let hub_now = 1_794_818_700_000i64; // 2026-11-16T08:45:00Z
    let device_now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    assert!(
        (device_now + offset - hub_now).abs() < 3_000,
        "device clock plus offset is the hub's clock: {offset}"
    );
}

#[tokio::test]
async fn an_answer_without_a_date_header_leaves_the_offset_alone() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/brief", 200, "{}");
    let client = HubClient::new(mock.url.clone(), None).unwrap();
    client.get("/api/cockpit/brief".into()).await.unwrap();
    assert_eq!(client.clock_offset_millis(), None);
}

#[tokio::test]
async fn a_hub_address_with_a_path_reaches_the_prefixed_cockpit() {
    let mock = Mock::start().await;
    mock.route("/prefix/api/cockpit/brief", 200, "{}");
    mock.route("/prefix/api/cockpit/search?q=x&as=lea-brandt", 200, "{}");
    for base in [
        format!("{}/prefix/", mock.url),
        format!("{}/prefix", mock.url),
    ] {
        let client = HubClient::new(base, Some("lea-brandt".into())).unwrap();
        client.get("/api/cockpit/search?q=x".into()).await.unwrap();
    }
    let client = HubClient::new(format!("{}/prefix/", mock.url), None).unwrap();
    client.get("/api/cockpit/brief".into()).await.unwrap();
    let targets: Vec<String> = mock.requests().into_iter().map(|r| r.target).collect();
    assert_eq!(
        targets,
        [
            "/prefix/api/cockpit/search?q=x&as=lea-brandt",
            "/prefix/api/cockpit/search?q=x&as=lea-brandt",
            "/prefix/api/cockpit/brief"
        ]
    );
}

#[tokio::test]
async fn act_keyed_sends_the_key_it_is_given_and_a_retry_sends_the_same() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/actions", 200, r#"{"ok":true,"events":[]}"#);
    let client = HubClient::new(mock.url.clone(), None).unwrap();
    client
        .act_keyed(b"{}".to_vec(), "key-0123456789abcdef".into())
        .await
        .unwrap();
    client
        .act_keyed(b"{}".to_vec(), "key-0123456789abcdef".into())
        .await
        .unwrap();
    client
        .act_keyed(b"{}".to_vec(), "key-other-0123456789".into())
        .await
        .unwrap();
    let keys: Vec<_> = mock
        .requests()
        .iter()
        .map(|r| r.headers["idempotency-key"].clone())
        .collect();
    assert_eq!(
        keys,
        [
            "key-0123456789abcdef",
            "key-0123456789abcdef",
            "key-other-0123456789"
        ]
    );
}
