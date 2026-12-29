# rmyndharis-openwa

This document describes `main`. The `minGapMs` and `maxPerHour` keys of a session's config are unreleased additions after SDK 0.22.0 and require the corresponding server changes after OpenWA 0.42.1. The `lastMessageFromMe` key of a chat summary, the `isAiGenerated` key of a message in the chat history, the `outcomeUnknown` key of a failed batch result and `messages.store_media` require OpenWA 0.42.1 or later. The `quietHours` key of a session's config and `.reason` on API errors require OpenWA 0.41.3 or later. The `Idempotency-Key` header on status posts (`status.send_text`, `status.send_image`, `status.send_video`, `status.send_voice`) and group creation (`groups.create`) requires OpenWA 0.40.0 or later. The optional `relink` argument on `sessions.start` requires OpenWA 0.39.0 or later. The `chat.update` webhook event name requires OpenWA 0.37.0 or later. `messages.send_album` requires OpenWA 0.34.0 or later. The `deniedPermissions` key of the `auth()` response requires OpenWA 0.33.0 or later. The `idempotency_key` parameter on `messages.click_button` requires OpenWA 0.32.0 or later, and `SessionStatsOverview.memoryUsage` is optional starting in OpenWA 0.32.0. The `phone` key of a chat summary requires OpenWA 0.31.0 or later. The `linkPreview` key of a session's config requires OpenWA 0.30.3 or later. `messages.receipts` requires OpenWA 0.28.0 or later. `contacts.lid` requires OpenWA 0.27.1 or later. `groups.set_member_label`, the `match` key of the search query, and the `thumbnailUrl` and `thumbnailBase64` keys of `CustomLinkPreview` require OpenWA 0.27.0 or later. Send idempotency, webhook failure redrive, message-window filters, poll choices, last-message types, and the `event.response` webhook event name require OpenWA 0.25.0 or later. The `message.receipt` and `poll.vote` webhook event names require OpenWA 0.26.0 or later.

