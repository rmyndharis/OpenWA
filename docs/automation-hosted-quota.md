# Hosted automatic reply quotas

**Hosted quota enforcement (opt-in):** a standalone deployment keeps existing autoreply
behavior when the hosted quota gate is not configured. On a shared hosted deployment set
`AUTOMATION_QUOTA_REQUIRED=true`, `AUTOMATION_QUOTA_URL` (trusted HTTPS callback) and
`AUTOMATION_QUOTA_SECRET` (32 random bytes as 64 hex characters, never customer credentials).
Every native automatic reply then requires an atomic authorization from the billing service
before entering the message send port. Unavailable, denied, unmanaged, malformed or ambiguous
authorizations suppress the reply; no retry. A confirmed pre-send refusal releases the
reservation; an uncertain send remains reserved. The callback receives only the opaque session
and reservation identifiers, not message content or phone numbers. The rules-list response
exposes a read-only `X-OpenWA-Automation-Quota` readiness signal for the hosted proxy.
On a shared engine, unowned sessions cannot use hosted automatic replies until a billing
owner is configured; ordinary manual sends and unconfigured standalone engines are unchanged.

