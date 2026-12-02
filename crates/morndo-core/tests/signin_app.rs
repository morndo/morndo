//! The Mac app's side of sign-in part B on the core: the step-up's start, the app's own sign-out, and the exchange that
//! carries this install's id (ADR-0044: the app sends it on the sheet's query and with the exchange). Each is a cockpit
//! request with the bearer, on the hub's origin, and never shows the token.
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::Mock;
use morndo_core::{Backoff, HubAuthError, HubClient, HubError, hub_auth_error};
use serde_json::{Value, json};

const DEVICE_TOKEN: &str = "fixture-device-bearer";

fn client(url: String, viewer: Option<String>) -> Arc<HubClient> {
    let client = HubClient::with_backoff(
        url,
        viewer,
        Backoff {
            initial: Duration::from_millis(20),
            max: Duration::from_millis(40),
        },
    )
    .unwrap();
    client.set_device_token(DEVICE_TOKEN.into()).unwrap();
    client
}

fn hidden(error: &(impl std::fmt::Display + std::fmt::Debug)) -> bool {
    !error.to_string().contains(DEVICE_TOKEN) && !format!("{error:?}").contains(DEVICE_TOKEN)
}

#[tokio::test]
async fn a_step_up_posts_the_state_with_the_bearer_and_answers_the_hubs_page() {
    let mock = Mock::start().await;
    let page = format!(
        "{}/step-up/app?flow=fixture-flow&state=fixture-state",
        mock.url
    );
    mock.route(
        "/api/cockpit/auth/step-up",
        200,
        &json!({ "url": page }).to_string(),
    );
    let client = client(mock.url.clone(), Some("fixture-viewer".into()));
    let answer = client
        .start_app_step_up("fixture-state".into())
        .await
        .unwrap();
    assert_eq!(answer, page);
    let requests = mock.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "POST");
    // The bearer names the viewer: no `?as=`.
    assert_eq!(requests[0].target, "/api/cockpit/auth/step-up");
    assert_eq!(
        requests[0].headers["authorization"],
        format!("Bearer {DEVICE_TOKEN}")
    );
    assert_eq!(requests[0].headers["content-type"], "application/json");
    assert_eq!(
        serde_json::from_slice::<Value>(&requests[0].body).unwrap(),
        json!({ "state": "fixture-state" })
    );
}

#[tokio::test]
async fn a_step_up_page_off_the_hubs_origin_or_unreadable_is_refused() {
    let mock = Mock::start().await;
    let client = client(mock.url.clone(), None);
    for body in [
        json!({ "url": "https://elsewhere.example.test/step-up/app?flow=f&state=s" }).to_string(),
        json!({ "url": "morndo://step-up?state=s" }).to_string(),
        json!({ "page": "missing" }).to_string(),
    ] {
        mock.route("/api/cockpit/auth/step-up", 200, &body);
        let error = client
            .start_app_step_up("fixture-state".into())
            .await
            .unwrap_err();
        assert!(hidden(&error));
        assert!(
            matches!(error, HubError::InvalidUrl { .. }),
            "{body} gave {error:?}"
        );
    }
}

#[tokio::test]
async fn a_refused_step_up_keeps_the_contract_error_without_the_token() {
    let mock = Mock::start().await;
    let client = client(mock.url.clone(), None);
    mock.route(
        "/api/cockpit/auth/step-up",
        401,
        &json!({ "status": 401, "code": "unauthorized", "detail": DEVICE_TOKEN }).to_string(),
    );
    let error = client
        .start_app_step_up("fixture-state".into())
        .await
        .unwrap_err();
    assert!(hidden(&error));
    let HubError::Http { status, problem } = error else {
        panic!("expected the HTTP error shape");
    };
    assert!(!String::from_utf8_lossy(&problem).contains(DEVICE_TOKEN));
    assert_eq!(
        hub_auth_error(status, problem),
        Some(HubAuthError::Unauthorized)
    );
}

