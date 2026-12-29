# OpenWA Java SDK

This document describes `main`. The `minGapMs` and `maxPerHour` keys of a session's config are unreleased additions after SDK 0.22.0 and require the corresponding server changes after OpenWA 0.42.1. The `lastMessageFromMe` component of `ChatSummary`, the `isAiGenerated` component of `ChatHistoryMessage`, the `outcomeUnknown` component of `BatchError` and `messages.storeMedia` require OpenWA 0.42.1 or later. The `quietHours` key of a session's config and `reason()` on API errors require OpenWA 0.41.3 or later. The `Idempotency-Key` header on status posts (`status.sendText`, `status.sendImage`, `status.sendVideo`, `status.sendVoice`) and group creation (`groups.create`) requires OpenWA 0.40.0 or later. The optional `relink` overload on `sessions.start` requires OpenWA 0.39.0 or later. The `chat.update` webhook event name requires OpenWA 0.37.0 or later. `messages.sendAlbum` requires OpenWA 0.34.0 or later. The `deniedPermissions` component of the `auth()` response requires OpenWA 0.33.0 or later. The idempotency key overload on `messages.clickButton` requires OpenWA 0.32.0 or later, and `SessionStatsOverview.memoryUsage()` is nullable starting in OpenWA 0.32.0. The `phone` component of `ChatSummary` requires OpenWA 0.31.0 or later. The `linkPreview` key of a session's config requires OpenWA 0.30.3 or later. `messages.receipts` requires OpenWA 0.28.0 or later. `contacts.lid` requires OpenWA 0.27.1 or later. `groups.setMemberLabel`, the `match` field of `SearchQuery`, and the `thumbnailUrl` and `thumbnailBase64` components of `CustomLinkPreview` require OpenWA 0.27.0 or later. Send idempotency, webhook failure redrive, message-window filters, poll choices, last-message types, and the `event.response` webhook event name require OpenWA 0.25.0 or later. The `message.receipt` and `poll.vote` webhook event names require OpenWA 0.26.0 or later.

