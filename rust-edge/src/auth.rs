use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug)]
struct Bucket {
    tokens: f64,
    last_refill: Instant,
}

pub struct RateLimiter {
    max_per_min: f64,
    buckets: Mutex<HashMap<String, Bucket>>,
}

impl RateLimiter {
    pub fn new(max_per_min: u32) -> Self {
        Self {
            max_per_min: max_per_min.max(1) as f64,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn allow(&self, key: &str) -> bool {
        let now = Instant::now();
        let mut map = self.buckets.lock().expect("rate limiter lock poisoned");

        // Evict stale entries occasionally to keep memory bounded
        if map.len() > 4096 {
            map.retain(|_, b| now.duration_since(b.last_refill) < Duration::from_secs(120));
        }

        let refill_rate = self.max_per_min / 60.0;
        let bucket = map.entry(key.to_string()).or_insert_with(|| Bucket {
            tokens: self.max_per_min,
            last_refill: now,
        });

        let elapsed = now.duration_since(bucket.last_refill).as_secs_f64();
        bucket.tokens = (bucket.tokens + elapsed * refill_rate).min(self.max_per_min);
        bucket.last_refill = now;

        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

pub fn verify_api_key(expected: Option<&str>, header_key: Option<&str>, auth_header: Option<&str>) -> bool {
    let Some(expected) = expected else {
        return true;
    };
    if let Some(k) = header_key {
        if constant_time_eq(k.as_bytes(), expected.as_bytes()) {
            return true;
        }
    }
    if let Some(auth) = auth_header {
        if let Some(bearer) = auth.strip_prefix("Bearer ") {
            if constant_time_eq(bearer.trim().as_bytes(), expected.as_bytes()) {
                return true;
            }
        }
    }
    false
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limiter_enforces_burst_limit() {
        let rl = RateLimiter::new(2);
        assert!(rl.allow("127.0.0.1"));
        assert!(rl.allow("127.0.0.1"));
        assert!(!rl.allow("127.0.0.1"));
        assert!(rl.allow("10.0.0.2"));
    }

    #[test]
    fn api_key_verification_supports_x_api_key_and_bearer() {
        assert!(verify_api_key(None, None, None));
        assert!(verify_api_key(Some("secret"), Some("secret"), None));
        assert!(verify_api_key(Some("secret"), None, Some("Bearer secret")));
        assert!(!verify_api_key(Some("secret"), Some("wrong"), None));
        assert!(!verify_api_key(Some("secret"), None, None));
    }
}