#[tokio::test]
async fn signing_out_posts_with_the_bearer_and_reports_a_refusal() {
    let mock = Mock::start().await;
    mock.route("/api/cockpit/auth/sign-out", 200, r#"{"ok":true}"#);
    let client = client(mock.url.clone(), Some("fixture-viewer".into()));
    client.sign_out_app().await.unwrap();
    let requests = mock.requests();
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].target, "/api/cockpit/auth/sign-out");
    assert_eq!(
        requests[0].headers["authorization"],
        format!("Bearer {DEVICE_TOKEN}")
    );

    mock.route(
        "/api/cockpit/auth/sign-out",
        401,
        &json!({ "status": 401, "code": "unauthorized", "detail": DEVICE_TOKEN }).to_string(),
    );
    let error = client.sign_out_app().await.unwrap_err();
    assert!(hidden(&error));
    assert!(matches!(error, HubError::Http { status: 401, .. }));

    let gone = HubClient::new("http://127.0.0.1:9".into(), None).unwrap();
    gone.set_device_token(DEVICE_TOKEN.into()).unwrap();
    let error = gone.sign_out_app().await.unwrap_err();
    assert!(hidden(&error));
    assert!(matches!(error, HubError::Network { .. }), "{error:?}");
}

#[tokio::test]
async fn the_exchange_for_an_install_carries_its_id() {
    let mock = Mock::start().await;
    mock.route(
        "/api/cockpit/auth/token",
        200,
        &json!({"token":"fixture-exchange-bearer","endpointId":"fixture-endpoint","policy":{"stay":"7d","stepUp":"1h"}}).to_string(),
    );
    let client = HubClient::new(mock.url.clone(), None).unwrap();
    let answer = client
        .exchange_app_token_for_install(
            "fixture-code".into(),
            "fixture-verifier".into(),
            "Example Mac".into(),
            "fixture-install".into(),
        )
        .await
        .unwrap();
    assert_eq!(answer.endpoint_id(), "fixture-endpoint");
    let requests = mock.requests();
    assert!(!requests[0].headers.contains_key("authorization"));
    assert_eq!(
        serde_json::from_slice::<Value>(&requests[0].body).unwrap(),
        json!({"code":"fixture-code","codeVerifier":"fixture-verifier","deviceName":"Example Mac","installId":"fixture-install"})
    );
}

#[tokio::test]
async fn the_sheet_is_registered_without_a_token_on_the_hubs_origin() {
    let mock = Mock::start().await;
    let page = format!("{}/pair/app?flow=fixture-flow", mock.url);
    let response = |url: &str| json!({"url": url, "expiresAt": "2027-01-01T00:00:00Z"}).to_string();
    mock.route("/api/cockpit/auth/sheet", 200, &response(&page));
    let client = client(mock.url.clone(), Some("fixture-viewer".into()));
    let start = || {
        client.start_sheet(
            "fixture-challenge".into(),
            "fixture-state".into(),
            "North Annex Mac".into(),
            Some("fixture-install".into()),
        )
    };
    let sheet = start().await.unwrap();
    assert_eq!(sheet.url, page);
    let requests = mock.requests();
    assert_eq!(requests.len(), 1);
    let request = &requests[0];
    assert_eq!(request.method, "POST");
    assert_eq!(request.target, "/api/cockpit/auth/sheet");
    assert!(!request.headers.contains_key("authorization"));
    assert!(!request.headers.contains_key("origin"));
    assert_eq!(
        serde_json::from_slice::<Value>(&request.body).unwrap(),
        json!({
            "codeChallenge": "fixture-challenge", "codeChallengeMethod": "S256",
            "state": "fixture-state", "deviceName": "North Annex Mac", "installId": "fixture-install"
        })
    );

    mock.route(
        "/api/cockpit/auth/sheet",
        200,
        &response("https://elsewhere.example.test/pair/app?flow=f"),
    );
    assert!(matches!(start().await, Err(HubError::InvalidUrl { .. })));
}
