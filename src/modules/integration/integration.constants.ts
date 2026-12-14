export const INGRESS_DISPATCH_TIMEOUT_MS = 5000; // mirrors SANDBOX_HOOK_TIMEOUT_MS
export const INGRESS_SHUTDOWN_WAIT_MS = 5000;
// A take of a dead-letter row outlives any dispatch; one this old was never settled.
export const REDRIVE_CLAIM_EXPIRY_MS = 5 * 60_000;