Official Java client for [OpenWA](https://github.com/rmyndharis/OpenWA), the
open-source WhatsApp API Gateway. OpenWA is an independent project, not
affiliated with or endorsed by WhatsApp or Meta.

Hand-written against the exact API surface (paths, DTOs, response shapes) and
unit-tested with a mock HTTP transport that asserts on the precise request URL,
method, and body — so contract drift is caught at test time. Synchronous,
Java 17+, one runtime dependency ([Gson](https://github.com/google/gson)).

## Install

**Maven**

```xml
<dependency>
  <groupId>com.rmyndharis</groupId>
  <artifactId>openwa</artifactId>
  <version>0.22.0</version>
</dependency>
```

**Gradle**

```groovy
implementation 'com.rmyndharis:openwa:0.22.0'
```

If Maven Central does not have this version yet, use the newest one from its
[version list](https://central.sonatype.com/artifact/com.rmyndharis/openwa/versions).

## Quickstart

```java
import com.rmyndharis.openwa.OpenWAClient;
import com.rmyndharis.openwa.model.CreateSessionRequest;
import com.rmyndharis.openwa.model.MessageResponse;
import com.rmyndharis.openwa.model.SendTextRequest;
import com.rmyndharis.openwa.model.SessionResponse;

OpenWAClient client = new OpenWAClient("http://localhost:2785", "owa_k1_…");

// Sessions are addressed by the UUID that create() returns, not by name. Create a session once;
// afterwards, find its id with client.sessions.list(ListSessionsQuery.builder().name("my-session").build()).
SessionResponse session = client.sessions.create(CreateSessionRequest.builder().name("my-session").build());
client.sessions.start(session.id());

// Link the account before sending: scan sessions.getQrCode (or use sessions.requestPairingCode for a number with no linked session),
// then wait for status READY. An unlinked session answers the send with 409.
MessageResponse result = client.messages.sendText(session.id(),
    SendTextRequest.builder()
        .chatId("628123456789@c.us")
        .text("Hello from the OpenWA Java SDK!")
        .build());

System.out.println(result.messageId());
```

For full control over configuration (timeout, default headers, a custom
transport), build a `ClientConfig`:

```java
import com.rmyndharis.openwa.ClientConfig;
import java.time.Duration;

OpenWAClient client = new OpenWAClient(ClientConfig.builder()
    .baseUrl("https://wa.example.com")
    .apiKey("owa_k1_…")
    .timeout(Duration.ofSeconds(15))
    .build());
```

An `OpenWAClient` keeps no per-call state, so one instance can serve every thread
when its transport can (the default one can): build one per base URL and API key
and reuse it. Each client starts its own `HttpClient`, with a selector thread and
a connection pool, so a client per request costs a thread and loses connection
reuse.

## Resources

The client exposes the same fluent resource surface as the JavaScript, Python,
and PHP SDKs:

`sessions` · `messages` · `contacts` · `groups` · `webhooks` · `chats` ·
`labels` · `channels` · `catalog` · `status` · `templates` · `health` · `search` ·
`profile` · `calls` · `media`,
plus `client.auth()`.

Deliberately not exposed, matching `docs/18-sdk-design.md`: `auth`/api-keys,
`auth/session`, `audit`, `settings`, `stats`, `automation`, `infra`, `plugins`,
the `integration` management routes, `metrics`, `mcp`, `ingress` and `docker`.
Everything else the gateway publishes is exposed; see
[the SDK overview](../README.md#coverage).

`UpdateWebhookRequest` omits null fields, so `filters(null)` leaves a
webhook's filters unchanged. To remove every filter, pass
`new WebhookFilters(List.of())` instead.

A response enum value newer than this SDK decodes to that enum's `UNKNOWN`
constant (for example `SessionStatus.UNKNOWN`) rather than `null`, so give a
`switch` over one a `default` branch. `WebhookEvent`, `ProxyType` and
`MessageDirection` are also sent in requests and have no `UNKNOWN`: an
unrecognised value there still decodes to `null`.

## Error handling

Errors are a typed, unchecked hierarchy — branch with `instanceof` or on
`.status()`:

```java
import com.rmyndharis.openwa.errors.OpenWAConflictError;
import com.rmyndharis.openwa.errors.OpenWANotFoundError;

try {
    client.messages.sendText(sessionId, body);
} catch (OpenWAConflictError e) {
    // 409 — a conflicting state: typically the engine is not ready, or a keyed send is pending or uncertain;
    // e.code() tells them apart (see Send idempotency). ALBUM_PARTIALLY_SENT: part of an album went out, so
    // check the chat instead of sending the album again
} catch (OpenWANotFoundError e) {
    // 404 — session or chat not found
}
```

| Class                           | HTTP | Meaning                                                                                 |
| ------------------------------- | ---- | --------------------------------------------------------------------------------------- |
| `OpenWAAuthError`               | 401  | Missing or invalid API key                                                              |
| `OpenWAForbiddenError`          | 403  | API key role or scope, or WhatsApp itself, refuses the call                             |
| `OpenWANotFoundError`           | 404  | Resource not found                                                                      |
| `OpenWAConflictError`           | 409  | Conflicting state, typically engine not ready, or an idempotency outcome (see `code()`) |
| `OpenWARateLimitError`          | 429  | Rate limited                                                                            |
| `OpenWANotImplementedError`     | 501  | Active engine does not support the call                                                 |
| `OpenWAServiceUnavailableError` | 503  | Could not complete now: transport failure, draining, or WhatsApp throttle or timeout    |
| `OpenWAApiError`                | —    | Any other non-2xx (carries `.status()`)                                                 |
| `OpenWATimeoutError`            | —    | Request exceeded the configured timeout; the gateway may still complete the request     |

All extend `OpenWAError` (a `RuntimeException`). 503 means the gateway could not complete the request right now: the path to WhatsApp failed, the gateway is draining or short of a dependency, or, on Baileys, WhatsApp throttled (code 429) or timed out (code 408) the request. Back off and retry later instead of at once, because repeating a throttled request straight away prolongs the throttle; a catalog 503 can persist because WhatsApp may never answer that query, and so can the 503 of deleting a channel post made before the gateway kept its server id, so bound any retry. A 429 from the global rate limiter lifts when its window expires (seconds for the per-second tier, up to an hour for the hourly tier by default), and `retryAfterSeconds()` carries its `Retry-After` header. A 429 whose `code()` is `"SEND_PACING_LIMITED"` is usually not transient: do not retry it before `retryAfterSeconds()`, which then comes from the body: a few seconds when only sends still in flight caused it, the rest of the failure breaker's cooldown (`SEND_PACING_BREAKER_COOLDOWN_MS`, 15 minutes by default) after a run of send failures, the end of the window during quiet hours, the rest of the minimum gap after the session's last send, up to an hour once the hourly cap is used up, otherwise up to the next UTC day. `reason()` names the rule that refused (`daily_cap`, `cold_daily_cap`, `breaker_open`, `quiet_hours`, `min_gap` or `hourly_cap`). `headers()` returns the response headers. A 503 does not always prove a write was never carried out: when WhatsApp timed out, the change may still have been applied, so re-read the state before repeating it. A throttle on a send or a single write was turned away before it ran, so nothing was sent or applied; a send also sent nothing when its recipient lookup failed, its connection closed before the message was written, or its media or preview image URL could not be fetched through the session's proxy. Each of these frees a keyed send's `Idempotency-Key`. A group settings update with several fields applies them one at a time, so a 503 on a later field, a throttle included, leaves the earlier ones applied; its message lists them after `already applied:`, so re-read the settings before retrying, or send one field per request. In a routed deployment a forward that fails before reaching the owner node answers 503, one that fails after the request reached it answers 502 or 504, and a 503 from the owner itself is relayed unchanged.

A `RuntimeException` or `SecurityException` thrown by a custom `HttpTransport` reaches the caller as an `OpenWAError`, with it as cause unless its messages held a URL credential or query. When a transport error's text or request holds a URL credential or query, the SDK raises a redacted copy instead, of the same class where it can (in Go, for PHP's `ConnectException` subclasses, for a Python class that cannot be built from a message, and for a JavaScript class with getters or setters, of a base type); the cause chain is kept unless it holds such a URL too.

## Receiving webhooks

A webhook configured with a secret signs each delivery in its
`X-OpenWA-Signature` header. Check it with `WebhookSignature.verify` against
the raw request body, exactly as received (a `byte[]`, or a `String` read as
UTF-8), and parse the JSON only after the check passes: a re-serialized body can
differ byte for byte and will not verify. The helper returns `false` (never
throws) for a missing, malformed or non-matching signature.
`com.rmyndharis.openwa.model.WebhookDelivery` types the parsed body.

```java
import com.google.gson.Gson;
import com.rmyndharis.openwa.WebhookSignature;
import com.rmyndharis.openwa.model.WebhookDelivery;
import java.nio.charset.StandardCharsets;

// In a servlet's doPost(request, response):
byte[] rawBody = request.getInputStream().readAllBytes();
if (!WebhookSignature.verify(rawBody, request.getHeader("X-OpenWA-Signature"), secret)) {
    response.setStatus(401);
    return;
}
WebhookDelivery delivery =
    new Gson().fromJson(new String(rawBody, StandardCharsets.UTF_8), WebhookDelivery.class);
// Route on delivery.event() and deduplicate on delivery.idempotencyKey() (headers are unsigned).
```

The signature covers the raw JSON body only (not `X-OpenWA-*` headers, which
are unsigned) and carries no timestamp, so a captured delivery still verifies
when it is sent again. Always deduplicate on `delivery.idempotencyKey()` and
route on `delivery.event()` from the verified JSON payload rather than trusting
the unsigned `X-OpenWA-Idempotency-Key` or `X-OpenWA-Event` headers: the
gateway's own retries and an operator's redrive of a failed delivery reuse
`delivery.idempotencyKey()`, so a key you have already handled is the same event
arriving again.

## Reliability & security

- **Use HTTPS in production.** The API key is sent as `X-API-Key` on every
  request and is bearer-equivalent — never send it over plaintext `http://`
  outside local development.
- **No automatic retries.** A failed request throws immediately; wrap calls in
  your own backoff if you need retries (especially for `429`). Inject a custom
  `HttpTransport` for retry or observability middleware.
- **Redirects are never followed.** A `3xx` surfaces as an `OpenWAApiError`
  rather than being followed, so the API key is never re-sent to a redirect
  target.
- **Default per-request timeout** is 30 s (configurable). It bounds the whole
  exchange, response body included, so raise `timeout` for large
  `messages.media` or `status.media` downloads over a slow link. Path segments
  (chat / message ids) are percent-encoded; a base-URL path prefix (e.g. behind
  a proxy at `/v1`) is preserved.
- **Empty and dot ids are refused.** An empty, `.` or `..` id throws
  `IllegalArgumentException` and nothing is sent, so a proxy that resolves dot
  segments cannot turn the call into one on the parent resource. So does an id
  with a `.` or `..` part between slashes, such as `../x`: sent as `..%2Fx`, it
  would reach another route behind a proxy that decodes `%2F` before it resolves
  dot segments. The raw `request*` methods refuse a `.` or `..` segment the same
  way (also after an encoded slash), and a path
  that does not begin with `/`, but send an empty one (a trailing slash) as
  written.

## Development

```bash
cd sdk/java
mvn -B verify        # compile + run the full test suite
```

Tests inject a recording `HttpTransport` and assert on the exact path — so the
regression that would ship a broken `messages/text` path (the real path is
`messages/send-text`) can never recur silently.

## Releasing

Publishing to Maven Central is done by the
[`java-sdk-release.yml`](../../.github/workflows/java-sdk-release.yml) workflow,
which deploys with `mvn -B -Prelease deploy`. The `release` profile attaches the
sources/javadoc jars, GPG-signs every artifact, and auto-publishes via the
Sonatype Central Publishing plugin — a plain `mvn verify` never runs any of it.

One-time setup (repository secrets):

- `MAVEN_CENTRAL_USERNAME` / `MAVEN_CENTRAL_PASSWORD` — the two halves of a
  Sonatype Central Portal user token for the verified `com.rmyndharis`
  namespace.
- `GPG_PRIVATE_KEY` — ASCII-armored signing key.
- `GPG_PASSPHRASE` — passphrase for that key.

A `verify` job runs the tests with none of them. The `publish` job that follows
checks all four secrets before it builds anything, and a missing one **fails
the run**. That is deliberate: skipping the deploy and reporting green is
indistinguishable from a real release in the run list, so configure the secrets
before tagging rather than tagging to see what happens.

Cutting a release:

1. Bump `<version>` in `pom.xml` and land it on `main`.
2. If this release targets a new gateway version, push the server tag `vX.Y.Z`
   alone first and wait for `release.yml` (`verify-published`) to pass. Then tag
   the commit `java-sdk-v<version>` (e.g. `java-sdk-v0.22.0`) and push that tag
   in its own `git push origin java-sdk-v<version>` command. The SDK has its own
   version line; the monorepo's `v*` tags are the app version and never trigger
   an SDK publish.
3. The workflow builds, signs, and publishes; Central syncs within a few hours.

## Send idempotency

The example below requires SDK 0.6.0 or later and OpenWA 0.25.0 or later. SDK 0.5.1 does not expose this per-send key argument.

Supply a unique caller-owned key for one logical send and reuse it when retrying that same call. Keys contain 1-255 visible ASCII characters; unrelated calls must use different keys. The SDK forwards the key without changing its retry policy or generating one automatically.

```java
client.messages.sendText(sessionId, new SendTextRequest("628123@c.us", "Hello"), "order-123");
```

The gateway supports text, image, album, video, audio, document, sticker, location, contact, template, poll, reply, forward and `clickButton` sends, as well as status posts (`status.sendText`, `status.sendImage`, `status.sendVideo`, `status.sendVoice`) and `groups.create`. Completed calls replay their response; a 409 with the error `code` `IDEMPOTENCY_KEY_IN_PROGRESS` means the first request is still running, so retry with the same key later; a 409 `IDEMPOTENCY_OUTCOME_UNKNOWN` means the action may have completed, so check the chat, status, or groups list and, if it did not arrive, retry with a new key (the `code` tells them apart from the 409 for a session that is not connected). A changed request with the same key returns 422. The gateway retains keys for 24 hours. Bulk and product operations have no such guarantee. Omit the key to preserve existing behavior.
