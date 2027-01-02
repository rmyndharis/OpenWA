mod auth;
mod config;
mod webhook;

use axum::{
    Json, Router,
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
use reqwest::Client;
use serde_json::json;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::mpsc;
use tower_http::services::{ServeDir, ServeFile};
use tracing::info;

use crate::auth::{RateLimiter, verify_api_key};
use crate::config::Config;
use crate::webhook::{WebhookJob, spawn_dispatcher};

#[derive(Clone)]
struct AppState {
    config: Config,
    client: Client,
    rate_limiter: Arc<RateLimiter>,
    webhook_tx: mpsc::Sender<WebhookJob>,
    started_at: Instant,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "openwa_rust_edge=info".into()),
        )
        .init();

    let cfg = Config::from_env();
    let client = Client::builder()
        .pool_max_idle_per_host(16)
        .build()
        .expect("failed to build HTTP client");

    let webhook_tx = spawn_dispatcher(client.clone(), cfg.webhook_secret.clone());
    let state = AppState {
        rate_limiter: Arc::new(RateLimiter::new(cfg.rate_limit_per_min)),
        config: cfg.clone(),
        client,
        webhook_tx,
        started_at: Instant::now(),
    };

    let app = build_router(state, &cfg);

    let listener = tokio::net::TcpListener::bind(&cfg.listen_addr)
        .await
        .expect("failed to bind listen address");
    info!(
        listen = %cfg.listen_addr,
        upstream = %cfg.upstream_url,
        dashboard = %cfg.dashboard_dir.display(),
        "openwa-rust-edge started"
    );

    axum::serve(listener, app).await.expect("server error");
}

fn build_router(state: AppState, cfg: &Config) -> Router {
    let index_html = cfg.dashboard_dir.join("index.html");
    let static_service = ServeDir::new(&cfg.dashboard_dir)
        .not_found_service(ServeFile::new(index_html));

    Router::new()
        .route("/healthz", get(healthz))
        .route("/edge/webhooks/dispatch", post(dispatch_webhook))
        .route("/api/{*path}", any(proxy_upstream))
        .route("/sessions/{*path}", any(proxy_upstream))
        .route("/sessions", any(proxy_upstream))
        .fallback_service(static_service)
        .with_state(state)
}

async fn healthz(State(state): State<AppState>) -> impl IntoResponse {
    let rss_kb = read_self_rss_kb();
    Json(json!({
        "status": "ok",
        "runtime": "rust-edge",
        "uptime_secs": state.started_at.elapsed().as_secs(),
        "rss_kb": rss_kb,
        "upstream": state.config.upstream_url,
    }))
}

async fn dispatch_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(job): Json<WebhookJob>,
) -> Response {
    if !check_auth(&state, &headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({"error": "unauthorized"}))).into_response();
    }
    match state.webhook_tx.try_send(job) {
        Ok(()) => (StatusCode::ACCEPTED, Json(json!({"queued": true}))).into_response(),
        Err(_) => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error": "webhook queue full"})),
        )
            .into_response(),
    }
}

async fn proxy_upstream(State(state): State<AppState>, req: Request) -> Response {
    let headers = req.headers().clone();
    let client_key = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("local");

    if !state.rate_limiter.allow(client_key) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error": "rate limit exceeded"})),
        )
            .into_response();
    }

    if !check_auth(&state, &headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({"error": "unauthorized"}))).into_response();
    }

    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let target = format!(
        "{}{}",
        state.config.upstream_url.trim_end_matches('/'),
        path_and_query
    );

    let method = req.method().clone();
    let body_bytes = match axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({"error": "request body too large"})),
            )
                .into_response();
        }
    };

    let mut upstream_req = state.client.request(method, target);
    for (name, value) in headers.iter() {
        if name != "host" && name != "content-length" {
            upstream_req = upstream_req.header(name, value);
        }
    }

    match upstream_req.body(body_bytes).send().await {
        Ok(resp) => {
            let status = resp.status();
            let resp_headers = resp.headers().clone();
            let bytes = resp.bytes().await.unwrap_or_default();
            let mut builder = Response::builder().status(status);
            for (k, v) in resp_headers.iter() {
                if k != "transfer-encoding" {
                    builder = builder.header(k, v);
                }
            }
            builder.body(Body::from(bytes)).unwrap_or_else(|_| {
                (StatusCode::INTERNAL_SERVER_ERROR, "response build error").into_response()
            })
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": "upstream unavailable", "detail": err.to_string()})),
        )
            .into_response(),
    }
}

fn check_auth(state: &AppState, headers: &HeaderMap) -> bool {
    let x_api_key = headers.get("x-api-key").and_then(|v| v.to_str().ok());
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    verify_api_key(state.config.api_key.as_deref(), x_api_key, auth)
}

fn read_self_rss_kb() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let num = rest.split_whitespace().next()?.parse::<u64>().ok()?;
            return Some(num);
        }
    }
    None
}
