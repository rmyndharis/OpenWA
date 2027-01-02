use hmac::{Hmac, Mac};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::time::Duration;
use tokio::sync::mpsc;
use tracing::{error, info, warn};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WebhookJob {
    pub target_url: String,
    pub event: String,
    pub payload: serde_json::Value,
    #[serde(default = "default_retries")]
    pub max_retries: u8,
}

fn default_retries() -> u8 {
    3
}

pub fn sign_payload(secret: &str, body: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(body);
    let result = mac.finalize();
    format!("sha256={}", hex::encode(result.into_bytes()))
}

pub fn spawn_dispatcher(
    client: Client,
    secret: Option<String>,
) -> mpsc::Sender<WebhookJob> {
    let (tx, mut rx) = mpsc::channel::<WebhookJob>(1024);

    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            let client = client.clone();
            let secret = secret.clone();

            tokio::spawn(async move {
                let body = match serde_json::to_vec(&job) {
                    Ok(b) => b,
                    Err(e) => {
                        error!("failed to serialize webhook job: {e}");
                        return;
                    }
                };

                let signature = secret.as_deref().map(|s| sign_payload(s, &body));
                let attempts = job.max_retries.max(1);

                for attempt in 1..=attempts {
                    let mut req = client
                        .post(&job.target_url)
                        .header("Content-Type", "application/json")
                        .header("X-OpenWA-Event", &job.event)
                        .timeout(Duration::from_secs(10));

                    if let Some(sig) = &signature {
                        req = req.header("X-OpenWA-Signature", sig);
                    }

                    match req.body(body.clone()).send().await {
                        Ok(resp) if resp.status().is_success() => {
                            info!(
                                target = %job.target_url,
                                event = %job.event,
                                status = %resp.status(),
                                "webhook delivered"
                            );
                            return;
                        }
                        Ok(resp) => {
                            warn!(
                                target = %job.target_url,
                                attempt,
                                status = %resp.status(),
                                "webhook returned non-2xx"
                            );
                        }
                        Err(err) => {
                            warn!(
                                target = %job.target_url,
                                attempt,
                                error = %err,
                                "webhook request failed"
                            );
                        }
                    }

                    if attempt < attempts {
                        let backoff = Duration::from_millis(250 * 2u64.pow((attempt - 1) as u32));
                        tokio::time::sleep(backoff).await;
                    }
                }

                error!(target = %job.target_url, event = %job.event, "webhook exhausted retries");
            });
        }
    });

    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_signature_is_deterministic_and_prefixed() {
        let sig1 = sign_payload("my-secret", br#"{"hello":"world"}"#);
        let sig2 = sign_payload("my-secret", br#"{"hello":"world"}"#);
        assert_eq!(sig1, sig2);
        assert!(sig1.starts_with("sha256="));
        assert_eq!(sig1.len(), 7 + 64);
    }
}
