use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Config {
    pub listen_addr: String,
    pub upstream_url: String,
    pub dashboard_dir: PathBuf,
    pub api_key: Option<String>,
    pub webhook_secret: Option<String>,
    pub rate_limit_per_min: u32,
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            listen_addr: env::var("RUST_EDGE_LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".into()),
            upstream_url: env::var("OPENWA_UPSTREAM_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:3000".into()),
            dashboard_dir: PathBuf::from(
                env::var("DASHBOARD_DIST_DIR").unwrap_or_else(|_| "../dashboard/dist".into()),
            ),
            api_key: env::var("OPENWA_API_KEY").ok().filter(|s| !s.is_empty()),
            webhook_secret: env::var("OPENWA_WEBHOOK_SECRET")
                .ok()
                .filter(|s| !s.is_empty()),
            rate_limit_per_min: env::var("RUST_EDGE_RATE_LIMIT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(120),
        }
    }
}
