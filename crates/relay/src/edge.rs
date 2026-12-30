mod listener;
mod tools;

use std::{
    collections::VecDeque,
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State, rejection::JsonRejection},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rmcp::transport::streamable_http_server::{
    StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tracing_subscriber::{Layer, filter::Targets, fmt::MakeWriter, prelude::*};

use crate::{Agent, Envelope, Error, Relay, Settings};

use listener::{Limited, RequestDeadline};
use tools::{Bearer, Tools};

const BODY_BYTES: usize = 32 * 1024;
const HTTP_CALLS: usize = 60;

pub fn logging<W>(writer: W) -> impl tracing::Subscriber + Send + Sync
where
    W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
    // The dependency can trace protocol frames. Only Relay's own events are logged.
    tracing_subscriber::registry().with(
        tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_writer(writer)
            .with_filter(Targets::new().with_target("morndo_relay", tracing::Level::INFO)),
    )
}

#[derive(Clone)]
struct HttpState {
    relay: Arc<Relay>,
    limits: Arc<Mutex<HttpLimits>>,
}

#[derive(Default)]
struct HttpLimits {
    grok: KeyWindow,
    asker: KeyWindow,
}

#[derive(Default)]
struct KeyWindow {
    serial: i64,
    calls: VecDeque<i64>,
}

impl HttpLimits {
    fn check(&mut self, agent: Agent, serial: i64, now: i64) -> Result<(), Error> {
        let window = match agent {
            Agent::Grok => &mut self.grok,
            Agent::Asker => &mut self.asker,
        };
        if serial < window.serial {
            return Err(Error::Unauthorized);
        }
        if window.serial != serial {
            window.serial = serial;
            window.calls.clear();
        }
        window.calls.retain(|time| *time > now.saturating_sub(60));
        if window.calls.len() == HTTP_CALLS {
            return Err(Error::RateLimit);
        }
        window.calls.push_back(now);
        Ok(())
    }
}

pub async fn serve(
    listener: TcpListener,
    relay: Arc<Relay>,
    settings: Settings,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<(), Error> {
    let address = listener.local_addr()?;
    if !address.ip().is_loopback() {
        return Err(Error::Settings);
    }

    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts(settings.allowed_hosts)
        .enforce_origin_validation()
        .with_max_request_body_bytes(BODY_BYTES);
    let agent = Tools::new(relay.clone());
    let mcp = StreamableHttpService::new(
        move || Ok(agent.clone()),
        Arc::new(LocalSessionManager::default()),
        config,
    );
    let state = HttpState {
        relay: relay.clone(),
        limits: Arc::default(),
    };
    let router = Router::new()
        .route(
            "/mcp",
            axum::routing::any_service(mcp)
                .layer(middleware::from_fn_with_state(state.clone(), authenticate)),
        )
        .route("/v1/lease", post(lease))
        .route("/v1/read", post(read))
        .route("/v1/stop", post(stop))
        .route("/healthz", get(|| async { StatusCode::OK }))
        .method_not_allowed_fallback(|| async {
            fixed(
                StatusCode::METHOD_NOT_ALLOWED,
                "method",
                "Use the method supported by this route.",
            )
        })
        .fallback(|| async {
            fixed(
                StatusCode::NOT_FOUND,
                "route",
                "Use a supported Relay route.",
            )
        })
        .layer(DefaultBodyLimit::max(BODY_BYTES))
        .layer(middleware::from_fn(close_connection))
        .with_state(state);

    let cleanup = relay.clone();
    let maintenance = tokio::spawn(async move {
        let minute = Duration::from_secs(60);
        let mut interval = tokio::time::interval_at(tokio::time::Instant::now() + minute, minute);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let relay = cleanup.clone();
            if blocking(move || relay.maintain()).await.is_err() {
                tracing::warn!("Relay database maintenance failed");
            }
        }
    });
    tracing::info!(%address, "Relay HTTP started");
    let result = axum::serve(
        Limited::new(listener),
        router.into_make_service_with_connect_info::<RequestDeadline>(),
    )
    .with_graceful_shutdown(shutdown)
    .await;
    maintenance.abort();
    let _ = maintenance.await;
    blocking(move || relay.maintain()).await?;
    tracing::info!("Relay HTTP stopped");
    Ok(result?)
}

