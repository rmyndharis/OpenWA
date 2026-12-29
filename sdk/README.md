# OpenWA SDKs

This document describes `main`. The `minGapMs` and `maxPerHour` keys of a session's config are unreleased additions after SDK 0.22.0 and require the corresponding server changes after OpenWA 0.42.1. The `lastMessageFromMe` field of a chat summary (`LastMessageFromMe` in Go), the `isAiGenerated` field of a message in the chat history (`IsAIGenerated` in Go), the `outcomeUnknown` field of a failed batch result (`OutcomeUnknown` in Go) and `messages.storeMedia` (`store_media` in Python, `Messages.StoreMedia` in Go) require OpenWA 0.42.1 or later. The `quietHours` key of a session's config and the `reason` of an API error (`Reason` in Go, `getReason()` in PHP) require OpenWA 0.41.3 or later. The `Idempotency-Key` header on status posts and group creation requires OpenWA 0.40.0 or later. The optional `relink` parameter on `sessions.start` (`Sessions.Start` in Go) requires OpenWA 0.39.0 or later. The `chat.update` webhook event name requires OpenWA 0.37.0 or later. `messages.sendAlbum` (`send_album` in Python, `Messages.SendAlbum` in Go) requires OpenWA 0.34.0 or later. The `deniedPermissions` field of the `auth()` response (`DeniedPermissions` from `Auth.Validate` in Go) requires OpenWA 0.33.0 or later. The idempotency key on `messages.clickButton` (`click_button` in Python, `Messages.ClickButton` in Go) requires OpenWA 0.32.0 or later, and `SessionStatsOverview.memoryUsage` (`MemoryUsage` in Go) is optional and omitted for non-admin or session-scoped keys starting in OpenWA 0.32.0. The `phone` field of a chat summary requires OpenWA 0.31.0 or later. The `linkPreview` key of a session's config requires OpenWA 0.30.3 or later. `messages.receipts` (`Messages.Receipts` in Go) requires OpenWA 0.28.0 or later. `contacts.lid` (`Contacts.Lid` in Go) requires OpenWA 0.27.1 or later. `setMemberLabel` (`set_member_label` in Python, `SetMemberLabel` in Go), the search `match` option, and the `thumbnailUrl` and `thumbnailBase64` fields of `customLinkPreview` require OpenWA 0.27.0 or later. Send idempotency, webhook failure redrive, message-window filters, poll choices, last-message types, and the `event.response` webhook event name require OpenWA 0.25.0 or later. The `message.receipt` and `poll.vote` webhook event names require OpenWA 0.26.0 or later.