Official Python SDK for [OpenWA](https://github.com/rmyndharis/OpenWA), the open-source WhatsApp API Gateway. OpenWA is an independent project, not affiliated with or endorsed by WhatsApp or Meta.

A synchronous client built on [httpx](https://www.python-httpx.org/), with bundled type hints (PEP 561).

## Install

```bash
pip install rmyndharis-openwa
```

Requires Python 3.9+. The importable module is `openwa`.

## Usage

```python
from openwa import OpenWAClient

client = OpenWAClient(
    base_url="https://your-gateway.example.com",
    api_key="owa_k1_…",
)

# Sessions are addressed by the UUID that create() returns, not by name. Create a session once;
# afterwards, find its id with client.sessions.list({"name": "my-session"}).
session = client.sessions.create({"name": "my-session"})
client.sessions.start(session["id"])

# Link the account before sending: scan sessions.get_qr_code (or use sessions.request_pairing_code for a number with no linked session),
# then wait for status "ready". An unlinked session answers the send with 409.
result = client.messages.send_text(session["id"], {
    "chatId": "628123456789@c.us",
    "text": "Hello from the OpenWA Python SDK!",
})
print(result["messageId"])
```

The client is also a context manager (it closes the underlying connection pool on exit):

```python
with OpenWAClient(base_url="…", api_key="…") as client:
    client.messages.send_text(session_id, {"chatId": "…@c.us", "text": "hi"})
```

For tests, pass an httpx transport — no global monkey-patching required:

```python
import httpx
client = OpenWAClient(base_url="…", api_key="…", transport=httpx.MockTransport(handler))
```

## Search

`GET /search` is wrapped as `client.search.search(params)`. Only `q` is required;
the rest (`match`, `sessionId`, `chatId`, `direction`, `type`, `from`, `dateFrom`,
`dateTo`, `limit`, `offset`) are optional. `dateFrom` / `dateTo` are epoch-ms.
`match` is `word` (the default) or `contains`, which needs `SEARCH_CONTAINS_ENABLED=true`
and a finished index build on the server (501 otherwise) and at least one term of 3+
characters with at most 64 characters across its terms (400 otherwise); it ranks the
1000 most recently stored matches, so `total` is at most 1000.
The active search provider (built-in DB full-text, or a plugin) answers; if none
is configured the server returns 501.

```python
res = client.search.search({"q": "invoice", "sessionId": session_id, "limit": 20})
for hit in res["hits"]:
    print(hit["snippet"], hit.get("score"))
```

`score` is provider-dependent and optional: the built-in provider on SQLite leaves it out for a key restricted
to sessions or chats, so read it with `get`.

## Messaging

> Voice notes: pass `ptt=True` inside the body dict to `send_audio` to send a real WhatsApp voice note (PTT). Supply `audio/ogg; codecs=opus` audio for reliable playback; the server defaults the mimetype to that when `ptt` is set without one.

## Errors

A non-2xx response raises a typed `OpenWAApiError` subclass — `OpenWAAuthError` (401),
`OpenWAForbiddenError` (403), `OpenWANotFoundError` (404), `OpenWAConflictError` (409),
`OpenWARateLimitError` (429), `OpenWANotImplementedError` (501), `OpenWAServiceUnavailableError`
(503) — each carrying `.status` and the parsed `.body`. A timeout raises `OpenWATimeoutError`,
though the gateway may still complete the request: retry a send only with the same `Idempotency-Key`.
503 means the gateway could not complete the request right now: the path to WhatsApp failed, the gateway
is draining or short of a dependency, or, on Baileys, WhatsApp throttled (code 429) or timed out
(code 408) the request. Back off and retry later instead of at once, because repeating a throttled
request straight away prolongs the throttle; a catalog 503 can persist because WhatsApp may never
answer that query, and so can the 503 of deleting a channel post made before the gateway kept its
server id, so bound any retry. A 429 from the global rate limiter lifts when its window
expires (seconds for the per-second tier, up to an hour for the hourly tier by default), and
`.retry_after_seconds` carries its `Retry-After` header. A 429 whose `.code` is
`"SEND_PACING_LIMITED"` is usually not transient: do not retry it before `.retry_after_seconds`,
which then comes from the body: a few seconds when only sends still in flight caused it, the rest of
the failure breaker's cooldown (`SEND_PACING_BREAKER_COOLDOWN_MS`, 15 minutes by default) after a
run of send failures, the end of the window during quiet hours, the rest of the minimum gap after the
session's last send, up to an hour once the hourly cap is used up, otherwise up to the next UTC day.
`.reason` names the rule that refused (`daily_cap`, `cold_daily_cap`, `breaker_open`,
`quiet_hours`, `min_gap` or `hourly_cap`). Every API error also exposes the response
`.headers`. A 503 does not always prove a write was never carried out: when WhatsApp timed out, the
change may still have been applied, so re-read the state before repeating it. A throttle on a send
or a single write was turned away before it ran, so nothing was sent or applied; a send also sent
nothing when its recipient lookup failed, its connection closed before the message was written, or
its media or preview image URL could not be fetched through the session's proxy. Each of these frees
a keyed send's `Idempotency-Key`. A group settings update with several fields applies them one at a
time, so a 503 on a later field, a throttle included, leaves the earlier ones applied; its message
lists them after `already applied:`, so re-read the settings before retrying, or send one field per
request. In a routed deployment a forward that fails before reaching the owner node answers 503, one
that fails after the request reached it answers 502 or 504, and a 503 from the owner itself is
relayed unchanged.

When a transport error's text or request holds a URL credential or query, the SDK raises a redacted copy instead, of the same class where it can (in Go, for PHP's `ConnectException` subclasses, for a Python class that cannot be built from a message, and for a JavaScript class with getters or setters, of a base type); the cause chain is kept unless it holds such a URL too. The request attached to an exception raised by the SDK never keeps `X-API-Key` or configured default headers.

```python
from openwa import OpenWANotFoundError

try:
    client.sessions.get("00000000-0000-0000-0000-000000000000")
except OpenWANotFoundError as e:
    print(e.status)  # 404
```

## Notes

- **Use HTTPS in production** — the API key is sent as `X-API-Key` and is bearer-equivalent.
- The SDK does **not** retry, and **never follows redirects** (so the key is never re-sent to
  a redirect target). Path segments are percent-encoded; a base-URL path prefix (e.g. behind a
  reverse proxy) is preserved.
- Escape hatch for endpoints the SDK does not wrap:
  `client.request(method, path, query=…, body=…, idempotency_key=…)`. A path with a `.` or `..` segment (also after an
  encoded slash, as in `..%2F`), or one that does not begin with `/`, raises `ValueError` before anything is sent. An id
  with a `.` or `..` part between slashes, such as `../x`, is refused the same way.
- On Python 3.9 the `TypedDict`s of `openwa.types` are meant for static type checkers: `typing.get_type_hints`
  raises `TypeError` for those whose annotations use `X | None` or `X | Y`, which that version cannot evaluate.

## Receiving webhooks

A webhook configured with a secret signs each delivery in its `X-OpenWA-Signature` header. Check it
with `verify_webhook_signature` against the raw, unparsed request body (`bytes` or `str`), exactly
as received, and parse the JSON only after the check passes: a re-serialized body can differ byte
for byte and will not verify. The helper returns `False` (never raises) for a missing, malformed or
non-matching signature. `WebhookDelivery` (in `openwa.types`) types the parsed body.

```python
import json

from flask import Flask, request
from openwa import verify_webhook_signature
from openwa.types import WebhookDelivery

app = Flask(__name__)


@app.post("/openwa/webhook")
def openwa_webhook():
    raw_body = request.get_data()
    if not verify_webhook_signature(raw_body, request.headers.get("X-OpenWA-Signature"), secret):
        return "Invalid signature", 401
    delivery: WebhookDelivery = json.loads(raw_body)
    # Route on delivery["event"] and deduplicate on delivery["idempotencyKey"] (headers are unsigned).
    return "OK", 200
```

The signature covers the raw JSON body only (not `X-OpenWA-*` headers, which are unsigned) and
carries no timestamp, so a captured delivery still verifies when it is sent again. Always
deduplicate on `delivery["idempotencyKey"]` and route on `delivery["event"]` from the verified
JSON payload rather than trusting the unsigned `X-OpenWA-Idempotency-Key` or `X-OpenWA-Event`
headers: the gateway's own retries and an operator's redrive of a failed delivery reuse
`delivery["idempotencyKey"]`, so a key you have already handled is the same event arriving again.

## Releasing

Publishing to PyPI is done by the
[`python-sdk-release.yml`](../../.github/workflows/python-sdk-release.yml)
workflow, which authenticates with **PyPI Trusted Publishing (OIDC)**. There is
no PyPI token in the workflow or in the repository secrets: PyPI mints a
short-lived credential from the GitHub OIDC token, so nothing long-lived exists
to leak or rotate.

One-time setup, required **before** the first tag — on pypi.org, open the
project's publishing settings and add a GitHub trusted publisher:

- Owner: `rmyndharis`
- Repository: `OpenWA`
- Workflow name: `python-sdk-release.yml`

There are no repository secrets to add. Until the trusted publisher exists PyPI
rejects the upload, so configure it first.

Cutting a release:

1. Bump `version` in `pyproject.toml` and land it on `main`.
2. If this release targets a new gateway version, push the server tag `vX.Y.Z`
   alone first and wait for `release.yml` (`verify-published`) to pass. Then tag
   the commit `py-sdk-v<version>` (e.g. `py-sdk-v0.22.0`) and push that tag in
   its own `git push origin py-sdk-v<version>` command.
   The SDK has its own version line; the monorepo's `v*` tags are the app
   version and never trigger an SDK publish.
3. The workflow re-runs the test suite, builds the sdist and wheel, and
   uploads. The artifacts published are the ones those tests passed against.

## Send idempotency

The example below requires SDK 0.6.0 or later and OpenWA 0.25.0 or later. SDK 0.5.1 does not expose this per-send key argument.

Supply a unique caller-owned key for one logical send and reuse it when retrying that same call. Keys contain 1-255 visible ASCII characters; unrelated calls must use different keys. The SDK forwards the key without changing its retry policy or generating one automatically.

```python
client.messages.send_text(session_id, {"chatId": "628123@c.us", "text": "Hello"}, idempotency_key="order-123")
```

The gateway supports text, image, album, video, audio, document, sticker, location, contact, template, poll, reply, forward and `click_button` sends, as well as status posts (`status.send_text`, `status.send_image`, `status.send_video`, `status.send_voice`) and `groups.create`. Completed calls replay their response; a 409 with the error `code` `IDEMPOTENCY_KEY_IN_PROGRESS` means the first request is still running, so retry with the same key later; a 409 `IDEMPOTENCY_OUTCOME_UNKNOWN` means the action may have completed, so check the chat, status, or groups list and, if it did not arrive, retry with a new key (the `code` tells them apart from the 409 for a session that is not connected). A changed request with the same key returns 422. The gateway retains keys for 24 hours. Bulk and product operations have no such guarantee. Omit the key to preserve existing behavior.

## License

MIT