async fn close_connection(
    ConnectInfo(deadline): ConnectInfo<RequestDeadline>,
    request: Request,
    next: Next,
) -> Response {
    let mut response = match tokio::time::timeout_at(deadline.deadline, next.run(request)).await {
        Ok(response) if response.status() == StatusCode::FORBIDDEN => fixed(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Use an allowed host without a browser origin.",
        ),
        Ok(response) if response.status() == StatusCode::PAYLOAD_TOO_LARGE => fixed(
            StatusCode::PAYLOAD_TOO_LARGE,
            "body_size",
            "Send at most 32 KiB of request data.",
        ),
        Ok(response) => response,
        Err(_) => fixed(
            StatusCode::REQUEST_TIMEOUT,
            "timeout",
            "Reconnect and complete the request within 13 seconds.",
        ),
    };
    response.headers_mut().insert(
        header::CONNECTION,
        axum::http::HeaderValue::from_static("close"),
    );
    response
}

async fn authenticate(
    State(state): State<HttpState>,
    mut request: Request,
    next: Next,
) -> Response {
    let headers = request.headers_mut();
    let unique = headers.get_all(header::AUTHORIZATION).iter().count() == 1;
    let authorization = headers.remove(header::AUTHORIZATION);
    let digest = authorization
        .as_ref()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, key)| unique && scheme.eq_ignore_ascii_case("bearer") && !key.is_empty())
        .map(|(_, key)| crate::documents::hash(key));
    if let Some(digest) = digest {
        let relay = state.relay.clone();
        match blocking(move || relay.authenticated_digest(&digest)).await {
            Ok(Some((agent, serial))) => {
                let allowed = state
                    .limits
                    .lock()
                    .map_err(|_| Error::Internal)
                    .and_then(|mut limits| limits.check(agent, serial, state.relay.now()));
                if let Err(error) = allowed {
                    let who = if matches!(error, Error::Unauthorized) {
                        "nobody"
                    } else {
                        agent.name()
                    };
                    state.relay.record_refusal(who, error.code());
                    return http_error(error);
                }
                request.extensions_mut().insert(Bearer { digest, agent });
                let result = next.run(request).await;
                if result.status() == StatusCode::BAD_REQUEST {
                    state.relay.record_refusal(agent.name(), "invalid_call");
                }
                return result;
            }
            Ok(None) => {}
            Err(error) => return http_error(error),
        }
    }

    state.relay.record_refusal("nobody", "unauthorized");
    http_error(Error::Unauthorized)
}

async fn lease(
    State(state): State<HttpState>,
    body: Result<Json<Envelope>, JsonRejection>,
) -> Response {
    signed(state, body, Relay::lease).await
}

async fn read(
    State(state): State<HttpState>,
    body: Result<Json<Envelope>, JsonRejection>,
) -> Response {
    signed(state, body, Relay::read).await
}

async fn stop(
    State(state): State<HttpState>,
    body: Result<Json<Envelope>, JsonRejection>,
) -> Response {
    signed(state, body, Relay::stop).await
}

async fn signed(
    state: HttpState,
    body: Result<Json<Envelope>, JsonRejection>,
    apply: fn(&Relay, &Envelope) -> Result<Value, Error>,
) -> Response {
    let envelope = match body {
        Ok(Json(envelope)) => envelope,
        Err(error) if error.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            state.relay.record_refusal("hub", "document");
            return fixed(
                StatusCode::PAYLOAD_TOO_LARGE,
                "body_size",
                "Send at most 32 KiB of request data.",
            );
        }
        Err(_) => {
            state.relay.record_refusal("hub", "document");
            return http_error(Error::Document);
        }
    };
    let relay = state.relay.clone();
    match blocking(move || {
        let result = apply(&relay, &envelope);
        if let Err(error) = &result {
            relay.record_refusal("hub", error.code());
        }
        result
    })
    .await
    {
        Ok(reply) => Json(reply).into_response(),
        Err(error) => http_error(error),
    }
}

async fn blocking<T: Send + 'static>(
    call: impl FnOnce() -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    tokio::task::spawn_blocking(call)
        .await
        .map_err(|_| Error::Internal)?
}

fn fixed(status: StatusCode, error: &str, say: &str) -> Response {
    (status, Json(json!({ "error": error, "say": say }))).into_response()
}

fn http_error(error: Error) -> Response {
    let status = match error {
        Error::Unauthorized => StatusCode::UNAUTHORIZED,
        Error::RateLimit => StatusCode::TOO_MANY_REQUESTS,
        Error::Closed | Error::OldState => StatusCode::CONFLICT,
        Error::Document | Error::Lease => StatusCode::BAD_REQUEST,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    let mut response = (status, Json(error.refusal())).into_response();
    if status == StatusCode::UNAUTHORIZED {
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            axum::http::HeaderValue::from_static("Bearer"),
        );
    }
    response
}