Official client libraries for [OpenWA](https://github.com/rmyndharis/OpenWA), the
open-source WhatsApp API Gateway. OpenWA is an independent project, not
affiliated with or endorsed by WhatsApp or Meta.

All five SDKs expose **hand-written resource methods** against the exact API surface
(paths, DTOs, response shapes) and are **unit-tested with mocked HTTP transports** that
assert on the precise request URL, method, and body, so drift is caught at test time.
Wire schema types across JavaScript, Python, Go, Java, and PHP are deterministically
generated from `openapi.json` via `scripts/generate-sdk-types.mjs` and verified in CI
with `npm run check:sdk-types`, while the hand-written resource wrappers and ergonomic
domain models remain stable on top.

| Language                | Package                                      | Notes                                                       |
| ----------------------- | -------------------------------------------- | ----------------------------------------------------------- |
| JavaScript / TypeScript | [`@rmyndharis/openwa`](javascript/)          | dual ESM/CJS, bundled types                                 |
| Python                  | [`rmyndharis-openwa`](python/)               | sync (httpx), PEP 561 typed                                 |
| PHP                     | [`rmyndharis/openwa`](php/)                  | sync (Guzzle, PHP 8.1+)                                     |
| Java                    | [`com.rmyndharis:openwa`](java/)             | sync (java.net.http + Gson, Java 17)                        |
| Go                      | [`github.com/rmyndharis/OpenWA/sdk/go`](go/) | stdlib-only, context-first, injectable transport (Go 1.22+) |

## Coverage

All five SDKs expose the same fluent resource surface:

| Resource    | Methods                                                                                                                                                                                                                                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions`  | list, get, getConfig, updateConfig, getProxy, updateProxy, create, delete, start, stop, logout, forceKill, getQrCode, requestPairingCode, setOnlinePresence, stats                                                                                                                                              |
| `messages`  | list, sendText, sendImage/Video/Audio/Document/Sticker, sendAlbum, sendLocation, sendContact, sendTemplate, sendPoll, sendInteractive, reply, clickButton, forward, react, delete, editMessage, history, reactions, receipts, media, storeMedia, pin, unpin, star, votePoll, sendBulk, batchStatus, cancelBatch |
| `contacts`  | list, get, check, profilePicture, profilePictures, phone, lid, upsert, delete, block, unblock, listBlocked                                                                                                                                                                                                      |
| `groups`    | list, get, create, joinGroup, joinInfo, add/remove/promote/demoteParticipants, setSubject, setDescription, setMemberLabel, get/updateGroupSettings, leave, getPicture, setPicture, deletePicture, inviteCode, revokeInviteCode, getMembershipRequests, approveMembershipRequests, rejectMembershipRequests      |
| `webhooks`  | list, listAll, deliveryFailures, redriveDeliveryFailures, get, create, update, delete, test                                                                                                                                                                                                                     |
| `chats`     | list, markRead, markUnread, archive, pin, mute, clearMessages, delete, sendState, subscribePresence, getPresence                                                                                                                                                                                                |
| `labels`    | list, get, chats, forChat, upsert, delete, addToChat, removeFromChat _(WhatsApp Business)_                                                                                                                                                                                                                      |
| `channels`  | list, get, messages, create, delete, mute, subscribe, unsubscribe, demoteAdmin, transferOwnership _(Newsletters)_                                                                                                                                                                                               |
| `catalog`   | info, products, product, sendProduct _(WhatsApp Business)_                                                                                                                                                                                                                                                      |
| `status`    | list, fromContact, media, sendText, sendImage, sendVideo, sendVoice, delete _(Stories)_                                                                                                                                                                                                                         |
| `search`    | search _(Operator)_                                                                                                                                                                                                                                                                                             |
| `templates` | list, get, create, update, delete                                                                                                                                                                                                                                                                               |
| `profile`   | setProfileName, setProfileStatus, setProfilePicture, deleteProfilePicture _(OPERATOR)_                                                                                                                                                                                                                          |
| `calls`     | rejectCall, createLink _(OPERATOR)_                                                                                                                                                                                                                                                                             |
| `media`     | conversionStatus, convertVoice _(OPERATOR)_, convertVideo _(OPERATOR)_                                                                                                                                                                                                                                          |
| `health`    | check, live, ready                                                                                                                                                                                                                                                                                              |
| `auth`      | validate (`client.auth()`; `client.Auth.Validate` in Go)                                                                                                                                                                                                                                                        |

> ⚠️ Check the per-route **Auth** lines in the [API specification](../docs/06-api-specification.md) for the required API-key role in every SDK. The JavaScript, Python and PHP method tables in the [SDK design](../docs/18-sdk-design.md) also mark role requirements.
>
> Deliberately **not** exposed, matching `docs/18-sdk-design.md` exactly:
> `auth/api-keys` (key validation itself is the `auth` row above), `auth/session` (dashboard browser cookie sessions), `audit`,
> `settings`, `stats`, `automation`, `infra`,
> `plugins`, the `integration` management routes, `metrics`, `mcp`, `ingress`
> and `docker`. These two lists have to agree — they did not, in both
> directions, and a list that disagrees with its own design doc reads as an
> accidental omission rather than a decision.
>
> Everything else the gateway publishes is exposed. That sentence used to be an
> unqualified "all user-facing resources are", which was false for the session
> config routes and the two cross-session webhook reads until they were added.
>
> One entry in the list above is special: `mcp` is absent from the generated
> `openapi.json` itself, not just from the SDKs — `POST /mcp` is mounted directly
> on the Express adapter, outside the Nest `/api` routing the Swagger scanner
> sees, so the exporter cannot emit it. Do not hand-add it to `openapi.json`
> (`npm run openapi:check` regenerates the file and the diff fails); the route is
> documented by hand in `docs/06-api-specification.md`, and the docs-contract
> gate names `POST /mcp` as the one heading allowed outside the contract.

Every example below addresses a session by its id: the UUID that
`sessions.create()` returns, not the name passed to it. Create a session once (a
second `create` with the same name answers `409`); afterwards, find its id with
`sessions.list` filtered by `name`.

## JavaScript / TypeScript

```bash
npm install @rmyndharis/openwa
```

```typescript
import { OpenWAClient } from '@rmyndharis/openwa';

const client = new OpenWAClient({
  baseUrl: 'http://localhost:2785',
  apiKey: 'owa_k1_…',
});

const session = await client.sessions.create({ name: 'my-session' });
await client.sessions.start(session.id);
// Link the account before sending: scan sessions.getQrCode (or use sessions.requestPairingCode for a number with no linked session),
// then wait for status 'ready'. An unlinked session answers the send with 409.
const result = await client.messages.sendText(session.id, {
  chatId: '628123456789@c.us',
  text: 'Hello from the OpenWA SDK!',
});
console.log(result.messageId);
```

Errors are typed — branch with `instanceof`:

```typescript
import { OpenWANotFoundError, OpenWAConflictError } from '@rmyndharis/openwa';
try {
  await client.messages.sendText(/* … */);
} catch (e) {
  if (e instanceof OpenWAConflictError) {
    /* a conflicting state (409): typically a session not ready, or a keyed send pending or unconfirmed */
  }
}
```

> Requires Node 18+ (uses the global `fetch`). Pass a custom `fetch` to the
> client constructor to intercept or observability-wrap requests.

## Python

```bash
pip install rmyndharis-openwa
```

```python
from openwa import OpenWAClient, OpenWANotFoundError

client = OpenWAClient(
    base_url="http://localhost:2785",
    api_key="owa_k1_…",
)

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

Pass `transport=httpx.MockTransport(handler)` for testing — no global
monkey-patching required.

## PHP

```bash
composer require rmyndharis/openwa
```

```php
<?php
use OpenWA\Client;

$client = new Client([
    'baseUrl' => 'http://localhost:2785',
    'apiKey'  => 'owa_k1_…',
]);

$session = $client->sessions->create(['name' => 'my-session']);
$client->sessions->start($session['id']);
// Link the account before sending: scan sessions->getQrCode (or use sessions->requestPairingCode for a number with no linked session),
// then wait for status 'ready'. An unlinked session answers the send with 409.
$result = $client->messages->sendText($session['id'], [
    'chatId' => '628123456789@c.us',
    'text'   => 'Hello from the OpenWA PHP SDK!',
]);
echo $result['messageId'];
```

Requires PHP 8.1+ and Guzzle 7.9+ or 8.x. For testing, inject a Guzzle client whose
handler is a `MockHandler` — no global state, no network.

## Java

```xml
<dependency>
  <groupId>com.rmyndharis</groupId>
  <artifactId>openwa</artifactId>
  <version>0.22.0</version>
</dependency>
```

```java
import com.rmyndharis.openwa.OpenWAClient;
import com.rmyndharis.openwa.model.CreateSessionRequest;
import com.rmyndharis.openwa.model.MessageResponse;
import com.rmyndharis.openwa.model.SendTextRequest;
import com.rmyndharis.openwa.model.SessionResponse;

OpenWAClient client = new OpenWAClient("http://localhost:2785", "owa_k1_…");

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

Requires Java 17+. Errors are a typed, unchecked hierarchy — branch with
`instanceof OpenWANotFoundError` / `OpenWAConflictError`. For testing, inject a
custom `HttpTransport` that records the request — no network. See
[`java/README.md`](java/README.md) for the full guide.

## Go

```bash
go get github.com/rmyndharis/OpenWA/sdk/go
```

```go
import (
    "context"
    "fmt"
    "log"

    openwa "github.com/rmyndharis/OpenWA/sdk/go"
)

client, err := openwa.New("http://localhost:2785", "owa_k1_…")
if err != nil {
    log.Fatal(err)
}

ctx := context.Background()
session, err := client.Sessions.Create(ctx, openwa.CreateSessionRequest{Name: "my-session"})
if err != nil {
    log.Fatal(err)
}
if _, err := client.Sessions.Start(ctx, session.ID); err != nil {
    log.Fatal(err)
}
// Link the account before sending: scan Sessions.QRCode (or use Sessions.RequestPairingCode for a number with no linked session),
// then wait for status "ready". An unlinked session answers the send with 409.
res, err := client.Messages.SendText(ctx, session.ID, openwa.SendTextRequest{
    ChatID: "628123456789@c.us",
    Text:   "Hello from the OpenWA Go SDK!",
})
if err != nil {
    log.Fatal(err)
}
fmt.Println(res.MessageID)
```

Requires Go 1.22+. Stdlib-only, context-first. Errors are typed — match with
`errors.Is(err, openwa.ErrConflict)` or unwrap `*openwa.APIError` with
`errors.As`. Inject an `http.RoundTripper` with `openwa.WithTransport(...)` for
testing, retry, tracing, or metrics. See [`go/README.md`](go/README.md).

## Reliability & security

- **Use HTTPS in production.** The API key is sent as `X-API-Key` on every
  request and is bearer-equivalent — never send it over plaintext `http://`
  outside local development.
- **No automatic retries by default.** A failed request raises/throws
  immediately; wrap calls in your own backoff if you need retries (especially
  for `429`), and replay a send answered `503` only with the same
  `Idempotency-Key`: the message may already have gone out. The injectable
  transport (`fetch` / `transport` / `httpClient`) is the extension point for
  retry or observability middleware. The Go client is the exception: it ships an
  opt-in policy (`WithRetry(DefaultRetryPolicy())`) that retries idempotent
  requests on network errors and `429`/`5xx`, retries a `POST`/`PATCH` only on
  `429`, or on `503` when it carries an `Idempotency-Key` or the `503` carries
  `Retry-After` (never after a network error), never retries a send-pacing `429`
  (`code: "SEND_PACING_LIMITED"`), honors `Retry-After`, and rewinds request
  bodies; it is still off unless you ask for it. A `409` whose `code` is
  `"ENGINE_PAGE_RELOADING"` (whatsapp-web.js, while WhatsApp Web reloads its
  page) is safe to repeat: wait the error's retry-after seconds and repeat the
  request, for up to a few minutes. No client retries it by default.
- **Webhook signatures.** Every SDK verifies a delivery's `X-OpenWA-Signature`
  against the raw request body: `verifyWebhookSignature` (JavaScript),
  `verify_webhook_signature` (Python), `VerifyWebhookSignature` (Go),
  `WebhookSignature.verify` (Java) and `WebhookSignature::verify` (PHP). The
  JavaScript, Python, Go and Java SDKs also type the delivery body as
  `WebhookDelivery`. Because `X-OpenWA-*` delivery headers are unsigned and the
  HMAC signature covers only the raw JSON body (with no timestamp), always
  route on `delivery.event` and deduplicate on `delivery.idempotencyKey` read
  from the verified JSON body, not from `X-OpenWA-Event` or
  `X-OpenWA-Idempotency-Key` headers. The gateway's retries and redrives reuse
  the same payload `idempotencyKey`.
- **Redirects are never followed.** A `3xx` surfaces to the caller rather than
  being followed, so the API key is never re-sent to a redirect target.
- **Default timeout** is 30s (configurable). `0` turns it off in the JavaScript,
  Python and PHP clients; the Go client reads `0` as the 30s default and the Java
  builder refuses it. The JavaScript, PHP, Go and Java clients bound the whole call,
  response body included, except PHP on Guzzle 7's stream handler (below). The
  Python client's is per network operation (connect, read, write, pool), so a
  response that keeps trickling bytes is not cut off. On PHP, Guzzle 7's stream
  handler (a host without `ext-curl`) bounds each wait instead of the whole call:
  the wait for the response headers and each silence in the body, which can last
  up to about twice the `timeout`. A body that keeps trickling bytes is therefore
  not cut off. There a `0` still leaves PHP's `default_socket_timeout` (60s by
  default) before the response headers, and that wait ends with a Guzzle
  exception, not `OpenWATimeoutException`; see the PHP README. A timeout ends the
  wait, not the call: the gateway may still complete the request, so retry a send
  only with the same `Idempotency-Key` and re-read state before repeating any other
  write. Path segments (chat / message ids) are percent-encoded; a base-URL path
  prefix (e.g. behind a proxy at `/v1`) is preserved.

## Development

```bash
# JavaScript
cd sdk/javascript && npm test && npm run build && npm run smoke
# Python
cd sdk/python && python -m pytest -q
# PHP
cd sdk/php && composer install && ./vendor/bin/phpunit
# Java
cd sdk/java && mvn -B verify
# Go
cd sdk/go && go test -race ./... && go vet ./...
```

Each test suite mocks the HTTP layer and asserts on the exact path, so the
regression that originally shipped a broken `messages/text` path (the real path
is `messages/send-text`) can never recur silently.

## Releasing

When shipping SDK releases that target a new gateway release, always push the
server tag `vX.Y.Z` alone first and confirm `.github/workflows/release.yml`
completes green through `verify-published`, then push each changed SDK tag
individually (one tag per `git push origin <tag>`).
