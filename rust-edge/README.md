# OpenWA Rust Edge Gateway (`openwa-rust-edge`)

A lightweight, low-RAM Rust edge gateway built with **Axum + Tokio** that offloads static dashboard serving, API key auth, rate limiting, and async webhook dispatching from Node.js/NestJS.

## Features
- **Static Dashboard Server**: Serves `../dashboard/dist` with SPA fallback in ~6–12 MB RSS RAM.
- **Token-Bucket Rate Limiter & Auth**: Constant-time `X-API-Key` / `Bearer` check and per-client rate limiting before requests hit Node.
- **Async Webhook Dispatcher**: `POST /edge/webhooks/dispatch` queues jobs on a bounded Tokio MPSC channel with HMAC-SHA256 signing (`X-OpenWA-Signature`) and exponential backoff retries.
- **Upstream Proxy**: Forwards `/api/*` and `/sessions/*` to `OPENWA_UPSTREAM_URL` (default `http://127.0.0.1:3000`).
- **Live Memory Endpoint**: `GET /healthz` reports uptime and live `rss_kb` from `/proc/self/status`.

## Run
```bash
cargo build --release
RUST_EDGE_LISTEN=0.0.0.0:8080 \
OPENWA_UPSTREAM_URL=http://127.0.0.1:3000 \
DASHBOARD_DIST_DIR=../dashboard/dist \
./target/release/openwa-rust-edge
```
