# 06 - API Specification

## 6.1 API Overview

### Base URL

Every REST route is mounted under the global `api` prefix:

```
http://<host>:2785/api
```

For local development that is `http://localhost:2785/api`; behind a reverse proxy substitute your public origin (the `/api` prefix is unchanged).

### Authentication

A global API-key guard protects every route unless it is explicitly marked **public** (`@Public()`). Send the key in the `X-API-Key` header:

```http
X-API-Key: owa_k1_your-api-key-here
```

> **Auth is header-only (never in a URL).** A query-parameter API key is **not** accepted anywhere. REST routes take the key via the `X-API-Key` header or `Authorization: Bearer <key>` (`X-API-Key` wins when both are sent); the WebSocket (Socket.IO) handshake — see §6.5 Real-time API — accepts it only via the handshake `auth.apiKey` field or the `X-API-Key` header. The former `?apiKey=` query fallback was **removed** (it leaked the credential into proxy/access logs). Never put the key in a URL.

Three kinds of route are public and take no API key. The metrics endpoint authenticates with `Authorization: Bearer <METRICS_TOKEN>` instead. The ingress routes (`/api/ingress/:pluginId/:instanceId/*`) verify each delivery with the route's own provider scheme (an HMAC signature or token; see §6.4.17). The health routes (`/api/health`, `/api/health/live`, `/api/health/ready`) and `GET /api/infra/health` take no credential at all.

### Common Headers

```http
X-API-Key: owa_k1_your-api-key      # required on every non-public REST route
Content-Type: application/json       # required on requests with a JSON body
```

`Content-Type: application/json` is only needed when sending a body. There is no required `Accept` or `X-Request-ID` header.

### Roles & Authorization

API keys carry one of three roles, ordered by privilege:

| Role       | Rank | Can do                                                                                                                               |
| ---------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `viewer`   | 1    | Read-only routes (no `@RequireRole`, or routes that only need a valid key)                                                           |
| `operator` | 2    | Everything a viewer can, plus write/action routes guarded by `@RequireRole(OPERATOR)` (send messages, group/contact mutations, etc.) |
| `admin`    | 3    | Everything, plus admin-only routes guarded by `@RequireRole(ADMIN)` (API-key management, settings)                                   |

`@RequireRole(role)` enforces a **minimum** role using the hierarchy `VIEWER < OPERATOR < ADMIN`: a key satisfies the guard if its own rank is ≥ the required rank (so an `admin` key passes an `OPERATOR`-guarded route). A route with no `@RequireRole` accepts any valid key, including `viewer`. A key whose role is below the requirement gets `403 Forbidden`; a missing or invalid key gets `401 Unauthorized`.

A key may additionally be scoped to specific sessions (`allowedSessions`) and/or source IPs (`allowedIps`). The scope/IP check runs in the guard **before** any role check, so a request outside that scope is rejected with `403` even if the role would otherwise allow it. `401` is kept for a missing, unknown, revoked or expired key.

A key may also be restricted to selected chats (`allowedChats`: group `<id>@g.us`, contact `<phone>@c.us` or `<lid>@lid`, or a bare phone number, which is stored as `<phone>@c.us`), at most 2000 entries. An empty or absent list leaves the key unrestricted. A chat-restricted key is **denied by default**: it may call only routes marked as chat-scoped, and every other route (webhooks, automation, status, channels, key management, and any route added later) answers `403 "API key is restricted to selected chats"` after the role check. The chat-scoped routes are the message sends (text, template, image, video, audio, document, location, contact, sticker, poll, reply, click-button, forward, bulk and `send-product`), react, edit, delete, pin, unpin, star and vote-poll, and the history, reactions, receipts and media of one chat; the chat actions (read, unread, archive, mute, pin, delete, typing, clearing a chat's messages) and a chat's presence (subscribe and read); one contact's read, profile picture, phone lookup, update, delete, block and unblock routes; one group's detail, settings, subject, description, member label, leave and picture routes; the label routes that address a chat; and the session's own detail (`GET /api/sessions/:sessionId`), which names no chat. On a chat-scoped route, every chat id the request names (a `:chatId` / `:groupId` / `:contactId` path param, `?chatId=`, a body `chatId` / `fromChatId` / `toChatId`, and each `messages[].chatId` of a bulk send) must be inside the allowlist, or the request answers `403 "API key not authorized for this chat"`; a contact entry also matches its mapped `@lid` form, and the reverse. Scope a key by the number WhatsApp holds for the contact, which `GET .../contacts/check/:number` returns: a key scoped to another spelling of that number (a Brazilian mobile with or without its ninth digit) can send to it, but reads neither the contact's replies nor the rows of its own sends, which are stored under the number WhatsApp holds. The match follows the mappings WhatsApp has reported to the gateway, from any session: a `<lid>@lid` entry also admits the phone number that lid is currently mapped to, even after WhatsApp gives that number to someone else, and a phone entry admits every `@lid` currently mapped to its number, including the lid of an earlier holder, so remove an entry once its number changes hands. While the database cannot be read, the match falls back to the gateway's in-memory mappings, which do not see a mapping another gateway node of the same deployment has changed since: a key limited to a number whose privacy id was re-mapped there keeps reaching the chat of that id until the database answers again. When an engine report (a pairing WhatsApp sends with a message, a contact or history sync or a group's members, or confirms on request, and a whatsapp-web.js send's recipient lookup) gives a privacy id a number the gateway did not already hold for that id, and the table maps the number to another reported id, the gateway logs a warning and writes a WARN audit row, `phone_second_lid_reported`, naming the number and both ids. The row is filed under the session that made the report, so only keys that may read that session's audit rows see it; review the keys that name either id or the number. A pair is reported at most once in 10 minutes while it is among the last 2000 pairs reported. Pairs the table already held are not reported, those from before this release included, except that an id the gateway no longer holds in its mapping cache (`LID_MAPPING_CACHE_MAX`) counts as new: on a table larger than the cache, a pair can be reported again when either id is reported again after a restart or 10 minutes later. The warning is best effort: while the database fails, a report whose write and whose check both fail can go unreported. The chat, group, contact and label-chat list routes (`GET /api/sessions/:sessionId/chats`, `/groups`, `/contacts` and `/labels/:labelId/chats`) return only the allowed entries, filtered before paging. `GET /api/search` with the built-in provider narrows its hits to the allowed chats before `limit`/`offset`/`total` apply, and an optional `?chatId=` must name an allowed chat. Plugin providers return `403` for these keys before the worker is invoked; set `SEARCH_PROVIDER=builtin-fts` to enable scoped search. `GET /api/sessions/:sessionId/groups/:groupId` and its `GET`/`PUT .../settings` admit a group inside the allowlist and answer `403` for any other. On `GET /api/sessions/:sessionId/messages` such a key must pass `?chatId=`; omitting it answers `403`. A `quotedMessageId` is refused with `403` everywhere except the reply route, which binds the quote to the chat it sends into. The `/events` WebSocket admits chat-restricted keys and delivers only chat events inside their allowlist. Whenever the gateway expands a chat for chat-restricted delivery (Redis fan-out on, or a chat-restricted socket connected to the node), a chat's other identity comes from the table as it was read up to 5 seconds earlier when that read found one: a mapping that arrives can be seen up to 5 seconds late, and after a mapping is removed or moved, events of that chat can keep reaching sockets restricted to the old identity for up to 5 seconds (see [13 - Horizontal Scaling](./13-horizontal-scaling.md)). MCP tools enforce the same chat fence, filter list results before paging, and refuse tools without chat-scoped authorization. The Bull Board queue dashboard still refuses chat-restricted keys with `403`.

A key may also be limited by a **capability blocklist** (`deniedPermissions`). This is the opposite of an allowlist: an empty or absent list blocks nothing, and the key keeps everything its role and scopes allow — exactly as before this field existed. Each entry turns off routes tagged with that capability. Authenticated routes without capability metadata fail closed for a restricted key; only public routes and explicitly capability-agnostic self-checks (`POST /api/auth/validate` and the dashboard browser-session endpoints) bypass classification. The vocabulary, grouped: messages (`messages:read`, `messages:send`, `messages:edit`, `messages:delete`, `messages:moderate`), chats (`chats:read`, `chats:manage`), contacts (`contacts:read`, `contacts:write`), groups (`groups:read`, `groups:manage`, `groups:invite`), sessions (`sessions:read`, `sessions:create`, `sessions:lifecycle`, `sessions:pair`, `sessions:config`, `sessions:proxy`), labels (`labels:read`, `labels:write`), profile (`profile:write`), catalog (`catalog:read`, `catalog:write`, `catalog:send`), templates (`templates:read`, `templates:write`), webhooks (`webhooks:read`, `webhooks:write`), automation (`automation:read`, `automation:write`), channels (`channels:read`, `channels:write`), status (`status:read`, `status:send`, `status:delete`), media (`media:convert`), calls (`calls:manage`), search (`search:read`), events (`events:read`), audit (`audit:read`), stats (`stats:read`), settings (`settings:read`), infra (`infra:read`, `infra:write`), plugins (`plugins:read`, `plugins:write`), integrations (`integrations:manage`) and API keys (`apikeys:manage`). A blocked route answers `403 "API key is blocked from this capability (<capability>)"` after the role check. A route that touches several surfaces is refused when **any** of them is blocked. Forwarding needs `messages:send` and `messages:read`, since it hands a stored message to another chat, and a send that names a `quotedMessageId` needs `messages:read` as well, since it copies the quoted message into the chat it sends to; a reply does not, as its quote resolves inside that chat. Sending a template (`send-template`) needs `messages:send` and `templates:read`, since it reads the stored template before sending. Blocking `events:read` refuses the `/events` WebSocket handshake; accepted subscriptions are also filtered per event (`session.qr` needs `sessions:pair`, message events need `messages:read`, and so on). Webhook create/update applies the same event check, including wildcard expansion. `POST /mcp` and the Bull Board refuse any key with a non-empty list (`403`), because those surfaces are not capability-classified. Infrastructure import/export and the plugin lifecycle writes require a key with no session scope, chat scope, or blocked capability. Integration-instance management, redrive and the per-session plugin config refuse a key with a blocked capability, and fence a session-scoped key to its own sessions themselves. A capability-restricted ADMIN may manage API keys when `apikeys:manage` remains available, within its own limits (see 6.4.9 API Keys): a key it creates inherits every capability blocked on the caller, and its `allowedIps` and `expiresAt` unless the request names narrower ones; an update, revoke or delete is refused with `403` unless the target already blocks all of those capabilities and stays within the caller's IP list and expiry; and the caller cannot change its own blocklist or loosen its own IP list or expiry. The list therefore can only narrow, never widen. An `admin` key with a non-empty list stops counting as a usable admin for the last-admin invariant, so setting one on the only remaining usable admin answers `409`.

### API-Key Lifecycle

OpenWA seeds an initial admin key on first run: `API_MASTER_KEY` when it is set, otherwise a generated key. Either is written to `data/.api-key` (or `/app/data/.api-key` in Docker); the startup log prints a generated key once and never an `API_MASTER_KEY`. Use it to mint scoped, lower-privilege keys for integrations. Full key creation, listing, rotation, and revocation are documented under the auth resource in **§6.4.9 (API Keys)**.

## 6.2 Response Format

> **OpenWA returns the raw handler payload directly — there is NO `{ success, data, meta }` envelope.** A resource route returns the resource object as-is; a list route returns a **bare JSON array**. Read fields directly (`response.id`, not `response.data.id`).

### Success Response

A successful request returns the resource (or array) exactly as the handler produced it:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "my-session",
  "status": "ready"
}
```

List endpoints return a bare array (some paginated list routes instead return a small wrapper such as `{ "messages": [...], "total": 42 }` — the per-endpoint docs state the exact shape):

```json
[
  { "id": "…", "name": "session-a" },
  { "id": "…", "name": "session-b" }
]
```

Session `status` wire values are **lowercase**: `created | initializing | qr_ready | authenticating | ready | disconnected | action_required | failed`.

### Error Response

Errors use the NestJS default shape, published in `openapi.json` as the `ErrorResponse` schema, unless a route defines its own error body: the readiness probe's `503`, the plugin ingress and the `/mcp` endpoint (whose transport refusals, including the `405` for `GET` and `DELETE`, carry a JSON-RPC error body) answer in the shape described with the route. The HTTP status is on the status line and mirrored in `statusCode`:

```json
{
  "statusCode": 404,
  "message": "Session with id '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a' not found",
  "error": "Not Found"
}
```

A few refusals add a stable machine-readable `code`, so a client can branch without parsing `message`:

| `code`                              | Status | Meaning                                                                                                                                              |
| ----------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SESSION_NAME_TEARDOWN_PENDING`     | `409`  | The previous session's credential teardown under that name is still in flight; retry once it settles                                                 |
| `SESSION_CREDENTIALS_ON_OTHER_NODE` | `409`  | Local credentials are absent on a node with `NODE_URL` set and another node (or a pre-0.39.0 pairing) holds them; pass `relink=true` to re-pair here |
| `SESSION_CREDENTIALS_SUPERSEDED`    | `409`  | Local credentials differ from the credential fingerprint recorded at the session's last `READY` on another node; start it on the node that paired it |
| `SESSION_STOP_INCOMPLETE`           | `502`  | The engine did not confirm the stop; retryable                                                                                                       |
| `SESSION_LOGOUT_INCOMPLETE`         | `502`  | The engine did not confirm the logout; retryable                                                                                                     |
| `SESSION_FORCE_KILL_INCOMPLETE`     | `502`  | The engine did not confirm the force-kill; its process may still be running                                                                          |
| `SEND_PACING_LIMITED`               | `429`  | Send pacing refused the send; the body also carries `reason` (the rule) and `retryAfterSeconds`                                                      |
| `ENGINE_PAGE_ERROR`                 | `500`  | whatsapp-web.js: WhatsApp Web rejected the operation in the page; the body also carries `pageError` and, when the page could read it, `build`        |
| `ENGINE_PAGE_RELOADING`             | `409`  | whatsapp-web.js: WhatsApp Web is reloading its page; the request is safe to repeat, and the body also carries `retryAfterSeconds`                    |
| `RESTART_DATABASE_NOT_STARTED`      | `409`  | The built-in PostgreSQL the restart starts did not start; nothing was stopped, and a configuration saved since boot was put back                     |
| `RESTART_ALREADY_RUNNING`           | `409`  | Another restart request is running, or the server is already restarting                                                                              |
| `IMPORT_ALREADY_RUNNING`            | `409`  | Another data import is in progress                                                                                                                   |
| `IMPORT_WOULD_ORPHAN_ENGINES`       | `409`  | The backup lacks sessions running, starting or waiting to relaunch here; retry with `stopOrphans=true` or `force=true`                               |
| `IMPORT_NESTED_TRANSACTION`         | `409`  | Another database transaction is open on the connection; retry with no other data operation in flight                                                 |
| `IMPORT_SESSION_DELETE_RUNNING`     | `409`  | On PostgreSQL, a session is being deleted, or the database stayed held past the lock wait; retry once it has ended                                   |
| `EXPORT_IN_PROGRESS`                | `409`  | A data export is in progress; retry the import, or start the next export, after it finishes                                                          |
| `IMPORT_TOO_LARGE`                  | `413`  | The backup is more than this process can restore, or above 25 MiB from a caller the route refuses                                                    |
| `EXPORT_STOPPED`                    | `503`  | The gateway stopped before the export sent its first byte; export again once it is back                                                              |
| `IMPORT_STOPPED`                    | `503`  | The gateway stopped during a SQLite restore, which was rolled back; restore again once it is back                                                    |
| `EXPORT_NO_ROOM_FOR_SNAPSHOT`       | `507`  | A SQLite database not in WAL mode is exported from a copy, and the volume has no room for it                                                         |
| `IDEMPOTENCY_KEY_INVALID`           | `400`  | The `Idempotency-Key` header is not 1-255 visible ASCII characters                                                                                   |
| `IDEMPOTENCY_KEY_REUSED`            | `422`  | The key was already used for another route or body                                                                                                   |
| `IDEMPOTENCY_KEY_IN_PROGRESS`       | `409`  | The first request with this key is still running; retry later with the same key                                                                      |
| `IDEMPOTENCY_OUTCOME_UNKNOWN`       | `409`  | A failure may have sent the message; check the chat before sending again with a new key                                                              |
| `ALBUM_PARTIALLY_SENT`              | `409`  | `send-album` failed after the album header went out; the body carries `albumId` and `sent`. Check the chat; do not resend the whole album            |
| `POLL_OPTION_NOT_FOUND`             | `400`  | None of the option texts match the poll; the body also carries `validOptions`, the texts it offers                                                   |
| `NO_MEDIA`                          | `400`  | The message has no file to fetch, so a repeat gets the same answer. The `400` of a session that is not started has no `code`                         |
| `MEDIA_GONE`                        | `404`  | The message is there, and WhatsApp no longer has its file, nor does the phone                                                                        |
| `REFUSED_BY_SETTING`                | `422`  | A setting of the gateway refuses the request, so a repeat gets the same answer; the body also carries `setting`, its name                            |

`ENGINE_PAGE_RELOADING` on a channel delete or a channel unsubscription does not rule out that the call was applied before the reload cut it. A repeated delete or unsubscription of what the first attempt already removed answers `403`.

Validation failures (`statusCode: 400`) return `message` as an **array** of field-level strings, with `error: "Bad Request"`, when field detail is enabled: by default outside production, or anywhere with `VALIDATION_ERROR_DETAIL=true`. Under `NODE_ENV=production` (the Docker image, compose and Helm default) detail is off unless that variable is set, and the body is only `{ "statusCode": 400, "message": "Bad Request" }`. Clients should accept `message` as either a string or an array of strings. A global `ValidationPipe` runs with `whitelist` + `forbidNonWhitelisted`, so any request-body field not declared on the DTO is rejected with `400`. A field documented as a string refuses a JSON boolean or object with `400` instead of turning it into text (a JSON number is still converted to its decimal string), a field documented as a list refuses a JSON object with `400` instead of reading it as an empty list, and a body that nests objects or arrays more than 100 levels deep is refused with `400`. A request whose path or query string contains `%00`, or whose body holds a NUL character (U+0000) in any string, is refused with `400` before the route runs. The body check does not cover three routes: `POST /api/infra/import-data` accepts a backup holding one and drops it from the stored text listed below and from template names, bodies, headers and footers and automation-rule names and replies, so a SQLite backup with a NUL there restores on PostgreSQL, the ingress route (`/api/ingress/:pluginId/:instanceId/:path`) reads its body raw and hands it to its plugin as delivered, and `POST /mcp` runs outside the Nest pipe chain, so a NUL in its tool input gets an in-band `BadRequestException` tool error instead of a `400`. Message text, captions, chat and contact names, media types and the account's own profile name received from WhatsApp, and dead-letter errors, are stored without NUL characters.

### General Error Codes

| HTTP Status | Meaning               | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`       | Bad Request           | DTO validation failed, unknown body field, a NUL character in the URL or (outside the import, ingress and MCP routes) the body, or a business precondition not met (e.g. session not active, media over cap)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `401`       | Unauthorized          | Missing/invalid/expired/revoked `X-API-Key` (or `METRICS_TOKEN` for metrics)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `403`       | Forbidden             | A valid key refused by its `allowedIps` (a blocked or undeterminable source IP) or used outside its `allowedSessions` scope, a key whose **role** is below the route's `@RequireRole` requirement, or a key with `allowedChats` that calls a route that is not chat-scoped, names a chat outside its allowlist, or sends a `quotedMessageId` outside the reply route (see Roles & Authorization); or WhatsApp itself refused an otherwise well-formed operation (for example a group write without admin rights), in which case the key is fine and each route's Errors line names the refusal; or, on an ingress `GET` verification challenge, the `verifyToken` did not match                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `404`       | Not Found             | The addressed resource (session, message, webhook, batch, …) does not exist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `409`       | Conflict              | A uniqueness constraint was violated (e.g. duplicate name); a credential teardown for the same session name is still in flight on `start`/`delete` (retryable; body carries `code: 'SESSION_NAME_TEARDOWN_PENDING'`); or, on routes that reach a WhatsApp engine, the engine exists but is not ready yet (retryable; each route section carries the exact wording); or, on a multi-node deployment, another node currently owns the session's live engine (retryable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `413`       | Payload Too Large     | The request body exceeds `BODY_SIZE_LIMIT`, or base64 or downloaded media exceeds the media byte cap (see §6.3), or the declared `Content-Length` is malformed (without `Transfer-Encoding`) or larger than the in-flight body budget, or the caller's share of it, could ever admit (not retryable, no `Retry-After`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `415`       | Unsupported Media     | The request has a body carrying a `Content-Encoding` other than `identity`; compressed request bodies are not accepted, as the aggregate body cap counts wire bytes. On the ingress route, also a body in a content type no parser reads (only `application/json` and `application/x-www-form-urlencoded` are read); that answer is the plain-text body `unsupported ingress content type`, not the JSON error shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `429`       | Too Many Requests     | A rate limit was exceeded: the per-client-IP tiers, the ingress per-instance limit, the concurrent bulk batch cap, or send pacing (body carries `code: 'SEND_PACING_LIMITED'`, `reason` and `retryAfterSeconds`); honor `Retry-After` when present                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `500`       | Internal Server Error | Send failed at the WhatsApp engine or an unexpected server error; when WhatsApp Web itself threw during a whatsapp-web.js send or status post, the body carries `code: 'ENGINE_PAGE_ERROR'`, `pageError` (`name`, `message`) and, when the page could read it, the WhatsApp Web `build`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `501`       | Not Implemented       | The operation is not supported by the active engine (see the capability matrix, docs/29)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `502`       | Bad Gateway           | An engine transport failure (e.g. a dead Baileys socket; retryable), an upstream component returned something unusable (not retryable; each route section carries the exact wording), or, on a multi-node deployment, forwarding a session-scoped request to its owner node failed after the request may already have been sent, so a non-idempotent call must not be replayed blindly (see docs/13)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `503`       | Service Unavailable   | A dependency or the session is not ready (boot draining or shutdown teardown, a datastore down, the engine reconnecting, a media `url` fetch through the session's egress proxy failing before any response, whether the proxy or the target is at fault), a database could not serve the request (it could not be reached, refused or dropped the connection, was starting up or had no connection left, was read-only or out of disk space or memory, or failed with an I/O error, PostgreSQL canceled a statement past `DATABASE_STATEMENT_TIMEOUT_MS`, as one waiting for a lock another gateway's data import holds, PostgreSQL aborted a transaction on a deadlock, or the SQLite file was locked or unusable), or WhatsApp did not answer an engine operation within its deadline, or, on Baileys, answered it with a throttle (code 429) or timeout (code 408); retryable, after a backoff for a throttle, except that a write which timed out waiting for WhatsApp, or whose database failed after it acted, may still have been applied, so a non-idempotent call must not be replayed blindly (treat a `503` on a write as outcome-unknown unless the route section says repeating it is safe). On a multi-node deployment a forward that fails before reaching the owner node answers `503` and was not carried out (see docs/13); a `503` from the owner itself is relayed unchanged and keeps that route's meaning. Also answered, with `Retry-After`, when too many request bodies are in flight at once |
| `504`       | Gateway Timeout       | An upstream the gateway waits on did not answer in time: on a multi-node deployment, the owner node did not answer a forwarded session-scoped request within `SESSION_PROXY_TIMEOUT_MS`; on `POST /sessions/{sessionId}/start` (see §6.4.1), the engine did not finish starting within its timeout, either because initialization never finished at all (WhatsApp Web, the network or the session `proxyUrl` unreachable in a way that hangs the connection, or a browser stalled mid-startup, for example under a container memory or resource limit) or, on whatsapp-web.js, because its auth poll expired after the page loaded (typically an unreachable `proxyUrl`; on Baileys an unreachable proxy does not fail the start), and the message names which. On the forwarding path the request may still have been carried out on the owner node, so a non-idempotent call must not be replayed blindly (see docs/13)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

A send whose first attempt had already run when the session left `ready`, or was running or had run when WhatsApp Web reloaded its page, answers its `409` with no `code` and says the message may or may not have been sent: check the chat before sending it again (see [Idempotent sends](#idempotent-sends)). On Baileys, a reaction, edit, delete, pin or poll vote that a replaced or stopped connection cut off says the change may or may not have been applied, and the delete of a status says the status may or may not have been removed, unless the failure proves nothing was written (an unanswered lookup, a closed socket or a WhatsApp throttle), which answers `503` and is safe to repeat.

On whatsapp-web.js, a chat, contact, group, channel, mention or participant id that WhatsApp Web refuses answers `400` before anything reaches WhatsApp: a phone id that is not the number with its country code in digits (a leading 0 or 10, fewer than 5 digits or more than 20, or a `+`, space or hyphen), a privacy id of more than 15 digits or with a leading 0, a malformed group or channel id, or an unknown host. A send to a phone, privacy, group, channel or broadcast id first drops anything after a `:`, a phone or privacy id also its `.0` agent suffix, written once or more, and a hosted id becomes its account's `@c.us` or `@lid` id, as Baileys does when it sends, so `<n>:abc@c.us` and `<n>@hosted` go to `<n>@c.us`, and only that id is checked. So does an action on a chat or one of its messages, a read of its history or labels, a label change and a typing state, each reaching the chat a send to the same id is filed under. The phone lookup, the number check and the LID lookup answer otherwise, without asking WhatsApp Web. The phone lookup (`GET /api/sessions/{sessionId}/contacts/{contactId}/phone`) answers a phone id with its digits, refused or not (`null` when it has none or names an agent other than `.0`, such as `<n>.1@c.us` or `<n>_1@c.us`), and `phone: null` for a privacy id whose account WhatsApp Web refuses and for an id of any other kind, as it does whenever the lookup cannot answer; a privacy id with a device suffix is looked up as its account. The number check (`GET /api/sessions/{sessionId}/contacts/check/{number}`) answers `exists: false`, and the LID lookup (`GET /api/sessions/{sessionId}/contacts/{number}/lid`) `lid: null`, for digits that can be no phone number. A channel route answers `404` for an id that is not a channel id, and first drops anything after a `:`, as a send does, so `<id>:5@newsletter` acts on `<id>@newsletter`. WhatsApp Web is handed an id trimmed and in lower case. On Baileys a send or a number check for a phone id written in digits is put to WhatsApp, which can answer a number in national form under the linked account's country code, and a send goes to the number it answers. Baileys refuses with `400`: any id the rule above refuses, on the profile picture lookup, a chat mute or pin, a chat label change, a read receipt (`chats/read`), a block or unblock, a channel route Baileys serves (its channel id, and the user of an admin change), the recipients of a status, and the participants of a group change, of a new group or of a membership request decision; a malformed group id, on every route that names a group in its path; on a send, a typing state and a presence subscription, an id of any kind but a phone number that the rule refuses (a privacy id, a group, a channel, a broadcast list, an unknown host, an id with no host); on a send, a number with its country code written with anything but digits (a `+`, a hyphen), and a phone id in any form that holds a letter, a digit of another script or a sign that is no separator (`*`, `#`), which would be asked about as other digits; and a phone id the rule above refuses, on a presence subscription, which takes the id as written. WhatsApp left the query behind a picture lookup, a group route, a send and a presence subscription unanswered for such an id, so the request waited out its time; the other routes are held to the same rule, as whatsapp-web.js holds the ones it serves (it answers `501` to a status with `recipients` and to a presence subscription, whatever the id). A label change answers this `400` ahead of the `422` a channel id gets. A typing state answers `400` for a malformed id a send refuses; for a number in national form it is not sent, and the route answers success. A chat mute or pin, a label change, a read receipt for messages named by id, a typing state and a presence subscription reach the chat a send to the same id is filed under, as on whatsapp-web.js where it serves the route: `<group>:3@g.us` is written as `<group>@g.us`. An id the rule accepts can go unanswered as well (`12345@c.us`); that request waits out its deadline and ends in `503`, or in success on the typing state, which is best effort.

### Timestamp Conventions

OpenWA uses **two** timestamp representations — be careful which a field is:

- **Message timestamps are epoch numbers (Unix seconds), not ISO strings.** This applies to the `timestamp` field on messages returned by send responses, history, and persisted message records (the persisted column is stored as a bigint and surfaced as a `number`).
- **Entity audit fields use ISO-8601 UTC strings** (example: `2026-02-02T10:00:00.000Z`). This applies to `createdAt` / `updatedAt` on persisted entities, `expiresAt`, batch `startedAt` / `completedAt`, and similar metadata fields.

## 6.3 Media Specifications

### Media DTO (flat shape)

All media send routes (`send-image`, `send-video`, `send-audio`, `send-document`, `send-sticker`) share one **flat** request DTO — `SendMediaMessageDto`. There is **no** nested `{ image: { url } }` wrapper; the media source fields sit at the top level of the body:

| Field             | Type     | Required    | Constraints                                             | Description                                                                                                                                                                                                                           |
| ----------------- | -------- | ----------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chatId`          | string   | yes         | non-empty, max 255 chars, `localpart@host`              | Recipient — `<phone>@c.us` or `<groupId>@g.us`                                                                                                                                                                                        |
| `url`             | string   | conditional | valid http/https URL; required when `base64` absent     | Remote media URL. Fetched server-side through an SSRF guard; a blocked/internal URL, a URL that carries a user name or password, a non-2xx answer, a timeout or a failed connection yields `400`, a download over the media cap `413` |
| `base64`          | string   | conditional | required when `url` absent                              | Raw base64 media data. Decoded size is checked against the media cap                                                                                                                                                                  |
| `mimetype`        | string   | conditional | required when `base64` is used                          | MIME type, e.g. `image/jpeg`, `video/mp4`, `application/pdf`                                                                                                                                                                          |
| `filename`        | string   | no          | max 255 chars                                           | Optional file name (also used as the persisted body fallback for documents)                                                                                                                                                           |
| `caption`         | string   | no          | max 1024 chars                                          | Optional caption (not persisted for audio)                                                                                                                                                                                            |
| `mentions`        | string[] | no          | array of WIDs, max 1024 of 64 characters                | WIDs to @mention in the caption (e.g. `["62811@c.us"]`). See **Mentions** below                                                                                                                                                       |
| `quotedMessageId` | string   | no          | non-empty                                               | Quote an earlier message, making this a reply. See [Quoted sends](#quoted-sends)                                                                                                                                                      |
| `ptt`             | boolean  | no          | JSON boolean; `send-audio` only (`SendAudioMessageDto`) | Send a voice note instead of an audio file. Without a `mimetype` it defaults to `audio/ogg; codecs=opus`                                                                                                                              |

Provide `url` or `base64`; when both are given, `base64` is used. Omitting both, or supplying `base64` without `mimetype`, returns `400`, except on `send-audio` with `ptt: true`, which defaults the mimetype to `audio/ogg; codecs=opus`.

A `url` that answers with a redirect (`301`, `302`, `303`, `307` or `308`) is followed, up to five hops, and every hop is checked as the first URL is: a hop to a blocked address is refused with `400` and `Destination address is not allowed` before any connection to it (a host named in `SSRF_ALLOWED_HOSTS` is exempt from that check at any hop). A chain of more than five hops, a hop from `https` to `http` (unless `PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true`) and a `Location` that carries credentials are refused with `400` and a fixed text. This applies to media sends, bulk items, status posts, group and profile pictures, media conversions and custom link preview images.

A send by `url` holds the whole body in memory, at least twice its size at the peak and, on whatsapp-web.js, more while the page call that carries it is in flight, until the engine has taken it. Only the per-key rate limit bounds how many run at once, so size the container memory for the number of large sends you run in parallel.

A document sent without a `filename` takes the last part of its URL's path as its name, percent-decoded. One sent as base64, or by a URL whose path ends in `/`, is delivered as `file`.

```json
{
  "chatId": "6281234567890@c.us",
  "url": "https://example.com/image.jpg",
  "caption": "Check out this image!"
}
```

```json
{
  "chatId": "6281234567890@c.us",
  "base64": "/9j/4AAQSkZJRg...",
  "mimetype": "image/jpeg",
  "filename": "photo.jpg"
}
```

### Size Limit

Every media send shares **one media byte cap**, not a per-type table. A base64 (or downloaded) media blob whose **decoded** size exceeds the cap is rejected with `413 Payload Too Large`. The cap is `MEDIA_DOWNLOAD_MAX_BYTES`, default **50 MiB (52,428,800 bytes)**; the same value bounds outbound base64 sends, remote-URL downloads, and inbound media. It takes a raw byte count, not a unit string, and the gateway refuses to boot on a non-positive or non-numeric value rather than falling back silently (`50mb` would parse to 50 bytes). One field has a tighter cap of its own: a `customLinkPreview` image on `send-text`, at 5 MiB or the media cap if that is lower (see **Link previews** under `send-text`).

A whole request body is separately capped by `BODY_SIZE_LIMIT` (`25mb` by default), and base64 is about a third larger than the bytes it encodes, so with default settings a base64 send above roughly 18 MiB decoded is rejected with `413` by the body parser before the media cap applies. Raise `BODY_SIZE_LIMIT` to send larger base64 media, or send it by `url`.

### Text Limit

`send-text` enforces a maximum body length of **4096 characters** (`text` is `@MaxLength(4096)`). Media captions are limited to **1024 characters**.

### Mentions

`send-text`, the media send routes, `send-template`, `send-bulk` (per item), `reply` and `edit` all accept an optional `mentions` array of WIDs (`<phone>@c.us`) to tag participants — most useful in groups. On `edit` the tags are re-applied rather than preserved: an edit replaces the message content, so a rewritten body that still reads `@62811` loses the tag unless the list is sent again. Two things are required for WhatsApp to render a tag and notify the participant:

1. The `mentions` array lists the WID(s), e.g. `["62811@c.us"]`.
2. The `text`/`caption` contains the matching `@<number>` token, e.g. `Hello @62811`.

Each entry must name an individual (`<phone>@c.us` or `<lid>@lid`). A group id, free text, or a phone id whose digits can be no phone number written with its country code (a leading 0 or 10, fewer than 5 digits or more than 20) fails validation with `400`, and nothing is sent.

The contract is engine-neutral: pass neutral `@c.us` WIDs and the active engine (whatsapp-web.js or Baileys) de-normalizes them internally. Whether a mention surfaces a notification is ultimately client-side — outside a shared group some clients may not render it.

### Send response: `201` means accepted, not delivered

Single-recipient send routes under `/messages` return **HTTP 201** with `{ "messageId", "timestamp" }` as soon as the gateway hands the message to the WhatsApp client. This confirms the send was _accepted_ — it does **not** confirm the recipient received it. Two routes differ: `POST send-bulk` returns **202** with a batch envelope (`{ batchId, status, totalMessages, … }`), and the `status/send-*` routes return **201** with `{ statusId, timestamp, expiresAt }` — a `statusId`, not a `messageId`, and an ISO timestamp rather than epoch seconds.

Two consequences worth knowing:

1. **A number reported as unregistered is refused before sending.** On whatsapp-web.js, a phone id whose digits can be no phone number written with its country code (a leading 0 or 10, fewer than 5 digits or more than 20) is refused with `400` without a lookup, as WhatsApp Web builds no id from them. Baileys checks a phone destination when it has no LID mapping: a negative answer returns `400`, and an unanswered lookup returns `503`. Known LIDs skip that query. For digits that can be no phone number it looks up no LID first, a query WhatsApp leaves unanswered for them, so the check answers at once. whatsapp-web.js also returns `400` when its lookup answers that the recipient cannot be resolved, which can include its first-contact limitation; a lookup that does not answer ends the send with the `500` engine error (`ENGINE_PAGE_ERROR`), whose outcome is not proven, while one cut short by a page reload keeps its retryable `409`. Neither result guarantees that a registered recipient will receive the message.
2. **There is no synchronous delivery confirmation on either engine** (whatsapp-web.js or Baileys), so the `201` cannot be made to mean "delivered."

**Before sending to a new number**, you can confirm it is a registered WhatsApp account with `GET /api/sessions/:sessionId/contacts/check/:number` (returns `{ exists, whatsappId }`; needs an `OPERATOR` key, like the send itself; see the Contacts reference).

**For real delivery state**, track the stored message's `status`, which advances asynchronously as WhatsApp sends acks: `sent → delivered → read`, or `failed` when WhatsApp reports an error for the message (a receipt that shows it arrived after all still advances it) — which also dispatches a `message.failed` webhook. See the message shape under the Messages reference.

A message resting at `sent` is **not** diagnostic on its own. It means no ack has advanced it yet, and a registered recipient whose device has not come online since the send stays at `sent` indefinitely too — that is the designed behavior, not a fault. Use `contacts/check` to tell an unregistered number apart from a registered one that simply has not received yet.

## 6.4 REST API Reference

Every path below is prefixed with `/api`. Unless marked **public**, send `X-API-Key: <key>`; `OPERATOR`/`ADMIN` annotations require a key of at least that role. Responses are the raw payload (no envelope); list endpoints return a bare array.

### 6.4.1 Sessions

Base path `/api/sessions`. All routes that return a session return data shaped by `SessionResponseDto.fromEntity` (via `transformSession`), which **strips** `config` and the raw credential-bearing `proxyUrl` / `proxyType` columns and renames the entity field `lastActiveAt` to `lastActive`. Masked proxy details are available from `GET/PATCH /api/sessions/:sessionId/proxy` only. Session `status` wire values are lowercase: `created | initializing | qr_ready | authenticating | ready | disconnected | action_required | failed`.

`:sessionId` is the session's id, not its name. A session created through the API always has a UUID. A session restored from a backup keeps the id its archive held, so every session route also takes any id of letters, digits and hyphens up to 128 characters; a restore refuses an archive holding any other id. An id with other characters, or a longer one, answers `400`. An id no session has answers `404`; for an id that is not a UUID the message adds that the routes take the id, not the name.

#### GET /api/sessions

List all sessions, scoped to the API key's `allowedSessions`, ordered `createdAt` DESC.

**Auth:** API key · **Scope:** session-scoped (a key with a non-empty `allowedSessions` sees only those sessions, whatever its role; a key with a null or empty `allowedSessions` lists all)

**Query parameters**

| Name     | Type             | Required | Default | Description                                                                                                                                                                                             |
| -------- | ---------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit`  | integer (1-1000) | No       | `1000`  | Max sessions to return; oversized/non-finite values are clamped/fallback to the default window.                                                                                                         |
| `offset` | integer          | No       | `0`     | Sessions to skip for paging; negative/non-finite values resolve to `0`, and a value above `9007199254740991` is capped at it, which returns an empty page.                                              |
| `name`   | string           | No       |         | Return only the session with exactly this name (case-sensitive). No match, including a name outside a scoped key's `allowedSessions`, returns `200 []`. An empty value or a repeated key returns `400`. |

**Response** `200`

```json
[
  {
    "id": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
    "name": "my-bot",
    "status": "ready",
    "phone": "6281234567890",
    "pushName": "My Bot",
    "connectedAt": "2026-06-25T08:14:02.000Z",
    "lastActive": "2026-06-25T09:01:55.000Z",
    "createdAt": "2026-06-20T11:30:00.000Z",
    "updatedAt": "2026-06-25T09:01:55.000Z",
    "lastError": null,
    "restriction": null,
    "engineLoaded": true
  }
]
```

`lastActive` is when the session last received a message or echoed one it sent, and when it last became `ready`. While messages keep arriving it is recorded at most once every 30 seconds, so it can lag the latest message by up to that long.

`lastError` can be non-null only when `status` is `failed` or `action_required`, or `initializing` from the fifth consecutive reconnect attempt of a session whose engine retries a dropped connection on its own (Baileys), until the session is ready or a QR arrives (a QR window that runs out unscanned is not an attempt), or `initializing` while a reconnect waits to retry after the engine failed to relaunch, carrying that failure's reason until the next attempt starts; any other status clears it. It is held in memory per process, so it reads `null` after a restart and on a node not running the session. `config` and the raw `proxyUrl` / `proxyType` columns are not present (stripped by `fromEntity`).

`restriction` reports a limit **WhatsApp itself** has placed on the account, as opposed to `lastError`, which describes a fault on the gateway's side of the link. It is `null` when there is none, and otherwise `{ kind, code, expiresAt }`:

| `kind`              | Meaning                                                                                                                                                                                   | Engine          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `reachout_timelock` | The account stays connected and existing chats keep working; WhatsApp blocks only the **start of new conversations**. `expiresAt` carries the end of enforcement when WhatsApp states it. | Baileys         |
| `tos_block`         | WhatsApp Web refuses the link on Terms-of-Service grounds (`TOS_BLOCK`, or `SMB_TOS_BLOCK` for a business account).                                                                       | whatsapp-web.js |
| `proxy_block`       | WhatsApp Web refuses the egress address the session connects from (`PROXYBLOCK`) — about the route, not the account.                                                                      | whatsapp-web.js |
| `passkey_required`  | WhatsApp asked for a passkey to finish linking a device (`passkey_prologue_request`). The engine cannot answer it, so the link does not complete and the session stays at its QR.         | Baileys         |

`code` is the engine's own token for the cause, passed through verbatim (`TOS_BLOCK`, `BIZ_QUALITY`, `WEB_COMPANION_ONLY`, …), so a value newer than your gateway build still reaches you rather than being flattened. Because `tos_block`, `proxy_block` and `passkey_required` prevent the session from linking at all, none of them can appear alongside a `ready` status, and reaching `ready` lifts them (with a `session.restriction` webhook whose `active` is `false`); a `reachout_timelock` can, and usually does. Like `engineLoaded`, the field is derived from live engine state and never persisted, so a gateway restart drops it and the engine reports it again on the next connect when it still applies (a `passkey_required` returns only when WhatsApp asks for the passkey again on a new link). A stop, start or logout does not drop it: only a lift the engine reports, a link that reaches `ready` (as above), the passing of its `expiresAt` or deleting the session does. Changes are also delivered as the `session.restriction` webhook.

`engineLoaded` reports whether a node of the gateway holds a live engine for the session at the moment of the response: the process that answered, or, in a multi-node deployment, the node with a live claim on the session. It is the precondition the lifecycle routes enforce, and **`status` is not a substitute for it**: `disconnected` covers both a session whose engine is still registered while an automatic reconnect backs off — where `POST /start` answers `400` — and one stopped through `POST /stop`, which has no engine and does need a start. When `engineLoaded` is `true`, `stop`, `logout` and `force-kill` can act; when it is `false`, `start` is the applicable route. For a session another node holds, that assumes request routing (`NODE_URL` set on every node, see [13 - Horizontal Scaling](./13-horizontal-scaling.md)): the lifecycle routes are then forwarded to the owner and act there. Without routing only the owner can act on the session; on any other node `start` and `stop` answer `409` and `logout` and `force-kill` answer `400`. The field is derived per request from live state (this process's engines and the other nodes' session claims), so it is never persisted and never appears in historical/exported data.

**Errors:** `400` empty or repeated `name` · `401` missing/invalid `X-API-Key`

#### GET /api/sessions/:sessionId

Get a single session by ID.

**Auth:** API key · **Scope:** session-scoped (key's `allowedSessions` enforced against `:sessionId`)

**Path parameters**

| Name        | Type   | Description           |
| ----------- | ------ | --------------------- |
| `sessionId` | string | WhatsApp session UUID |

**Response** `200`

```json
{
  "id": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "name": "my-bot",
  "status": "ready",
  "phone": "6281234567890",
  "pushName": "My Bot",
  "connectedAt": "2026-06-25T08:14:02.000Z",
  "lastActive": "2026-06-25T09:01:55.000Z",
  "createdAt": "2026-06-20T11:30:00.000Z",
  "updatedAt": "2026-06-25T09:01:55.000Z",
  "lastError": null,
  "restriction": null,
  "engineLoaded": true
}
```

**Errors:** `400` the session id has characters other than letters, digits and hyphens, or is longer than 128 characters · `401` missing/invalid key · `403` key not scoped to this session · `404` session not found

#### GET /api/sessions/:sessionId/config

Get the effective tunable configuration for a session. Only the seven recognised keys are reported,
resolved through the same clamps the engine applies — the opaque stored `config` column is never
echoed back (it is stripped from `SessionResponseDto` alongside the raw `proxyUrl` column, and anything else placed
in it is stored but ignored).

**Auth:** API key · **Scope:** session-scoped (key's `allowedSessions` enforced against `:sessionId`)

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Response** `200`

```json
{
  "autoRejectCalls": false,
  "maxReconnectAttempts": null,
  "reconnectBaseDelay": 5000,
  "linkPreview": null,
  "quietHours": null,
  "minGapMs": null,
  "maxPerHour": null
}
```

`maxReconnectAttempts: null` means unlimited (the default); `reconnectBaseDelay` is milliseconds;
`linkPreview: null` means no session default, so each engine keeps its own (see **Link previews**).
`quietHours: null` means the session follows `SEND_QUIET_HOURS` (see **Send pacing**); `false` means it has
none of its own and ignores `SEND_QUIET_HOURS`. `minGapMs` is milliseconds too: `null` means the session
follows `SEND_PACING_MIN_GAP_MS`, and `0` that it has no minimum gap and ignores `SEND_PACING_MIN_GAP_MS`.
`maxPerHour` is a number of sends, and its `null` and `0` mean the same for `SEND_PACING_MAX_PER_HOUR`.
The two reconnect settings bound the gateway's own reconnect, whose attempt count restarts only once the session has
stayed READY for 5 minutes, so a session that keeps dropping sooner than that spends its cap. On
Baileys that covers only the reconnect after a logged-out close: that engine retries a transient drop
internally, with a fixed 1s to 60s backoff and no attempt cap. A boot auto-start whose launch fails is
tried again under both keys, on either engine. See §5 (Database Design) for what each key does and the
moment it is read.

**Errors:** `400` the session id has characters other than letters, digits and hyphens, or is longer than 128 characters · `401` missing/invalid key · `403` key not scoped to this session · `404` session not found

#### PATCH /api/sessions/:sessionId/config

Merge a patch into the session's tunable configuration. No restart is required or performed:
omitted keys keep their stored value, and an explicit `null` clears a key back to its default (the
only way back to unlimited reconnect attempts once a cap is set). `autoRejectCalls` is re-read on
every incoming call, `linkPreview` on every `send-text` and `send-template`, and `quietHours`, `minGapMs` and
`maxPerHour` on every send, so those apply immediately; the two reconnect settings are read once per start
and therefore apply on the next start, leaving a reconnect sequence already in flight alone.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `UpdateSessionConfigDto` (any subset; each key also accepts `null`)

| Field                  | Type              | Constraints                                                                     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ----------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `autoRejectCalls`      | boolean           | none                                                                            | Auto-reject every incoming call as soon as it rings (Baileys only)                                                                                                                                                                                                                                                                                                                                                                          |
| `maxReconnectAttempts` | number            | integer, 0–20                                                                   | Reconnect attempt cap (`0` disables reconnect; `null` = unlimited). Bounds the gateway's own reconnect: every reconnect on whatsapp-web.js, on Baileys only the one after a logged-out close, and on both a boot auto-start whose launch fails                                                                                                                                                                                              |
| `reconnectBaseDelay`   | number            | integer, 1000–300000 (ms)                                                       | Base delay of the reconnect backoff, on the same engine scope                                                                                                                                                                                                                                                                                                                                                                               |
| `linkPreview`          | boolean           | none                                                                            | Link preview of a `send-text` or `send-template` that sets neither `linkPreview` nor `customLinkPreview`; a value in the request wins. On Baileys, `true` makes the gateway fetch the page for the first URL in the text on every matching send, those of plugins, automation rules and MCP tools that leave the field out included. `null` restores the engine's default. See [Link previews](#post-apisessionssessionidmessagessend-text) |
| `quietHours`           | object \| `false` | `{ start, end, timeZone? }`: whole hours 0–23, `start` ≠ `end`, IANA `timeZone` | This session's quiet hours: every send is refused with `429 SEND_PACING_LIMITED` while the local time is inside the window (`start` inclusive, `end` exclusive, wrapping midnight when `start > end`). `timeZone` defaults to `SEND_QUIET_HOURS_TZ`, or UTC. `false` turns quiet hours off for this session even when `SEND_QUIET_HOURS` sets them; `null` goes back to `SEND_QUIET_HOURS`. Applies from the next send                      |
| `minGapMs`             | number            | integer, 0-3600000 (ms)                                                         | This session's minimum gap between two sends: one that comes sooner is refused at once with `429 SEND_PACING_LIMITED` (see [Send pacing](#send-pacing-opt-in-429-send_pacing_limited)). `0` (or `false`, stored as `0`) means no gap for this session even when `SEND_PACING_MIN_GAP_MS` sets one; `null` goes back to `SEND_PACING_MIN_GAP_MS`. Applies from the next send                                                                 |
| `maxPerHour`           | number            | integer, 0-10000                                                                | This session's hourly cap, the most sends in any 60 minutes: one more is refused at once with `429 SEND_PACING_LIMITED` (see [Send pacing](#send-pacing-opt-in-429-send_pacing_limited)). `0` (or `false`, stored as `0`) means no cap for this session even when `SEND_PACING_MAX_PER_HOUR` sets one; `null` goes back to `SEND_PACING_MAX_PER_HOUR`. Applies from the next send                                                           |

```json
{ "maxReconnectAttempts": 5 }
```

**Response** `200` — the resulting `SessionConfigResponseDto` (same shape as the GET above).

**Errors:** `400` a supplied value is outside its accepted range · `401` missing/invalid key · `403` key not scoped to this session, or key lacks OPERATOR role · `404` session not found · `409` the config kept changing under concurrent requests; retry

#### GET /api/sessions/:sessionId/proxy

Read a session's masked proxy configuration. Credentials embedded in the stored `proxyUrl` are **never** returned — only the parsed `proxyHost:port`, a `proxyType` derived from the URL scheme, and a `hasCredentials` flag.

**Auth:** API key (ADMIN) that is not restricted to specific sessions (`@RequireRole(ADMIN)`, `@RequireUnscopedKey`)

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Response** `200` — `SessionProxyResponseDto`

```json
{
  "enabled": true,
  "proxyType": "http",
  "proxyHost": "proxy.example.com:8080",
  "hasCredentials": true
}
```

When no proxy is configured, `enabled` is `false` and the other fields are `null`/`false`.

**Errors:** `400` the session id has characters other than letters, digits and hyphens, or is longer than 128 characters · `401` missing/invalid key · `403` key not scoped to this session, key lacks ADMIN role, or the key is restricted to specific sessions · `404` session not found

#### PATCH /api/sessions/:sessionId/proxy

Update per-session proxy settings. No restart is required or performed — changes apply on the **next** `POST /start`. Send `proxyUrl: null` to clear the proxy.

**Auth:** API key (ADMIN) that is not restricted to specific sessions. The proxy carries all of the session's egress, including the gateway's fetches of URLs a caller supplies, and its host is trusted egress that is not checked against internal addresses, so inspecting, setting, or clearing it is an administrator's decision. A key below ADMIN, or a session-scoped key, is rejected with `403` (`@RequireRole(ADMIN)`, `@RequireUnscopedKey`). Reading it (`GET` above) also requires an unscoped ADMIN key and never returns credentials.

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `UpdateSessionProxyDto` (any subset; each key also accepts `null`)

| Field      | Type   | Constraints                                                                                                                                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `proxyUrl` | string | `@IsOptional`; `@IsString`; max 255; `@IsUrl` (protocols `http`/`https`/`socks4`/`socks5`, `require_protocol`, `require_tld:false`, `allow_underscores`) | Per-session proxy egress; credentialed `http://user:pass@host` and single-label hosts allowed (on whatsapp-web.js a SOCKS proxy URL cannot log in, so its credentials are not used). Send `null` to clear. ⚠ **Must be a real, reachable proxy** when set — an unreachable value blocks the WhatsApp WebSocket on start: on whatsapp-web.js the start times out (~30s, 504); on Baileys the start succeeds and the session keeps retrying. |

```json
{ "proxyUrl": "http://user:pass@proxy.example.com:8080" }
```

**Response** `200` — the resulting `SessionProxyResponseDto` (same shape as the GET above).

**Errors:** `400` validation (bad `proxyUrl`) · `401` missing/invalid key · `403` key not scoped to this session, key lacks ADMIN role, or the key is restricted to specific sessions · `404` session not found

#### GET /api/sessions/:sessionId/qr

Get the QR code (PNG data URL) for session authentication.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Response** `200` — `QRCodeResponseDto`

```json
{
  "qrCode": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...",
  "status": "qr_ready"
}
```

`status` is the session's current lowercase status.

Each reader's first read of a code writes a `session_qr_generated` audit row, a reader being the API key and client address the row records; the same reader reading the same code again writes none (a reader after the 32nd of one code gets a row on every read).

**Errors:** `400` session not started / QR not ready yet / already authenticated · `401` · `403` · `404` not found

#### GET /api/sessions/:sessionId/groups

Get all groups the session is a member of (paginated).

**Auth:** API key · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Query parameters**

| Name     | Type             | Required | Default | Description                         |
| -------- | ---------------- | -------- | ------- | ----------------------------------- |
| `limit`  | integer (1–1000) | No       | `1000`  | Max groups to return                |
| `offset` | integer          | No       | `0`     | Number of groups to skip for paging |

**Response** `200`

```json
[{ "id": "120363401234567890@g.us", "name": "Project Team", "linkedParentJID": null }]
```

Bare array mapped from the engine's group list then paginated. `linkedParentJID` is present for community-linked groups.

**Errors:** `400` session not started (engine not in memory) · `401` · `403` · `404` session not found · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### GET /api/sessions/:sessionId/chats

Get active chats for a session, most-recent first (paginated).

**Auth:** API key · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Query parameters**

| Name     | Type             | Required | Default | Description              |
| -------- | ---------------- | -------- | ------- | ------------------------ |
| `limit`  | integer (1–1000) | No       | `1000`  | Max chats to return      |
| `offset` | integer          | No       | `0`     | Chats to skip for paging |

**Response** `200` — `ChatSummary[]`

```json
[
  {
    "id": "6281234567890@c.us",
    "name": "Alice",
    "isGroup": false,
    "kind": "individual",
    "unreadCount": 2,
    "timestamp": 1719306115,
    "lastMessage": "See you tomorrow",
    "lastMessageType": "text",
    "lastMessageFromMe": true,
    "archived": false,
    "pinned": false,
    "muted": false
  },
  {
    "id": "262813461250072@lid",
    "name": "",
    "phone": "15550006666",
    "isGroup": false,
    "kind": "individual",
    "unreadCount": 0,
    "timestamp": 1719306001,
    "lastMessage": "Hello",
    "lastMessageType": "text",
    "lastMessageFromMe": false,
    "archived": false,
    "pinned": false,
    "muted": false
  }
]
```

`lastMessageType` uses the same engine-neutral types as messages, such as `text`, `image`, `voice`, and `document`. It identifies media even when `lastMessage` has no caption. The field is omitted when the engine has no last message available; on Baileys it becomes available after history sync or a new message.

`lastMessageFromMe` is `true` when the account sent the message `lastMessage` was built from, on any of its devices, and `false` when someone else did. The field is omitted when the chat has no such message, for example when its newest entry is a system notice on whatsapp-web.js, or when whatsapp-web.js cannot read who sent it: absent means unknown, not `false`. On Baileys it has the direction the message history gives the same message, so a previewed message always has one. On Baileys a reaction or a poll vote is not recorded as a message of the chat, so a chat whose last message is the account's own still reads `true` after the other party reacts to it.

On the Baileys engine `name` of a one-to-one chat is the name saved in the account's address book. Without one it is a title WhatsApp sent when the device was linked, or the verified or push name of the contact. With none of these it is the digits of the number, or for a chat held under a privacy id the masked number WhatsApp sent for it, as long as the number is not known, else `""`. The session holds those titles and masked numbers in memory only, so a restart leaves them out.

On the Baileys engine a chat WhatsApp holds under a privacy id (`<digits>@lid`) that has no name and no masked number is listed with `name` `""`, where it carried the id's own digits, and with `phone`, the digits of the number the session maps the id to; a client titles such a row by its `phone`. The listing reads only what the gateway holds in memory, as the first step of `GET /api/sessions/:sessionId/contacts/:contactId/phone` does: the mappings the session has learned, and the cache of the stored table, which is loaded when the gateway starts and holds at most `LID_MAPPING_CACHE_MAX` pairs (5000 unless set; `0` sets no limit). A row has no `phone`, and takes no name from the contact saved behind it, while neither holds a pair for its id, as for a pair beyond that limit, which a later listing may show while another row loses it; that route then also reads the stored table itself and the library's own mapping. `phone` is display data: while a re-map of the id is being written it can differ from the mapping a key restricted to selected chats is checked against, and it never grants or limits access. whatsapp-web.js lists no `phone`, and neither do a label's chats (`GET /api/sessions/:sessionId/labels/:labelId/chats`).

`archived`, `pinned` and `muted` are the read side of the `chats/archive`, `chats/pin` and
`chats/mute` endpoints. `muted` is the verdict; `muteExpiration`, present only when `muted` is true,
is the instant the mute ends in epoch milliseconds (`0` = indefinite), the same unit as
`chats/mute`'s `muteUntil`, so a value read here can be written straight back unless it is `0`. A `0`
is a mute without an end (whatsapp-web.js reports one that way) and `chats/mute` refuses it: send a
far-future `muteUntil`, up to `9007199254740991`, instead.

Sorted by `timestamp` DESC (most recent first) then paginated. `timestamp` is an epoch number (seconds). `kind` is the user-facing chat discriminator — one of `individual|group|channel|status|broadcast|unknown`; `isGroup` is retained for back-compat (true only for `kind: "group"`).

On the Baileys engine the list is rebuilt after a restart from the messages the gateway stored: every chat with a stored message of the linked account comes back at once, groups included, with its newest stored message as `timestamp`, `lastMessage`, `lastMessageType` and `lastMessageFromMe`; a chat with a persisted archive, pin or mute state, or with something unread, comes back as well, and any other chat, `status@broadcast` among them, when its next message arrives. Each keeps its `unreadCount`, `-1` for one marked unread by hand; a crash loses the changes of its last five seconds. See `docs/29-engine-capability-matrix.md` §29.7 (`getChats` after a restart) for the limits.

On the Baileys engine a chat deleted on WhatsApp (on the phone, also while the session was unlinked, or through `chats/delete`) is left out until a newer message re-creates it. The deletion is dated by the newest message it covered (for `chats/delete`, the message the delete was keyed to), so a message sent after that one, and after any send of the gateway's own the deletion named, re-creates the chat however late it is delivered, and a chat that holds one is left listed. A deletion the phone made, also while the session was unlinked, is weighed against the newest message the gateway stored of the chat, which a session that starts with no chat does not hold: the phone names the messages the gateway itself sent and dates them after where its range ends, so when the deletion names that message, it dates the deletion and the chat stays out after a restart too. A message of a type the gateway cannot read that carries no text, that the deletion does not name and that is stamped after where its range ends and no later than when it was made, counts as named as well, taken for a message the phone does not hold, when the gateway holds it as the deletion is applied or weighed (one that comes later lists the chat again, like any newer message), unless the chat holds a message that shows something, under either spelling of it, which the deletion does not name, newer than where the range ends; any other newer message the deletion does not name lists the chat. Only the newest stored message is looked at (and the newest that shows something, when that one shows nothing), so a message the deletion does not name that sits behind a newer one it names is not seen, and a message of that kind that the phone received only after the deletion is not told apart. A read of the stored messages that fails, takes over ten seconds (a read SQLite makes on the main thread cannot be given up), or is overtaken by an unlink or a stop leaves each chat as its first application left it: a chat the session held nothing of when the first sync after a link brought its deletion has no row, and any other has one dated by where the range ends, unless a message the session holds dates it later, so a chat whose newest stored message is newer than that, as a send the deletion names is, comes back after a restart. A mute, archive, pin or unread mark set on the chat after the deletion was made lists it again too, with that state and without the messages the deletion covered, when the gateway hears of it once it has applied the deletion; one it hears of in the same sync as the deletion, or before it, leaves the chat listed as it was. An unmute, unarchive, unpin or read made after the deletion does not list it, nor does a change the gateway itself wrote. A restart forgets when the deletion was made, and so does the cap on `BAILEYS_SESSION_STORE_MAX_ENTRIES` when it drops the deletion's in-memory record, least recently used first, so afterwards only a newer message lists a deleted chat again; one a mute, archive, pin or unread mark had re-created before that stays listed, with the states set since. A deletion the gateway learns of after the message that re-created the chat resets a mute, archive or pin an action set before the deletion was made, while the process still holds that action's time.

**Errors:** `400` session not started · `401` · `403` · `404` session not found · `409` session not connected (also answered, with `code` `ENGINE_PAGE_RELOADING` and `retryAfterSeconds`, while WhatsApp Web reloads its page and the engine re-injects, which takes seconds on most reloads and can take a few minutes; ask again at that interval) · `503` page connection died mid-read, or the command timed out

#### GET /api/sessions/stats/overview

Get session statistics for multi-session monitoring.

**Auth:** API key · **Scope:** session-scoped (aggregate counts limited to the key's `allowedSessions`)

**Response** `200`

```json
{
  "total": 4,
  "active": 2,
  "ready": 2,
  "disconnected": 1,
  "byStatus": { "ready": 2, "disconnected": 1, "created": 1 },
  "memoryUsage": { "heapUsed": 142, "heapTotal": 210, "rss": 318 }
}
```

`byStatus` is keyed by lowercase status values. `memoryUsage` is optional and returned only for unscoped `ADMIN` keys (omitted for non-admin or session-scoped keys); its values are megabytes (`Math.round(bytes / 1024 / 1024)`). `active` = count of running engines on the node that answered; in a multi-node deployment it is that node's count, not the cluster's (see docs/13). A scoped key sees only its `allowedSessions` stats.

**Errors:** `401` missing/invalid `X-API-Key`

#### POST /api/sessions

Create a new WhatsApp session.

**Auth:** API key (OPERATOR) that is not restricted to specific sessions. Creating a session is a deployment-level act: the new session is outside the caller's `allowedSessions` by construction, so a session-scoped key is rejected with `403` (`@RequireUnscopedKey`). An unscoped OPERATOR/ADMIN key may create a session; setting `proxyUrl` requires an ADMIN key. A key blocked from `sessions:proxy` may set neither `proxyUrl` nor `proxyType`, and one blocked from `sessions:config` may not set `config` (`403`), as the `PATCH` routes for them refuse it.

**Request body** — `CreateSessionDto`

| Field       | Type                                      | Required | Constraints                                                                                                                                                                                                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | ----------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`      | string                                    | Yes      | `@IsString`; length 3–50; `@Matches(/^[a-zA-Z0-9-]+$/)` (letters, numbers, hyphens only)                                                                                                                                             | Unique session name; duplicate → `409`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config`    | object                                    | No       | `@IsOptional`; `@IsObject`; `autoRejectCalls`, `maxReconnectAttempts`, `reconnectBaseDelay`, `linkPreview`, `quietHours`, `minGapMs` and `maxPerHour` validated as on `PATCH /config` (400 naming the key); other keys not validated | Session settings. Only `autoRejectCalls` (boolean, Baileys only), `maxReconnectAttempts` (integer 0-20, default unlimited), `reconnectBaseDelay` (ms, integer 1000-300000, default 5000), `linkPreview` (boolean, default unset), `quietHours` (`false` or `{ start, end, timeZone? }`, default unset), `minGapMs` (ms, integer 0-3600000, default unset) and `maxPerHour` (integer 0-10000, default unset) are read; other keys are stored but ignored. Change them later with `PATCH /api/sessions/:sessionId/config`. Defaults to `{}`; never returned in responses |
| `proxyUrl`  | string                                    | No       | `@IsOptional`; `@IsString`; max 255; `@IsUrl` (protocols `http`/`https`/`socks4`/`socks5`, `require_protocol`, `require_tld:false`, `allow_underscores`)                                                                             | Per-session proxy egress; credentialed `http://user:pass@host` and single-label hosts allowed (on whatsapp-web.js a SOCKS proxy URL cannot log in, so its credentials are not used); trusted egress, not SSRF-blocked; setting it requires an ADMIN key (`403` otherwise). ⚠ **Must be a real, reachable proxy** — an unreachable value silently blocks the WhatsApp WebSocket (no QR; on whatsapp-web.js the start answers `504`, on Baileys it succeeds and the session keeps retrying); leave unset unless you need it. See "Per-session egress proxy" below.       |
| `proxyType` | `http` \| `https` \| `socks4` \| `socks5` | No       | `@IsOptional`; `@IsIn([...])`                                                                                                                                                                                                        | Deprecated and ignored: the `proxyUrl` scheme selects the proxy protocol                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

```json
{
  "name": "my-bot",
  "config": { "autoRejectCalls": false, "maxReconnectAttempts": 5, "reconnectBaseDelay": 5000 }
}
```

Minimal: `{ "name": "my-bot" }`.

The limit on `config` applies when a session is created: its serialised form may be at most 16384 bytes, unrecognised keys included, and a larger one answers `400`. The seven recognised keys take under 250 of them; the rest is room for keys of your own, which are stored and ignored. A session that already holds more, restored from a backup or stored by an earlier version, keeps working: reading it and `PATCH /api/sessions/:sessionId/config` are not bounded.

**Optional — per-session egress proxy.** Route a session's traffic through a proxy only if your
network cannot reach WhatsApp directly. Set `proxyUrl` on the same request:

```json
{
  "name": "my-bot",
  "proxyUrl": "http://user:pass@your-real-proxy.host:8080"
}
```

> ⚠ `proxyUrl` **must point at a real, reachable proxy server.** A placeholder or unreachable value
> (e.g. `http://proxy.example.com:8080`) launches the engine pinned to a dead proxy, so the WhatsApp
> WebSocket never connects, **no QR code is ever delivered**, and `POST /api/sessions/:sessionId/start`
> returns `504 Gateway Timeout` after ~30s on whatsapp-web.js; on Baileys it succeeds and the session
> keeps retrying the connection. Leave `proxyUrl` unset unless you genuinely need a proxy.

On the Baileys engine the proxy carries everything the engine fetches over HTTP, on all four schemes: inbound
media, the WhatsApp Web version lookup, the history-sync and app-state payloads of the initial sync, and a
product card's `imageUrl`. SOCKS4 has no authentication step, so credentials in a `socks4://` URL are not a
login: the user name travels as the connect request's user id and the password is dropped, which a warning
says at session start. Use `socks5`, `http` or `https` for a proxy that needs a password.

On the whatsapp-web.js engine Chromium cannot authenticate a SOCKS proxy, so the user name and password of a
`socks4://` or `socks5://` URL are not used, and a SOCKS proxy that requires a login refuses the session's
connection. Use a proxy that admits the gateway by its IP address; an `http` or `https` proxy with credentials
is the other option. A start that such a proxy refuses ends in `auth timeout` or a browser network error
(`net::ERR_...`), and this explanation is added to the session's `lastError`. A proxy that accepts the
connection and never answers ends at the engine initialization deadline instead, without it.

A URL **you** supply is fetched through the session proxy too, on both engines: the media URL of a send, the
`url` of `POST /api/sessions/:sessionId/media/convert/voice|video`, and the link preview of a text send. The
session named in the request decides which proxy that is: the one its running engine started with, or, when
the session is not running, the one stored on its row. Set `SESSION_PROXY_URL_FETCH=false` to fetch those URLs
from the gateway's own address instead, for a proxy that only routes to WhatsApp. The SSRF guard applies
either way: the scheme and the destination are checked before any socket is opened, and the checked addresses
are what a SOCKS proxy is asked to connect to, in resolver order, so a proxy that routes only one address
family still reaches a dual-stack host (a `socks4` proxy is always given an IPv4 one, the only family that
protocol carries). Behind an HTTP or HTTPS proxy the destination is named to the proxy (in the `CONNECT` line
for an https URL, in the request line for an http one) and resolved by the proxy, so the connection there
cannot be pinned to the address that was vetted: a name that passes the check and then re-resolves to an
internal address reaches it, if the proxy can. Use a SOCKS proxy, or `SESSION_PROXY_URL_FETCH=false`, to keep
that DNS-rebinding protection.

Only an ADMIN key not blocked from `sessions:proxy` may set or clear a session proxy (`proxyUrl` here, or `PATCH /api/sessions/:sessionId/proxy`).
The proxy host itself is trusted egress chosen by the administrator: it is not checked against internal
addresses, so a loopback or private-network proxy works. The destinations of URLs you supply are checked
whichever proxy they go through.

**Response** `201`

```json
{
  "id": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "name": "my-bot",
  "status": "created",
  "phone": null,
  "pushName": null,
  "connectedAt": null,
  "lastActive": null,
  "createdAt": "2026-06-25T09:00:00.000Z",
  "updatedAt": "2026-06-25T09:00:00.000Z",
  "lastError": null,
  "restriction": null,
  "engineLoaded": false
}
```

Like every other session route, this returns the `SessionResponseDto` shape (via `fromEntity`), so `config`, `proxyUrl` and `proxyType` are stripped and `lastActiveAt` appears as `lastActive`. Newly created `status` is `created`. Masked proxy details come only from `GET /api/sessions/{sessionId}/proxy`.

**Errors:** `400` validation (bad `name`/`proxyUrl`/`proxyType`, an extra non-whitelisted field, or a `config` over 16384 bytes serialised as JSON) · `401` · `403` key lacks OPERATOR role, `proxyUrl` set by a key below ADMIN, `proxyUrl` or `proxyType` set by a key blocked from `sessions:proxy`, `config` set by a key blocked from `sessions:config`, or the key is restricted to specific sessions · `409` session name already exists · `503` on SQLite, another database transaction stayed open for 10 s (nothing is stored; retry)

#### POST /api/sessions/:sessionId/start

Start a session and initialize the WhatsApp connection.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Query parameters**

| Name     | Type    | Required | Default | Description                                                                                                                                     |
| -------- | ------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `relink` | boolean | No       | `false` | Set `true` to start fresh QR pairing on a routed node (`NODE_URL` set) when local credentials are absent and this node does not own the pairing |

No request body.

**Response** `200`

```json
{
  "id": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "name": "my-bot",
  "status": "initializing",
  "phone": null,
  "pushName": null,
  "connectedAt": null,
  "lastActive": null,
  "createdAt": "2026-06-20T11:30:00.000Z",
  "updatedAt": "2026-06-25T09:05:00.000Z",
  "lastError": null,
  "restriction": null,
  "engineLoaded": true
}
```

Returned via `transformSession`. Status typically transitions to `initializing` / `qr_ready`.

A session stopped with `POST /stop` or `POST /force-kill` is marked to run again only once the start gets past the `400` and `409` refusals below; a refused start leaves the stop in place.

On multiple nodes, an explicit start may clear a peer's stop recorded before it successfully claimed ownership. It checks ownership and the stop record again after the start hook, before creating an engine; a lost claim or failed renewal answers `409` with no engine launched. A stop or claim loss during engine initialization retires that engine when initialization finishes.

**Errors:** `400` session already started / already starting, invalid `relink` query value, or this node already holds `MAX_CONCURRENT_SESSIONS` slots, counting running and starting engines and sessions waiting to relaunch after a failed reconnect (`Maximum concurrent sessions reached (N)`, answered only after the `404` and the `409` for a session running on another node; the session is not started, so retry once a slot frees or on a node with room) · `401` · `403` · `404` not found · `409` credential teardown for the same session name still in flight (retryable; body carries `code: 'SESSION_NAME_TEARDOWN_PENDING'`; no destructive side effect runs before the refusal, so a retry after cleanup settles proceeds), or another node currently holds this session's engine (refused before any engine is launched), or on a node with `NODE_URL` set, local credentials for this linked session are absent and this node does not own the pairing (paired elsewhere or not yet recorded on a pairing node) and `relink=true` was not passed (`code: 'SESSION_CREDENTIALS_ON_OTHER_NODE'`), or local credentials differ from the set recorded at the session's last `READY` on another node (`code: 'SESSION_CREDENTIALS_SUPERSEDED'`), or, with no `code`, a `POST /stop`, a `POST /logout` or `POST /force-kill` that found a running engine, or a data import (`stopOrphans`) of this session that began or finished while the start was waiting, or a delete of it still running or sent while the start was waiting and failed once it began removing (the start yields and launches nothing; after a stop, a force-kill or a delete that failed part-way a new `POST /start` clears it and starts the session, after a delete or an import that removed the session the retry answers `404`) · `421` this node does not hold the session's stored credentials (sent by a node to a peer during paired-node routing, and seen by a client only while an older node relays it during an upgrade; retry) · `503` the gateway is shutting down, the session could not be checked (the database could not serve the read) or claimed for this node, or, on PostgreSQL, a restore is running where the start would take over the session from a lapsed node (nothing was launched), or when `SESSION_PROXY_SECRET` is set and the paired node answered without a valid membership proof (nothing was launched), or the engine's browser or socket connection died during launch and the one automatic retry failed too (no engine is left running); the start can be retried · `504` the engine did not finish starting within its timeout (WhatsApp Web or the network unreachable, a stalled browser or resource limit, or, on whatsapp-web.js, an unreachable `proxyUrl`); the engine is torn down, so the start can be retried once the cause is addressed

#### POST /api/sessions/:sessionId/stop

Stop a session and disconnect WhatsApp.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

No request body.

**Response** `200`

```json
{
  "id": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "name": "my-bot",
  "status": "disconnected",
  "phone": "6281234567890",
  "pushName": "My Bot",
  "connectedAt": "2026-06-25T08:14:02.000Z",
  "lastActive": "2026-06-25T09:01:55.000Z",
  "createdAt": "2026-06-20T11:30:00.000Z",
  "updatedAt": "2026-06-25T09:10:00.000Z",
  "lastError": null,
  "restriction": null,
  "engineLoaded": false
}
```

Returned via `transformSession`; status typically becomes `disconnected`.

A stopped session stays down: boot auto-start (`AUTO_START_SESSIONS`) and the multi-node takeover sweep skip it until an explicit `POST /start`. The stop is recorded before the teardown, so a `502` stop keeps it too; a `409` refusal records nothing. Ownership is checked again in the stop write: if a live peer claimed the session after the initial check, the stop answers `409` without touching its engine or record. A stop that already passed the initial check can still record its independent intent during a pending delete; a concurrent start then yields rather than clearing it.

An accepted stop on an expired or missing foreign lease clears that claim in the same write, except while a delete holds it. Repeated stops during a delete preserve every claim field so the deleting node can renew; an independent stop remains if that delete is refused. If the former owner still runs, its next successful heartbeat detects lease loss and retires its engine. The stop response does not wait for that remote teardown.

**Errors:** `400` the session id has characters other than letters, digits and hyphens, or is longer than 128 characters · `401` · `403` · `404` not found · `409` another node currently holds this session's live engine (multi-node deployments) · `502` `SESSION_STOP_INCOMPLETE` — session stopped locally but the engine teardown did not complete (retryable; the graceful disconnect and the force-destroy escalation both failed, status `disconnected`, no success audit) · `503` the database did not answer the read of the session, the check of whether another node holds it or the write that records the stop, or, on PostgreSQL, a restore is running where the stop would take over the session from a lapsed node (nothing was stopped; a stop whose record the database did not confirm may have been recorded, and repeating it is safe; retry)

#### POST /api/sessions/:sessionId/logout

Attempt an engine-native unlink of this companion device, then tear the session down locally.

`stop` disconnects while keeping the stored credentials, and `delete` additionally purges the
on-disk auth directories (a symlinked one is only unlinked, see `DELETE /api/sessions/:sessionId`) and
the session row, but neither tells WhatsApp anything: the device stays listed under the account
holder's **Linked Devices** on the phone until they remove it by hand.
`logout` attempts the engine-native unlink operation itself.

A `200` means the engine-native unlink operation **and** the required local credential cleanup both
completed — for Baileys, a valid companion identity, an acknowledged `remove-companion-device` IQ
response, and removal of the on-disk auth dir; for whatsapp-web.js, the native `Client.logout()`
promise (including `LocalAuth.logout()`) settled. `200` is **not** an independent observation that
the handset UI no longer shows the linked device — only the linked device itself can observe that,
and callers must not claim otherwise. Because a completed unlink wipes the stored credentials, a
later `start` always requires a fresh QR scan or pairing code.

The session must be running — the unlink is a network round-trip that needs a live engine, so a
stopped session is rejected with `400` (the row is left untouched) rather than reported as a success
that never reached WhatsApp.

If the engine-backed logout attempt does not complete, the session is still torn down locally
(map reconciled, status `disconnected`) but the route returns `502` with a stable
`code: 'SESSION_LOGOUT_INCOMPLETE'`: no send / no acknowledgement / timeout or transport error / or
a local-cleanup failure. `phone` is cleared on this path and **no** `session_logged_out` audit row
is written (that audit is only written on the `200` path). Start the session again and retry the
logout. Do not assume the retry reconnects automatically or lands in a guaranteed QR state — whether
the old credentials remain usable depends on where the failure happened, and the route does not
report which.

On Baileys, a session with no linked device has nothing to unlink: it never linked, its pairing code
was never entered, or the phone removed the link, and the engine moved no unreadable credentials
aside (their device may still be linked). It is torn down locally the same way, `phone` is cleared,
no `session_logged_out` audit row is written, and the route returns `409`. Start the session to link
a device, or delete it; retrying the logout cannot change that.

A message received while the logout runs can be left out: unlike `stop`, a logout does not wait for one still
being stored, because the account it belongs to is being removed.

On Baileys, an unlink also deletes what the gateway stored for the account: its copies of the
session's messages (`baileys_stored_messages`) and the session's chat states (mute, archive, pin).
That happens once WhatsApp acknowledges the unlink this route sends, and equally on a
WhatsApp-initiated unlink: the next account to link the session must not quote or forward the old
one's messages, nor inherit its chat flags. The `messages` rows are kept, so earlier messages still
list and search, but a request that needs the stored copy (reply, forward, react, edit, delete,
star and pin among them) answers `404` `Message <id> not found` for every message from before the
unlink. Linking the same number again does not bring the copies back: the history WhatsApp then
replays fills the message list, not the store. The engine logs
`Cleared the stored messages of an unlinked account` and
`Cleared the stored chat states of an unlinked account` at that moment.

With `AUTO_START_SESSIONS=true`, auto-start selects sessions whose `phone` is non-null. Both a `200`
and a `502` logout clear `phone`, and a WhatsApp-initiated unlink reported by a running engine clears
it the same way, so none of those are auto-started on boot — an incomplete-logout (`502`)
session must be started explicitly and the logout retried by hand. A session stopped through
`POST /stop` or `POST /force-kill` is not auto-started either, until an explicit `POST /start`.
A session whose auto-start launch fails is tried again on its reconnect backoff. Meanwhile it reads
`initializing` with the reason in `lastError`, and it ends `failed` only once `maxReconnectAttempts` is
spent: with the default, unlimited, it is tried without end.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

No request body.

**Response** `200`

```json
{
  "id": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "name": "my-bot",
  "status": "disconnected",
  "phone": null,
  "pushName": "My Bot",
  "connectedAt": "2026-06-25T08:14:02.000Z",
  "lastActive": "2026-06-25T09:01:55.000Z",
  "createdAt": "2026-06-20T11:30:00.000Z",
  "updatedAt": "2026-06-25T09:11:00.000Z",
  "lastError": null,
  "restriction": null,
  "engineLoaded": false
}
```

Returned via `transformSession`; status becomes `disconnected` and `phone` is cleared (so the boot
auto-start does not resurrect the session). Recorded in the audit log as `session_logged_out`,
distinguishing an intentional unlink from a plain stop.

**Errors:** `400` session is not started (no engine to send through; the row is left untouched) · `401` · `403` · `404` not found · `409` Baileys: the session has no linked device, so there is nothing to unlink (stopped locally; `phone` cleared, no success audit; `start` it to link a device, or `delete` it) · `502` `SESSION_LOGOUT_INCOMPLETE` — session stopped locally but the logout operation did not complete (retryable; `phone` cleared, no success audit) · `503` the database did not answer the read of the session (nothing was logged out; retry)

#### POST /api/sessions/:sessionId/force-kill

Force-kill a stuck session (SIGKILL the wedged engine, then tear it down).

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

No request body.

**Response** `200`

```json
{
  "id": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "name": "my-bot",
  "status": "disconnected",
  "phone": "6281234567890",
  "pushName": "My Bot",
  "connectedAt": "2026-06-25T08:14:02.000Z",
  "lastActive": "2026-06-25T09:01:55.000Z",
  "createdAt": "2026-06-20T11:30:00.000Z",
  "updatedAt": "2026-06-25T09:12:00.000Z",
  "lastError": null,
  "restriction": null,
  "engineLoaded": false
}
```

Returned via `transformSession`.

Like `stop`, a force-killed session stays down across restarts and takeover until an explicit `POST /start`; a `400` refusal records nothing. Like `stop` too, it waits up to 3 seconds for a message the engine had already handed over to be stored and dispatched.

**Errors:** `400` session is not started (no live engine to kill) · `401` · `403` · `404` not found · `502` `SESSION_FORCE_KILL_INCOMPLETE`: session stopped locally but the engine force-kill did not complete (status `disconnected`, no success audit; a retry answers `400` because the engine is no longer registered, so restart the node to reap a leaked process) · `503` the database did not answer the read of the session (nothing was killed; retry)

#### POST /api/sessions/:sessionId/pairing-code

Request an 8-char pairing code to link via phone number (alternative to QR).

> ⚠️ **On the whatsapp-web.js engine, only request a code for a number you are prepared to re-link.** A request for a number that already has a linked session has been observed to end with WhatsApp revoking that device: the linked session logs a LOGOUT, its credentials are deleted, and it falls back to `qr_ready` with no phone. The gateway refuses with `409` a number that is the stored phone of another of its sessions (a Brazilian, Mexican or Argentine mobile number counts under either spelling of its marker digit), but it cannot see a link made on another gateway or only on the phone, and refuses nothing there. The request runs inside the shared WhatsApp Web page and resets its linking mode before asking for a code, so the blast radius is the account rather than the session. Baileys was not affected in the same tests and is not refused: sessions of one number may coexist there. Link by QR when a session of that number must stay up.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `RequestPairingCodeDto`

| Field         | Type   | Required | Constraints                                                                                       | Description                                                      |
| ------------- | ------ | -------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `phoneNumber` | string | Yes      | `@IsString`; `@IsNotEmpty`; `@Matches(/^[0-9]{6,15}$/)` (digits only, 6–15, no `+`/spaces/dashes) | International format: country code + number, e.g. `628123456789` |

```json
{ "phoneNumber": "628123456789" }
```

**Response** `201` — `PairingCodeResponseDto`

```json
{ "pairingCode": "ABCD1234", "status": "qr_ready" }
```

`status` is the lowercase session status.

On Baileys the session waits 5 minutes from the latest request for the code to be entered, and a repeat request starts the 5 minutes over. Past them the session registers again with a new QR, and the code it handed out can no longer link. From 60 s after the latest request until that new QR, `GET /api/sessions/:sessionId/qr` answers `400` (QR not ready yet): the QR shown before the request can no longer link either.

**Errors:** `400` validation, or session not started, or already authenticated · `401` · `403` · `404` not found · `409` session not waiting to be linked yet; wait for `status` to read `qr_ready` and retry (after a code was accepted, wait for `ready` instead). On Baileys a session that already reads `qr_ready` can still answer `409` while its socket is closing, for up to the WebSocket close timeout (30 s); that is retryable and the status follows shortly. On whatsapp-web.js a `409` also answers a number that is the stored phone of another session; log that session out or delete it before pairing this one. The refusal also tells a key scoped to this session alone that the number is linked to another session; it stays, since pairing that number can revoke the other session's device. · `503` whatsapp-web.js only: the gateway stopped waiting after its attempt budget, usually because WhatsApp Web kept reloading its QR page; retryable, and the last attempt's reason rides in the message. An attempt that timed out may still have reached WhatsApp, and a retry starts the linking flow again, so the unlink warning above applies to the retry too.

#### POST /api/sessions/:sessionId/presence/subscribe

Ask WhatsApp to start reporting who is online or typing in a chat.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped · **Engines:** Baileys only

There is no synchronous answer: presence cannot be _fetched_ from either engine, only received.
Updates arrive as the `presence.update` webhook and socket event; the latest is readable at
`GET /api/sessions/:sessionId/presence/:chatId`.

Two properties to design around:

- **The subscription belongs to the connection.** It does not survive a restart or an automatic
  reconnect, and must be re-issued. The gateway does not silently replay subscriptions, because a
  replay would report a presence the account never actually asked for.
- **Subscribe per chat, not to everything.** WhatsApp emits an update on every transition — each time
  someone starts and stops typing — so a broad subscription is a firehose. Only genuine state
  _changes_ are dispatched onward, which bounds the event volume but not the socket traffic.

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `SubscribePresenceDto`

| Field    | Type   | Required | Constraints                                                                                                    | Description                                                                               |
| -------- | ------ | -------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `chatId` | string | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` (localpart@host, no whitespace) | Chat ID in the neutral form the gateway returns, on either engine, e.g. `1234567890@c.us` |

**Response** `200`

```json
{ "success": true }
```

**Errors:** `400` validation, session not started, or a malformed chat id (a phone id that is not the number with its country code in digits, such as one with a leading 0 or a `+`, or a malformed id of any other kind, §6.1) · `401` · `403` · `404` session not found · `501` the active engine cannot observe presence (whatsapp-web.js exposes only `sendPresenceAvailable`/`sendPresenceUnavailable`, which publish the account's _own_ presence, and emits no presence event) · `409` conflict or engine not ready (retryable) · `503` Baileys recipient lookup failed or timed out before the operation was sent

#### GET /api/sessions/:sessionId/presence/:chatId

The last presence reported for a chat.

**Auth:** API key (VIEWER) · **Scope:** session-scoped

**Response** `200`

```json
{
  "chatId": "1234567890@c.us",
  "participants": [{ "id": "1234567890@c.us", "state": "composing", "lastSeen": 1786000000 }],
  "observedAt": "2026-08-03T12:00:00.000Z"
}
```

`state` is one of `available` / `unavailable` / `composing` / `recording` / `paused` — the middle two
mean actively typing or recording _in this chat_, `paused` means they stopped without sending.
`lastSeen` is epoch **seconds** and is absent whenever the contact's privacy settings hide last-seen,
which is the default for most accounts and is not an error. `groupOnlineCount` appears for groups
when WhatsApp reports it. A 1:1 chat still returns a `participants` array, holding the one contact.

The chat may be written in any form the subscribe route accepts (`@c.us`, `@s.whatsapp.net`, a `:device` suffix, upper case). On Baileys a phone number also finds the report WhatsApp sent from the contact's `@lid` once that pairing has been reported, and the body's `chatId` is the id the report came from.

`observedAt` is when **this gateway** received the report, not a WhatsApp timestamp. Presence is
short-lived, so an old `observedAt` means the state is stale rather than steady.

The body is `null` when nothing has been reported — the chat was never subscribed, or nothing has
changed since. That is a normal state rather than a missing resource, so it is `200` with a null
body, not a `404`. Presence is held in memory and never persisted: answering "typing" from before a
restart would be worse than answering nothing.

**Errors:** `400` the session id has characters other than letters, digits and hyphens, or is longer than 128 characters · `401` · `403` · `404` session not found

#### PUT /api/sessions/:sessionId/presence

Set the account's OWN global presence: appear online or offline. WhatsApp routes notifications away
from the phone while a linked device announces itself online, so a headless bot that never goes
offline suppresses the phone's own alerts — `available: false` hands them back. Supported on both
engines.

A successful call is remembered for the life of the running engine and re-applied once each time
that connection opens, including a Baileys transient reconnect. Baileys announces itself on connect
(`available` unless `BAILEYS_MARK_ONLINE_ON_CONNECT=false`), which would otherwise replace the
caller's choice, as would a change of the account's push name, after which it is re-applied too. The
preference is dropped whenever the gateway replaces the engine: stop, restart,
reconnect recovery, a watchdog recycle, or a takeover by another node. Re-issue it after
`session.status` reports `ready` again. On Baileys, typing, recording and outbound sends do not
change global presence.

Not best-effort: a failure surfaces instead of leaving the account silently online.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Request body** — `SetOwnPresenceDto`

| Field     | Type    | Required | Description                                      |
| --------- | ------- | -------- | ------------------------------------------------ |
| available | boolean | Yes      | `true` = appear online, `false` = appear offline |

```json
{ "available": false }
```

**Response** `200`

```json
{ "success": true }
```

**Errors:** `400` session not started / validation · `401` · `403` key lacks OPERATOR role · `404` session not found · `409` engine not ready · `503` the whatsapp-web.js page died or did not answer within the protocol timeout (retryable)

#### POST /api/sessions/:sessionId/chats/read

Mark a chat as read/seen.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `MarkChatReadDto`

| Field        | Type     | Required | Constraints                                                                                                    | Description                                                                                                          |
| ------------ | -------- | -------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `chatId`     | string   | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` (localpart@host, no whitespace) | Chat ID in the neutral form the gateway returns, on either engine, e.g. `1234567890@c.us`                            |
| `messageIds` | string[] | No       | `@IsArray`; `@ArrayNotEmpty`; `@ArrayMaxSize(100)`; each a non-empty token with no whitespace                  | Messages to acknowledge. Omit the field to acknowledge only the newest received message; an empty array is rejected. |

Baileys acknowledges individual messages rather than chats, and the receipt enumerates ids instead of carrying a read-up-to watermark. Without `messageIds` only the newest received message gets a receipt: the one the engine holds in memory, else, for a session restarted since it arrived, the newest received message the gateway stored. A burst therefore leaves its earlier messages unread. Each supplied id is resolved through the message store, which is what carries the `participant` a group receipt needs. An id the store never held (history backfill) in a group takes its `participant` from the author the gateway stored for that message; one with no stored author is left out of the receipt, and the route answers `{ "success": false }` when none of the ids could be named. No receipt is sent for a message of the account's own either, so a list of nothing else answers `{ "success": false }` as well. Under `STORE_EPHEMERAL_MESSAGES=false` neither the store nor the gateway keeps a message received in a disappearing-messages chat, so in a group such an id is left out of the receipt. Ignored by whatsapp-web.js, whose own `sendSeen` is chat-level.

Once a receipt that names the chat's newest received message has gone out, Baileys sets the chat's `unreadCount` back to `0` in `GET /api/sessions/:sessionId/chats`: the engine counts each message received, and lowers that for no read made through the API. Nothing more is sent for it. The value is the number of messages received since the chat was last read (for `status@broadcast`, whose statuses are viewed one by one and expire, the count of the last batch alone). A read reads the chat up to the newest message it names, by the time WhatsApp gives them: what came after that is left, whether it overtook the read or the read named older messages alone, and a message named again, or read with the chat before, changes nothing. A read on another device of the account, the phone included, does the same. Of the messages from before its last start, and of any older than the newest 5000 since (`BAILEYS_SESSION_STORE_MAX_ENTRIES`), the gateway knows how many were unread, and not which: a read through the API that names older ones alone leaves them, and the receipt of another device takes one off for each it names. After a restart a count can stand for messages the gateway never stored or no longer holds: a read without `messageIds` then sends no receipt and answers `{ "success": false }`, but resets it. A contact's encrypted edit or reaction, a pin, a keep-in-chat toggle, an album header, an event RSVP, an encrypted comment or a lone fast-ratchet sender-key distribution, each of which the engine counts as a received message, does not raise the count when it arrives on its own, does not list a chat the engine holds no record of, and does not bring back a chat deleted on WhatsApp, as a message of its own does. Such a message that arrives while the engine holds a history chunk of the chat (a new link's first sync or a history fetch) or an upsert of it is merged into that chunk. When the chunk then counts only that message (a count of one, or the number of such messages that arrived in one batch, below), it neither becomes the chat's last message nor brings back a deleted chat, and its time does not replace a time the chat already has; a chat the engine holds no other time for is listed at the time the phone gave it, with no `lastMessage`. The count the engine adds for it stays in the chunk's, so the chat can be listed with as many unread messages more than it holds as such messages were merged; a chunk that held a count of its own, or that a text was merged into as well, counts more and is left as the engine hands it over, so the message can still date the chat and bring back a deleted one. The engine merges what arrives in one batch, as after a reconnect: two or more such messages for one chat are recognised the same way when the engine counted no message of its own for the chat in that batch (a history chunk only when its count is exactly their number), and the chat is left as it was; when a message of its own came in the same batch, it alone is counted, lists a chat the engine holds no record of and brings back a chat deleted on WhatsApp. A count the messages do not explain adds nothing: it is that of a message handed over before the rest of its batch, which was counted as it came. An unread mark set on the phone, or its undo, that comes in one batch with a message, of its own or not, is told apart from it, and the messages received since it was made keep their count. A chat marked unread by hand, through `POST /api/sessions/:sessionId/chats/unread` or on the phone, is listed with `unreadCount` `-1` and takes a second write that undoes the mark in the account's app state, keyed to the newest message the chat holds and not sent when the session knows none. A message received after the mark lists the chat with its count in place of `-1`, the messages that were unread before the mark included; the mark is still on the account, and the read that covers that message undoes it too. That write does not change the answer: when WhatsApp refuses it or does not confirm it within the request budget, a warning is logged, the route still answers for the receipt, and the chat is listed with `-1` again. The count of a message received since the write was made stays, also when WhatsApp confirms it only after that budget.

```json
{ "chatId": "1234567890@c.us", "messageIds": ["3EB0C767D26B8A3F1A2B", "3EB0C767D26B8A3F1A2C"] }
```

**Response** `200`

```json
{ "success": true }
```

Returns HTTP `200`, matching the OpenAPI contract.

> **`success: false` is a real outcome on the Baileys engine.** The read receipt is sent against the
> newest message the chat received, in memory or stored, so a chat with neither (one holding only
> the account's own sends included) is reported as declined rather than marked read, unless it was
> marked unread by hand: the mark is then undone without a receipt, and `success` tells whether
> WhatsApp confirmed it. The whatsapp-web.js engine reads the chat from the page and needs no local history, but it still
> answers `success: false` for a chat the page cannot find or when the page declines the read.

**Errors:** `400` validation, session not started, or a malformed `chatId` (§6.1) · `401` · `403` · `404` session not found · `409` the session is not connected (engine exists but is not `ready`) · `503` WhatsApp did not answer within the request budget, or the engine’s browser page died — the change may or may not have been applied

#### POST /api/sessions/:sessionId/chats/unread

Mark a chat as unread.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `MarkChatUnreadDto`

| Field    | Type   | Required | Constraints                                                                    | Description                                                                               |
| -------- | ------ | -------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `chatId` | string | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` | Chat ID in the neutral form the gateway returns, on either engine, e.g. `1234567890@c.us` |

This route takes `chatId` alone. It previously shared `MarkChatReadDto`, which is why the two are described separately now that the read body carries `messageIds`.

On Baileys the mark is keyed to the chat's newest message: the one held in memory, else the newest one the gateway stored. With neither it is sent without one, which WhatsApp applies to a chat in the list. The route answers `success: false` instead for an archived chat, which the phone leaves unmarked without one, and for an id the session knows no chat for.

On whatsapp-web.js the answer is the state of the chat once WhatsApp Web has stored the change: `success: false` means the chat is not marked unread, because the page knows no such chat, the chat is a channel, or the mark was not stored.

```json
{ "chatId": "1234567890@c.us" }
```

**Response** `200`

```json
{ "success": true }
```

Returns HTTP `200`, matching the OpenAPI contract.

**Errors:** `400` validation, or session not started · `401` · `403` · `404` session not found · `409` the session is not connected (engine exists but is not `ready`) · `503` WhatsApp did not answer within the request budget, or the engine’s browser page died — the change may or may not have been applied

#### DELETE /api/sessions/:sessionId/chats/:chatId/messages

Delete every message in a chat, keeping the chat itself in the list.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description                                                                                                                               |
| ----------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId` | string | Session id                                                                                                                                |
| `chatId`    | string | Chat ID in the neutral form the gateway returns, on either engine, e.g. `120363401234567890@g.us`. URL-encode it if your client does not. |

**Response** `200`

```json
{ "success": true }
```

On success the gateway also removes its stored copies of the chat's messages (rows, inline and archived media, search entries) and emits `message:deleted` for each. Changes made on the phone are not mirrored. On Baileys the chat's `unreadCount` goes back to the messages that came meanwhile, `0` as a rule, as it does when the chat is cleared on the phone.

> **`success: false` is a real outcome**: an unknown chat on whatsapp-web.js, or on Baileys a chat
> with no message in memory or stored — the clear is an app-state modification keyed to the chat's
> last message, and the gateway never guesses one.

**Errors:** `400` session not started · `401` missing/invalid API key · `404` session not found · `409` the session is not connected (engine exists but is not `ready`) · `503` WhatsApp did not answer within the request budget, or the engine’s browser page died — the change may or may not have been applied

#### POST /api/sessions/:sessionId/chats/archive

Archive or unarchive a chat.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `ArchiveChatDto`

| Field     | Type    | Required | Constraints                                                                                                                                              | Description                                                                                       |
| --------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `chatId`  | string  | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` (localpart@host, no whitespace)                                           | Chat ID in the neutral form the gateway returns, on either engine, e.g. `120363401234567890@g.us` |
| `archive` | boolean | Yes      | `@IsBoolean` (strict: the exact strings `"true"`/`"false"` map to booleans; any other string such as `"0"` or `"no"` is rejected, not coerced to `true`) | `true` to archive, `false` to unarchive                                                           |

```json
{ "chatId": "120363401234567890@g.us", "archive": true }
```

**Response** `200`

```json
{ "success": true }
```

> On the Baileys engine the archive is an app-state modification keyed to the chat's **last
> message**: the one held in memory, else the newest one the gateway stored. A chat with neither,
> one that had no traffic since the session started and none stored, is archived without one, which
> WhatsApp applies as well. An id the session knows no chat for (no chat record, persisted state or
> stored message) answers `success: false`: Baileys replays its own change locally, so archiving it
> would list a chat the account does not have.

> On whatsapp-web.js the answer is the state of the chat once WhatsApp Web has stored the change: `success: false`
> means the chat is not archived (or not unarchived) as asked, because the page knows no such chat, the change was not
> stored, or an opposite change of the same moment came after it.

> **An archive made through this route raises `chat.update` as one made on the phone does,** when it
> changes the chat's archive flag. The response reports the outcome of this call.

**Errors:** `400` session not started · `401` missing/invalid API key · `404` session not found · `409` the session is not connected (engine exists but is not `ready`) · `503` WhatsApp did not answer within the request budget, or the engine’s browser page died — the change may or may not have been applied

#### POST /api/sessions/:sessionId/chats/mute

Mute a chat's notifications until a given moment, or unmute it.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `MuteChatDto`

| Field       | Type           | Required | Constraints                                                                                                    | Description                                                                                       |
| ----------- | -------------- | -------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `chatId`    | string         | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` (localpart@host, no whitespace) | Chat ID in the neutral form the gateway returns, on either engine, e.g. `120363401234567890@g.us` |
| `muteUntil` | number \| null | Yes      | `@IsInt`; `@Min(1)`; `@Max(9007199254740991)` when not `null`                                                  | Epoch **milliseconds** the mute expires at, or `null` to unmute                                   |

```json
{ "chatId": "120363401234567890@g.us", "muteUntil": 4102444800000 }
```

```json
{ "chatId": "120363401234567890@g.us", "muteUntil": null }
```

**Response** `200`

```json
{ "success": true }
```

> **`muteUntil` is required, and `null` is not the same as omitting it.** The two plausible readings
> of a missing field — unmute, or mute forever — are opposites, so the endpoint rejects the omission
> with a `400` instead of guessing. Send `null` to unmute; a form-encoded body can set a number but cannot carry `null`, so unmuting needs a JSON body. To mute indefinitely, send a far-future
> timestamp, at most `9007199254740991` (`Number.MAX_SAFE_INTEGER`, the largest integer a JSON number
> carries exactly; a larger one is a `400`): neither engine exposes a portable "forever" value
> (whatsapp-web.js uses `-1` internally, Baileys has none), so the API keeps one well-defined shape.

> **Milliseconds, not seconds.** This was measured against a live WhatsApp account rather than read
> off the protocol: the app-state field is the unsuffixed `MuteAction.muteEndTimestamp` while the same
> proto spells other millisecond fields `…Ms`, which reads as seconds and is wrong. A seconds-scale
> value is an instant in 1970, so the mute expires the moment it is set — and the request still
> answers `200`, because nothing in the chain rejects a timestamp in the past.

> **Unlike `chats/archive`, there is no declined outcome.** The mute change is not keyed to the chat's
> last message on either engine, so a chat with no known history mutes like any other. The response is
> always `{ "success": true }` or an error.

**Errors:** `400` session not started, invalid `chatId`/`muteUntil`, a malformed `chatId` (§6.1), a channel id on the whatsapp-web.js engine (a channel is muted through `POST /api/sessions/:sessionId/channels/:channelId/mute`), or a `chatId` the whatsapp-web.js engine cannot resolve (the Baileys engine answers `success: true` for a chat it has never seen, and `400` for a phone `chatId` held under a LID that neither the stored mapping nor a WhatsApp lookup pairs) · `401` missing/invalid API key · `404` session not found · `409` the session is not connected (engine exists but is not `ready`) · `503` WhatsApp did not answer within the request budget, or the engine’s browser page died — the change may or may not have been applied

#### POST /api/sessions/:sessionId/chats/pin

Pin a chat to the top of the chat list, or unpin it. Chat-level — distinct from
`messages/pin`, which pins a message inside a chat.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `PinChatDto`

| Field    | Type    | Required | Constraints                                                                                                                                              | Description                                                                                       |
| -------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `chatId` | string  | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` (localpart@host, no whitespace)                                           | Chat ID in the neutral form the gateway returns, on either engine, e.g. `120363401234567890@g.us` |
| `pin`    | boolean | Yes      | `@IsBoolean` (strict: the exact strings `"true"`/`"false"` map to booleans; any other string such as `"0"` or `"no"` is rejected, not coerced to `true`) | `true` to pin, `false` to unpin                                                                   |

```json
{ "chatId": "120363401234567890@g.us", "pin": true }
```

**Response** `200`

```json
{ "success": true }
```

> **`success: false` means the chat is not pinned (or not unpinned) as asked.** WhatsApp allows at most
> **three** pinned chats: on the whatsapp-web.js engine a fourth pin returns `success: false` without changing
> anything. That engine answers the state of the chat once WhatsApp Web has stored the change, so a change that was
> not stored, or an opposite one of the same moment that came after it, reads the same.

> **The Baileys engine cannot see that cap.** It writes an app-state patch and WhatsApp reports
> nothing back, so it answers `success: true` for every accepted request — including a fourth pin
> that WhatsApp may then decline on its own. Treat `true` on that engine as "the request was sent",
> not "the chat is pinned". Unlike `chats/archive` the patch is not keyed to the chat's last message,
> so a chat with no known history pins normally.

**Errors:** `400` session not started, a malformed `chatId` (§6.1), or a `chatId` the whatsapp-web.js engine cannot resolve (the Baileys engine answers `success: true` for a chat it has never seen, and `400` for a phone `chatId` held under a LID that neither the stored mapping nor a WhatsApp lookup pairs) · `401` missing/invalid API key · `404` session not found · `409` the session is not connected (engine exists but is not `ready`) · `503` WhatsApp did not answer within the request budget, or the engine’s browser page died — the change may or may not have been applied

#### POST /api/sessions/:sessionId/chats/delete

Delete a chat from the chat list (e.g. a group you have left).

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `DeleteChatDto`

| Field    | Type   | Required | Constraints                                                                                                    | Description                                                                                       |
| -------- | ------ | -------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `chatId` | string | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` (localpart@host, no whitespace) | Chat ID in the neutral form the gateway returns, on either engine, e.g. `120363401234567890@g.us` |

```json
{ "chatId": "120363401234567890@g.us" }
```

**Response** `200`

```json
{ "success": true }
```

Returns HTTP `200`, matching the OpenAPI contract.

On success the gateway also removes its stored copies of the chat's messages (rows, inline and archived media, search entries) and emits `message:deleted` for each. Changes made on the phone are not mirrored.

> **`success: false` is a real outcome**, as with the clear: on Baileys the delete is keyed to the
> chat's last message, in memory or stored, and a chat with neither is not deleted.

**Errors:** `400` validation, or session not started · `401` · `403` · `404` session not found · `409` the session is not connected (engine exists but is not `ready`) · `503` WhatsApp did not answer within the request budget, or the engine’s browser page died — the change may or may not have been applied

#### POST /api/sessions/:sessionId/chats/typing

Send a typing/recording presence indicator to a chat (or clear it with `paused`).

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Request body** — `SendChatStateDto`

| Field    | Type                                | Required | Constraints                                                                                                    | Description                                                                               |
| -------- | ----------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `chatId` | string                              | Yes      | `@IsString`; `@IsNotEmpty`; `@MaxLength(255)`; `@Matches(/^[^\s@]+@[^\s@]+$/)` (localpart@host, no whitespace) | Chat ID in the neutral form the gateway returns, on either engine, e.g. `1234567890@c.us` |
| `state`  | `typing` \| `recording` \| `paused` | Yes      | `@IsIn(['typing','recording','paused'])`                                                                       | `typing`/`recording` show the indicator; `paused` clears it                               |

```json
{ "chatId": "1234567890@c.us", "state": "typing" }
```

**Response** `200`

```json
{ "success": true }
```

Always returns `{ "success": true }` (the service returns void; the controller hardcodes `true`).

**Errors:** `400` validation, session not started, or a malformed chat id a send refuses (§6.1) · `401` · `403` · `404` session not found · `409` conflict or engine not ready (retryable)

#### DELETE /api/sessions/:sessionId

Delete a session.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Path parameters**

| Name        | Type   | Description |
| ----------- | ------ | ----------- |
| `sessionId` | string | Session id  |

**Response** `204` — empty body (`@HttpCode(204)`, returns void). A `findOne` lookup runs first, so a missing id yields `404`.

The delete holds its claim while it runs. Each destructive batch and the final transaction lock the session row and check its owner in that transaction. If another node takes over an expired claim, the old delete answers `409` before its next removal; earlier committed batches remain removed. That refusal preserves the newer owner's intent and engine. Hooks run outside these transactions.

The delete first removes the session's messages, finished message batches, webhook outbox rows, webhook delivery-failure records and integration dead-letter rows in batches (on SQLite up to 2000 rows, each sized to about 150 ms, a statement also stopping at 4 MiB of stored payload; 500 rows on PostgreSQL) that are not atomic with the rest: a failure part-way (a database error, a timeout, a restart), while the delete still owns its claim, leaves the session in place with fewer rows and stopped, as `POST /stop` leaves it, and repeating the delete finishes it. It then removes, in one transaction, the session's other message batches, chat states, received statuses, webhooks, templates, stored Baileys messages, automation rules, send-pacing chat spellings and send idempotency claims together with the session itself, then purges its on-disk auth data. It keeps the audit log, the LID mappings, and the integration conversation mappings (so a session restored with its id keeps its provider conversations), which are pruned `INGRESS_RETENTION_DAYS` (default 90) after the delete; ingress dedup rows age out on their own after `INGRESS_DEDUP_RETENTION_DAYS` (default 7).

The delete removes no file from the media store. The session's received-status media (`statuses/<sessionId>/`) and archived chat media (`chat-media/<sessionId>/`) stay on the local disk or in the S3 bucket until the orphan sweeps remove them; the rows that pointed to them are gone, so no message or status media route serves them. A sweep deletes a file once it has found it unreferenced for the grace window (`STATUS_ORPHAN_GRACE_MS` and `CHAT_MEDIA_ORPHAN_GRACE_MS`, 1 hour by default) and runs hourly by default (`STATUS_ORPHAN_SWEEP_INTERVAL_MS` and `CHAT_MEDIA_ORPHAN_SWEEP_INTERVAL_MS`), so with the defaults the files go one to two hours after the delete, three at most when a pass falls just short of the grace window, and later when the gateway restarts in between, since the time a sweep first saw a file is kept in memory. Those times hold while a prefix has at most 100000 unreferenced files. A sweep tracks no more than that for its prefix (`statuses/` and `chat-media/` are counted apart, and the files of every session count together) and meets the others only once its deletes have made room, so each further 100000 files of one prefix go one sweep later than the 100000 before them.

An auth directory that is a symbolic link (a profile relocated onto another volume) is removed as a link only: what it points to stays in place, with any WhatsApp login stored there, and a warning in the log names it (`action=engine_purge_link`). Remove that directory by hand to destroy the login.

**Errors:** `400` the session id has characters other than letters, digits and hyphens, or is longer than 128 characters · `401` missing/invalid key · `403` key not scoped to this session, or key role below OPERATOR · `404` session not found · `409` credential teardown for the same session name still in flight (retryable; body carries `code: 'SESSION_NAME_TEARDOWN_PENDING'`; on a `409` the row is **not** deleted and no hook/auth-purge runs — retry after cleanup settles), or, on a multi-node deployment, another node currently holds this session's live engine (no `code`; nothing is deleted; send the delete to the owning node), or ownership changed during removal (earlier batches may already be removed) · `421` this node does not hold the session's stored credentials (sent by a node to a peer during paired-node routing, and seen by a client only while an older node relays it during an upgrade; retry) · `503` the session could not be read, checked, claimed or recorded for the delete because the database did not answer (nothing is deleted; a delete whose record the database did not confirm may have been recorded, and repeating it is safe; retry), or, on SQLite, another database transaction stayed open for 10 s before a delete transaction (no further rows are removed; retry), or, on PostgreSQL, a restore is replacing the database (nothing is torn down or removed; retry once it has ended; a restore asked for while a delete runs answers `409`), or the node holding this session's stored credentials could not be reached and this node does not hold the current recorded credential set (nothing is deleted; retry once it is back, or start the session with `relink=true` on a live node, then delete it, and remove that node's session directory and the old linked device by hand), or the paired node failed membership verification (nothing is deleted; retry once it is back and upgraded with the same `SESSION_PROXY_SECRET`)

### 6.4.2 Messages

All routes are mounted under `/api/sessions/:sessionId/messages`. Reads (`GET` history, batch status, reactions) accept any valid API key (including VIEWER). All write/send routes require **API key (OPERATOR)** or higher. Single-recipient send routes return `MessageResponseDto { messageId, timestamp }` (`timestamp` is an epoch **number** in seconds; there is no `status` field); `POST send-bulk` instead returns `202` with `BulkMessageResponseDto`. The global ValidationPipe runs `whitelist` + `forbidNonWhitelisted`, so any body field not listed below is rejected with `400`.

#### Chat ids

A `chatId` (and `fromChatId` / `toChatId` on `forward`) in a send or message-action body, and the matching `chatId` of the MCP message tools, must be `localpart@host` with no whitespace, for example `6281234567890@c.us`, `120363000000000001@g.us`, `1234567890123@s.whatsapp.net` or `1234567890123@lid`. A bare phone number, a number sent as a JSON number, or any other text without a domain answers `400` with `chatId must be a valid chat JID in the form localpart@host`; it used to reach the engine and answer `500`.

#### Idempotent sends

The single-recipient send routes (`send-text`, `send-interactive`, `send-template`, `send-image`, `send-album`, `send-video`, `send-audio`, `send-document`, `send-location`, `send-contact`, `send-sticker`, `send-poll`, `reply`, `forward`, `click-button`), the four status posts (`POST /api/sessions/:sessionId/status/send-text`, `send-image`, `send-video`, `send-voice`), and group creation (`POST /api/sessions/:sessionId/groups`) accept an optional `Idempotency-Key` request header, so a client can retry after a timeout or a dropped connection without sending or creating twice. Without the header nothing changes. The catalog send (`POST /api/sessions/:sessionId/messages/send-product`) ignores the header, so a retry of it sends again.

The key is 1-255 visible ASCII characters (a UUID works), scoped per `(sessionId, apiKeyId, idempotencyKey)` so distinct API keys on the same session do not collide (unauthenticated or default calls without an API key id share `""`), and is held for **24 hours** from the first request. Within that window:

| Retry with the same key                                                                                     | Answer                                                                                                     |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| first request succeeded, same route and body                                                                | the first response again, with `Idempotent-Replayed: true`; nothing is sent                                |
| first request still running                                                                                 | `409` `IDEMPOTENCY_KEY_IN_PROGRESS`; retry after it finishes                                               |
| first request failed with an uncertain delivery outcome                                                     | `409` `IDEMPOTENCY_OUTCOME_UNKNOWN`: the message may have gone out; check the chat, then use a **new** key |
| first request failed before calling the engine (a `4xx` or `501` refusal, or a `503` the database answered) | the key was freed, so the retry runs as a new request                                                      |
| the engine proved that nothing was sent, or WhatsApp rate-limited the request first                         | the key was freed, so the retry runs as a new request                                                      |
| different route or body (key order in the JSON does not matter)                                             | `422` `IDEMPOTENCY_KEY_REUSED`                                                                             |

A malformed key, or the header sent twice, gets `400` `IDEMPOTENCY_KEY_INVALID`. A request still running ten minutes after it was claimed (its node most likely stopped) reads as `IDEMPOTENCY_OUTCOME_UNKNOWN` once it had handed its message to the engine; one that had not frees the key, so the retry runs as a new request. Should the first request reach the engine after that, it sends nothing, answers `409` `IDEMPOTENCY_KEY_IN_PROGRESS`, and its message is stored as `failed`. HTTP status alone does not prove that nothing was sent: an engine can report `409` after attempting delivery, so engine-stage failures retain the key unless the engine proves that nothing was sent: a transport failure or a not-ready `409` before the message was handed over (the session not ready, WhatsApp Web reloading its page, or a Baileys connection replaced or stopped meanwhile), media it could not fetch, a sticker it could not read or convert (on whatsapp-web.js, one that is neither an image nor a video, or a video its host could not convert), a quoted, replied-to or forwarded message it does not hold (on Baileys, or holds under another chat), a send the engine cannot make (a `501`), a group WhatsApp refused to create, on whatsapp-web.js a post that WhatsApp refused in a channel or a forward that added no copy, or, on Baileys, a preview image it could not read, a media upload that WhatsApp's media host refused, or a recipient WhatsApp reports as not registered. A not-ready `409` after the send was attempted keeps the key: a whatsapp-web.js send being retried after `No LID for user`, a whatsapp-web.js send that a page reload cut short, or a Baileys connection lost while the message was written. Keys are stored in the data database (`send_idempotency_keys`); concurrent processes using that database share the claim, and the session-owner proxy forwards the header. This does not change the deployment support limits in [Horizontal scaling](./13-horizontal-scaling.md). `send-bulk` does not take the header: retrying its request can create another batch. A call that outlives the 24-hour key window is outside the retry guarantee.

#### GET /api/sessions/:sessionId/messages

Get persisted message history for a session from the local DB (paginated, filterable). Reads the DB only — does not hit WhatsApp.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Query parameters**

| Name        | Type    | Required | Default   | Description                                                                                                                                                                                                                             |
| ----------- | ------- | -------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| chatId      | string  | No       | —         | Filter by chat ID. Matched across `@c.us` / `@s.whatsapp.net` dialects via the lid-mapping table. Required for a key restricted to selected chats.                                                                                      |
| from        | string  | No       | —         | Filter by sender; matches `from` or a group message's `author`. A phone also matches any lid that resolves to it.                                                                                                                       |
| limit       | integer | No       | 50        | Clamped to `[1,100]`; a non-finite value falls back to 50.                                                                                                                                                                              |
| offset      | integer | No       | 0         | Clamped to `>=0` and capped at `9007199254740991`, which returns an empty page; a non-finite value falls back to 0.                                                                                                                     |
| after       | string  | No       | —         | Keyset cursor: the `id` of the last message of the previous page. Anchors the window to a row rather than a count, so a message arriving mid-walk cannot shift it. Takes precedence over `offset`. Unknown in this session gives `400`. |
| inlineMedia | boolean | No       | true      | Set `false` (or `0`) to omit every inline media payload, leaving each row's `{ omitted, sizeBytes }` marker and the media endpoint. The budget below is per response, so a paged walk pulls it afresh on every page.                    |
| messageId   | string  | No       | (none)    | Exact WhatsApp message reference within the session and optional chat filter.                                                                                                                                                           |
| since       | number  | No       | (none)    | Inclusive lower message-time bound, Unix epoch milliseconds.                                                                                                                                                                            |
| until       | number  | No       | (none)    | Exclusive upper message-time bound, Unix epoch milliseconds.                                                                                                                                                                            |
| direction   | string  | No       | (none)    | `incoming` or `outgoing`.                                                                                                                                                                                                               |
| type        | string  | No       | (none)    | Exact stored type token, such as `text`, `image` or `voice`; no search text required.                                                                                                                                                   |
| orderBy     | string  | No       | createdAt | Newest first by ingestion time (`createdAt`) or message time (`timestamp`).                                                                                                                                                             |

Time bounds accept decimal or scientific notation from 0 to 9007199254740991 milliseconds. Blank, malformed, non-finite, unsafe or reversed bounds return `400`. They compare against stored whole-second message times, with `since` inclusive and `until` exclusive. `orderBy=timestamp` uses the message UUID as its tie-breaker and excludes unknown message times. Without these options, ingestion-time ordering and existing stored rows are preserved.

With a time bound or `orderBy=timestamp`, `unknownTimestampTotal` counts rows matching all non-time filters whose message time is unknown. Those rows are excluded from `messages` and `total`. This describes stored history; exhausting a page does not prove complete remote WhatsApp history.

Keep the same filters and order when continuing with `after`. When using the new filters, the anchor must belong to the selected session, chat, sender, type, direction, message reference and time window. An unknown, deleted or mismatched anchor returns `400`. Concurrent older arrivals may appear on subsequent pages; pagination does not freeze the archive.

Example (stored messages for 2026-09-20 in Europe/Vienna):

```http
GET /api/sessions/:sessionId/messages?since=1789855200000&until=1789941600000&orderBy=timestamp&inlineMedia=false&limit=100
```

**Response** `200`

```json
{
  "messages": [
    {
      "id": "9f1c2e7a-2b3d-4c5e-8a91-0d1e2f3a4b5c",
      "sessionId": "3f6b2a1c-8d4e-4f7a-9b2c-5e1d0a7c6b48",
      "waMessageId": "true_628123456789@c.us_3EB0ABCD",
      "chatId": "628123456789@c.us",
      "from": "6281234567890",
      "to": "628123456789@c.us",
      "chatName": null,
      "author": null,
      "body": "Hello from OpenWA!",
      "type": "text",
      "direction": "outgoing",
      "timestamp": 1719312000,
      "metadata": null,
      "mediaPath": null,
      "mediaMimetype": null,
      "status": "sent",
      "createdAt": "2026-06-25T09:20:00.000Z"
    }
  ],
  "total": 1
}
```

Each `Message`: `{ id (uuid), sessionId, waMessageId (string|null), chatId, from, to, chatName (string|null; the sender's push name, or their saved contact name when no push name was reported), author (string|null; the real sender of a group, status or broadcast-list message, where from holds the group, status@broadcast or list id; on Baileys a list message the account received is filed under the sender, so from is the sender too), body (string|null), type, direction ('incoming'|'outgoing'), timestamp (number|null), metadata (object|null), mediaPath (string|null; storage key of archived media), mediaMimetype (string|null), status ('pending'|'sent'|'delivered'|'read'|'failed'), createdAt (ISO date) }`. By default, ordered by `createdAt` DESC, then by a dialect-dependent second key. The tiebreaker matters: `createdAt` is not unique (SQLite stores whole seconds, a PostgreSQL bulk write ties every row it inserts, and a history backfill carries WhatsApp's own second-resolution timestamp), and without a total order two pages of one walk can repeat a row and omit another. On SQLite the second key is `rowid`, the stored insertion sequence, so messages sharing a second come back in the order they arrived. PostgreSQL has no equivalent (`ctid` moves on every ack update), so it keeps `id`, a random uuid: the walk is equally correct there, but a same-second group is not in arrival order. Note that `offset` still addresses a position by count, so a list taking concurrent writes can shift under a walk: a message arriving mid-walk pushes every older row down one, and the next page re-serves a row the previous one already returned. Pass `after` instead to walk a live chat safely; it anchors on the last row you received, which an arriving message cannot move. The response is the raw service object (no envelope). Unlike the live `IncomingMessage` shape below, this persisted `Message` does **not** carry `kind` — re-derive the chat kind from `chatId` (see `ChatKind` / `chatKind()`) if needed. When present, `metadata` may include `media`, `quotedMessage`, `call`, `reactions`, `poll { name, options, allowMultipleAnswers }` for a poll creation message, `adReferral` for a message sent from a Click-to-WhatsApp ad (Baileys, as its sender's client reported it; see [Webhook events](#event-catalog)), `isAiGenerated: true` for a message the AI agent of a business wrote (see there too), and, for Baileys inbound business prompts, `buttons: [{ id, text }, …]` so a client (including the dashboard Chats thread) can re-render the choices after reload and tap them via [`POST .../click-button`](#post-apisessionssessionidmessagesclick-button).

For messages whose edits the gateway observes, `metadata.edited` is `true`. An edit event that repeats the text the message already carries changes nothing and does not set it (it does where only a request for the file had stored the message, as the text read for that request can be the edited one), while a message edited and then edited back to its earlier text is still marked. Chats displays a localized edited indicator for these messages, including after reloading. Existing messages are not retroactively marked, and a deleted message keeps its deleted placeholder instead. The `message.edited` event payload is unchanged. On Baileys a message the history sync of a new link brings already edited is stored marked, with its latest text; a sync does not change the text of a message stored before it, and the reactions it carries are not imported.

> **Inline media is carried up to a budget, then omitted.** `MESSAGE_LIST_INLINE_MEDIA_BUDGET_BYTES` (8 MiB of encoded base64 by default) bounds how much inline media one response may hold across its rows. A row is not a bounded object, `limit` is clamped to `[1,100]` but each row can carry its base64 in `metadata.media.data`, so a page of media rows could otherwise reach hundreds of megabytes and fail the read outright. The budget is spent newest-first, matching the selected descending order, so a page that cannot carry everything keeps the most recent media. Past it a payload is replaced with `{ mimetype, filename?, omitted: true, sizeBytes }`, the same marker the engine emits for inbound media over `MEDIA_DOWNLOAD_MAX_BYTES`, and the bytes remain available from [`GET /messages/:chatId/:messageId/media`](#get-apisessionssessionidmessageschatidmessageidmedia). Two rules bound the edges: the newest payload is always inlined even when it alone exceeds the budget (otherwise a single large photo would be permanently unreadable through this route), and a budget of `0` means "never inline" and grants no such allowance. The knob is validated at boot, `8MiB` would parse to 8 bytes, and is forwarded by both compose files. The MCP `MessageList` tool shares this path and the same budget. A row stored under `MESSAGE_INLINE_MEDIA=archive` arrives with the marker already in place, plus `archived: true`, its bytes live only in the chat-media archive, behind the same media route (see that route for the mode).

> **The `body` of a stored contact card, poll, location or captionless document sent through the API differs by engine.** The gateway writes `📇 <contact name>`, `📊 <poll name>`, `📍 <description or Location>` or the file name, and each engine reports the same send back with a text of its own (a card's vCard with the phone, the poll question, a location's map thumbnail or nothing, no file name); the row keeps whichever the database received first. On Baileys that is the gateway's text in practice, on whatsapp-web.js the engine's record may be stored instead, and `message.sent` carries the engine's form on both.

**Errors:** `400` invalid filters or an unknown or mismatched cursor · `401` missing/invalid API key · `403` a key restricted to selected chats sent no `chatId`, or one outside its allowlist

A blank `after` is treated as absent, the way a blank `limit` or `offset` already is, so a client
templating a cursor it has not got yet keeps the unfiltered first page rather than a `400`.

#### GET /api/sessions/:sessionId/messages/:chatId/history

Fetch chat history live from WhatsApp for a chat, bypassing the local DB.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                         |
| --------- | ------ | --------------------------------------------------- |
| sessionId | string | Session ID                                          |
| chatId    | string | Chat ID, e.g. `628123456789@c.us` or `groupId@g.us` |

**Query parameters**

| Name         | Type    | Required | Default | Description                                                                                                       |
| ------------ | ------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| limit        | integer | No       | 50      | Clamped to `[1,100]`; when `deep=true` the ceiling rises to 2000. Non-finite falls back to 50.                    |
| includeMedia | boolean | No       | false   | Truthy only for `true` or `1`. Downloads base64 media (slower). Forced OFF when `deep=true`.                      |
| deep         | boolean | No       | false   | Truthy only for `true` or `1`. Raises the limit ceiling 100→2000 (whatsapp-web.js only) and forces metadata-only. |

**Response** `200`

Returns a bare array of engine-neutral `IncomingMessage` objects: the chat's most recent `limit` messages, oldest first
(ascending `timestamp`; messages of the same second in the order WhatsApp Web keeps them). A number the session has no
chat with answers an empty array. With `includeMedia` the newest media are inlined first: once an answer holds
`CHAT_HISTORY_MEDIA_BUDGET_BYTES` of base64 (25 MiB by default), the older media carry `omitted` instead of `data`.

```json
[
  {
    "id": "true_628123456789@c.us_3EB0ABCD",
    "from": "628123456789@c.us",
    "to": "628987654321@c.us",
    "chatId": "628123456789@c.us",
    "body": "Hi there",
    "type": "text",
    "timestamp": 1719312000,
    "fromMe": false,
    "isGroup": false,
    "kind": "individual",
    "author": "628123456789@c.us"
  }
]
```

Each item may also include `isStatusBroadcast`, `mentionedIds`, `isLidSender`, `ephemeralDuration` (the chat's disappearing-messages timer in seconds, present only when one is set), `isForwarded` (always `true` when present: the message is forwarded) with `forwardingScore` (how many times it has been forwarded), `isAiGenerated` (always `true` when present: the AI agent of a business wrote it, see [Webhook events](#event-catalog)), `contact`, `media { mimetype, filename?, data?, omitted?, sizeBytes? }`, `hdCopyOf` (on a copy of a photo or video: the id of the message it copies), `quotedMessage { id, body }`, `call { video, missed }` (for `call` messages), `location { latitude, longitude, description?, address?, url? }`, `order { orderId, token? }` (for `order` messages), `product { productId, title?, description?, businessOwnerJid? }` (for `product` messages) and `poll { name, options, allowMultipleAnswers }` (for poll creation messages, when the engine provides the choices). `senderPhone` is **not** among them: this endpoint reads live from the engine and performs no privacy-id resolution, which runs only on the inbound `message.received` path (§6.6). To map an `@lid` sender seen here, call `GET /api/sessions/:sessionId/contacts/:contactId/phone`. `type` is one of `text|image|video|audio|voice|document|sticker|location|contact|poll|call|revoked|order|product|masked|unknown`. An `order` is a cart the customer placed from the business catalog, with the customer's note as its `body`, else the title of the order. A `product` is a single catalog product shared into the chat, with the text it was sent with as its `body`, else its title. An invite to a group, or to manage or follow a channel, is `unknown` with the text written with it as its `body`. Only whatsapp-web.js serves this route (Baileys answers `501`), so every `order` and `product` block here comes from that engine. The message carries no line items and this API exposes no order lookup, so `orderId` plus the single-order `token` are a correlation handle you redeem elsewhere. The catalog routes answer `501` on whatsapp-web.js, so a `productId` read here does not resolve through them. whatsapp-web.js exposes no catalog field and cannot tell a share of a whole catalog from a product: a `product` message without a product id arrives with no `product` block. On Baileys the blocks arrive on `message.received`, where `GET /api/sessions/:sessionId/catalog/products/:productId` resolves a `productId` only when the product came from the session's own catalog (`businessOwnerJid` says whose it is), and a share of a whole catalog is typed `unknown`, both live and in the rows history sync stores. A Baileys `message.received` may also carry `button { id, text? }` when the sender tapped a WhatsApp Business button, template quick-reply, list row, or native-flow control (this live-history route never sees it, since Baileys answers `501` here). A `masked` message is one WhatsApp deliberately withholds from linked/companion devices — e.g. a high-security business OTP — so its `body` is empty by design (the content is only available on the primary phone) rather than a parsing failure. `kind` is the user-facing chat discriminator of `chatId` — one of `individual|group|channel|status|broadcast|unknown`; it supersedes `isStatusBroadcast` (equivalent to `kind === 'status'`), which is retained for back-compat.

Entries WhatsApp Web keeps in a chat that nobody sent are left out: its security, business and group notices, the header of an album (its photos and videos are entries of their own), anything else of a kind whatsapp-web.js does not list that carries neither text nor media (such as the answer to a business form), the answer to a business's request to call, which WhatsApp Web hides, an unreadable entry it hides, and a message still scheduled, which is listed once it is sent. The history of `status@broadcast` also leaves out the copy of a status photo or video (see `hdCopyOf`). None of these counts towards `limit`: the gateway looks further back for the messages still missing, over 500 more entries of the chat at most. A message deleted for everyone is returned as `revoked` under the id the message had, so it matches the stored row and the `message.revoked` event. The delete notice that names the original can write a person's chat, or in a group the author, by phone number where the stored row has the lid, so the id is returned in the form its stored row has (a row stored while the chat was still known by phone number keeps that form). It is returned as the notice names it when no row is stored, or when the gateway holds no reported pairing between the form the notice uses and the form the row has (a message the account sent and deleted in a group is also tried under the account's own id): that a lid and a phone number are one person is learned from the engine, never guessed. WhatsApp Web itself lists the entry under the id of the delete notice, and that id is returned only when the notice does not name the original.

**Errors:** `400` session not active · `401` missing/invalid API key · `500` engine error · `409` conflict or engine not ready (retryable), also with `code` `ENGINE_PAGE_RELOADING` when WhatsApp Web reloaded its page while the history was read · `501` not supported on the active engine · `503` the whatsapp-web.js page died mid-read, or WhatsApp Web did not answer within the protocol timeout (retryable)

#### GET /api/sessions/:sessionId/messages/:chatId/:messageId/reactions

Get reactions for a specific message, grouped by emoji with the senders.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                     |
| --------- | ------ | ------------------------------- |
| sessionId | string | Session ID                      |
| chatId    | string | Chat ID containing the message  |
| messageId | string | Message ID to get reactions for |

**Response** `200`

Returns a bare array of `MessageReaction`:

```json
[
  {
    "emoji": "👍",
    "senders": [{ "senderId": "628123456789@c.us", "emoji": "👍", "timestamp": 1719312050 }]
  }
]
```

**Errors:** `400` session not active · `401` missing/invalid API key · `404` message not found in the chat (whatsapp-web.js) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` the whatsapp-web.js page died mid-read, or WhatsApp Web did not answer within the protocol timeout (retryable)

#### GET /api/sessions/:sessionId/messages/:chatId/:messageId/receipts

Get who received, read and played a message this account sent, with the time of each. **whatsapp-web.js only**: Baileys answers `501`; its receipts arrive live as the opt-in `message.receipt` event and are not stored.

The message is looked up by its full serialized id, exactly as the send routes return it (`true_<chatId>_<id>`, which carries one more segment on some messages: the sender of a group message, or `out` on an own 1:1 message), among every message WhatsApp Web holds, not only the 600 newest entries of the chat, where a reaction, a deletion or an edit looks for one; a message WhatsApp Web no longer holds answers `404`. It must belong to `chatId`: a message of another chat answers `404`. A 1:1 chat that WhatsApp Web keeps under the contact's `@lid` can be named by its `@c.us`; the reverse, naming the `@lid` of a chat whose messages are still stored under the `@c.us`, answers `404`. Participants are reported as WhatsApp Web lists them, so a group member can appear as `<lid>@lid`. `deliveryRemaining`, `readRemaining` and `playedRemaining` count the recipients that have not reached that state yet.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                       |
| --------- | ------ | ------------------------------------------------- |
| sessionId | string | Session ID                                        |
| chatId    | string | Chat ID containing the message                    |
| messageId | string | Full serialized ID of a message this account sent |

**Response** `200`

This route maps the per-recipient lists WhatsApp Web supplies and returns `[]` for an empty or missing list. Per-recipient entries are not guaranteed for a 1:1 message, and no entries are inferred from the message's aggregate acknowledgement. Empty lists do not prove that nobody received or read it. Use `message.ack` for aggregate acknowledgement state; this route does not synthesize participants or timestamps from it.

Returns a `MessageReceipts` object; this illustrative group-message response lists one recipient:

```json
{
  "delivery": [
    {
      "participant": "628123456789@c.us",
      "timestamp": 1719312050
    }
  ],
  "deliveryRemaining": 0,
  "read": [
    {
      "participant": "628123456789@c.us",
      "timestamp": 1719312060
    }
  ],
  "readRemaining": 0,
  "played": [],
  "playedRemaining": 0
}
```

**Errors:** `400` session not active · `401` missing/invalid API key · `403` the message was received rather than sent by this account, or the key's `allowedChats` excludes the chat · `404` message not found in the chat · `409` conflict or engine not ready (retryable) · `500` engine error · `501` not supported on the active engine · `503` the whatsapp-web.js page died mid-read, or WhatsApp Web did not answer within the protocol timeout (retryable)

#### POST /api/sessions/:sessionId/messages/vote-poll

Cast a vote on a poll.

Poll creation messages include `poll { name, options, allowMultipleAnswers }` when the engine provides the choices. Live `message.received` and `message.sent` events and whatsapp-web.js history carry it at the top level. Stored-message responses carry the same object in `metadata.poll`, including polls sent through `send-poll`. The dashboard displays these option texts. Use the exact strings in `options` when voting; their order and whitespace are preserved.

Legacy stored polls may have no choices because they were captured before this field was stored. Vote counts are not included.

**Auth:** API key (OPERATOR)

**Body**

| Field         | Type     | Required | Description                                                                                                                       |
| ------------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| chatId        | string   | yes      | Chat containing the poll (max 255 characters)                                                                                     |
| pollMessageId | string   | yes      | The poll creation message                                                                                                         |
| options       | string[] | yes      | The option **texts** to select, exactly as they appear on the poll (max 12). Replaces the current selection; `[]` clears the vote |

**Response** `200` — `{ "success": true }`

> **Options are texts, not ids.** Both engines match poll options by name, and neither surfaces a
> stable per-option id through this API, so the text is the only handle available. A poll with two
> identically-worded options will therefore select **both**.
>
> A text that matches no option is ignored. When **none** of the texts match, the route answers `400`
> with `code: "POLL_OPTION_NOT_FOUND"` and the poll's exact texts in `validOptions`, and nothing is
> sent, so the current vote stays. (Before, whatsapp-web.js sent an empty selection, which cleared the
> vote, and the route answered `200`.) Send `[]` to clear the vote on purpose.
>
> On Baileys more options than the poll lets a voter select answer `400` as well, such as two on a poll
> whose `allowMultipleAnswers` is `false`. whatsapp-web.js hands them to WhatsApp Web.
>
> A poll in a chat or a group that has ended takes no vote, and `[]` clears none there: both answer `400`.

> **Only recent polls can be voted on.** On whatsapp-web.js the poll must be among the 600 newest
> entries of the chat, on Baileys in the adapter's message store: the same limits that apply to reply,
> forward, react, delete, edit and pin. Any other poll comes back `404`.

> **Baileys votes in one-to-one chats and groups only.** A poll in a channel, a status or a broadcast
> list comes back `501`. The options are those the poll was posted with, so one that a member added later
> matches none. The vote is reported as `poll.vote` (see [Webhook events](#event-catalog)), as one the
> account makes on its phone is.

**Errors:** `400` session not active, the target message is not a poll, the poll has ended, none of the option texts match the poll (`POLL_OPTION_NOT_FOUND`), or on Baileys more options than the poll lets a voter select · `401` missing/invalid API key · `403` key lacks OPERATOR role, or WhatsApp refused the vote (on whatsapp-web.js only for a channel poll, where WhatsApp Web does not allow it: nothing was sent) · `404` poll not found in the chat · `501` on Baileys, a poll in a channel, a status or a broadcast list (nothing was sent) · `409` conflict or engine not ready (retryable), or on Baileys the connection was replaced or stopped before WhatsApp confirmed the change, which may have been applied · `503` the whatsapp-web.js page died mid-request or WhatsApp Web did not answer within the request budget; repeating it is safe (retryable); for a channel poll, also when WhatsApp did not take the vote, or has not given the poll its server id yet (nothing was sent: retry shortly after the post); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the request (code 429: nothing was sent) or timed out a query it awaits (code 408: the outcome is not proven), or the connection closed before the message was written (nothing was sent), or WhatsApp answered the change with a rate limit, a timeout or a server error (code 429, 408 or 5xx), or did not confirm it within 30 seconds (it may have been applied, and repeating it is safe)

#### POST /api/sessions/:sessionId/messages/pin

Pin a message in its chat for a bounded window.

**Auth:** API key (OPERATOR)

**Body**

| Field           | Type   | Required | Description                                                                                                                                   |
| --------------- | ------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| chatId          | string | yes      | Chat containing the message (max 255 characters)                                                                                              |
| messageId       | string | yes      | Message to pin                                                                                                                                |
| durationSeconds | number | no       | `86400` (24h), `604800` (7d) or `2592000` (30d). Defaults to `86400`. Any other value is rejected with `400` — WhatsApp recognises no others. |

**Response** `200` — `{ "success": true }`

**Errors:** `400` session not active, or `durationSeconds` outside the three accepted values · `401` missing/invalid API key · `403` WhatsApp refused the pin, such as one of an account that may not pin in the group; on whatsapp-web.js, also in a chat with a contact the account blocked, and when WhatsApp Web reports the send as failed, which its sender says no more about, so a rate limit of the send reads the same · `404` message not found in the chat · `409` conflict or engine not ready (retryable), or on Baileys the connection was replaced or stopped before WhatsApp confirmed the change, which may have been applied · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no pin sender this gateway can call (nothing was sent, the message is not pinned) · `503` the whatsapp-web.js page died mid-request or WhatsApp Web did not answer within the request budget, or WhatsApp answered the read of the group in front of the send with a rate limit, a timeout or a server error (408, 423, 429 or 5xx, nothing was sent); a retry is safe but restarts the pin duration; on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the request (code 429: nothing was sent) or timed out a query it awaits (code 408: the outcome is not proven), or the connection closed before the message was written (nothing was sent), or WhatsApp answered the change with a rate limit, a timeout or a server error (code 429, 408 or 5xx), or did not confirm it within 30 seconds (it may have been applied, and repeating it is safe)

> On whatsapp-web.js the message must be among the 600 newest entries of the chat, the same
> limit that applies to react/delete/edit. On Baileys it must be in the adapter's message store.

#### POST /api/sessions/:sessionId/messages/star

Star (bookmark) a message, or remove its star. Starring is private to the account — the other party
never sees it — and unlike pinning it has no group-admin restriction and never expires.

**Auth:** API key (OPERATOR)

**Body**

| Field     | Type    | Required | Description                                      |
| --------- | ------- | -------- | ------------------------------------------------ |
| chatId    | string  | yes      | Chat containing the message (max 255 characters) |
| messageId | string  | yes      | Message to star or unstar                        |
| star      | boolean | yes      | `true` to star, `false` to remove the star       |

**Response** `200` — `{ "success": true }`

> On whatsapp-web.js the page answers whether it set the star. A WhatsApp Web build whose functions the gateway
> cannot call falls back to the library's own call, which says nothing: there a `200` means the instruction was
> delivered. Baileys applies the change through an app-state modification.

**Errors:** `400` session not active · `401` missing/invalid API key · `403` key role below OPERATOR, or on whatsapp-web.js WhatsApp Web does not let the message be starred · `404` message not found in the chat · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable), or on whatsapp-web.js WhatsApp Web could not store the change

#### POST /api/sessions/:sessionId/messages/unpin

Remove a message's pin. Takes no duration.

**Auth:** API key (OPERATOR)

**Body**

| Field     | Type   | Required | Description                                      |
| --------- | ------ | -------- | ------------------------------------------------ |
| chatId    | string | yes      | Chat containing the message (max 255 characters) |
| messageId | string | yes      | Message to unpin                                 |

**Response** `200` — `{ "success": true }`

**Errors:** `400` session not active · `401` missing/invalid API key · `403` WhatsApp refused the unpin, such as one of an account that may not unpin in the group; on whatsapp-web.js, also in a chat with a contact the account blocked, and when WhatsApp Web reports the send as failed, which its sender says no more about, so a rate limit of the send reads the same · `404` message not found in the chat · `409` conflict or engine not ready (retryable), or on Baileys the connection was replaced or stopped before WhatsApp confirmed the change, which may have been applied · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no pin sender this gateway can call (nothing was sent, the pin is unchanged) · `503` the whatsapp-web.js page died mid-request or WhatsApp Web did not answer within the request budget, or WhatsApp answered the read of the group in front of the send with a rate limit, a timeout or a server error (408, 423, 429 or 5xx, nothing was sent); repeating it is safe (retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the request (code 429: nothing was sent) or timed out a query it awaits (code 408: the outcome is not proven), or the connection closed before the message was written (nothing was sent), or WhatsApp answered the change with a rate limit, a timeout or a server error (code 429, 408 or 5xx), or did not confirm it within 30 seconds (it may have been applied, and repeating it is safe)

#### GET /api/sessions/:sessionId/messages/:chatId/:messageId/media

Download a message's **stored** media bytes.

The route serves the chat-media **archive** first, and falls back to the **inline base64 copy** on
the message row when no archived file is servable. Archiving is **opt-in and off by default**
(`CHAT_MEDIA_ARCHIVE_ENABLED`); when enabled, each inbound message's media is written to whatever
backs `StorageService` (local disk or S3) in addition to the inline copy. Media **sent by this
account** is archived too when `CHAT_MEDIA_ARCHIVE_OUTBOUND=true` is set alongside it — off by
default, since it doubles storage again for the outbound half.

Media sent by this account is downloadable here regardless of that flag, because its payload is
stored inline: base64 API sends persist it on the send path, and media composed on a linked phone is
downloaded by the engine for the own-send echo. The flag buys a durable copy with its own lifecycle
(S3 portability, TTL retention), not retrievability. A **URL-based send is the exception**: the
gateway fetches those bytes at send time and stores none, so on Baileys there is nothing to serve or
archive. On whatsapp-web.js the own-send echo downloads the media of every message the account
sends, a URL-based one included, and when the echo row is written first its bytes are kept, so the
route can answer `200` or `404` for the same kind of send.

The inline fallback also keeps an inbound message's media downloadable after
`CHAT_MEDIA_ARCHIVE_TTL_DAYS` retention purges the archived file, since retention leaves the inline
copy in place.

**Archive-only storage (`MESSAGE_INLINE_MEDIA=archive`).** By default an archived file is a second
copy: the row keeps its inline base64 too. Setting `MESSAGE_INLINE_MEDIA=archive` (it needs
`CHAT_MEDIA_ARCHIVE_ENABLED=true`; the boot fails otherwise) stores each archived file once: after
the file is written, read back byte for byte and the row points at it, the row's
`metadata.media` is replaced with `{ mimetype, filename?, omitted: true, sizeBytes, archived: true }`,
and this route becomes the only way to the bytes. Storage or verification failures leave the inline
copy intact. Concurrent row updates are preserved, and a revoked message stays revoked.
What it does not cover: media over `CHAT_MEDIA_ARCHIVE_MAX_BYTES` is
not archived and stays inline; a row without a WhatsApp message ID keeps its inline bytes;
outbound media is archived (and replaced) only with
`CHAT_MEDIA_ARCHIVE_OUTBOUND=true`; rows stored before the switch keep their inline copy. Two
consequences to weigh before enabling it: with a non-zero `CHAT_MEDIA_ARCHIVE_TTL_DAYS`, retention
now removes the only copy, after which this route answers `404` and the row no longer carries
`archived: true` (rows purged by an earlier release keep the marker with `mediaPath` null); and a database export no longer
carries those bytes, so back up the media store alongside the database. Webhook payloads carry the
in-memory engine message rather than the row, so they are unaffected. The dashboard previews
archived images, video and audio inline by fetching them from this route. Each preview is one request
for the whole file, up to `CHAT_MEDIA_ARCHIVE_MAX_BYTES`, started as its bubble nears the viewport and
paced under the per-IP rate limit; once the default 100 requests a minute are spent, a refused preview
stays a download button. The latest 100 inline or archived previews share a memory cap; older media
keeps its download button.

A revoked message (deleted for everyone, or through `POST /messages/delete`) has no media: its row is
cleared on revoke, and this route answers `404` for it.

This route serves what is stored and never asks WhatsApp. For a message whose file is not stored, the `POST` on the
same path fetches it.

On whatsapp-web.js a message from before WhatsApp moved the chat of its contact to the lid is stored under an id that
names the phone number, and has one that names the lid by now. Both routes on this path take either.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                 |
| --------- | ------ | ------------------------------------------- |
| sessionId | string | Session ID                                  |
| chatId    | string | Chat ID containing the message              |
| messageId | string | WhatsApp message ID whose media to download |

**Response** `200` — the raw media bytes as the response body, served as an **attachment**
(`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`). `Content-Type` is the essence of the
stored mimetype (the part before any `;`, trimmed and lowercased; parameters are dropped) when that is in a
conservative inert set (common image/video/audio types) and
`application/octet-stream` otherwise — a document, or an `image/svg+xml`, is never served as active
content on the API origin.

The bytes are streamed from the store, with `Content-Length` when the store reports a size. On S3 a download counts as a store failure when the store sends nothing for 30 seconds while the gateway waits on it, or when the client's connection takes nothing for 10 minutes: the client stopped reading, or reads so slowly that the network buffers ahead of it stay full that long. A store failure before the first byte answers `500`; one after it aborts the connection rather than end a short body. On S3 one gateway process holds at most 50 media downloads open at once, shared by this route and the status media route; one more is refused at once with `503` and `Retry-After: 1` rather than left waiting for a free connection to the store, and the dashboard retries it.

**Errors:** `401` missing/invalid API key · `403` key not scoped to this session · `404`
`No media stored for this message` — the message carries no media, `MEDIA_DOWNLOAD_ENABLED=false`
or the media was above `MEDIA_DOWNLOAD_MAX_BYTES` when it was stored (the row holds a size-only
marker), it was a URL-based API send (the gateway stores none of those bytes, though on
whatsapp-web.js the own-send echo may), or the message is not in this gateway's history (e.g. history
backfill, which is media-free) · `503` with `Retry-After: 1` on S3, 50 media downloads already open

Note: this is a three-path-segment route, so it never collides with the two-segment
`GET /messages/:chatId/history` regardless of declaration order.

#### POST /api/sessions/:sessionId/messages/:chatId/:messageId/media

Fetch the file of one message from WhatsApp and store it with the message, after which the `GET` on this path serves its
bytes. It is for a message whose file the gateway does not hold: it arrived while `MEDIA_DOWNLOAD_ENABLED` was `false`,
its file was over `MEDIA_DOWNLOAD_MAX_BYTES` or did not download in time, or, on whatsapp-web.js, it came with a history
sync. A message the gateway has no row of yet, as `GET .../messages/:chatId/history` lists it, is stored first, as a
history sync stores it: no webhook or WebSocket event is raised.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                             |
| --------- | ------ | --------------------------------------- |
| sessionId | string | Session ID                              |
| chatId    | string | Chat ID containing the message          |
| messageId | string | WhatsApp message ID whose file to fetch |

**Response** `200`

```json
{
  "mimetype": "image/jpeg",
  "sizeBytes": 48213,
  "filename": "holiday.jpg",
  "fetched": true
}
```

`fetched` is `false` when the file was stored already, in which case WhatsApp is not asked, or when the delivery of the
message or another request stored it in the meantime. `filename` is there when the sender gave one, and `sizeBytes` is
left out for a file stored already when the storage does not tell its size.

The file goes where that of a message that just arrived goes: into the row, and into the archive when
`CHAT_MEDIA_ARCHIVE_ENABLED=true` and the archive takes it (`CHAT_MEDIA_ARCHIVE_MAX_BYTES`, and
`CHAT_MEDIA_ARCHIVE_OUTBOUND` for a message the account sent), which with `MESSAGE_INLINE_MEDIA=archive` then holds the
only copy. With the archive off the row keeps it. A reaction, an edit or a deletion that lands during the download is
kept, and a message deleted meanwhile gets no file.

Nothing is stored that the next cleanup would delete again. A message older than `MESSAGE_RETENTION_DAYS` is refused. The
file of one older than `CHAT_MEDIA_ARCHIVE_TTL_DAYS` is kept in the row and not archived, or refused with
`MESSAGE_INLINE_MEDIA=archive`, where the archive would hold the only copy. The age counts as it does for the cleanup:
from the arrival of a message, or from the time it was sent for one that came from the history.

whatsapp-web.js finds any message WhatsApp Web holds, not only the 600 newest entries of the chat that react, delete and
edit reach. Baileys finds it in the adapter's message store, which holds the newest `BAILEYS_MESSAGE_STORE_LIMIT`
messages the session received or sent and none of a history sync. WhatsApp keeps a file on its servers for a limited
time. After that the phone is asked once to upload it again, so it has to be online and still hold the file. Baileys
leaves at most two such requests unanswered, even when both are for the same file: until the phone answers one or the
session reconnects, the next request for an expired file gets a `503` that says so, and the phone is not asked.

The answer comes when the file is stored. Finding the message and downloading its file can take up to
`MEDIA_DOWNLOAD_TIMEOUT_MS` each. A client or a reverse proxy that waits less than both together can give up first, while
the gateway goes on: the same request again joins the download under way, or finds the file stored. A session downloads
the files asked for one after the other, beside those of the messages that arrive. The wait for the others counts toward
the time of the download, so ask for the next file once the last one is answered.

**Errors:** `400` session not active, or a status, whose file is served by
`GET /api/sessions/:sessionId/status/:statusId/media` · `400` with `code` `NO_MEDIA`: the message has no file · `401`
missing/invalid API key · `403` key role below OPERATOR, or key not scoped to this session or chat · `404` no such
message in this chat, or it was deleted for everyone · `404` with `code` `MEDIA_GONE`: the message is there, and
WhatsApp no longer has its file · `409` engine not ready or WhatsApp Web reloaded its page (retryable) · `413` the file
is over `MEDIA_DOWNLOAD_MAX_BYTES` · `422` with `code` `REFUSED_BY_SETTING`: the setting named in `setting` refuses it,
so a repeat gets the same answer
(`MEDIA_DOWNLOAD_ENABLED`, `MESSAGE_RETENTION_DAYS`, `CHAT_MEDIA_ARCHIVE_TTL_DAYS`, or `STORE_EPHEMERAL_MESSAGES` for a
disappearing message) · `503` WhatsApp did not find the message in time, the download failed or timed out, the phone has
not uploaded the file again yet, or a restore of the database is running (retryable), and with `Retry-After: 1` on S3,
50 media downloads already open

#### GET /api/sessions/:sessionId/messages/batch/:batchId

Get the processing status and progress of a bulk batch.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| batchId   | string | Batch ID    |

**Response** `200`

```json
{
  "batchId": "batch_a1b2c3d4",
  "status": "processing",
  "progress": { "total": 2, "sent": 1, "failed": 0, "pending": 1, "cancelled": 0 },
  "results": [
    {
      "chatId": "628111111111@c.us",
      "status": "sent",
      "messageId": "true_628111111111@c.us_3EB0ABCD",
      "sentAt": "2026-06-25T09:21:00.000Z"
    }
  ],
  "startedAt": "2026-06-25T09:20:55.000Z",
  "completedAt": null
}
```

`status` is one of `pending|processing|completed|cancelled|failed`; `results` holds one entry per recipient attempted as of the last saved checkpoint, with `status` `sent` or `failed`. While the batch is `processing`, the row is saved after every recipient, so `results` and `progress` trail the send loop by at most the recipient in flight, and a cancel from another node stops the run after at most one more recipient; a recipient not yet attempted, or dropped by a cancel, appears only in the `progress` counters. A failed result carries a sanitized `error { code, message }` (internals are not leaked).

A result's `chatId` is the entry's `chatId` in the form a send first files it under: trimmed, in lower case, without a suffix the send drops, and a hosted id as its account's `@c.us` or `@lid` id. A message to a number WhatsApp holds under other digits is filed under those digits, or on whatsapp-web.js under the contact's privacy id when WhatsApp answers only that, while its result keeps the requested number.

A failed result carries `error.code`: `SEND_FAILED` when the engine refused or failed the send (a recipient WhatsApp does not know included), `SEND_BLOCKED` when the media URL was refused by the SSRF guard, and `SEND_PACING_LIMITED` when send pacing refused the send. With `SEND_PACING_LIMITED` the error also carries `reason`, the rule that refused, and `retryAfterSeconds`, counted from when that message was refused (see [Send pacing](#send-pacing-opt-in-429-send_pacing_limited)); a result stored by an earlier version has neither.

With `SEND_FAILED`, `error.outcomeUnknown` is `true` when the message may have reached the recipient all the same: the engine was asked to send it and gave no clear answer, such as a timeout, a lost connection or a reload of its WhatsApp Web page. Check the chat before sending to that recipient again. `progress.failed` counts the result like any other failure. The field is never `false`: every other failure goes without it, a recipient WhatsApp cannot resolve and a chat it refused before the message was written included, and so does a result stored by an earlier version.

**Errors:** `401` missing/invalid API key · `404` batch not found for this session

### Send pacing (opt-in, `429 SEND_PACING_LIMITED`)

Every outbound message send — the `messages/send-*` routes, `messages/edit`, `messages/forward`,
bulk batches, status posts and the catalog send (`messages/send-product`) — passes an optional pacing governor before
it reaches WhatsApp. Actions on existing messages (react, vote, pin, star) are not sends and are
not paced. It is **off by default**.

With `SEND_PACING_ENABLED=true`, three rules can refuse a send. Three more are their own opt-in and apply whether or
not `SEND_PACING_ENABLED` is on: quiet hours, whenever `SEND_QUIET_HOURS` or a session's `config.quietHours` sets a
window, a minimum gap, whenever `SEND_PACING_MIN_GAP_MS` or a session's `config.minGapMs` sets one, and an hourly cap,
whenever `SEND_PACING_MAX_PER_HOUR` or a session's `config.maxPerHour` sets one:

| Rule              | What it means                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Warm-up daily cap | The session has used its allowance for the current **UTC** day. The allowance grows with the session's age (`SEND_PACING_WARMUP_SCHEDULE`), because a brand-new WhatsApp account that immediately sends at volume is the pattern that gets numbers banned. The count comes from the messages table, so it survives restarts — and so it only sees sends that write a row there. Status posts and message edits are checked against the cap but never counted into it (a status post writes no row, and an edit only updates one), and neither is a bulk item the engine refuses, because bulk persists its row only after the send succeeds. A Baileys product send writes no row itself: it is counted once its own-send echo writes the outgoing row, shortly after the send returns, and a product send into a disappearing-messages chat is not counted at all when `STORE_EPHEMERAL_MESSAGES=false`. A session using any of them can exceed its stated allowance. Clearing or deleting a chat removes its stored rows, so that chat's sends today stop counting toward either cap, and the next send to it counts as a new conversation (the cold-reachout cap may refuse it). A bulk item that succeeds is counted, as is a failed single send, whose PENDING row is kept as FAILED.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Cold-reachout cap | The session has used its allowance of **new conversations** for the UTC day (`SEND_PACING_COLD_DAILY_CAP`). A send is a cold reachout when the account has no history with that contact in **either** direction, under any form the gateway stores it by (its phone as `<phone>@c.us` or `<phone>@s.whatsapp.net`, or a `<lid>@lid` the gateway holds a reported pairing for) — replying to someone who wrote to you first is never counted, and never refused by this rule. A privacy id the gateway holds no reported phone for stays a separate chat, so history stored under it does not count for a send addressed by phone, nor the reverse; a phone paired with more than one privacy id sees the history stored under each of them, but a send addressed to one of those ids does not see history stored only under another, so it is still judged cold; a pairing that outlived a number's previous owner makes the new owner's first message count as a reply. The gateway also stores, per session, which number WhatsApp resolved a written one to, and which id an earlier version filed sends under as written (in upper case, with a suffix after `:`, or hosted), once a send shows the pairing, so history under either counts for the contact from then on, across restarts; before such a send, the contact can count as new. A write the database refuses is kept until it answers, and the cap reads it meanwhile. A pairing stays until its session is deleted, a send shows the same written id resolving to another, or a restore replaces it with its archive's. History under an id with the `.0` agent suffix is never read as the number's. Status posts address no chat and are exempt. |
| Failure breaker   | Consecutive send failures reached `SEND_PACING_BREAKER_THRESHOLD`, which usually means WhatsApp has already started refusing this account. The streak has no time decay — only a successful send resets it, so failures spread across a long quiet period still accumulate toward the threshold. Sends resume after `SEND_PACING_BREAKER_COOLDOWN_MS`, or immediately after any send succeeds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Minimum gap       | The send follows the session's previous one sooner than the session's minimum gap allows: its own `config.minGapMs` when it has one (`0` means no gap for that session), otherwise `SEND_PACING_MIN_GAP_MS`, in whole milliseconds up to 3600000 (unset, `0` or `off` means no gap; boot refuses anything else). It is refused at once and never held (a bulk batch waits instead, see below), and `retryAfterSeconds` is the rest of the gap, rounded up. The gap counts from the moment the previous send was handed to the engine. A send that was let through and is still on its way there, in a plugin's hook or the typing pause, keeps others out as well. `retryAfterSeconds` is then the whole gap, and a retry at that hint can be refused again, since the gap starts only at the hand-over. One that never goes out (a plugin's veto, an invalid body, a stopped session, another pacing rule, a failure that proves nothing was sent) leaves the gap as it was. An album counts as one send: its photos do not wait for each other, other sends are kept out until the last of them went out, and the gap counts from then. Status posts and product sends count, and so do the replies of plugins, automation rules and MCP tools, which are refused like any other send. An edit neither waits for the gap nor moves it, and creating a group or adding participants to one is no send. Checked after quiet hours and the failure breaker, together with the hourly cap, and before the two daily caps. The time of the last send is kept in memory on the node that owns the session, so a restart or a takeover lets the next send through.                                                        |
| Hourly cap        | The session sent as many times in the last 60 minutes as its hourly cap allows: its own `config.maxPerHour` when it has one (`0` means no cap for that session), otherwise `SEND_PACING_MAX_PER_HOUR`, a whole number up to 10000 (unset, `0` or `off` means no cap; boot refuses anything else). The 60 minutes run from each send, not from the full hour: the whole cap can go out at once, and every send frees its place an hour after it was let through. One more is refused at once and never held (a bulk batch waits instead, see below), and `retryAfterSeconds` counts until the next place is free. It counts what the minimum gap counts: an album is one send, and an edit, creating a group or adding participants to one is none. A send counts from the moment it is let through, and one that never goes out (a plugin's veto, an invalid body, a stopped session, another pacing rule, a failure that proves nothing was sent) gives its place back. Checked after quiet hours and the failure breaker, together with the minimum gap, and before the two daily caps: when both keep a send back, the refusal is that of the longer wait. The times are kept in memory on the node that owns the session, and only while a cap is set, so a restart, a takeover or a clock that is set back starts the hour over.                                                                                                                                                                                                                                                                                                                                                                                |
| Quiet hours       | The current local time is inside the session's quiet hours: its own `config.quietHours` when it has one (`false` lifts them for that session), otherwise `SEND_QUIET_HOURS` (for example `22-7`: from 22:00, up to 07:00), read in `SEND_QUIET_HOURS_TZ` (UTC by default; a session window without a `timeZone` uses it too). Every outgoing send is refused until the window ends, including the replies of plugins, automation rules and MCP tools, as are creating a group and adding participants to one, and `retryAfterSeconds` counts to that end, following the wall clock across a daylight-saving change. Checked before the other rules. `POST /messages/send-bulk` started inside the window is refused whole with the same `429`; a batch that runs into it fails its remaining items with `SEND_PACING_LIMITED`, honouring `stopOnError`, and is not paused or resumed. Boot refuses a malformed `SEND_QUIET_HOURS` or unknown `SEND_QUIET_HOURS_TZ`. Sends read the setting from memory, with no query: `POST /sessions` and `PATCH /config` apply it from the next send, and a change made any other way (a restore, a write on another node) within a minute. There is no per-request bypass.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

A refusal is `429` with a body carrying **`code: "SEND_PACING_LIMITED"`**, the rule that refused in `reason`, and
`retryAfterSeconds`:

```json
{
  "statusCode": 429,
  "error": "Too Many Requests",
  "message": "Daily allowance of 5 new conversation(s) reached for a session 0 day(s) old",
  "code": "SEND_PACING_LIMITED",
  "reason": "cold_daily_cap",
  "retryAfterSeconds": 34521
}
```

`reason` is `daily_cap` (warm-up daily cap), `cold_daily_cap` (cold-reachout cap), `breaker_open` (failure
breaker), `quiet_hours`, `min_gap` (minimum gap) or `hourly_cap` (hourly cap), the same names as the `reason` label
of `openwa_send_pacing_refusals_total`.
Later releases can add rules, so treat an unknown value as a refusal like any other.

The `code` is what distinguishes it from the **global rate limiter's** own `429`, which carries no
`code` and no `reason`. The difference matters to a client: the throttler's 429 clears in seconds, while a daily cap
reached by stored sends lasts until the next UTC day. Do not retry a `SEND_PACING_LIMITED` response before
`retryAfterSeconds`, and read it rather than assume a day-long wait.

A chat send (not an edit) also counts toward both daily caps before its row lands, so parallel sends cannot
together pass them. A single send, which writes its row before WhatsApp is asked, is held from its
admission until that row is written, however long the `message:sending` hooks take and across the UTC
day change, and for 10 seconds after. A bulk item or product send is held while it is in flight (at
most 5 minutes) and for 10 seconds after. A held send also stays held for as long as any send admitted after it is still
held; for the cold-reachout cap, only a later cold send keeps an earlier one held. A send that fails
before WhatsApp may have taken it hands its place back at once; one whose failure leaves open whether
WhatsApp took it stays held like a send that went out. A daily or
cold-reachout refusal can therefore come while the stored count is still under the cap; when only such
held sends push it over, including for the group participant adds below, its `retryAfterSeconds` is 10
or less instead of the time to the next UTC day; while a held send is still in flight or holding, a
retry at that hint can be refused again. The hold is best-effort at two edges: a message sent from the
linked phone while API sends are in flight, and a bulk item or product send still in flight when the
UTC day changes, can each let one extra API send past a daily cap.

Inside a bulk batch a refusal fails just that item (honouring `stopOnError`), not the batch — the
allowance may free up, and a batch killed outright could not be resumed. The minimum gap and the hourly cap fail no
item: the batch waits for them, however long, so its items go out at the longer of the batch's delay and the gap, and a
batch larger than the cap runs for hours. All that time it is one of the node's `BULK_MAX_CONCURRENT_BATCHES`, an item
whose turn comes in quiet hours fails, a stop of the session fails the items that are left one after the other, and a
restart fails the batch, like any other that is running. `randomizeDelay` adds its random 0 to 2 s to the longest of
these waits: to the gap and the cap only after an item of a batch, and half of it for another batch that waits, so that
two batches take turns. After an item of the
batch, one send that was refused for either goes before the next item when it comes back within its `retryAfterSeconds`,
so a long batch does not keep the session's replies out; several that wait take turns with the batch. A batch can use the
whole hourly cap up in minutes though, and a turn is then up to an hour away: a minimum gap beside the cap spreads the
items over the hour and keeps the wait short.

**Group participant adds draw on the same cold budget.** `POST .../groups/:groupId/participants` and
`POST .../groups` put the account in front of people who did not ask for it, in bulk, in a single
call — the most ban-associated action available — so each participant the account has no history
with costs one cold reachout. A repeated id costs one; participants already known cost nothing,
whether the history is stored under their phone or their lid (a participant named by one of several
lids paired with the same phone is charged when the history is stored only under another of them).
A request that names one contact by both its phone and its lid costs two. The whole request is
refused rather than partially applied, so a `429` can never be confused with the per-participant
failures those endpoints report normally. A request naming more new contacts than the whole day's
allowance cannot fit that day however long it waits, so it is refused with `400` and no
`retryAfterSeconds`; split it into batches no larger than the allowance. No message is sent, so
neither call consumes the overall daily send allowance.

Two consequences worth knowing: a paced-out send fires **no** `message:sending` plugin hook (see
`docs/19-plugin-architecture.md`), and refusals are counted in the `openwa_send_pacing_refusals_total`
Prometheus counter, labelled by rule.

#### POST /api/sessions/:sessionId/messages/send-text

Send a plain text message.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendTextMessageDto`

| Field             | Type     | Required | Constraints                                                     | Description                                                                                                                                                     |
| ----------------- | -------- | -------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| chatId            | string   | Yes      | non-empty, max 255, `localpart@host`                            | `phone@c.us` or `groupId@g.us`                                                                                                                                  |
| text              | string   | Yes      | non-empty, max 4096                                             | Message text                                                                                                                                                    |
| mentions          | string[] | No       | array of WIDs, max 1024 of 64 characters                        | WIDs to @mention (e.g. `["62811@c.us"]`). See **Mentions** below                                                                                                |
| linkPreview       | boolean  | No       | —                                                               | `false` suppresses it; on Baileys `true` is required to get one. Unset, the session's `linkPreview` config applies when one is set. See **Link previews** below |
| customLinkPreview | object   | No       | `{ url, title, description?, thumbnailUrl?, thumbnailBase64? }` | Attach a preview you supply. **Baileys only.** See **Link previews** below                                                                                      |
| quotedMessageId   | string   | No       | non-empty                                                       | Quote an earlier message, making this a reply. See [Quoted sends](#quoted-sends) below                                                                          |

```json
{ "chatId": "628123456789@c.us", "text": "Hello from OpenWA!" }
```

```json
{ "chatId": "628123456789@c.us", "text": "see https://example.com", "linkPreview": false }
```

**Numbers WhatsApp holds under other digits.** WhatsApp holds some numbers under other digits than
people write (a Brazilian mobile with or without its ninth digit, for one). A send to such a number,
on this route or any other send route, is delivered to the number WhatsApp resolved, and its row is
stored under that number's `<phone>@c.us`, not under the spelling in the request. `message.sent`
names the chat the message went to, which is that phone id or the contact's lid. Read the history,
reply and follow up on the message (react, edit, delete) with the id WhatsApp resolved, which
`GET .../contacts/check/:number` returns. On Baileys a reply or a follow-up that names the other
spelling answers `404`.

**A send that goes out to the contact's lid.** On Baileys a send addressed to a phone id goes out to
the contact's `<lid>@lid` when the session holds one for the number. Its row is stored under the
phone id (the number WhatsApp resolved, when it holds the number under other digits), whichever of
the gateway's own two writes of the send comes first, and keeps the lid it went to: a reaction, an
edit or a revoke naming the lid reaches the row, and a react, edit, delete, star, pin, unpin or
forward through the API that names the phone id acts on the message in the lid's chat (a reply
quoting it is still sent to the phone id). The lid's chat, the one the dashboard opens on Baileys,
lists the row only once WhatsApp reports the pair; until then it holds the contact's replies without
the message they answer, and a key scoped to the phone id reads no row of the lid's chat, but sees
the lid as the reactor id of a reaction to its own send. On whatsapp-web.js, when the number lookup
answers only the contact's lid, the row is stored under that lid, and listed under the id written
while the pair the send reports stands; a lid another source reported with another phone keeps it.

**Link previews.** Sending `false` stops the preview on both engines. The two differ on what
happens otherwise: whatsapp-web.js lets WhatsApp Web build one in-page (free, so it is the default),
while on Baileys the gateway must fetch the page itself — a blocking outbound request for the first URL in the text before
the message can go out — so there a preview is **opt-in**:

|                      | whatsapp-web.js                                                       | Baileys                                            |
| -------------------- | --------------------------------------------------------------------- | -------------------------------------------------- |
| `linkPreview: false` | no preview                                                            | no preview                                         |
| unset                | asks WhatsApp Web to build a preview in-page                          | no preview                                         |
| `linkPreview: true`  | asks WhatsApp Web to build a preview in-page                          | the gateway fetches the page itself and builds one |
| `customLinkPreview`  | `501` — the library takes a boolean only, with no way to pass a title | preview attached verbatim, the page not fetched    |

The "unset" row applies when the session has no default either. A session's `config.linkPreview`
(set at `POST /api/sessions` or with `PATCH /api/sessions/{sessionId}/config`) fills in for a send that
sets neither `linkPreview` nor `customLinkPreview`, so a session can send without previews while its
clients leave the field out. A value in the request always wins over the session default.

**How Baileys previews are generated.** Not with the library's own generator. That one delegates to
`link-preview-js`, which carries an unfixed SSRF advisory
([GHSA-4gp8-rjrq-ch6q](https://github.com/advisories/GHSA-4gp8-rjrq-ch6q), CWE-918 — "IPv6 and
internal loopback attacks", no patched release). Since the URL comes from message text, an attacker
influences what this server fetches, so the gateway supplies its own generator instead: it fetches
through the same SSRF guard used elsewhere, which validates the destination **and pins the
connection to the vetted address**, closing the DNS-rebinding window a validate-then-delegate
approach would leave open. The pin holds on a direct fetch and through a SOCKS session proxy; behind
an HTTP or HTTPS session proxy the proxy resolves the name, so that window stays open there (see
"Per-session egress proxy" above). The fetch is always guarded, independent of `WEBHOOK_SSRF_PROTECT`; a deployment
that intentionally allows an internal host lists it in `SSRF_ALLOWED_HOSTS`. A refused, slow or broken site
yields no preview — never a failed send.

`customLinkPreview` never fetches the page, so it works for URLs this server cannot reach, and it
cannot be combined with `linkPreview: false` — that asks for the opposite, and the request is
rejected with `400` rather than guessing which half was meant.

A custom preview can carry an image, which WhatsApp renders as the large card above the text:
`thumbnailBase64`, or `thumbnailUrl`, which is the only thing a custom preview fetches. As on the media
routes, base64 wins when both are present. The URL goes through the same SSRF-guarded loader as a
media URL (`SSRF_ALLOWED_HOSTS`, the session proxy, redirects followed with every hop checked), and either form is capped at 5 MiB
(or `MEDIA_DOWNLOAD_MAX_BYTES`, if lower). The image is read only after the recipient check, so a phone
number WhatsApp reports as unregistered answers that `400` with nothing fetched or uploaded. The gateway
re-encodes the image as a JPEG fitted inside 1280x1280 (never enlarged, turned upright by its EXIF
orientation, transparency made white) and uploads that to WhatsApp as the preview's high-quality
thumbnail; Baileys is never handed the URL. A refused host or a failed fetch answers `400` (`503` when a
fetch through the session's egress proxy fails before any response), an image over the cap `413`, and
bytes that do not decode as an image (SVG, a truncated or corrupt file) `400`; nothing was sent for any
of them, so the `Idempotency-Key` is freed. The re-encode and the decode check need `sharp`: on a host
where it cannot load, the image is uploaded as sent, and bytes that do not decode are not refused. Only
a failed upload to WhatsApp sends the text with the preview but without the image, with a warning in
the log.

```json
{
  "chatId": "628123456789@c.us",
  "text": "We just launched https://example.com/launch",
  "customLinkPreview": {
    "url": "https://example.com/launch",
    "title": "We just launched",
    "thumbnailUrl": "https://example.com/launch.jpg"
  }
}
```

> whatsapp-web.js's own documentation notes the flag "has no effect on multi-device accounts". Its
> code does act on the flag, but that caveat is upstream's and is repeated here rather than
> contradicted — if a preview still appears on a multi-device account despite `false`, that is why.

```json
{ "chatId": "120363000000000000@g.us", "text": "Hello @62811", "mentions": ["62811@c.us"] }
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

`messageId` is the WhatsApp message id from the engine. By default (`SIMULATE_TYPING`; set it to `false` to disable) a typing indicator and a humanising pause run before the send: 500 ms plus 45 ms per character, capped at `SIMULATE_TYPING_MAX_MS` (default 5000 ms), with +/-15% jitter; the pause never exceeds that cap, jitter included.

**Errors:** `400` unknown body field, validation failure, session not active / blocked by a plugin hook, or a `customLinkPreview` image that is SSRF-blocked, cannot be fetched or does not decode (see **Link previews**; nothing was sent, the `Idempotency-Key` is freed); on Baileys, also a phone number WhatsApp reports as unregistered (nothing was sent, the `Idempotency-Key` is freed) · `401` missing/invalid API key · `403` key role below OPERATOR, or on whatsapp-web.js WhatsApp refused a post to a channel (nothing was published, the `Idempotency-Key` is freed) · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `413` the `customLinkPreview` image over 5 MiB, or over `MEDIA_DOWNLOAD_MAX_BYTES` if that is lower (nothing was sent, the `Idempotency-Key` is freed) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `503` a `customLinkPreview.thumbnailUrl` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (nothing was sent, retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed); on whatsapp-web.js, also when WhatsApp answered a post to a channel with a rate limit, a timeout or a server error (nothing was published, the `Idempotency-Key` is freed)

##### Quoted sends

Nine `send-*` routes accept an optional `quotedMessageId`: `send-text` above, and `send-image`,
`send-video`, `send-audio`, `send-document`, `send-sticker`, `send-location`, `send-contact` and
`send-poll` below. Supplying it turns that send into a reply, so a reply can carry media, a location,
a contact card or a poll — not only text. `POST .../messages/reply` remains the text shorthand, and
like the send routes it accepts `mentions`.

`send-template`, `send-bulk`, `send-product` and `send-album` do NOT accept the field, and
reject it as an unknown property.

```json
{
  "chatId": "628123456789@c.us",
  "contactName": "Alice",
  "contactNumber": "628999888777",
  "quotedMessageId": "true_628123456789@c.us_3EB0ABCD"
}
```

**The id is engine-specific and is deliberately not harmonised.**

|                      | whatsapp-web.js                                  | Baileys                           |
| -------------------- | ------------------------------------------------ | --------------------------------- |
| id to supply         | the serialized message id (`true_<chat>_<hash>`) | the raw message key id            |
| where it is resolved | in the WhatsApp Web page                         | the gateway's local message store |
| message not found    | `404` — the send is refused                      | `404` — the send is refused       |

An id the engine cannot resolve **fails the send** rather than delivering the message unquoted. On
whatsapp-web.js that is a deliberate choice: the library's default is to send anyway and report
success, which would hand back `201` for a message that is not a reply.

One upstream gap remains on whatsapp-web.js and cannot be switched off from here: if the quoted
message resolves but the page decides it is not replyable, the message is sent without the quote and
the call still succeeds.

On whatsapp-web.js a quoted send to a channel, `status@broadcast` or a broadcast list answers `501`
and nothing is sent: the library drops a reply to those recipients without sending it, so the
gateway refuses it before the call. The Baileys engine does not refuse it.

On Baileys a message deleted for everyone is not found (`404`): the store drops its content, so the
deleted text or media is never quoted back into the chat. An edited message is quoted with its edited
text.

Quoting a message from a **different chat** is not validated on these `send-*` routes on either
engine; the id is passed through as given. `POST /messages/reply` is stricter: both engines refuse a
quoted id that does not belong to the target chat, with `404`.

#### POST /api/sessions/:sessionId/messages/send-template

Render a stored text template (header/body/footer joined by blank lines, `{{vars}}` substituted) and send it as text.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendTemplateMessageDto`

| Field        | Type                    | Required    | Constraints                                       | Description                                                 |
| ------------ | ----------------------- | ----------- | ------------------------------------------------- | ----------------------------------------------------------- |
| chatId       | string                  | Yes         | non-empty, max 255, `localpart@host`              | Target chat                                                 |
| templateId   | string                  | Conditional | non-empty; required when `templateName` is absent | Stored template id                                          |
| templateName | string                  | Conditional | non-empty; required when `templateId` is absent   | Stored template name                                        |
| vars         | Record\<string,string\> | No          | object                                            | Substituted into `{{placeholder}}` tokens; defaults to `{}` |
| mentions     | string[]                | No          | array of WIDs, max 1024 of 64 characters          | WIDs to @mention in the rendered body                       |
| linkPreview  | boolean                 | No          | —                                                 | Same engine split as `send-text`; see **Link previews**     |

```json
{
  "chatId": "628123456789@c.us",
  "templateName": "order-confirmation",
  "vars": { "customer": "Alice", "orderId": "1234" }
}
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

Delegates to the send-text path after rendering.

**Errors:** `400` unknown body field, validation failure, neither `templateId` nor `templateName` given, a template that renders to an empty text, or session not active · `401` missing/invalid API key · `403` key role below OPERATOR, or on whatsapp-web.js WhatsApp refused a post to a channel (nothing was published, the `Idempotency-Key` is freed) · `404` session or template not found · `500` engine error · `409` conflict or engine not ready (retryable) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `503` Baileys recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed); on whatsapp-web.js, also when WhatsApp answered a post to a channel with a rate limit, a timeout or a server error (nothing was published, the `Idempotency-Key` is freed)

#### POST /api/sessions/:sessionId/messages/send-image

Send an image (by URL or base64) with an optional caption.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendMediaMessageDto`

| Field           | Type     | Required    | Constraints                              | Description                                                                              |
| --------------- | -------- | ----------- | ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| chatId          | string   | Yes         | non-empty, max 255, `localpart@host`     | Target chat                                                                              |
| url             | string   | Conditional | URL; required when `base64` is absent    | http/https media URL (SSRF-guarded; a blocked internal or unreachable URL maps to `400`) |
| base64          | string   | Conditional | string; required when `url` is absent    | Base64 media data (capped to the media byte limit)                                       |
| mimetype        | string   | Conditional | string; required when using `base64`     | MIME type of the media                                                                   |
| filename        | string   | No          | max 255                                  | File name                                                                                |
| caption         | string   | No          | max 1024                                 | Caption text                                                                             |
| mentions        | string[] | No          | array of WIDs, max 1024 of 64 characters | WIDs to @mention in the caption. See **Mentions** above                                  |
| quotedMessageId | string   | No          | non-empty                                | Quote an earlier message, making this a reply — see [Quoted sends](#quoted-sends)        |

```json
{ "chatId": "628123456789@c.us", "url": "https://example.com/image.jpg", "caption": "Check out this image!" }
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Errors:** `400` neither `url` nor `base64`, base64 without `mimetype`, SSRF-blocked URL, a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached, session not active, or unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `413` base64 or downloaded media over the media cap (see §6.3) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends))

#### POST /api/sessions/:sessionId/messages/send-album

Send 2 to 30 photos as one WhatsApp album to a contact or a group. Baileys only: whatsapp-web.js has no album send and answers `501`. A channel, `status@broadcast` or a broadcast list answers `400`.

Each photo is handled as a single `send-image` would be, with its own send-pacing admission (an album of N photos counts N messages against the daily cap, one new chat, and one send for the minimum gap and the hourly cap) and its own `message:sending` hook run (type `image`), all of them before anything goes out, so a refusal of any one sends nothing. Every photo is also fetched or decoded and checked to be a readable image first, so a bad one sends nothing either. The album then goes out as a header followed by each photo. Each photo is a message of its own, stored with `metadata.album` and announced as `message.sent` with `album: { id, index }`; the header is neither stored nor announced. Each caption belongs to its photo and shows when the photo is opened; which caption the grid shows is up to the WhatsApp app.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body:** `SendAlbumMessageDto`

| Field  | Type   | Required | Constraints                          | Description                            |
| ------ | ------ | -------- | ------------------------------------ | -------------------------------------- |
| chatId | string | Yes      | non-empty, max 255, `localpart@host` | Target chat                            |
| items  | array  | Yes      | 2 to 30 photos                       | The photos, in the order they are sent |

Each item takes these fields, and no `mentions` or `quotedMessageId`:

| Field    | Type   | Required    | Constraints                           | Description                                  |
| -------- | ------ | ----------- | ------------------------------------- | -------------------------------------------- |
| url      | string | Conditional | URL; required when `base64` is absent | http/https photo URL (SSRF-guarded)          |
| base64   | string | Conditional | string; required when `url` is absent | Base64 photo data                            |
| mimetype | string | Conditional | an image type; required with `base64` | MIME type; a URL's is read from its response |
| filename | string | No          | max 255                               | File name                                    |
| caption  | string | No          | max 1024                              | Caption of this photo                        |

Each photo may be up to the media byte cap (`MEDIA_DOWNLOAD_MAX_BYTES`, 50 MiB by default), and all of them up to twice it. The whole request is also bounded by `BODY_SIZE_LIMIT` (25 mb by default), which base64 photos meet first.

```json
{
  "chatId": "628123456789@c.us",
  "items": [{ "url": "https://example.com/front.jpg", "caption": "Front" }, { "url": "https://example.com/back.jpg" }]
}
```

**Response** `201`, one entry per photo, in the order of the request:

```json
{
  "albumId": "3EB0A1B2C3D4E5F6A7B8",
  "messages": [
    { "messageId": "3EB0C1D2E3F4A5B6C7D8", "timestamp": 1719312000 },
    { "messageId": "3EB0D1E2F3A4B5C6D7E8", "timestamp": 1719312001 }
  ]
}
```

**Timeouts:** an album takes as long as all its uploads together. That can pass a client's request timeout (the five SDKs default to 30 s) or, when another node forwards the request, `SESSION_PROXY_TIMEOUT_MS` (60 s by default), while the gateway keeps sending. Raise the client's timeout for a long album, and send it with an `Idempotency-Key`: a retry with the same key answers `IDEMPOTENCY_KEY_IN_PROGRESS` while the album is still going out and replays its answer once it is done, instead of sending it again.

`albumId` names the album's header, which holds no photo: forward, reply, react, delete, pin, star and a quoting send answer `404` for it. Use the `messageId` of a photo.

**A failure part way:** once the header is out, any failure answers `409` with `code: ALBUM_PARTIALLY_SENT`, the `albumId`, and `sent`: the photos that went out, by their place in the request. The photos in `sent` are stored as sent, the failed one as `failed` when it reached the engine, and the rest are not stored. The failed one may have gone out too. **Do not send the whole album again:** check the chat, and send only what is missing (the gateway cannot add photos to an album already sent). A retry with the same `Idempotency-Key` answers `IDEMPOTENCY_OUTCOME_UNKNOWN`.

```json
{
  "statusCode": 409,
  "error": "Conflict",
  "message": "The album failed at photo 3 of 4, after its header had gone out. ...",
  "code": "ALBUM_PARTIALLY_SENT",
  "albumId": "3EB0A1B2C3D4E5F6A7B8",
  "sent": [
    { "index": 0, "messageId": "3EB0C1D2E3F4A5B6C7D8" },
    { "index": 1, "messageId": "3EB0D1E2F3A4B5C6D7E8" }
  ]
}
```

**Errors:** `400` fewer than 2 or more than 30 photos, a channel, `status@broadcast` or broadcast list, a photo with neither `url` nor `base64`, base64 without `mimetype`, a photo that is not a readable image, SSRF-blocked URL, a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached, a plugin veto, session not active, or unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `409` `ALBUM_PARTIALLY_SENT` (above), or conflict or engine not ready · `413` a photo over the media cap, or all of them over twice it · `422` the `Idempotency-Key` was already used for a different request · `429` send pacing refused a photo (`SEND_PACING_LIMITED`) · `500` engine error · `501` not supported on the active engine (whatsapp-web.js) · `503` the same cases as `send-image`, before the header goes out

#### POST /api/sessions/:sessionId/messages/send-video

Send a video (by URL or base64) with an optional caption. Uses the same `SendMediaMessageDto` (and the same validation rules and errors) as `send-image`. On the Baileys engine the inline preview is a 32-pixel first frame made through ffmpeg (`FFMPEG_PATH`, also with media conversion disabled); without ffmpeg, or when the frame cannot be read within 10 seconds, the video goes out without a preview.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendMediaMessageDto` (fields `chatId`, `url`, `base64`, `mimetype`, `filename`, `caption`, `mentions`, `quotedMessageId` — see `send-image`)

```json
{ "chatId": "628123456789@c.us", "url": "https://example.com/clip.mp4", "caption": "video" }
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Errors:** `400` media validation failure / a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached / session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `413` base64 or downloaded media over the media cap (see §6.3) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends))

#### POST /api/sessions/:sessionId/messages/send-audio

Send an audio message (by URL or base64). Uses `SendAudioMessageDto`. A `caption` is accepted by the DTO but not persisted for audio. Set `ptt: true` to send a real WhatsApp **voice note** (microphone bubble + waveform) instead of a plain audio file. `ptt` is a JSON boolean, exclusive to this endpoint and to `audio` items of `send-bulk`, and — because voice notes require `audio/ogg; codecs=opus` — the server defaults the mimetype to that when you set `ptt` without one; for reliable playback (especially on the Baileys engine, which does not transcode) supply OGG/Opus bytes. A `ptt` voice note is stored as message `type: "voice"`. On the Baileys engine its waveform is read through ffmpeg (`FFMPEG_PATH`, also with media conversion disabled); a note of more than about 35 minutes, or one whose waveform cannot be read, goes out with flat bars. The duration is read in a separate process and is `0` when it cannot be read.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendAudioMessageDto` (all `SendMediaMessageDto` fields — `chatId`, `url`, `base64`, `mimetype`, `filename`, `caption`, `mentions`, `quotedMessageId` — plus optional `ptt` boolean)

```json
{ "chatId": "628123456789@c.us", "url": "https://example.com/voice.ogg", "mimetype": "audio/ogg", "ptt": true }
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Errors:** `400` media validation failure / a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached / session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `413` base64 or downloaded media over the media cap (see §6.3) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends))

#### POST /api/sessions/:sessionId/messages/send-document

Send a document/file (by URL or base64). Uses `SendMediaMessageDto`; `filename` is used as the persisted body fallback.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendMediaMessageDto` (fields `chatId`, `url`, `base64`, `mimetype`, `filename`, `caption`, `mentions`, `quotedMessageId` — see `send-image`)

```json
{
  "chatId": "628123456789@c.us",
  "url": "https://example.com/report.pdf",
  "filename": "report.pdf",
  "mimetype": "application/pdf"
}
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Engine differences:** Baileys always sends a document as a document, while whatsapp-web.js deliberately keeps normal mimetype classification for `status@broadcast` and broadcast lists; the library returns `null` for document-mode sends to those recipients, so forcing the flag there would turn a working send into a failure. For URL-based sends without an explicit `filename`, whatsapp-web.js derives the URL basename, percent-decoded; Baileys falls back to the literal `file`.

**Errors:** `400` media validation failure / a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached / session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `413` base64 or downloaded media over the media cap (see §6.3) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends))

#### POST /api/sessions/:sessionId/messages/send-location

Send a location pin.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendLocationDto`

| Field           | Type   | Required | Constraints                          | Description                                                                       |
| --------------- | ------ | -------- | ------------------------------------ | --------------------------------------------------------------------------------- |
| chatId          | string | Yes      | non-empty, max 255, `localpart@host` | Target chat                                                                       |
| latitude        | number | Yes      | valid latitude                       | Latitude (out-of-range → `400`)                                                   |
| longitude       | number | Yes      | valid longitude                      | Longitude (out-of-range → `400`)                                                  |
| description     | string | No       | string, max 1024                     | Pin description                                                                   |
| address         | string | No       | string, max 1024                     | Pin address                                                                       |
| quotedMessageId | string | No       | non-empty                            | Quote an earlier message, making this a reply — see [Quoted sends](#quoted-sends) |

```json
{
  "chatId": "628123456789@c.us",
  "latitude": -6.2088,
  "longitude": 106.8456,
  "description": "Jakarta",
  "address": "Central Jakarta"
}
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Errors:** `400` invalid coords / session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` whatsapp-web.js cannot send a location to a channel (`<id>@newsletter`) or a status or broadcast list (`@broadcast`); nothing is sent · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `503` Baileys recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed)

#### POST /api/sessions/:sessionId/messages/send-contact

Send a contact card (vCard).

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendContactDto`

| Field           | Type   | Required | Constraints                          | Description                                                                       |
| --------------- | ------ | -------- | ------------------------------------ | --------------------------------------------------------------------------------- |
| chatId          | string | Yes      | non-empty, max 255, `localpart@host` | Target chat                                                                       |
| contactName     | string | Yes      | non-empty, max 255                   | Display name for the contact card                                                 |
| contactNumber   | string | Yes      | non-empty, max 30                    | Contact phone number                                                              |
| quotedMessageId | string | No       | non-empty                            | Quote an earlier message, making this a reply — see [Quoted sends](#quoted-sends) |

```json
{ "chatId": "628123456789@c.us", "contactName": "John Doe", "contactNumber": "628987654321" }
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Errors:** `400` validation failure / session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` whatsapp-web.js cannot send a contact card to a channel (`<id>@newsletter`) or a status or broadcast list (`@broadcast`); nothing is sent · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `503` Baileys recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed)

#### POST /api/sessions/:sessionId/messages/send-sticker

Send a sticker (by URL or base64; typically webp). Reuses `SendMediaMessageDto`. On Baileys a WebP is sent unchanged and any other raster `image/*` is converted to a 512x512 WebP first, keeping up to 500 animation frames; `image/svg+xml` is refused with `400`. On whatsapp-web.js a video is converted to an animated WebP by the gateway's own ffmpeg run (`FFMPEG_PATH`, else the one on the `PATH`; the Docker image ships one, and a host install needs one built with libwebp). At most `MEDIA_CONVERSION_CONCURRENCY` conversions run at once, with four times as many queued.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendMediaMessageDto` (fields `chatId`, `url`, `base64`, `mimetype`, `filename`, `caption`, `mentions`, `quotedMessageId` — see `send-image`)

```json
{ "chatId": "628123456789@c.us", "url": "https://example.com/sticker.webp", "mimetype": "image/webp" }
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Errors:** `400` media validation failure / (Baileys) media that is neither WebP nor an image that converts to one, or an animation with more than 500 frames / (whatsapp-web.js) media that is neither an image nor a video, or a video that ffmpeg refused (its reason is included; nothing was sent, the `Idempotency-Key` is freed) / a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached / session not active / unknown body field; on Baileys, also a phone number WhatsApp reports as unregistered (nothing was sent, the `Idempotency-Key` is freed) · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `413` base64 or downloaded media over the media cap (see §6.3) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine, or (whatsapp-web.js) a sticker to a channel, `status@broadcast` or a broadcast list · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on whatsapp-web.js, also when the ffmpeg of the host is missing, cannot run the video conversion, or the video sticker conversion queue is full (nothing was sent, the `Idempotency-Key` is freed, and the send breaker does not count it); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends))

#### POST /api/sessions/:sessionId/messages/send-interactive

Send a text message with interactive controls to an individual chat using Baileys 7.3.1. This is
experimental; recipient WhatsApp client rendering varies. It is not a Meta Business authentication template.
whatsapp-web.js returns 501 and does not send a fallback.

**Auth:** API key (OPERATOR), messages:send, chat-scoped. Supports `Idempotency-Key`.

**Request body** — `SendInteractiveMessageDto`

| Field   | Type                   | Required | Constraints                  | Description                                  |
| ------- | ---------------------- | -------- | ---------------------------- | -------------------------------------------- |
| chatId  | string                 | Yes      | max 255, individual chat JID | Target contact                               |
| text    | string                 | Yes      | non-empty, max 4096          | Message text; include any code as a fallback |
| buttons | InteractiveButtonDto[] | Yes      | 1–3                          | Buttons                                      |

Button `type` is `quick_reply` (requires unique `id`, max 128), `cta_copy` (requires `code`, max 64),
or `cta_url` (requires HTTPS `url`, max 2048). Every button requires a `text` label of 1–20 characters.
Only one copy button; copy code must appear in the body so users can still read it on clients that cannot
render the card. Quick replies and URL buttons cannot be mixed. Copy with quick replies uses a copy card
plus native quick replies; an exact layout is not guaranteed. The gateway does not fetch CTA links.
A reply tap is reported as the ordinary inbound message with its structured `button.id` and `button.text`.
Copy and URL actions do not send a quick reply. No arbitrary native-flow parameters are accepted.

```json
{
  "chatId": "212600000000@c.us",
  "text": "Your example code: DEMO123",
  "buttons": [
    { "type": "cta_copy", "text": "Copy code", "code": "DEMO123" },
    { "type": "quick_reply", "text": "Not requested", "id": "not_requested" }
  ]
}
```

**Response** `201`: `{ "messageId": "3EB0ABCD", "timestamp": 1719312000 }`. The engine has accepted the send;
this does not establish that the recipient read it or that every client rendered its buttons.

**Errors:** `400` invalid input, unsupported chat or unreachable recipient · `401` missing/invalid API key ·
`403` insufficient role or chat scope · `409` engine not ready · `422` idempotency key reused for a different send ·
`501` engine not supported · `503` transport failure.

#### POST /api/sessions/:sessionId/messages/send-poll

Send a native WhatsApp poll.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendPollDto`

| Field                | Type     | Required | Constraints                               | Description                                                  |
| -------------------- | -------- | -------- | ----------------------------------------- | ------------------------------------------------------------ |
| chatId               | string   | Yes      | non-empty, max 255                        | Target chat                                                  |
| name                 | string   | Yes      | max 255                                   | Poll question / title                                        |
| options              | string[] | Yes      | 2–12 items, each non-empty, max 100 chars | Options to vote on                                           |
| allowMultipleAnswers | boolean  | No       | —                                         | Allow picking several options (default single choice)        |
| quotedMessageId      | string   | No       | non-empty                                 | Quote an earlier message — see [Quoted sends](#quoted-sends) |

```json
{
  "chatId": "1203630000@g.us",
  "name": "Where should we meet?",
  "options": ["Park", "Beach", "Downtown"],
  "allowMultipleAnswers": false
}
```

**Response** `201`

```json
{ "messageId": "true_1203630000@g.us_3EB0ABCD", "timestamp": 1719312000 }
```

**Errors:** `400` validation failure (option count/length) / session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR, or on whatsapp-web.js WhatsApp refused a post to a channel (nothing was published, the `Idempotency-Key` is freed) · `404` the `quotedMessageId` could not be resolved (see Quoted sends) · `500` engine error · `409` conflict or engine not ready (retryable) · `501` whatsapp-web.js cannot send a poll to a status or broadcast list (`@broadcast`), nor one with `quotedMessageId` to a channel (`<id>@newsletter`); nothing is sent · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `503` Baileys recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed); on whatsapp-web.js, also when WhatsApp answered a post to a channel with a rate limit, a timeout or a server error (nothing was published, the `Idempotency-Key` is freed)

#### POST /api/sessions/:sessionId/messages/reply

Reply to a message, quoting a prior message.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `ReplyMessageDto`

| Field           | Type     | Required | Constraints                              | Description                              |
| --------------- | -------- | -------- | ---------------------------------------- | ---------------------------------------- |
| chatId          | string   | Yes      | non-empty, max 255                       | Target chat                              |
| quotedMessageId | string   | Yes      | non-empty                                | WhatsApp id of the message being quoted  |
| text            | string   | Yes      | non-empty, max 4096                      | Reply text                               |
| mentions        | string[] | No       | array of WIDs, max 1024 of 64 characters | WIDs to @mention. See **Mentions** above |

```json
{ "chatId": "628123456789@c.us", "quotedMessageId": "true_628123456789@c.us_3EB0ABCD", "text": "Replying to you" }
```

**Response** `201`

```json
{ "messageId": "true_628123456789@c.us_3EB0EFGH", "timestamp": 1719312100 }
```

The quoted body is best-effort resolved from the DB for the reply preview.

**Errors:** `400` validation failure / session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the quoted message is not found in this chat · `500` engine error · `409` conflict or engine not ready (retryable) · `501` whatsapp-web.js cannot send a reply to a channel (`<id>@newsletter`) or a status or broadcast list (`@broadcast`); nothing is sent · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `503` Baileys recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed); on whatsapp-web.js, also when WhatsApp Web does not answer the lookup of the quoted message in time (nothing was sent, the `Idempotency-Key` is freed)

#### POST /api/sessions/:sessionId/messages/click-button

Tap a choice on a WhatsApp Business button / list prompt by sending the structured reply proto WhatsApp expects.

**Auth:** API key (OPERATOR) · **Engines:** Baileys only; whatsapp-web.js returns `501`

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body**: `ClickButtonDto`

| Field     | Type   | Required | Constraints         | Description                                                                  |
| --------- | ------ | -------- | ------------------- | ---------------------------------------------------------------------------- |
| chatId    | string | Yes      | non-empty, max 255  | Chat that holds the prompt                                                   |
| messageId | string | Yes      | non-empty           | WhatsApp id of the inbound prompt (`buttons` on `message.received`)          |
| buttonId  | string | Yes      | non-empty, max 256  | Stable id of the choice (`buttons[].id`)                                     |
| text      | string | No       | non-empty, max 4096 | Visible label; resolved from the stored prompt when omitted, else `buttonId` |

```json
{ "chatId": "5519987517809@c.us", "messageId": "0587502EE4F5C80E5C", "buttonId": "yes", "text": "Sim" }
```

**Response** `201`

```json
{ "messageId": "3EB0CLICK1", "timestamp": 1719312100 }
```

> **Baileys only.** whatsapp-web.js has no interactive-reply send path and answers `501`.

> **Not a native UI tap.** Classic prompts go out through Baileys' `buttonReply` /
> `listReply` helpers quoted to the stored prompt. Native-flow `interactiveMessage` replies, and those to a
> template that holds such a message, take the form WhatsApp Web sends, but are
> unverified against a live business prompt and must not be treated as fully supported. WhatsApp may
> reject or treat any of these differently from a phone tap. The prompt must already be in the
> Baileys message store (received while the session was live); persisted `metadata.buttons` can still
> render after the store evicts the prompt, and a tap then 404s. URL/call CTA buttons cannot be
> clicked this way, only quick-reply style choices and list rows.

**Headers:** optional `Idempotency-Key` (see **Idempotent sends** above).

**Errors:** `400` validation failure, bad `Idempotency-Key`, session not active, the message is not a clickable prompt, or `buttonId` is not among its choices · `401` · `403` · `404` prompt not in the engine store / wrong chat · `409` conflict, engine not ready (retryable), or idempotency key in progress / outcome unknown · `422` `IDEMPOTENCY_KEY_REUSED` · `500` engine error · `501` whatsapp-web.js · `503` Baileys recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent; frees `Idempotency-Key`) or timed out a query it awaits (code 408: the outcome is not proven; keeps `Idempotency-Key`), or the connection closed before the message was written (nothing was sent; frees `Idempotency-Key`)

#### POST /api/sessions/:sessionId/messages/forward

Forward a message from one chat to another.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `ForwardMessageDto`

| Field      | Type   | Required | Constraints        | Description                           |
| ---------- | ------ | -------- | ------------------ | ------------------------------------- |
| fromChatId | string | Yes      | non-empty, max 255 | Source chat                           |
| toChatId   | string | Yes      | non-empty, max 255 | Destination chat                      |
| messageId  | string | Yes      | non-empty          | WhatsApp id of the message to forward |

```json
{ "fromChatId": "628111111111@c.us", "toChatId": "628222222222@c.us", "messageId": "true_628111111111@c.us_3EB0XYZ" }
```

**Response** `201`

```json
{ "messageId": "true_628222222222@c.us_3EB0NEW", "timestamp": 1719312200 }
```

`messageId` is an empty string when the engine could not recover the forwarded copy's id, such as for two forwards to one chat at once.

**Errors:** `400` validation failure / session not active / unknown body field / on Baileys a message that holds no content to forward · `401` missing/invalid API key · `403` key role below OPERATOR · `404` the message to forward is not found in `fromChatId` · `500` engine error; on whatsapp-web.js, `ENGINE_PAGE_ERROR` with the name `ForwardFailed` when WhatsApp Web did not add the copy to the chat (nothing was sent, the `Idempotency-Key` is freed) · `409` conflict or engine not ready (retryable) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to forward a message with, so nothing was sent · `503` Baileys recipient lookup failed or timed out before the operation was sent, or WhatsApp rate-limited the send (code 429: nothing was sent, the `Idempotency-Key` is freed) or timed out a query it awaits (code 408: the outcome is not proven, the key stays taken), or the connection closed before the message was written (nothing was sent, the `Idempotency-Key` is freed); on whatsapp-web.js, also when WhatsApp Web does not answer the lookup of the message in time, or when the page's forward message bundle fails to load or stays pending for ten seconds (nothing was sent, the `Idempotency-Key` is freed)

#### POST /api/sessions/:sessionId/messages/react

Add or remove a reaction to a message (an empty emoji removes the reaction).

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `ReactMessageDto`

| Field     | Type   | Required | Constraints                   | Description                                                                      |
| --------- | ------ | -------- | ----------------------------- | -------------------------------------------------------------------------------- |
| chatId    | string | Yes      | non-empty, max 255            | Target chat                                                                      |
| messageId | string | Yes      | non-empty                     | Message to react to                                                              |
| emoji     | string | Yes      | string (may be empty), max 32 | Reaction emoji; an empty string removes the reaction. The field must be present. |

```json
{ "chatId": "628123456789@c.us", "messageId": "true_628123456789@c.us_3EB0ABCD", "emoji": "👍" }
```

**Response** `200`

The controller hardcodes the result after the engine call. Note the `200` status (via `@HttpCode`), not `201`.

```json
{ "success": true }
```

**Errors:** `400` session not active, or an invalid request (an unknown body field or a value of the wrong type) · `401` missing/invalid API key · `403` key role below OPERATOR, or WhatsApp refused the reaction (on whatsapp-web.js only for a channel post: in a chat a reaction that WhatsApp Web could not send is a `500`) · `404` message not found in this chat · `500` engine error · `409` conflict or engine not ready (retryable), or on Baileys the connection was replaced or stopped before WhatsApp confirmed the change, which may have been applied · `503` the whatsapp-web.js page died mid-request or WhatsApp Web did not answer within the request budget; repeating it is safe (retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the request (code 429: nothing was sent) or timed out a query it awaits (code 408: the outcome is not proven), or the connection closed before the message was written (nothing was sent), or WhatsApp answered the change with a rate limit, a timeout or a server error (code 429, 408 or 5xx), or did not confirm it within 30 seconds (it may have been applied, and repeating it is safe); there a reaction to a channel post waits for WhatsApp's acknowledgement and also answers `503` when none arrives within a minute (the reaction may have been applied) or when the gateway does not hold the post's server id (nothing was sent: retry shortly after the post); on whatsapp-web.js, also when WhatsApp did not take a reaction to a channel post, or has not given the post its server id yet (nothing was sent)

#### POST /api/sessions/:sessionId/messages/delete

Delete a message (for everyone by default); also clears the stored record and flags it `revoked`.

Only the account's own messages, and any message in a group or a channel it administers, can be deleted for everyone, and only for 2.5 days after they were sent (30 days for a channel post): WhatsApp ignores any other. As WhatsApp Web does, the route then deletes the message for this account alone and answers `200`. For a channel post only whatsapp-web.js counts the 30 days; Baileys leaves them to WhatsApp, whose refusal answers `403`.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `DeleteMessageDto`

| Field       | Type    | Required | Constraints              | Description                                            |
| ----------- | ------- | -------- | ------------------------ | ------------------------------------------------------ |
| chatId      | string  | Yes      | non-empty, max 255       | Target chat                                            |
| messageId   | string  | Yes      | non-empty                | Message to delete                                      |
| forEveryone | boolean | No       | boolean (default `true`) | Delete for everyone; defaults to `true` in the service |

```json
{ "chatId": "628123456789@c.us", "messageId": "true_628123456789@c.us_3EB0ABCD", "forEveryone": true }
```

**Response** `200`

After the engine delete, the stored message's body and `metadata` (inline media, quote, reactions) are cleared, its archived-media pointer is removed, and its `type` is set to `revoked`, the same as when the engine reports a revoke (`message.revoked`). The archived file itself is deleted later by the chat-media orphan sweep, once it has stayed unreferenced for the sweep's grace window. If the stored row under that id belongs to another chat than `chatId`, it is left as it is and the request still answers `200`. Note the `200` status (via `@HttpCode`).

```json
{ "success": true }
```

**Errors:** `400` session not active, or an invalid request (an unknown body field or a value of the wrong type) · `401` missing/invalid API key · `403` key role below OPERATOR, or WhatsApp refused the deletion · `404` message not found in this chat · `500` engine error · `409` conflict or engine not ready (retryable), or on Baileys the connection was replaced or stopped before WhatsApp confirmed the change, which may have been applied · `503` session not ready or dependency unavailable (retryable), or on whatsapp-web.js WhatsApp Web could not complete the deletion; on Baileys, also when the recipient lookup, or that of the account's role in the group or channel, failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the request (code 429: nothing was sent) or timed out a query it awaits (code 408: the outcome is not proven), or the connection closed before the message was written (nothing was sent), or WhatsApp answered the change with a rate limit, a timeout or a server error (code 429, 408 or 5xx), or did not confirm it within 30 seconds (it may have been applied, and repeating it is safe); there a channel message deletion waits for WhatsApp's acknowledgement and also answers `503` when none arrives within a minute (the deletion may have been applied) or while an earlier change of that message still awaits one, up to two minutes after it was sent (nothing was sent), or, for a deletion, when the gateway does not hold the post's server id, which WhatsApp gives with its acknowledgement of the post (nothing was sent: retry shortly after the post; a post made before the gateway kept the id cannot be deleted through the API). The wait for the acknowledgement can pass a client's request timeout (the five SDKs default to 30 s), so raise it above a minute to receive the gateway's own answer

#### POST /api/sessions/:sessionId/messages/edit

Edit the text of a message sent by this account; also updates the stored record's body.

A message can be edited for 20 minutes after it was sent (30 days for a channel post), and a forwarded one not at all. WhatsApp acknowledges any other edit too, but recipients drop it, so the gateway refuses it. For a channel post only whatsapp-web.js refuses it; Baileys leaves that to WhatsApp.

For a photo, video or document `body` is its new caption. One that was sent without a caption gets one on Baileys; whatsapp-web.js refuses that edit with `403`.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `EditMessageDto`

| Field     | Type     | Required | Constraints                              | Description                                       |
| --------- | -------- | -------- | ---------------------------------------- | ------------------------------------------------- |
| chatId    | string   | Yes      | non-empty, max 255                       | Chat containing the message                       |
| messageId | string   | Yes      | non-empty                                | Message to edit (the send response's `messageId`) |
| body      | string   | Yes      | non-empty, ≤ 4096 chars                  | New text content                                  |
| mentions  | string[] | No       | array of WIDs, max 1024 of 64 characters | Re-applies participant tags to the new body       |

```json
{ "chatId": "628123456789@c.us", "messageId": "true_628123456789@c.us_3EB0ABCD", "body": "Corrected text" }
```

**Response** `200`

Both fields describe the edited message rather than the edit itself, on both engines: `messageId` is the id you passed, and `timestamp` is the time that message was originally sent, since an edit does not move a message in the chat. If the stored row under that id belongs to another chat than `chatId`, or is not a message the account sent, its body is left as it is and the response is the same.

```json
{ "messageId": "true_628123456789@c.us_3EB0ABCD", "timestamp": 1760000000 }
```

**Errors:** `400` session not active / unknown body field · `401` missing/invalid API key · `403` key role below OPERATOR, or the engine refused the edit (a message the account did not send, a forwarded one, one sent too long ago, and one with no text or caption to edit, such as a location, sticker, poll, contact card or audio), or WhatsApp did · `404` message not found · `409` conflict or engine not ready (retryable), or on Baileys the connection was replaced or stopped before WhatsApp confirmed the change, which may have been applied · `503` the whatsapp-web.js page died mid-request or WhatsApp Web did not answer within the request budget, or could not send the edit; repeating it is safe (retryable); on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the request (code 429: nothing was sent) or timed out a query it awaits (code 408: the outcome is not proven), or the connection closed before the message was written (nothing was sent), or WhatsApp answered the change with a rate limit, a timeout or a server error (code 429, 408 or 5xx), or did not confirm it within 30 seconds (it may have been applied, and repeating it is safe); there a channel message edit also answers `503` when WhatsApp's acknowledgement does not arrive within a minute (the edit may have been applied) or while an earlier change of that message still awaits one, up to two minutes after it was sent (nothing was sent). The wait for the acknowledgement can pass a client's request timeout (the five SDKs default to 30 s), so raise it above a minute to receive the gateway's own answer

#### POST /api/sessions/:sessionId/messages/send-bulk

Send messages to multiple recipients as an async batch — returns immediately and processes in the background.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `SendBulkMessageDto`

| Field    | Type                  | Required | Constraints                      | Description                                                                                                                                                                                                                                                                  |
| -------- | --------------------- | -------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| batchId  | string                | No       | string, max 255                  | Auto-generated `batch_<hex>` if omitted; a duplicate id returns `400`                                                                                                                                                                                                        |
| messages | BulkMessageItemDto[]  | Yes      | array, max 100, nested-validated | The batch items (see below); exact duplicate entries (same `chatId` in the form a send first files it under, `type`, `content` and `variables`) are collapsed before processing, first occurrence wins, order preserved; distinct messages to the same `chatId` are all sent |
| options  | BulkMessageOptionsDto | No       | nested-validated                 | Pacing/error options (see below)                                                                                                                                                                                                                                             |

Each `BulkMessageItemDto`: `{ chatId: string, type: 'text'|'image'|'video'|'audio'|'document', content: BulkMessageContentDto, variables?: Record<string,string> }`. `content` (all fields optional, nested-validated): `text?: string`, `image?`/`video?`/`audio?`/`document?`: `{ url?, base64?, mimetype?, filename?, ptt? }` (`ptt` applies to `audio` only), `caption?: string`, `mentions?: string[]` (per item; a batch fans out to many chats, and a WID is only taggable in a chat the participant is in). An entry may hold a placeholder such as `{{phone}}@c.us` that the item's `variables` fill in, so one batch can tag a different participant per item; the request accepts it unchecked, and a rendered list that is not made of individual WIDs fails that item.

`BulkMessageOptionsDto`: `{ delayBetweenMessages?: number (1000–60000, default 3000), randomizeDelay?: boolean (default true), stopOnError?: boolean (default false) }`.

Each item must carry what its `type` sends: a non-empty `chatId` of at most 255 characters, a non-empty `content.text` for `text`, and a `url` or `base64` under `content.<type>` for a media type. Without `base64`, the `url` must be an absolute http(s) URL that carries no user name or password, as a single send requires; a `url` holding a placeholder is checked once `variables` fill it in. If any item does not, the request answers `400` and nothing is queued. The check runs again per item after `variables` and the `message:sending` gate, where a failure fails that item only.

Each item's base64 media is checked against the media byte cap (`MEDIA_DOWNLOAD_MAX_BYTES`) twice: at batch creation, and again per item after `variables` and the `message:sending` plugin gate are applied. An item that outgrows the cap only after rendering fails individually (`failed` in `results`, with `message:failed` fired) instead of being sent. `totalMessages` in the response reflects the de-duplicated item count.

The rendered text is bounded the same way, by `TEMPLATE_RENDER_MAX_CHARS` (default 64 KiB) — the limit the single-send template path already applied. `content.text` and `content.caption` are length-validated _before_ substitution, so caller-supplied `variables` could otherwise inflate each item without bound while the request body stayed far below the in-flight body budget. An item whose `text` or `caption` exceeds the limit after substitution fails individually with a message naming it, rather than being truncated silently or sent. Media is not bounded by this cap — `MEDIA_DOWNLOAD_MAX_BYTES` governs it, three orders of magnitude higher, because a 100 KB image is already ~137,000 base64 characters and would fail the character limit on every personalised media send. Sizes are measured before an item is rendered, so an item that would render to something enormous fails without being built. A `url`, `filename` or other string that carries a placeholder may grow the item by no more than the same limit in total, and a `base64` that would render past the media limit fails with the media size message.

```json
{
  "messages": [
    {
      "chatId": "628111111111@c.us",
      "type": "text",
      "content": { "text": "Hi {{name}}" },
      "variables": { "name": "Alice" }
    },
    {
      "chatId": "628222222222@c.us",
      "type": "image",
      "content": { "image": { "url": "https://example.com/promo.jpg" }, "caption": "Promo" }
    }
  ],
  "options": { "delayBetweenMessages": 3000, "randomizeDelay": true, "stopOnError": false }
}
```

**Response** `202`

`202 Accepted` (via `@HttpCode`). `statusUrl` points at the batch-status route below, with the session id and `batchId` percent-encoded. `estimatedCompletionTime` allows each item the batch's `delayBetweenMessages`, or the session's minimum gap when that is longer, and adds the waits for the session's hourly cap, because the batch waits for both (see [Send pacing](#send-pacing-opt-in-429-send_pacing_limited)).

```json
{
  "batchId": "batch_a1b2c3d4",
  "status": "pending",
  "totalMessages": 2,
  "estimatedCompletionTime": "2026-06-25T09:21:00.000Z",
  "statusUrl": "/api/sessions/8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a/messages/batch/batch_a1b2c3d4"
}
```

**Errors:** `400` session not active, duplicate `batchId`, a `batchId` of `.` or `..`, or DTO/nested validation failure (unknown nested field rejected) · `401` missing/invalid API key · `403` key role below OPERATOR · `413` base64 media over the media cap (see §6.3) · `429` too many bulk batches already in progress on this node (`BULK_MAX_CONCURRENT_BATCHES`, default 50); retry shortly · `500` engine error · `503` the server is shutting down; nothing was sent, so retry the batch shortly

#### POST /api/sessions/:sessionId/messages/batch/:batchId/cancel

Cancel a running (pending/processing) bulk batch. No request body.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| batchId   | string | Batch ID    |

**Response** `200`

`200` via `@HttpCode`. On cancel, the remaining pending count is moved to `cancelled`. The counters are those of the last saved checkpoint: a recipient whose send is running when the batch is cancelled may still be delivered, and then counts as sent in `GET /api/sessions/:sessionId/messages/batch/:batchId`. That route answers `completedAt: null` until that send has its result, so once it names a time nobody without a result was sent the message. It stays `null` when that result was never stored, as when the gateway stopped first: the first recipient without one may then have the message.

```json
{
  "batchId": "batch_a1b2c3d4",
  "status": "cancelled",
  "progress": { "total": 2, "sent": 1, "failed": 0, "pending": 0, "cancelled": 1 }
}
```

**Errors:** `400` batch already completed, cancelled or failed · `401` missing/invalid API key · `403` key role below OPERATOR · `404` batch not found

### 6.4.3 Contacts

Contact endpoints are scoped under a session: `/api/sessions/:sessionId/contacts`. All read routes require a valid API key, except the number check (`GET .../check/:number`) and the LID lookup (`GET .../:number/lid`), which require an `OPERATOR` key because each call can query WhatsApp about a third party and bulk lookups put the linked account's standing at risk; every write (saving or removing an addressbook entry with `PUT`/`DELETE` `/:contactId`, block and unblock) requires an `OPERATOR` key. Every route returns `400 "Session is not started"` when the session has no running engine (missing or stopped); a started session whose engine is not ready yet (initializing, waiting for QR, reconnecting) answers `409` (retryable). Responses are the raw handler payload (no envelope).

The `Contact` object returned by the list and get-by-id routes has this shape:

```json
{
  "id": "6281234567890@c.us",
  "name": "Jane Doe",
  "pushName": "Jane",
  "number": "6281234567890",
  "isMyContact": true,
  "isBlocked": false,
  "profilePicUrl": "https://pps.whatsapp.net/v/..."
}
```

`name`, `pushName`, and `profilePicUrl` are optional and may be absent. `number` is MSISDN digits for a `<phone>@c.us` contact. For a `<lid>@lid` contact it depends on the engine: Baileys carries the phone's digits when the phone is known and an empty string when it is not; whatsapp-web.js carries the lid's digits, which are not a phone number. `profilePicUrl` is a cached URL that only Baileys can fill (whatsapp-web.js never sets it), and it is often absent there too, so its absence says nothing about whether the contact has a picture; use `GET /api/sessions/:sessionId/contacts/:contactId/profile-picture` for that.

#### GET /api/sessions/:sessionId/contacts

List all contacts for a session, returned as an in-memory paginated window.

On Baileys the list is the saved address book: contacts with a name saved on the phone (`isMyContact: true`), rebuilt from WhatsApp's app-state contact collection on connect, including after a process restart. A peer known only by its pushname is not listed but still resolves through the get-by-id route below with `isMyContact: false`. whatsapp-web.js lists what the WhatsApp Web page holds, which also includes unsaved chat partners (`isMyContact: false`). A contact the page holds under both its LID and its phone is listed once, under its phone id with the phone as `number`. An entry the page cannot read (for example a device-scoped id), or one without a readable id, is left out of the list; the gateway logs a warning with the count, and the response does not signal it.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID. |

**Query parameters**

| Name   | Type    | Required | Default | Description                                                                                           |
| ------ | ------- | -------- | ------- | ----------------------------------------------------------------------------------------------------- |
| limit  | integer | No       | 1000    | Parsed with `parseInt(…,10)`; clamped to `[1, 1000]`. Omitted or non-finite values fall back to 1000. |
| offset | integer | No       | 0       | Parsed with `parseInt(…,10)`; non-finite values fall back to 0, then truncated to `>= 0`.             |

**Response** `200` — bare `Contact[]` array

```json
[
  {
    "id": "6281234567890@c.us",
    "name": "Jane Doe",
    "pushName": "Jane",
    "number": "6281234567890",
    "isMyContact": true,
    "isBlocked": false,
    "profilePicUrl": "https://pps.whatsapp.net/v/..."
  }
]
```

**Errors:** `400` session is not started · `401` missing/invalid API key · `403` key not scoped to this session · `409` conflict or engine not ready (retryable) · `500` engine error, including whatsapp-web.js when entries could not be read and no unblocked contact was, or when no entry had a readable id (a page-wide failure, not an empty address book) · `503` the WhatsApp page died while reading contacts or the command timed out (retry shortly)

#### GET /api/sessions/:sessionId/contacts/blocked

The contacts this account has blocked — the read half of the block/unblock endpoints. A bare array
of neutral contact ids, and ids only: whatsapp-web.js resolves full contact models, but Baileys'
blocklist query answers bare jids, and inventing the other fields on one engine would make the two
engines claim different things about the same account. An id is listed once, even when whatsapp-web.js
holds the contact under both its LID and its phone.

**Auth:** API key

**Response** `200`

```json
["628123456789@c.us", "628987654321@c.us"]
```

**Errors:** `400` session not started · `401` missing/invalid `X-API-Key` · `409` engine not ready · `503` WhatsApp did not answer the blocklist query (on Baileys the gateway bounds the query with its own clock — an unanswered query is a `503`, never an empty list)

#### GET /api/sessions/:sessionId/contacts/check/:number

Check whether a phone number exists on WhatsApp and return its canonical WhatsApp id when it does.

**Auth:** API key (`OPERATOR`)

**Path parameters**

| Name      | Type   | Description                                                             |
| --------- | ------ | ----------------------------------------------------------------------- |
| sessionId | string | Session ID.                                                             |
| number    | string | Phone number to check, e.g. `628123456789` (digits, no `@c.us` suffix). |

**Response** `200`

```json
{
  "number": "628123456789",
  "exists": true,
  "whatsappId": "628123456789@c.us"
}
```

`number` is echoed as sent. Only its digits are queried, so a `+`, spaces, hyphens or an `@c.us` suffix are tolerated. Write the number with its country code. On whatsapp-web.js, digits that can be no phone number in that form (a leading 0 or 10, fewer than 5 digits or more than 20) answer `exists: false` without a query, as WhatsApp Web builds no id from them; Baileys asks WhatsApp about them as typed. An id with an `@` that is not a phone id (a privacy id `@lid`, a group `@g.us`, a channel, an empty local part such as `@c.us`, or an unknown domain), a value with no digits and a phone id naming an agent other than `.0`, such as `<n>.1@c.us` or `<n>_1@c.us`, are refused with `400` before WhatsApp is asked, since none names a phone number; resolve a privacy id with `GET /api/sessions/:sessionId/contacts/:contactId/phone`.

`whatsappId` is the chat id WhatsApp holds for the number, in the neutral `<phone>@c.us` form on both engines (it can differ from the digits supplied), or `null` when the number is not on WhatsApp; `exists` is `whatsappId !== null`.

On whatsapp-web.js, a number WhatsApp answers under a privacy id (`@lid`) needs a second read for its phone, and when WhatsApp Web does not hold that phone locally the read sends a second query to WhatsApp, so one check can cost two outbound queries. If that second read fails, `whatsappId` is the supplied digits as `<digits>@c.us`.

> Route-order caveat: this route is two path segments (`check/:number`), so it never collides with the single-segment `GET /:contactId` — a contact id of literally `check` resolves to `GET /:contactId`.

**Errors:** `400` session is not started, or `number` is an id of another kind, holds no digits or names an agent other than `.0` · `401` missing/invalid API key · `403` key lacks OPERATOR role, is not scoped to this session, is restricted to selected chats, or its IP allow-list excludes the client · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable)

#### GET /api/sessions/:sessionId/contacts/:contactId

Get a single contact by its WhatsApp id.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                               |
| --------- | ------ | --------------------------------------------------------- |
| sessionId | string | Session ID.                                               |
| contactId | string | Contact id / JID, e.g. `6281234567890@c.us` or an `@lid`. |

**Response** `200` — `Contact`

```json
{
  "id": "6281234567890@c.us",
  "name": "Jane Doe",
  "pushName": "Jane",
  "number": "6281234567890",
  "isMyContact": true,
  "isBlocked": false,
  "profilePicUrl": "https://pps.whatsapp.net/v/..."
}
```

**Errors:** `400` session is not started · `401` missing/invalid API key · `404` `Contact <id> not found` (engine returned null) · `409` conflict or engine not ready (retryable) · `503` the whatsapp-web.js page died mid-read or the command timed out, so the lookup reached no answer (distinct from the `404`, which asserts the contact does not exist)

#### GET /api/sessions/:sessionId/contacts/:contactId/profile-picture

Get the profile picture URL for a contact (best-effort).

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                  |
| --------- | ------ | -------------------------------------------- |
| sessionId | string | Session ID.                                  |
| contactId | string | Contact id / JID, e.g. `6281234567890@c.us`. |

**Response** `200`

```json
{ "url": "https://pps.whatsapp.net/v/..." }
```

`url` is `null` when there is no picture or the contact's privacy hides it — both are answers. A
lookup that could not reach an answer is **not** reported this way; it answers `503`, so a caller can
tell "this contact has no avatar" from "we could not find out".

Two kinds of id are not asked about. WhatsApp's own account, `0@c.us`, answers `url: null`: WhatsApp sends no answer to a lookup for it. An id the rule in §6.1 refuses (a number written with a leading 0 instead of its country code such as `08123456789@c.us`, one written with a `+`, `0@lid`, `0@g.us`) is refused with `400` on either engine: WhatsApp leaves a lookup for most such ids unanswered.

> The path segment is `profile-picture` (hyphenated), not `profile-pic`.

**Errors:** `400` session is not started / the id is one the rule in §6.1 refuses · `401` missing/invalid API key · `409` conflict or engine not ready (retryable) · `503` the engine could not complete the lookup

Note the batch route below keeps its best-effort contract: it has no per-id error channel, so a
failed lookup there still appears as `null`.

#### GET /api/sessions/:sessionId/contacts/profile-pictures

Batch-resolve profile picture URLs for many contacts in one request (a chat sidebar would otherwise fire a burst of single fetches and exhaust the per-IP throttle).

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID. |

**Query parameters**

| Name | Type   | Required | Description                                                                                                                                                        |
| ---- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ids  | string | No       | Comma-separated contact ids. Blank entries are dropped; only the **first 50** ids are looked up, the rest are ignored (they simply do not appear in the response). |

**Response** `200`

```json
{
  "pictures": {
    "6281234567890@c.us": "https://pps.whatsapp.net/v/...",
    "6289876543210@c.us": null
  }
}
```

`pictures` is keyed by the requested id. Lookups run five at a time. A per-id failure yields `null` for that id rather than failing the batch, and so does an id the single route refuses with `400` or answers `null` without a lookup. A lookup that exceeds its 8 s deadline also yields `null` for its id and ends the request there: the ids of the later chunks are absent from `pictures`, as are the ids past the 50th, so ask for them again instead of reading them as having no picture. Completed pictures are kept. An omitted or empty `ids` returns `{ "pictures": {} }`.

An engine that is not ready is the exception: it describes the session rather than one id, so the whole request answers `409` and no partial result is returned.

> Route-order caveat: `profile-pictures` is declared **before** `GET /:contactId`, so the literal segment wins — a contact whose id is literally `profile-pictures` cannot be fetched through the single-contact route.

**Errors:** `400` session is not started · `401` missing/invalid API key · `403` key not scoped to this session · `409` conflict or engine not ready (retryable)

#### GET /api/sessions/:sessionId/contacts/:contactId/phone

Resolve a contact id (e.g. an `@lid`) to a phone number (MSISDN digits), best-effort.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                  |
| --------- | ------ | -------------------------------------------- |
| sessionId | string | Session ID.                                  |
| contactId | string | Contact id / JID to resolve, e.g. an `@lid`. |

**Response** `200`

```json
{ "contactId": "12345678901234@lid", "phone": "6281234567890" }
```

`phone` is `null` when the engine cannot map the id (e.g. an `@lid` the account has never seen).

For inbound messages the gateway can attach this automatically instead: `RESOLVE_LID_TO_PHONE=true` adds `senderPhone` to every `message.received` payload (§6.6). It is off by default; this endpoint works either way.

**Errors:** `400` session is not started · `401` missing/invalid API key · `409` conflict or engine not ready (retryable)

#### GET /api/sessions/:sessionId/contacts/:number/lid

Look up the `@lid` WhatsApp holds for a phone number, without sending a message. The reverse of `GET /api/sessions/:sessionId/contacts/:contactId/phone`.

**Auth:** API key (`OPERATOR`)

**Path parameters**

| Name      | Type   | Description                                                               |
| --------- | ------ | ------------------------------------------------------------------------- |
| sessionId | string | Session ID.                                                               |
| number    | string | Phone number to look up, e.g. `628123456789` (digits, no `@c.us` suffix). |

**Response** `200`

```json
{ "number": "628123456789", "lid": "12345678901234@lid" }
```

`lid` is the `<lid>@lid` WhatsApp holds for the number, or `null` when it holds none. An unregistered number answers `null` too, so call `GET /api/sessions/:sessionId/contacts/check/:number` to tell the two apart. Only the digits of `number` are used, so a `+`, spaces or an `@c.us` suffix are tolerated, and a path with no digits and no `@` answers `null` without querying WhatsApp, as do digits that can be no phone number written with its country code (a leading 0 or 10, fewer than 5 digits or more than 20) and a phone id naming an agent other than `.0`, such as `<n>.1@c.us` or `<n>_1@c.us`. An id with an `@` that is not a phone id (a privacy id `@lid`, a group `@g.us`, a channel, an empty local part such as `@c.us`, or an unknown domain) is refused with `400`, since its digits are no phone number; resolve a privacy id with `GET /api/sessions/:sessionId/contacts/:contactId/phone`.

The lookup is a read and the gateway stores nothing from it. Baileys asks WhatsApp with a server query. whatsapp-web.js reads the LID WhatsApp Web already holds and queries WhatsApp when it holds none. Either way a lookup can cost an outbound query, which is why the route needs an `OPERATOR` key and why bulk lookups put the linked account at risk. A key restricted to selected chats cannot call it.

**Errors:** `400` session is not started, or `number` is an id of another kind · `401` missing/invalid API key · `403` key lacks OPERATOR role, is not scoped to this session, is restricted to selected chats, or its IP allow-list excludes the client · `409` conflict or engine not ready (retryable) · `503` WhatsApp did not answer the lookup: it was rate-limited, refused or dropped the query, or the gateway's own clock ran out (a lookup that went unanswered is never reported as `lid: null`)

#### PUT /api/sessions/:sessionId/contacts/:contactId

Save a contact to the account's addressbook, or edit an existing entry. This is the WhatsApp
contact record — it does not block, delete, or otherwise touch the chat.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                     |
| --------- | ------ | ------------------------------- |
| sessionId | string | Session ID                      |
| contactId | string | Contact ID (e.g. `628xxx@c.us`) |

**Request body** — `UpsertContactDto`

| Field     | Type   | Required | Constraints | Description                                            |
| --------- | ------ | -------- | ----------- | ------------------------------------------------------ |
| firstName | string | Yes      | 1–100 chars | The contact's first name                               |
| lastName  | string | No       | ≤ 100 chars | Omit for a single-name contact — WhatsApp allows those |

**Response** `200` — `{ "success": true, "message": "Contact saved" }`

> The entry is saved to the WhatsApp addressbook only; it is **not** synced through to the device
> addressbook. Both engines are called with their sync-to-device flag off, so behaviour matches
> across engines rather than depending on which one is running.

> **A privacy id (`…@lid`) is refused with `400`.** The addressbook is keyed by phone number, and a
> lid's digits are not one — whatsapp-web.js takes a bare number here, so an unguarded lid would be
> stored as if it were a real phone. Pass a phone-based contact id instead. Any other id that does not
> name a person (a group, newsletter, broadcast or non-numeric id, or a number starting with 0 or 10 or
> holding more than 20 digits) is refused with `400` as well.

**Errors:** `400` session not active, invalid request, or the contact id does not name a phone-based individual (a `@lid`, group, newsletter, broadcast or non-numeric id, or a number starting with 0 or 10 or holding more than 20 digits) · `401` missing/invalid API key · `403` key lacks OPERATOR role · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable)

#### DELETE /api/sessions/:sessionId/contacts/:contactId

Remove a contact from the account's addressbook. Does not block the contact or delete the chat.

**Auth:** API key (OPERATOR)

**Response** `200` — `{ "success": true, "message": "Contact deleted" }`

**Errors:** `400` session not active, or the contact id does not name a phone-based individual (a `@lid`, group, newsletter, broadcast or non-numeric id; same reason as the `PUT` above) · `401` missing/invalid API key · `403` key lacks OPERATOR role · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable)

#### POST /api/sessions/:sessionId/contacts/:contactId/block

Block a contact.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                                  |
| --------- | ------ | -------------------------------------------- |
| sessionId | string | Session ID.                                  |
| contactId | string | Contact id / JID, e.g. `6281234567890@c.us`. |

This route takes no request body and binds no DTO. Send none or an empty body `{}`: a body is not validated, and any content it carries is ignored.

**Response** `200`

This route is annotated `@HttpCode(200)`, so it returns `200` rather than the POST default `201`.

```json
{ "success": true, "message": "Contact blocked" }
```

**Errors:** `400` session is not started, or the id does not name an individual (group/newsletter/broadcast/free text, a phone id starting with 0 or 10 or holding more than 20 digits, and a privacy id with a leading 0 or more than 15 digits, are refused on both engines; a phone-based or privacy `@lid` id is accepted, because the blocklist read answers both shapes), or, on Baileys, an id the session cannot map between phone and privacy-id form (a `@lid` with no known phone, a phone-based id with no known `@lid`), or, on whatsapp-web.js, a number WhatsApp holds no privacy id for (the engine asks WhatsApp for it first, so a number the session never talked to can be blocked) · `401` missing/invalid API key · `403` key role below OPERATOR · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable)

#### DELETE /api/sessions/:sessionId/contacts/:contactId/block

Unblock a contact.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                                  |
| --------- | ------ | -------------------------------------------- |
| sessionId | string | Session ID.                                  |
| contactId | string | Contact id / JID, e.g. `6281234567890@c.us`. |

No request body.

**Response** `200`

No `@HttpCode` override is present, so this DELETE returns the NestJS default `200` (not `204`).

```json
{ "success": true, "message": "Contact unblocked" }
```

**Errors:** `400` session is not started, or the id does not name an individual (group/newsletter/broadcast/free text, a phone id starting with 0 or 10 or holding more than 20 digits, and a privacy id with a leading 0 or more than 15 digits, are refused on both engines; a phone-based or privacy `@lid` id is accepted, because the blocklist read answers both shapes), or, on Baileys, a phone-based id the session cannot map to its `@lid`, or, on whatsapp-web.js, a number WhatsApp holds no privacy id for (the engine asks WhatsApp for it first) · `401` missing/invalid API key · `403` key role below OPERATOR · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable)

### 6.4.4 Groups

All group routes are nested under a session: base path `/api/sessions/:sessionId/groups`. Reads (`GET`) require a plain API key, except the invite-code read (`GET .../:groupId/invite-code`), which requires an `OPERATOR` role key because the code is a join capability rather than data; writes (create/modify/leave/revoke) require an `OPERATOR` role key. A route that takes a `:groupId` first refuses, with `400`, an id that does not name a group (a person's id, a privacy id, a channel, or an id with a second `@`), before the engine is looked up or WhatsApp is asked; a group id in another letter case is used as `<id>@g.us`. Every route then resolves the engine for the session, so a session that is not started yields `400 Session is not started`.

#### GET /api/sessions/:sessionId/groups

List all groups for a session, with pagination.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Query parameters**

| Name   | Type                              | Required | Default | Description                                                            |
| ------ | --------------------------------- | -------- | ------- | ---------------------------------------------------------------------- |
| limit  | string (parsed base-10 to number) | No       | 1000    | Max groups to return; clamped to [1, 1000]. Omitted/non-finite → 1000. |
| offset | string (parsed base-10 to number) | No       | 0       | Groups to skip. Non-finite → 0; negative truncated to 0.               |

**Response** `200`

Raw array (no envelope). The service calls `engine.getGroups()`, projects each entry down to `id`/`name`/`linkedParentJID`, then paginates to bound the window. Anything else the engine's group object may carry is dropped by that projection — use `GET /groups/:groupId` (participants, settings, owner) when you need more than the identity.

The list holds the groups the account is in, a community's own group included: the `linkedParentJID` of the community's groups names it. Baileys answers what WhatsApp lists. whatsapp-web.js reads the chats WhatsApp Web keeps and leaves out a group that no longer exists on WhatsApp (everybody left it, or it was closed) and one whose roster shows the account is no longer in it.

```json
[
  {
    "id": "120363021234567890@g.us",
    "name": "Project Team",
    "linkedParentJID": null
  }
]
```

**Errors:** `400` session is not started · `401` missing/invalid `X-API-Key` · `404` session not found · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### GET /api/sessions/:sessionId/groups/:groupId

Get detailed group info including participants.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                              |
| --------- | ------ | ---------------------------------------- |
| sessionId | string | Session ID                               |
| groupId   | string | Group ID, e.g. `120363021234567890@g.us` |

**Response** `200`

Raw object (no envelope). `engine.getGroupInfo()` returns `GroupInfo | null`; the service throws `404` when it is `null`.

```json
{
  "id": "120363021234567890@g.us",
  "name": "Project Team",
  "description": "Internal coordination group.",
  "owner": "628123456789@c.us",
  "createdAt": 1718900000,
  "isReadOnly": false,
  "isAnnounce": false,
  "linkedParentJID": null,
  "participants": [
    {
      "id": "628123456789@c.us",
      "number": "628123456789",
      "name": "Alice",
      "isAdmin": true,
      "isSuperAdmin": true
    }
  ]
}
```

A participant's `number` is MSISDN digits for a `<phone>@c.us` id. For a `<lid>@lid` participant it carries the lid's digits on both engines, which are not a phone number.

On whatsapp-web.js `owner` is `<lid>@lid` on a LID-addressed group even when `participants` shows the same person as `<phone>@c.us`, and the actor and participant ids of that engine's group events can be lids too. Baileys answers the phone form wherever it knows the phone.

`isReadOnly` says that this account cannot post in the group: the group is announce-only and the account is not an admin. WhatsApp Web keeps the chat of a group the account has left, and of one that no longer exists on WhatsApp, so whatsapp-web.js still answers `200` for both where Baileys answers `404`: a left group with the roster WhatsApp Web holds for it, usually empty, and one that no longer exists with the roster it last had. `isReadOnly` is `true` there as well, once the group no longer exists or its roster shows the account is no longer in it, which an empty roster does for a community's own group too.

**Errors:** `400` the id does not name a group, or session is not started · `401` missing/invalid `X-API-Key` · `403` a key restricted to selected chats names a group outside its allowlist · `404` `Group <groupId> not found` · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### GET /api/sessions/:sessionId/groups/:groupId/picture

Get the group's picture URL.

**Auth:** API key

**Response** `200` — `{ "url": "https://…" }`, or `{ "url": null }` when the group has no picture or
it is hidden by privacy settings.

**Errors:** `400` the id does not name a group, or the session is not active · `401` missing/invalid API key · `409` engine not ready · `503` WhatsApp did not answer within the request budget — nothing could be read; also when WhatsApp rate-limits the lookup, times it out or fails on its side (code 429, 408 or 5xx): retry after a pause

#### PUT /api/sessions/:sessionId/groups/:groupId/picture

Set the group's picture. The account must be allowed to edit the group's info: a group admin, or any member where the group leaves its info open to every member.

**Auth:** API key (OPERATOR)

**Request body** — `SetGroupPictureDto` (same shape as the profile-picture body)

| Field    | Type   | Required          | Constraints          | Description                                       |
| -------- | ------ | ----------------- | -------------------- | ------------------------------------------------- |
| url      | string | One of url/base64 | http(s) URL          | Fetched server-side through the SSRF guard        |
| base64   | string | One of url/base64 | —                    | Wins over `url` when both are present             |
| mimetype | string | With `base64`     | must match `image/*` | Defaults to `image/jpeg` when only `url` is given |

**Response** `200` — `{ "success": true, "message": "Group picture updated" }`

**Errors:** `400` the id does not name a group, the session is not active, neither `url` nor `base64` was supplied, the `url` answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached, or the image cannot be read (Baileys refuses an SVG) · `401` missing/invalid API key · `403` key lacks OPERATOR role, or the engine refused (editing the group info takes an admin, or any member of a group whose info is not restricted to admins) · `404` no such group · `409` the session is not connected (engine exists but is not `ready`) · `413` base64 or downloaded media over the media cap (see §6.3) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to set a group picture with (nothing was asked of WhatsApp, the picture is unchanged) · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable), or WhatsApp did not answer within the request budget — the change may or may not have been applied; on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp answers the change with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): nothing was changed, retry after a pause

#### DELETE /api/sessions/:sessionId/groups/:groupId/picture

Remove the group's picture. The account must be allowed to edit the group's info: a group admin, or any member where the group leaves its info open to every member.

**Auth:** API key (OPERATOR)

**Response** `200` — `{ "success": true, "message": "Group picture removed" }`

Removing a picture that is already absent answers `200` as well: WhatsApp accepts the delete either way, so a repeat is safe on both engines. On whatsapp-web.js the gateway sends the request itself and answers by WhatsApp's status, whatever WhatsApp Web holds for the picture.

**Errors:** `400` the id does not name a group, or the session is not active · `401` missing/invalid API key · `403` key lacks OPERATOR role, or the engine refused (editing the group info takes an admin, or any member of a group whose info is not restricted to admins) · `404` no such group · `409` the session is not connected (engine exists but is not `ready`) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to remove a group picture with (nothing was asked of WhatsApp, the picture is unchanged) · `503` on whatsapp-web.js WhatsApp answered the delete with a rate limit, a timeout or a server error (nothing was deleted: retry after a pause), or WhatsApp did not answer within the request budget — the change may or may not have been applied; on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### GET /api/sessions/:sessionId/groups/:groupId/invite-code

Get the group invite code and full invite link. The code is a transferable join capability rather than plain read data, so it sits at OPERATOR, like the QR endpoint.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Response** `200`

`inviteCode` comes from `engine.getGroupInviteCode()`; `inviteLink` is `https://chat.whatsapp.com/<inviteCode>`.

```json
{
  "inviteCode": "AbCdEf123456",
  "inviteLink": "https://chat.whatsapp.com/AbCdEf123456"
}
```

**Errors:** `400` the id does not name a group, or session is not started · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or the engine refused (admin rights required) · `404` no such group · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to read an invite code with, so nothing was asked of WhatsApp · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp answers the read with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): no code was returned, retry after a pause; also when the page's invite link bundle fails to load or stays pending for ten seconds: nothing was asked of WhatsApp, retry after a pause

#### POST /api/sessions/:sessionId/groups

Create a new group with an initial set of participants.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `CreateGroupDto`

| Field        | Type     | Required | Constraints                                                        | Description                                               |
| ------------ | -------- | -------- | ------------------------------------------------------------------ | --------------------------------------------------------- |
| name         | string   | Yes      | `@IsString`, `@IsNotEmpty`, 1..100 chars                           | Group subject/name                                        |
| participants | string[] | Yes      | `@IsArray`, `@ArrayNotEmpty`, `@IsString({each:true})`, 1..256 ids | Non-empty array of WhatsApp IDs, e.g. `628123456789@c.us` |

```json
{
  "name": "Project Team",
  "participants": ["628123456789@c.us", "628987654321@c.us"]
}
```

**Response** `201`

Returns the created `Group` directly (raw). `participantsCount` counts the members WhatsApp put into the group, this account included: a participant it did not add, such as one whose privacy settings allow joining only by invitation, is left out and gets no invitation. On whatsapp-web.js a `<lid>@lid` whose phone number the session does not know, or whose number WhatsApp Web or WhatsApp names another LID for, is left out too. The group is open: every member may send messages and edit the group info (see `PUT /groups/:groupId/settings`).

```json
{
  "id": "120363021234567890@g.us",
  "name": "Project Team",
  "participantsCount": 3,
  "isAdmin": true,
  "linkedParentJID": null
}
```

**Errors:** `400` validation (missing/empty `name` or `participants`, or any non-DTO field) / session not started, or a participant does not name an individual (a phone number with its country code, `<phone>@c.us` or `<lid>@lid`; digits starting with 0 or 10, or more than 20 of them, name no one, and neither does a privacy id with a leading 0 or more than 15 digits), or (send pacing on) the request names more new contacts than the whole day's cold-reachout allowance (no `retryAfterSeconds`; split the batch, see Send pacing) · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or WhatsApp refused the create · `409` conflict or engine not ready (retryable), or a retry under the same `Idempotency-Key` while the first create runs or after an uncertain outcome · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `429` `SEND_PACING_LIMITED` when send pacing is enabled (cold-reachout cap reached for today, see Send pacing) · `500` WhatsApp answered the create with a timeout or a server error (code 408 or 5xx), or on whatsapp-web.js the page died or timed out during it: the group may exist, check before retrying · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to create a group with, so nothing was asked of WhatsApp · `503` WhatsApp rate-limited the create (code 429, on whatsapp-web.js also 423: nothing was created, retry after a pause); on whatsapp-web.js, also when WhatsApp fails to look a participant up, or the page's New group bundle fails to load or stays pending for ten seconds: no create was sent, retry after a pause

#### POST /api/sessions/:sessionId/groups/:groupId/participants

Add participants to a group.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `ParticipantsDto`

| Field        | Type     | Required | Constraints                                                        | Description                     |
| ------------ | -------- | -------- | ------------------------------------------------------------------ | ------------------------------- |
| participants | string[] | Yes      | `@IsArray`, `@ArrayNotEmpty`, `@IsString({each:true})`, 1..256 ids | Non-empty array of WhatsApp IDs |

```json
{ "participants": ["628123456789@c.us"] }
```

**Response** `200`

Status is forced to `200` via `@HttpCode(HttpStatus.OK)` (overriding the POST default). `results` carries the engine's per-participant outcome — a partial refusal does **not** fail the batch, so check `results[].success` rather than the envelope's `success`. If every listed participant is refused, the request fails with `403` instead.

```json
{
  "success": true,
  "message": "Participants added",
  "results": [
    { "id": "628123456789@c.us", "success": true, "status": 200 },
    { "id": "628987654321@c.us", "success": false, "status": 403, "message": "invite-only" }
  ]
}
```

Each entry is a `ParticipantOperationResult`: `id` (the participant the outcome belongs to, by the id the request named them by), `success` (true only when the engine confirmed the change for that participant), and the optional engine-reported `status`/`message` (e.g. `200` ok, `403` invite-only/not-admin, `404` not registered, `409` already a member). An entry without a `status` is a participant WhatsApp said nothing of. On Baileys, a participant WhatsApp answers for under another number than the one given comes last, by that number. Name everybody in one call: WhatsApp can refuse an add that closely follows another (`503`). WhatsApp adds people by phone number, so a `<lid>@lid` whose phone number the session does not know is a `400` entry, and WhatsApp is not asked about them: a request that names only such people answers `403`, as every request does in which nobody got through, with each id and its status in the message. An add brings in whoever holds the number, so Baileys counts a number as known only once WhatsApp reported it for that LID and for no other, and whatsapp-web.js leaves out a LID whose number WhatsApp Web or WhatsApp names another LID for.

An account that is not an admin can add people where the group lets every member add. If that group also approves who joins, such a person is a `421` entry with `success: false`: WhatsApp made a join request for them, and they join once an admin approves it. A batch of only such people answers `200`.

A participant whose privacy settings allow joining only by invitation is answered differently by the engines: whatsapp-web.js sends that person a private group invite message when WhatsApp allows one and, once it went out, reports `success: true` with a message saying the invite was sent (otherwise `success: false, status: 403`), while Baileys sends nothing and reports `success: false, status: 403`. A batch made only of such participants therefore answers `200` on whatsapp-web.js when every invite went out and `403` on Baileys. On a WhatsApp Web build where the library's invite sender no longer exists, whatsapp-web.js sends no invitation either: such a participant is reported as `success: false, status: 403` and the others keep their own outcomes.

**Errors:** `400` validation / session not started, the id does not name a group, or a participant does not name an individual (a phone number with its country code, `<phone>@c.us` or `<lid>@lid`; digits starting with 0 or 10, or more than 20 of them, name no one, and neither does a privacy id with a leading 0 or more than 15 digits), or (send pacing on) the request names more new contacts than the whole day's cold-reachout allowance (no `retryAfterSeconds`; split the batch, see Send pacing) · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or every listed participant was refused, by WhatsApp or before it was asked (a partial refusal still returns `200`) · `404` group not found · `409` conflict or engine not ready (retryable) · `429` `SEND_PACING_LIMITED` when send pacing is enabled (cold-reachout cap reached for today, see Send pacing) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to send this request with, so nothing was sent · `503` session not ready or dependency unavailable (retryable), or WhatsApp did not answer within the request budget, so no per-participant outcome was read; also when WhatsApp answers the request with a rate limit or a timeout (code 429 or 408, on whatsapp-web.js also 423 and 5xx) and nobody was dealt with: retry after a pause

#### DELETE /api/sessions/:sessionId/groups/:groupId/participants

Remove participants from a group. Note: this DELETE carries a JSON request body.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `ParticipantsDto`

| Field        | Type     | Required | Constraints                                                        | Description                     |
| ------------ | -------- | -------- | ------------------------------------------------------------------ | ------------------------------- |
| participants | string[] | Yes      | `@IsArray`, `@ArrayNotEmpty`, `@IsString({each:true})`, 1..256 ids | Non-empty array of WhatsApp IDs |

```json
{ "participants": ["628123456789@c.us"] }
```

**Response** `200`

No `@HttpCode`, so NestJS uses the DELETE default of `200`. `results` carries the per-participant outcome (see the add route above).

```json
{
  "success": true,
  "message": "Participants removed",
  "results": [{ "id": "628123456789@c.us", "success": true, "status": 200 }]
}
```

**Errors:** `400` validation / session not started, the id does not name a group, or a participant does not name an individual (a phone number with its country code, `<phone>@c.us` or `<lid>@lid`; digits starting with 0 or 10, or more than 20 of them, name no one, and neither does a privacy id with a leading 0 or more than 15 digits) · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or every listed participant was refused, by WhatsApp or before it was asked (a partial refusal still returns `200`) · `404` group not found · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to send this request with, so nothing was sent · `503` session not ready or dependency unavailable (retryable), or WhatsApp did not answer within the request budget, so no per-participant outcome was read; also when WhatsApp answers the request with a rate limit or a timeout (code 429 or 408, on whatsapp-web.js also 423 and 5xx) and nobody was dealt with: retry after a pause

#### POST /api/sessions/:sessionId/groups/:groupId/participants/promote

Promote participants to group admin.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `ParticipantsDto`

| Field        | Type     | Required | Constraints                                                        | Description                     |
| ------------ | -------- | -------- | ------------------------------------------------------------------ | ------------------------------- |
| participants | string[] | Yes      | `@IsArray`, `@ArrayNotEmpty`, `@IsString({each:true})`, 1..256 ids | Non-empty array of WhatsApp IDs |

```json
{ "participants": ["628123456789@c.us"] }
```

**Response** `200` (forced via `@HttpCode(HttpStatus.OK)`). `results` carries the per-participant outcome (see the add route above). On whatsapp-web.js a member who already is an admin counts as a success.

```json
{
  "success": true,
  "message": "Participants promoted to admin",
  "results": [{ "id": "628123456789@c.us", "success": true, "status": 200 }]
}
```

**Errors:** `400` validation / session not started, the id does not name a group, or a participant does not name an individual (a phone number with its country code, `<phone>@c.us` or `<lid>@lid`; digits starting with 0 or 10, or more than 20 of them, name no one, and neither does a privacy id with a leading 0 or more than 15 digits) · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or every listed participant was refused, by WhatsApp or before it was asked (a partial refusal still returns `200`) · `404` group not found · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to send this request with, so nothing was sent · `503` session not ready or dependency unavailable (retryable), or WhatsApp did not answer within the request budget, so no per-participant outcome was read; also when WhatsApp answers the request with a rate limit or a timeout (code 429 or 408, on whatsapp-web.js also 423 and 5xx) and nobody was dealt with: retry after a pause

#### POST /api/sessions/:sessionId/groups/:groupId/participants/demote

Demote participants from group admin.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `ParticipantsDto`

| Field        | Type     | Required | Constraints                                                        | Description                     |
| ------------ | -------- | -------- | ------------------------------------------------------------------ | ------------------------------- |
| participants | string[] | Yes      | `@IsArray`, `@ArrayNotEmpty`, `@IsString({each:true})`, 1..256 ids | Non-empty array of WhatsApp IDs |

```json
{ "participants": ["628123456789@c.us"] }
```

**Response** `200` (forced via `@HttpCode(HttpStatus.OK)`). `results` carries the per-participant outcome (see the add route above). On whatsapp-web.js a member who is no admin counts as a success.

```json
{
  "success": true,
  "message": "Participants demoted from admin",
  "results": [{ "id": "628123456789@c.us", "success": true, "status": 200 }]
}
```

**Errors:** `400` validation / session not started, the id does not name a group, or a participant does not name an individual (a phone number with its country code, `<phone>@c.us` or `<lid>@lid`; digits starting with 0 or 10, or more than 20 of them, name no one, and neither does a privacy id with a leading 0 or more than 15 digits) · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or every listed participant was refused, by WhatsApp or before it was asked (a partial refusal still returns `200`) · `404` group not found · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to send this request with, so nothing was sent · `503` session not ready or dependency unavailable (retryable), or WhatsApp did not answer within the request budget, so no per-participant outcome was read; also when WhatsApp answers the request with a rate limit or a timeout (code 429 or 408, on whatsapp-web.js also 423 and 5xx) and nobody was dealt with: retry after a pause

#### PUT /api/sessions/:sessionId/groups/:groupId/subject

Change the group name/subject. The account must be allowed to edit the group's info: a group admin, or any member where the group leaves its info open to every member.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `GroupSubjectDto`

| Field   | Type   | Required | Constraints                              | Description            |
| ------- | ------ | -------- | ---------------------------------------- | ---------------------- |
| subject | string | Yes      | `@IsString`, `@IsNotEmpty`, 1..100 chars | New group subject/name |

```json
{ "subject": "New Team Name" }
```

**Response** `200`

No `@HttpCode`; PUT default is `200`.

```json
{ "success": true, "message": "Group subject updated" }
```

**Errors:** `400` validation (empty `subject`) / session not started, or the id does not name a group · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or the engine refused (editing the group info takes an admin, or any member of a group whose info is not restricted to admins) · `404` no such group · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to change a group subject with (nothing was asked of WhatsApp, the subject is unchanged) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp answers the change with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): nothing was changed, retry after a pause

#### PUT /api/sessions/:sessionId/groups/:groupId/description

Change the group description. An empty string clears the description. The account must be allowed to edit the group's info: a group admin, or any member where the group leaves its info open to every member.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `GroupDescriptionDto`

| Field       | Type   | Required | Constraints                                  | Description                                                                |
| ----------- | ------ | -------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| description | string | Yes      | `@IsString` (no `@IsNotEmpty`), ≤ 1024 chars | Must be present and a string, but `""` is valid and clears the description |

```json
{ "description": "Internal coordination group." }
```

**Response** `200`

No `@HttpCode`; PUT default is `200`.

```json
{ "success": true, "message": "Group description updated" }
```

**Errors:** `400` validation (`description` missing / not a string) / session not started, or the id does not name a group · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or the engine refused (editing the group info takes an admin, or any member of a group whose info is not restricted to admins) · `404` no such group · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to change a group description with (nothing was asked of WhatsApp, the description is unchanged) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp answers the change with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): nothing was changed, retry after a pause

#### PUT /api/sessions/:sessionId/groups/:groupId/member-label

Set this account's own member label in the group: the per-group tag WhatsApp shows beside its name, so
one number can carry a different label in each group. An empty string clears the label.

**Auth:** API key (OPERATOR) · **Engines:** Baileys only; whatsapp-web.js returns `501`

A key restricted to selected chats reaches only the groups on its list.

**Path parameters**

| Name      | Type   | Description                                   |
| --------- | ------ | --------------------------------------------- |
| sessionId | string | Session ID                                    |
| groupId   | string | Group ID (`<id>@g.us`); any other id is `400` |

**Request body**: `GroupMemberLabelDto`

| Field | Type   | Required | Constraints                                            | Description                                                          |
| ----- | ------ | -------- | ------------------------------------------------------ | -------------------------------------------------------------------- |
| label | string | Yes      | `@IsString` (no `@IsNotEmpty`), ≤ 30 UTF-16 code units | Must be present and a string, but `""` is valid and clears the label |

The 30 is counted in UTF-16 code units, the unit Baileys cuts the label at, so an emoji outside the
Basic Multilingual Plane takes two of them. A longer label is refused rather than shortened.

```json
{ "label": "Site A Management" }
```

**Response** `200`

WhatsApp accepted the label message, which Baileys sends to the group as a protocol message. Group
metadata does not carry the label, so it cannot be read back through this API.

```json
{ "success": true, "message": "Group member label sent" }
```

**Errors:** `400` validation (`label` missing / not a string / too long), the id does not name a group, or session not started · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role or the group is outside a chat-restricted key's list, or WhatsApp refused the label message or the group lookup it depends on (for example, the account is no longer a member) · `404` no such group · `409` conflict or engine not ready (retryable) · `501` whatsapp-web.js, which has no member-label setter · `503` WhatsApp did not answer within the request budget, so the label may or may not have been sent; also when WhatsApp answers it with a rate limit, a timeout or a server error (code 429, 408 or 5xx): retry after a pause

#### POST /api/sessions/:sessionId/groups/:groupId/leave

Leave a group.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — none (send an empty body).

**Response** `200` (forced via `@HttpCode(HttpStatus.OK)`)

```json
{ "success": true, "message": "Left the group" }
```

On whatsapp-web.js a group the account has already left answers the same.

**Errors:** `400` the id does not name a group, or session is not started · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or WhatsApp refused · `404` no such group · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to leave a group with, so nothing was sent · `503` session not ready or dependency unavailable (retryable); also when WhatsApp answers the request with a rate limit or a timeout (code 429 or 408, on whatsapp-web.js also 423 and 5xx): retry after a pause

#### POST /api/sessions/:sessionId/groups/:groupId/invite-code/revoke

Revoke the current invite code and generate a new one.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — none (send an empty body).

**Response** `200` (forced via `@HttpCode(HttpStatus.OK)`)

`inviteCode` is the **new** code from `engine.revokeGroupInviteCode()`; `inviteLink` is `https://chat.whatsapp.com/<newCode>`.

```json
{
  "inviteCode": "XyZ987654321",
  "inviteLink": "https://chat.whatsapp.com/XyZ987654321",
  "message": "Invite code revoked and new one generated"
}
```

**Errors:** `400` the id does not name a group, or session is not started · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or the engine refused (admin rights required) · `404` no such group · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to reset an invite code, so nothing was asked of WhatsApp and the current code is unchanged · `503` on Baileys, WhatsApp did not answer the revoke in time, or rate-limited or timed it out (code 429 or 408): retry after a pause; on whatsapp-web.js, when WhatsApp answers the revoke with a rate limit, a timeout or a server error (408, 423, 429 or 5xx), or when the page's invite link bundle fails to load or stays pending for ten seconds (nothing was asked of WhatsApp): the current code is unchanged, retry after a pause. On whatsapp-web.js a protocol timeout or a page that died mid-call answers 500 instead, since the revoke may already have rotated the code: read the current code before repeating it

#### GET /api/sessions/:sessionId/groups/join-info

Preview a group from its invite code, **without joining**. Supported on both engines.

**Auth:** API key · **Scope:** session-scoped

Read-only — nothing about the account's membership changes, which is what makes it safe to call on a
code from an untrusted source, and what makes it the natural step before `POST /groups/join`.

**Query parameters**

| Name   | Type   | Required | Description                                        |
| ------ | ------ | -------- | -------------------------------------------------- |
| `code` | string | Yes      | Group invite code — the part after the invite link |

**Response** `200`

```json
{
  "id": "120363012345678901@g.us",
  "name": "Product team",
  "description": "Internal coordination",
  "owner": "628123456789@c.us",
  "createdAt": 1700000000,
  "participantCount": 42
}
```

There is **no participant list** — the account is not a member — only `participantCount`, and only
when WhatsApp discloses one. `id` and `name` are always present; every other field is **omitted**
rather than zeroed when the engine did not report it, because `whatsapp-web.js` returns an untyped
object with no guaranteed shape and a defaulted `createdAt: 0` would read as "created at the epoch".

**Errors:** `400` no code supplied, or session not started · `401` · `404` no such invite — invalid, expired, or revoked · `409` conflict or engine not ready (retryable) · `501` (whatsapp-web.js) the WhatsApp Web build has no job to preview an invite with: the code was not judged and nothing was asked of WhatsApp · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp answers the preview with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): no group was returned, retry after a pause; a `500` that carries no text, which the page's job makes up when its query returns no group and no error, answers `404`

#### POST /api/sessions/:sessionId/groups/join

Join a group via an invite code (the part after `https://chat.whatsapp.com/`).

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Request body** — `JoinGroupDto`

| Field      | Type   | Required | Constraints  | Description       |
| ---------- | ------ | -------- | ------------ | ----------------- |
| inviteCode | string | Yes      | 1..128 chars | Group invite code |

```json
{ "inviteCode": "XyZ987654321" }
```

**Response** `200`

```json
{ "success": true, "groupId": "120363000000000000@g.us" }
```

**Errors:** `400` session is not started / invalid invite code, or (on whatsapp-web.js) a group that has an admin approve new members: the invite is good and a request to join was sent, but the account has not joined · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to join a group with (nothing was asked of WhatsApp, the invite code is not judged) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp answers the join with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): the account joined nothing, retry after a pause; also when the page's invite link bundle fails to load or stays pending for ten seconds: nothing was asked of WhatsApp, retry after a pause

#### GET /api/sessions/:sessionId/groups/:groupId/settings

Read the group's admin-only settings and disappearing-message timer.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Response** `200`

`announce` = only admins can send messages; `locked` = only admins can edit group info. `ephemeralSeconds` and `memberAddMode` are each present only when the engine reports them.

```json
{ "announce": false, "locked": false, "ephemeralSeconds": 604800, "memberAddMode": "all" }
```

`memberAddMode` is `"all"` (any member may add participants) or `"admins"`. Both engines report and
accept it, but they encode it differently underneath — Baileys as a boolean where `true` means
_everyone_, whatsapp-web.js as WhatsApp's own `all_member_add`/`admin_add` strings (its typings claim
a boolean with the opposite sense). The adapters normalise both to these two values.

**Errors:** `400` the id does not name a group, or session is not started · `401` missing/invalid `X-API-Key` · `403` a key restricted to selected chats names a group outside its allowlist · `404` group not found · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### PUT /api/sessions/:sessionId/groups/:groupId/settings

Update group settings. Each present field maps to one engine call; absent fields stay untouched. The caller must be a group admin for the change to take effect.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `GroupSettingsDto` (at least one field required)

| Field            | Type    | Required | Constraints       | Description                                                                                            |
| ---------------- | ------- | -------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| announce         | boolean | No       | boolean           | Only admins can send messages                                                                          |
| locked           | boolean | No       | boolean           | Only admins can edit group info                                                                        |
| ephemeralSeconds | integer | No       | ≥ 0               | Disappearing-message timer in seconds (`0` disables). **Baileys only** — whatsapp-web.js returns `501` |
| memberAddMode    | string  | No       | `all` \| `admins` | Who may add participants. Supported on both engines                                                    |

```json
{ "announce": true, "ephemeralSeconds": 86400 }
```

> **Ordering within a patch is deliberate.** `ephemeralSeconds` is applied first because it is the
> only field with a deterministic per-engine refusal (whatsapp-web.js always `501`s it); applying
> anything else first would leave a half-applied patch behind when that call throws. `memberAddMode`
> is supported on both engines and is therefore applied after it.
>
> The fields are applied one at a time. A failure on the first propagates unchanged, with nothing
> applied unless it is a `503` (a WhatsApp timeout can still land the change); a failure on a later
> one leaves the earlier ones applied, keeps the failed call's status
> (a `503` WhatsApp throttle or timeout included) and names both in its message:
> `Group settings only partially applied: 'announce' failed (...); already applied: ephemeralSeconds`.
> Re-read the settings before retrying, or send one field per request.

**Response** `200`

```json
{ "success": true, "message": "Group settings updated" }
```

**Errors:** `400` session is not started / the id does not name a group / empty patch / unknown body field / a value outside its constraints in the table above, or `null` · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, the account is not a group admin (`announce`, `locked` and `memberAddMode` on whatsapp-web.js), or a key restricted to selected chats names a group outside its allowlist · `404` group not found · `501` `ephemeralSeconds` on the whatsapp-web.js engine (library limitation), or on whatsapp-web.js a WhatsApp Web build with no job to apply `announce`, `locked` or `memberAddMode` with (nothing was asked of WhatsApp for that setting) · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp answers a setting with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): that setting was not applied, or, for a member add mode change, may have been applied in part, and the message names any setting of the same request that was already applied

#### GET /api/sessions/:sessionId/groups/:groupId/membership-requests

List the pending join requests of a group with join-approval mode turned on — the queue the
`group.join_request` webhook/socket event announces. Admin-only on both engines: a non-admin read
is refused by WhatsApp, not silently emptied.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Response** `200` — a bare array; fields the engine does not report are omitted rather than defaulted.

```json
[
  {
    "participantId": "628123456789@c.us",
    "addedById": "628987654321@c.us",
    "method": "invite_link",
    "requestedAt": 1754700000
  }
]
```

Each entry is a `GroupMembershipRequest`: `participantId` (the user asking to join), optional
`addedById` (who created the request — differs from the requester on a non-admin add), optional
`method` (`invite_link` | `non_admin_add` | `linked_group_join`), optional `requestedAt` (unix
seconds).

**Errors:** `400` the id does not name a group, or session is not started · `401` missing/invalid `X-API-Key` · `403` the engine refused the read — admin rights required · `404` no such group · `409` engine not ready · `503` WhatsApp did not answer within the request budget; on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### POST /api/sessions/:sessionId/groups/:groupId/membership-requests/approve

Approve pending join requests — the named requesters, or **every** pending request when the body
names none. Approving an empty queue is a no-op that returns an empty `results` list. Deliberately
not paced by the cold-reachout governor: unlike `POST .../participants`, the people here asked for
the contact themselves. A named person who has no request pending is a `404` entry in `results`.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| groupId   | string | Group ID    |

**Request body** — `MembershipRequestActionDto`

| Field        | Type     | Required | Constraints                                                                                                | Description                                                   |
| ------------ | -------- | -------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| participants | string[] | No       | omit to skip (explicit `null` → `400`), `@IsArray`, `@ArrayNotEmpty`, `@IsString({each:true})`, 1..256 ids | Requester WhatsApp IDs. Omit to act on every pending request. |

```json
{ "participants": ["628123456789@c.us"] }
```

**Response** `200`

Status is forced to `200` via `@HttpCode(HttpStatus.OK)` (overriding the POST default). `results`
carries the engine's per-participant outcome — the same `ParticipantOperationResult` contract as
the participant writes: a partial refusal does **not** fail the batch, while a batch that failed
for every **named** requester is a `403`.

```json
{
  "success": true,
  "message": "Membership requests approved",
  "results": [{ "id": "628123456789@c.us", "success": true, "status": 200 }]
}
```

**Errors:** `400` validation / session not started / the id does not name a group / a named requester does not name an individual (as for participants above) / a body that is a JSON list, or one sent in a content type other than `application/json` or `application/x-www-form-urlencoded`, which would otherwise act on every pending request · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or the engine refused (admin rights / every named requester failed) · `404` no such group · `409` engine not ready · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to send this request with, so nothing was sent · `503` WhatsApp did not answer within the request budget; also when WhatsApp answers the request with a rate limit or a timeout (code 429 or 408, on whatsapp-web.js also 423 and 5xx) and nobody was dealt with: retry after a pause

#### POST /api/sessions/:sessionId/groups/:groupId/membership-requests/reject

Reject pending join requests. Same body, response shape, batch-guard contract and error map as
`.../membership-requests/approve`; rejecting an empty queue is likewise a no-op.

**Auth:** API key (OPERATOR)

**Errors:** `400` validation / session not started / the id does not name a group / a named requester does not name an individual (as for participants above) / a body that is a JSON list, or one sent in a content type other than `application/json` or `application/x-www-form-urlencoded`, which would otherwise act on every pending request · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role, or the engine refused (admin rights / every named requester failed) · `404` no such group · `409` engine not ready · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to send this request with, so nothing was sent · `503` WhatsApp did not answer within the request budget; also when WhatsApp answers the request with a rate limit or a timeout (code 429 or 408, on whatsapp-web.js also 423 and 5xx) and nobody was dealt with: retry after a pause

```json
{
  "success": true,
  "message": "Membership requests rejected",
  "results": [{ "id": "628123456789@c.us", "success": true, "status": 200 }]
}
```

### 6.4.5 Message Templates

Reusable message templates scoped to a session, with `{{variable}}` placeholders rendered at send time. All routes are nested under `/api/sessions/:sessionId/templates` and require an **OPERATOR** key. The `sessionId` is stored on the template; only `POST` checks that the session exists, the other handlers do not validate it.

#### GET /api/sessions/:sessionId/templates

List all templates for a session, newest first.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                                   |
| --------- | ------ | --------------------------------------------- |
| sessionId | string | Session ID; filters templates by `sessionId`. |

**Response** `200`

Bare `Template[]` array (no pagination, no envelope). Ordered by `createdAt` DESC. Returns an empty array — not `404` — when the session has no templates.

```json
[
  {
    "id": "f1c2a3b4-5d6e-7f80-9a1b-2c3d4e5f6071",
    "sessionId": "9b1c0e2a-3d4f-5a6b-7c8d-9e0f1a2b3c4d",
    "name": "order-confirmation",
    "body": "Hi {{customer}}, your order {{orderId}} has shipped.",
    "header": "OpenWA Store",
    "footer": "Reply STOP to unsubscribe.",
    "createdAt": "2026-06-25T10:15:00.000Z",
    "updatedAt": "2026-06-25T10:15:00.000Z"
  }
]
```

**Errors:** `401` missing/invalid `X-API-Key` · `403` key below OPERATOR role

#### GET /api/sessions/:sessionId/templates/:id

Get a single template by ID within the session.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                                   |
| --------- | ------ | --------------------------------------------- |
| sessionId | string | Session ID; combined with `id` in the lookup. |
| id        | string | Template UUID.                                |

**Response** `200`

Raw `Template` entity (no envelope).

```json
{
  "id": "f1c2a3b4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "sessionId": "9b1c0e2a-3d4f-5a6b-7c8d-9e0f1a2b3c4d",
  "name": "order-confirmation",
  "body": "Hi {{customer}}, your order {{orderId}} has shipped.",
  "header": "OpenWA Store",
  "footer": "Reply STOP to unsubscribe.",
  "createdAt": "2026-06-25T10:15:00.000Z",
  "updatedAt": "2026-06-25T10:15:00.000Z"
}
```

**Errors:** `401` missing/invalid `X-API-Key` · `403` key below OPERATOR role · `404` no row matches the `id`+`sessionId` pair (`{ "statusCode": 404, "message": "Template with id '<id>' not found", "error": "Not Found" }`)

#### POST /api/sessions/:sessionId/templates

Create a message template for the session (with `{{variable}}` placeholders in the body).

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                                                                                 |
| --------- | ------ | ------------------------------------------------------------------------------------------- |
| sessionId | string | Session ID; stored as `template.sessionId`. Must name an existing session, otherwise `404`. |

**Request body** — `CreateTemplateDto`

| Field  | Type   | Required | Constraints               | Description                                                                                          |
| ------ | ------ | -------- | ------------------------- | ---------------------------------------------------------------------------------------------------- |
| name   | string | yes      | non-empty, max 100 chars  | Unique template name within the session (DB unique index on `[sessionId, name]`). Duplicate → `409`. |
| body   | string | yes      | non-empty, max 4096 chars | Template body containing `{{variable}}` placeholders rendered at send time.                          |
| header | string | no       | max 1024 chars            | Optional header text; coerced to `null` when omitted. Prepended to rendered body.                    |
| footer | string | no       | max 1024 chars            | Optional footer text; coerced to `null` when omitted. Appended to rendered body.                     |

```json
{
  "name": "order-confirmation",
  "body": "Hi {{customer}}, your order {{orderId}} has shipped.",
  "header": "OpenWA Store",
  "footer": "Reply STOP to unsubscribe."
}
```

**Response** `201`

Returns the saved `Template` entity raw (no envelope). The lazy `session` relation is not loaded on a freshly saved entity, so it is absent from the JSON.

```json
{
  "id": "f1c2a3b4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "sessionId": "9b1c0e2a-3d4f-5a6b-7c8d-9e0f1a2b3c4d",
  "name": "order-confirmation",
  "body": "Hi {{customer}}, your order {{orderId}} has shipped.",
  "header": "OpenWA Store",
  "footer": "Reply STOP to unsubscribe.",
  "createdAt": "2026-06-25T10:15:00.000Z",
  "updatedAt": "2026-06-25T10:15:00.000Z"
}
```

**Errors:** `400` validation failure (missing/empty `name`/`body`, over-length, or any extra field rejected by `forbidNonWhitelisted`) · `401` missing/invalid `X-API-Key` · `403` key below OPERATOR role · `404` no session with that id (`{ "statusCode": 404, "message": "Session with id '<id>' not found", "error": "Not Found" }`) · `409` duplicate `name` for the session

#### PUT /api/sessions/:sessionId/templates/:id

Update a template's name/body/header/footer (partial; only provided fields change).

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description              |
| --------- | ------ | ------------------------ |
| sessionId | string | Session ID.              |
| id        | string | Template UUID to update. |

**Request body** — `UpdateTemplateDto`

| Field  | Type   | Required | Constraints                           | Description                                                                                                                                                                                                                                                                                                         |
| ------ | ------ | -------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| name   | string | no       | if present: non-empty, max 100 chars  | Applied only when not `undefined`; explicit `null` → `400`. Duplicate name → `409`.                                                                                                                                                                                                                                 |
| body   | string | no       | if present: non-empty, max 4096 chars | Applied only when not `undefined`; explicit `null` → `400`.                                                                                                                                                                                                                                                         |
| header | string | no       | if present: max 1024 chars            | Applied only when not `undefined`. Explicit `null` is accepted and **clears** the stored header (`200`); omit the key to leave it unchanged. The published schema types this field as a non-nullable `string`, so a generated or typed SDK client sends `""` instead, which the renderer skips exactly like `null`. |
| footer | string | no       | if present: max 1024 chars            | Applied only when not `undefined`. Explicit `null` is accepted and **clears** the stored footer (`200`); omit the key to leave it unchanged. The published schema types this field as a non-nullable `string`, so a generated or typed SDK client sends `""` instead, which the renderer skips exactly like `null`. |

```json
{
  "body": "Hi {{customer}}, your order {{orderId}} is out for delivery.",
  "footer": "Thanks for shopping with us."
}
```

**Response** `200`

Loads via lookup (`404` if missing), patches the provided fields, saves, and returns the updated entity raw. `updatedAt` is refreshed.

```json
{
  "id": "f1c2a3b4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "sessionId": "9b1c0e2a-3d4f-5a6b-7c8d-9e0f1a2b3c4d",
  "name": "order-confirmation",
  "body": "Hi {{customer}}, your order {{orderId}} is out for delivery.",
  "header": "OpenWA Store",
  "footer": "Thanks for shopping with us.",
  "createdAt": "2026-06-25T10:15:00.000Z",
  "updatedAt": "2026-06-25T11:02:00.000Z"
}
```

**Errors:** `400` validation / `forbidNonWhitelisted` · `401` missing/invalid `X-API-Key` · `403` key below OPERATOR role · `404` `id`+`sessionId` not found (raised before any write) · `409` rename collides with another template name in the session

#### DELETE /api/sessions/:sessionId/templates/:id

Delete a template by ID.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description              |
| --------- | ------ | ------------------------ |
| sessionId | string | Session ID.              |
| id        | string | Template UUID to delete. |

**Response** `204`

No content (empty body). The handler looks the template up first, so a missing template yields `404` rather than a silent `204`.

**Errors:** `401` missing/invalid `X-API-Key` · `403` key below OPERATOR role · `404` `id`+`sessionId` not found

### 6.4.6 Catalog & Channels

WhatsApp Business catalog browsing/sending and channel (newsletter) operations. Catalog read routes (`/catalog…`) require any valid API key; the product **send** route (`POST /api/sessions/:sessionId/messages/send-product`) lives under the `/messages` path and requires an **OPERATOR** key. Channel read routes require any valid API key; every channel write (create, delete, mute, admin demote, ownership transfer, subscribe, unsubscribe) requires **OPERATOR**.

#### GET /api/sessions/:sessionId/catalog

Get business catalog info for the session's WhatsApp Business account.

**Auth:** API key

**Path parameters**

| Name        | Type   | Description          |
| ----------- | ------ | -------------------- |
| `sessionId` | string | WhatsApp session id. |

**Response** `200`

```json
{
  "id": "1234567890123456",
  "name": "My Storefront",
  "productCount": 12,
  "url": "https://wa.me/c/6281234567890"
}
```

**Baileys engine only.** whatsapp-web.js has no native Catalog API (the former null-returning stub was removed) and answers `501`; its readiness guard runs first, so a session that exists but is not `READY` (initializing, waiting on a QR, reconnecting) gets `409` instead. Baileys returns the catalog synthesized from its first collection; a business without collections has no catalog to describe and the route answers `200` with an empty body. An account without a catalog answers the same way. The gateway reads the account's own catalog as WhatsApp Web does: it asks WhatsApp for an access token and sends the query to `https://graph.facebook.com`, through the session's proxy when it has one, so a firewall has to let that host through. A read WhatsApp refuses is a `403`. One that gets no answer within 30 seconds, is rate-limited or cannot reach that host is a `503`, and the log names the reason. For some accounts WhatsApp never answers, so a retry may not help.

**Errors:** `401` missing/invalid API key · `403` WhatsApp refused the catalog query · `404` `Session <sessionId> not found or not connected` · `409` session present but not READY · `501` whatsapp-web.js only (no Catalog API) · `503` the catalog read went unanswered, was rate-limited or could not reach `graph.facebook.com`, or the session/dependency is not ready

#### GET /api/sessions/:sessionId/catalog/products

List catalog products with pagination.

**Auth:** API key

**Path parameters**

| Name        | Type   | Description          |
| ----------- | ------ | -------------------- |
| `sessionId` | string | WhatsApp session id. |

**Query parameters**

| Name    | Type    | Required | Default | Description                                                             |
| ------- | ------- | -------- | ------- | ----------------------------------------------------------------------- |
| `page`  | integer | No       | `1`     | Page number. Coerced from string; must be an integer `>= 1` or `400`.   |
| `limit` | integer | No       | `20`    | Page size. Must be an integer `>= 1`. No upper cap declared on the DTO. |

Validated against `ProductQueryDto` via the global ValidationPipe; any unknown query key is rejected with `400` (forbidNonWhitelisted).

**Response** `200`

```json
{
  "products": [
    {
      "id": "PROD_12345",
      "name": "Wireless Earbuds",
      "description": "Noise-cancelling, 24h battery",
      "price": 49990,
      "currency": "IDR",
      "priceFormatted": "IDR 49,990",
      "imageUrl": "https://example.com/img/earbuds.jpg",
      "url": "https://wa.me/p/PROD_12345/6281234567890",
      "isAvailable": true,
      "retailerId": "SKU-EB-01"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
}
```

`price` and `priceFormatted` are absent for a product WhatsApp lists without a price, and `currency` is absent for one listed without a currency (a price with no currency is formatted as a bare number).

**Baileys engine only.** whatsapp-web.js answers `501` (its readiness guard runs first, so a session that exists but is not `READY` gets `409` instead). Baileys pages the products with a cursor; query validation still runs first, so a bad `page`/`limit` is a `400`.

**Errors:** `400` invalid `page`/`limit` or unknown query key · `401` missing/invalid API key · `403` WhatsApp refused the catalog query · `404` `Session <sessionId> not found or not connected` · `409` session present but not READY · `501` whatsapp-web.js only (no Catalog API) · `503` the catalog read went unanswered, was rate-limited or could not reach `graph.facebook.com`, or the session/dependency is not ready

#### GET /api/sessions/:sessionId/catalog/products/:productId

Get a specific catalog product by id.

**Auth:** API key

**Path parameters**

| Name        | Type   | Description          |
| ----------- | ------ | -------------------- |
| `sessionId` | string | WhatsApp session id. |
| `productId` | string | Catalog product id.  |

**Response** `200`

```json
{
  "id": "PROD_12345",
  "name": "Wireless Earbuds",
  "description": "Noise-cancelling, 24h battery",
  "price": 49990,
  "currency": "IDR",
  "priceFormatted": "IDR 49,990",
  "imageUrl": "https://example.com/img/earbuds.jpg",
  "url": "https://wa.me/p/PROD_12345/6281234567890",
  "isAvailable": true,
  "retailerId": "SKU-EB-01"
}
```

`price`, `priceFormatted` and `currency` are absent under the same conditions as in the list above.

**Baileys engine only.** whatsapp-web.js answers `501` (readiness-guarded as above). Baileys resolves the product from the session catalog; an id no product carries answers `200` with an empty body.

**Errors:** `401` missing/invalid API key · `403` WhatsApp refused the catalog query · `404` `Session <sessionId> not found or not connected` · `409` session present but not READY · `501` whatsapp-web.js only (no Catalog API) · `503` the catalog read went unanswered, was rate-limited or could not reach `graph.facebook.com`, or the session/dependency is not ready

#### POST /api/sessions/:sessionId/catalog/products

Create a product in the linked account's WhatsApp Business catalog, including the first product in an empty catalog. Baileys only; OPERATOR and `catalog:write`. Returns HTTP 201 and the product (same shape as GET). Provider review/visibility may still be pending.

Body: `name` (1–150 chars), `price` (number in currency units, 0–99999999, up to 3 decimal places), `currency` (three uppercase ISO letters), `imagesBase64` (1–3 canonical raw base64 JPEG/PNG files, maximum 1 MiB decoded per image). Optional `description` (1000 chars), `retailerId` (SKU, 100 chars), `url` (HTTPS website, not downloaded), and `originCountryCode` (two uppercase ISO letters).

**Errors:** `400` invalid fields · `403` rejected or unauthorized · `404` session or product not found · `409` not ready or pending mutation · `429` rate limited · `501` unsupported engine · `503` unknown outcome; reload before retrying.

#### PUT /api/sessions/:sessionId/catalog/products/:productId

Update the exact product in the linked account, with `catalog:read` and `catalog:write`. Same body except `originCountryCode` is not supported on update. Omit `imagesBase64` to reuse all original photos, or supply the complete replacement set. An empty array is invalid. If the original photo references are incomplete, the gateway rejects the edit with 409 before submitting it. Existing visibility is retained. Optional fields omitted in the provider mutation may be retained by WhatsApp. Returns 200 and the updated product.

### Catalog collections

`GET /api/sessions/:sessionId/catalog/collections` lists collection IDs and names. `POST` to the same route with `{"name":"Summer","productIds":["123","456"]}` creates a collection using products from the linked business. The name is limited to 30 characters. Creation requires OPERATOR, `catalog:read` and `catalog:write`, and returns 201 with the collection ID and name.

**Errors:** `400` invalid fields · `403` rejected or unauthorized · `404` session or product not found · `409` not ready or pending mutation · `429` rate limited · `501` unsupported engine · `503` unknown outcome; reload before retrying.

#### DELETE /api/sessions/:sessionId/catalog/products/:productId

Delete a single existing own-account product. OPERATOR; `catalog:read` and `catalog:write`. Returns 204 only when WhatsApp confirms one deletion.

All mutations are native catalog changes, not messages. Do not retry an uncertain 409/503/timeout blindly: refresh the catalog and check the item first. HTTP 501 means the active engine does not implement the operation. No history or catalog storage is required.

**Errors:** `400` invalid fields · `403` rejected or unauthorized · `404` session or product not found · `409` not ready or pending mutation · `429` rate limited · `501` unsupported engine · `503` unknown outcome; reload before retrying.

#### POST /api/sessions/:sessionId/messages/send-product

Send a product message (catalog product card) to a chat. Note: this route lives under the `/messages` path but belongs to the catalog module.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name        | Type   | Description          |
| ----------- | ------ | -------------------- |
| `sessionId` | string | WhatsApp session id. |

**Request body** — `SendProductDto`

| Field       | Type   | Required | Constraints                                                           | Description                                                       |
| ----------- | ------ | -------- | --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `chatId`    | string | Yes      | `@IsString @IsNotEmpty @MaxLength(255) @Matches(/^[^\s@]+@[^\s@]+$/)` | Target chat/recipient id (e.g. `6281234567890@c.us`).             |
| `productId` | string | Yes      | `@IsString @IsNotEmpty @MaxLength(255)`                               | Catalog product id to send.                                       |
| `body`      | string | No       | `@IsString @MaxLength(4096)`                                          | Optional message body/caption; `null` is the same as omitting it. |

```json
{
  "chatId": "6281234567890@c.us",
  "productId": "PROD_12345",
  "body": "Check out this item!"
}
```

**Response** `201` (Baileys engine only) — the sent `MessageResult`

**Errors:** `400` missing or empty `chatId`/`productId`, a `productId` over 255 or a `body` over 4096 characters, wrong types, any field not on the DTO, a product with no image (a product card needs one), or a `message:sending` plugin blocked the send or returned an invalid `productId`/`body`; on Baileys, also a phone number WhatsApp reports as unregistered · `401` missing/invalid API key · `403` API-key role below OPERATOR, or WhatsApp refused the catalog query · `404` `Session <sessionId> not found or not connected`, or the product is not in the session catalog · `409` session present but not READY (retryable) · `500` engine error · `501` whatsapp-web.js only (no Catalog API) · `503` the catalog read went unanswered, was rate-limited or could not reach `graph.facebook.com`, or the session/dependency is not ready; on Baileys, also when the recipient lookup failed or timed out before the operation was sent (nothing reached WhatsApp, so a retry is safe), or when WhatsApp rate-limited the request (code 429: nothing was sent) or timed out a query it awaits (code 408: the outcome is not proven), or the connection closed before the message was written (nothing was sent)

On whatsapp-web.js the readiness guard runs before the refusal, so a session that exists but is not
`READY` gets `409` instead of `501`. Baileys resolves the product from the session catalog and sends
the single-product message; an id with no catalog row is a `404` before anything is sent.

#### GET /api/sessions/:sessionId/channels

List all channels/newsletters the session is subscribed to.

**Auth:** API key

**Path parameters**

| Name        | Type   | Description                                                                      |
| ----------- | ------ | -------------------------------------------------------------------------------- |
| `sessionId` | string | WhatsApp session id. The engine must be started or the request fails with `400`. |

**Response** `200`

```json
[
  {
    "id": "120363000000000000@newsletter",
    "name": "OpenWA Updates",
    "description": "Release notes and tips"
  }
]
```

Bare array, no envelope. Only the whatsapp-web.js engine serves this route, and its channel mapping
fills only `id`, `name` and `description`: `inviteCode`, `subscriberCount`, `verified`, `picture` and
`createdAt` never appear here even though the channel schema declares them.

**Errors:** `400` `Session is not started` · `401` missing/invalid API key · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` on whatsapp-web.js, the page died mid-read or WhatsApp Web did not answer within the protocol timeout (retryable)

#### GET /api/sessions/:sessionId/channels/:channelId

Get a single channel/newsletter by its id.

**Auth:** API key

**Path parameters**

| Name        | Type   | Description                                  |
| ----------- | ------ | -------------------------------------------- |
| `sessionId` | string | WhatsApp session id. Engine must be started. |
| `channelId` | string | Channel/newsletter id.                       |

**Response** `200`

```json
{
  "id": "120363000000000000@newsletter",
  "name": "OpenWA Updates",
  "description": "Release notes and tips",
  "inviteCode": "ABC123xyz",
  "subscriberCount": 1042,
  "verified": true,
  "createdAt": 1717200000
}
```

> **`inviteCode`, `subscriberCount`, `verified` and `createdAt` are Baileys-only, and the lookup reaches
> further there.** The whatsapp-web.js engine exposes no per-id channel lookup, so the adapter scans the
> subscribed-channel list: a channel the account does not follow answers `404` even though it exists, and
> the payload carries only `id`, `name` and `description`. The Baileys engine resolves any channel by id
> and fills the other four. Neither engine
> fills `picture`: WhatsApp reports the channel picture as a media path, not a URL.

**Errors:** `400` `Session is not started`, or a malformed channel id (§6.1) · `401` missing/invalid API key · `404` `Channel <channelId> not found` (the id is not a channel, as it does not end in `@newsletter` in any letter case, or the engine returned null; on whatsapp-web.js this includes a channel the account does not follow) · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### GET /api/sessions/:sessionId/channels/:channelId/messages

Get recent messages from a channel/newsletter.

**Auth:** API key

**Path parameters**

| Name        | Type   | Description                                  |
| ----------- | ------ | -------------------------------------------- |
| `sessionId` | string | WhatsApp session id. Engine must be started. |
| `channelId` | string | Channel/newsletter id.                       |

**Query parameters**

| Name    | Type   | Required | Default | Description                                                                                                                                                                                                                                                                                                                             |
| ------- | ------ | -------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit` | number | No       | `50`    | Max messages to return. Taken as a raw query string and run through `parseInt(limit, 10)` when present. There is **no** DTO/ValidationPipe on this value; a missing or non-numeric `limit` (e.g. `?limit=abc`) uses `50`, and any other value is clamped to 1..100 (above 100 returns at most 100, `0` or a negative value asks for 1). |

**Response** `200`

```json
[
  {
    "id": "false_120363000000000000@newsletter_3EB0...",
    "body": "v0.7.3 is out!",
    "timestamp": 1719331200,
    "hasMedia": false
  }
]
```

Bare array. `timestamp` is an epoch number (seconds). Neither engine populates `mediaUrl` on channel messages today; use `hasMedia` to tell a media post apart. An update with neither text nor media is not listed, which is how WhatsApp Web keeps an update that was deleted, and does not count towards `limit`: the gateway looks further back for the updates still missing, over the channel's newest 500 entries at most, deleted ones included.

**Errors:** `400` `Session is not started`, or on whatsapp-web.js a malformed channel id (§6.1) · `401` missing/invalid API key · `404` `Channel <channelId> not found` (the id is not a channel, as it does not end in `@newsletter` in any letter case; on whatsapp-web.js, also an id not among the channels the account follows) · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` on whatsapp-web.js, the page died mid-read or WhatsApp Web did not answer within the protocol timeout (retryable)

#### POST /api/sessions/:sessionId/channels

Create a channel. Supported on **both** engines.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

The account becomes the channel's owner, which is what makes deleting it possible later — neither
engine can delete a channel it does not own.

**Request body** — `CreateChannelDto`

| Field         | Type   | Required | Constraints  | Description         |
| ------------- | ------ | -------- | ------------ | ------------------- |
| `name`        | string | Yes      | 1–100 chars  | Channel name        |
| `description` | string | No       | ≤ 2048 chars | Channel description |

**Response** `201` — the created `Channel`, including its `inviteCode` (the code, not the full
`https://whatsapp.com/channel/…` link — the code is what `POST /channels/subscribe` takes).

**Errors:** `400` validation, or session not started · `401` · `403` the engine refused (on whatsapp-web.js this includes channel creation being disabled for the account) · `409` conflict or engine not ready (retryable) · `500` WhatsApp answered the create with a timeout or a server error (code 408 or 5xx), or on whatsapp-web.js with a rate limit (code 429 or 423), where WhatsApp Web repeats the request by itself and tells only the last answer: the channel may exist, check before retrying · `503` WhatsApp rate-limited the create on Baileys (code 429; nothing was created, so a retry is safe)

#### POST /api/sessions/:sessionId/channels/:channelId/delete

Delete a channel this account owns. Supported on **both** engines.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

Irreversible, and every subscriber loses the channel.

> **Why not `DELETE /channels/:channelId`?** That route already exists and means _unsubscribe_.
> Leaving a channel and destroying it are very different acts, and they must not be reachable by the
> same request with one wrong verb — so deletion takes an explicit path, matching the
> `POST .../messages/delete` and `POST .../chats/delete` convention used elsewhere.

**Response** `200` — `{ "success": true }`

**Errors:** `400` session not started, or a malformed channel id (§6.1) · `401` · `403` the engine refused (not found, or this account does not own it) · `404` the id is not a channel (does not end in `@newsletter` in any letter case) · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp Web reports a timeout, a rate limit or a server error (408, 423, 429 or 5xx): that report does not say whether the operation was applied, so it may or may not have been applied, check before repeating it, since a repeat of a delete may meet a channel that is gone, which answers `403`

#### POST /api/sessions/:sessionId/channels/:channelId/mute

Mute or unmute a channel. Supported on **both** engines.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

Silences the channel's notifications for this account. The subscription is untouched — this is not a
soft unsubscribe.

**Request body** — `MuteChannelDto`

| Field  | Type    | Required | Description                   |
| ------ | ------- | -------- | ----------------------------- |
| `mute` | boolean | Yes      | `true` mutes, `false` unmutes |

**Response** `200` — `{ "success": true }`

**Errors:** `400` validation, session not started, or a malformed channel id (§6.1) · `401` · `403` the engine refused · `404` the id is not a channel (does not end in `@newsletter` in any letter case); on whatsapp-web.js, also a channel id that is not among the session's subscribed channels or has not synced into the local collection yet · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp Web reports a timeout, a rate limit or a server error (408, 423, 429 or 5xx): that report does not say whether the change was applied, so it may or may not have been applied, check before repeating it

#### POST /api/sessions/:sessionId/channels/:channelId/admins/demote

Demote a channel admin back to a plain subscriber. **Baileys only** — the whatsapp-web.js engine
answers `501`.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

Requires this account to own the channel. There is **no promote counterpart**, and that is an
upstream limit rather than a gap here: neither engine library exposes one, so an admin is promoted
from the WhatsApp app and can then be demoted through this endpoint.

`whatsapp-web.js` declares `Client.demoteChannelAdmin`, but its page body calls a WhatsApp Web
module (`WAWebDemoteNewsletterAdminAction`) that no longer exports the function, so every call
fails. Rather than ship a route that always errors on that engine, it answers `501` there.

**Request body** — `DemoteChannelAdminDto`

| Field    | Type   | Required | Description                                  |
| -------- | ------ | -------- | -------------------------------------------- |
| `userId` | string | Yes      | WhatsApp ID of the admin, e.g. `628xxx@c.us` |

**Response** `200` — `{ "success": true }`

**Errors:** `400` validation, session not started, or a malformed channel or user id (§6.1) · `401` · `403` the engine refused (not the owner, or the user is not an admin) · `404` the id is not a channel (does not end in `@newsletter` in any letter case) · `409` conflict or engine not ready (retryable) · `501` the whatsapp-web.js engine cannot perform this · `503` WhatsApp did not answer within the request budget; on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### POST /api/sessions/:sessionId/channels/:channelId/owner/transfer

Hand a channel this account owns to a new owner. **Baileys only** — the whatsapp-web.js engine
answers `501`.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

> **Irreversible.** Once the transfer lands, this session is no longer the owner and cannot take the
> channel back through this API.

The upstream option to also dismiss yourself as an admin in the same call is **not exposed**: the
WhatsApp Web function it depends on no longer exists, and it sits inside a branch that swallows its
own errors, so it would fail silently instead of refusing.

`whatsapp-web.js` declares `Client.transferChannelOwnership` and its page function is present, but on
current WhatsApp Web it rejects every call **locally** — measured at 4-9ms against a 352-531ms
known-server baseline in the same page — against a subscriber list the library has no working path to
repopulate. Rather than ship a route that always fails on that engine, it answers `501` there.

**Request body** — `TransferChannelOwnershipDto`

| Field        | Type   | Required | Description                                      |
| ------------ | ------ | -------- | ------------------------------------------------ |
| `newOwnerId` | string | Yes      | WhatsApp ID of the new owner, e.g. `628xxx@c.us` |

**Response** `200` — `{ "success": true }`

**Errors:** `400` validation, session not started, or a malformed channel or user id (§6.1) · `401` · `403` WhatsApp refused the transfer · `404` the id is not a channel (does not end in `@newsletter` in any letter case) · `409` conflict or engine not ready (retryable) · `501` the whatsapp-web.js engine cannot perform this · `503` WhatsApp did not answer within the request budget, and the transfer may or may not have applied; on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### POST /api/sessions/:sessionId/channels/subscribe

Subscribe to a channel using its invite code.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name        | Type   | Description                                  |
| ----------- | ------ | -------------------------------------------- |
| `sessionId` | string | WhatsApp session id. Engine must be started. |

**Request body** — `SubscribeChannelDto`

| Field        | Type   | Required | Constraints               | Description                                      |
| ------------ | ------ | -------- | ------------------------- | ------------------------------------------------ |
| `inviteCode` | string | Yes      | `@IsString` `@IsNotEmpty` | Channel invite code from the channel share link. |

```json
{ "inviteCode": "ABC123xyz" }
```

**Response** `201`

```json
{
  "id": "120363000000000000@newsletter",
  "name": "OpenWA Updates",
  "description": "Release notes and tips",
  "inviteCode": "ABC123xyz",
  "subscriberCount": 1042,
  "verified": true,
  "createdAt": 1717200000
}
```

**Errors:** `400` `Session is not started`, missing/empty `inviteCode`, or any unknown body field · `401` missing/invalid API key · `403` API-key role below OPERATOR, or WhatsApp refused the follow · `404` no channel for that invite code · `409` conflict or engine not ready (retryable) · `501` not supported on the active engine · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause

#### DELETE /api/sessions/:sessionId/channels/:channelId

Unsubscribe from a channel.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name        | Type   | Description                                  |
| ----------- | ------ | -------------------------------------------- |
| `sessionId` | string | WhatsApp session id. Engine must be started. |
| `channelId` | string | Channel id to unsubscribe from.              |

**Response** `200`

```json
{ "success": true }
```

Note: the controller returns a literal `{ success: true }` after the void engine call resolves, as the channel delete, mute, admin demote and ownership transfer routes do. There is no `@HttpCode` override, so it returns `200`, not `204`.

**Errors:** `400` `Session is not started`, or a malformed channel id (§6.1) · `401` missing/invalid API key · `403` API-key role below OPERATOR, or WhatsApp refused the unfollow (for example the account does not follow the channel) · `404` the id is not a channel (does not end in `@newsletter` in any letter case) · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable); on Baileys, also when WhatsApp rate-limits or times out the request (code 429 or 408): retry after a pause; on whatsapp-web.js, also when WhatsApp Web reports a timeout, a rate limit or a server error (408, 423, 429 or 5xx): that report does not say whether the unsubscription was applied, so it may or may not have been applied, check before repeating it, since a repeat may meet a channel that is no longer followed

### 6.4.7 Labels & Status

Labels are a WhatsApp Business feature: every label route lives under a session and reads/writes the chat-label assignments exposed by the engine. Status routes manage the session's status feed (stories) — reading visible statuses and posting/deleting your own. Read routes require a base API key; all writes require `OPERATOR`.

**The two engines split cleanly down the middle here, and neither covers both halves.**

|                                                                                                   | whatsapp-web.js                                  | Baileys                               |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------- |
| Read labels (`GET /labels`, `/labels/:labelId`, `/labels/chat/:chatId`, `/labels/:labelId/chats`) | ✅                                               | `501` — exposes no label query at all |
| Edit labels (`PUT`/`DELETE /labels/:labelId`)                                                     | `501` — can read and assign, but cannot edit one | ✅                                    |
| Assign to a chat (`POST`/`DELETE /labels/chat/…`)                                                 | ✅                                               | ✅                                    |

So a deployment can read labels or edit them, depending on the engine, but not both. Assignment is
the only part that works everywhere. This is a library split, not a gateway one — see
`docs/29-engine-capability-matrix.md` for the symbols behind each cell.

**Creating a label means choosing its id.** WhatsApp carries a single write keyed on the label id, so
create and update are the same operation and there is no server-assigned id to hand back — which is
why the route is `PUT /labels/:labelId` rather than `POST /labels`. Reusing an existing id **rewrites
that label** instead of failing, because the protocol has no create-only form.

**Reads are store-backed, not engine-direct.** `GET /status` and `GET /status/:id` no longer call the engine — they read from an OpenWA-side store that ingests inbound status/story broadcasts as they arrive (plus a best-effort backfill of currently-active stories on session connect), with a 24h TTL matching WhatsApp's own story expiry. This makes reads **identical on both engines**: `whatsapp-web.js` (which had a native `getBroadcasts()`/`getBroadcastById()` path) and Baileys (which never had one — `fetchStatus` only returns the _about_ text, not stories, so the raw engine methods still throw `501` if called directly, they're just no longer on the read path) now return the same shape from the same source. A status older than 24h, or received before the store existed, will not appear. A status its poster deletes leaves the store, and its media file is deleted, once the delete reaches the session: it is no longer listed and its media route answers `404`. There are three exceptions. On Baileys a delete that names no sender, or whose sender and the poster are known one by a lid and the other by a number that no reported pairing ties together, is not applied, and the story stays until it expires. A delete that reaches the session before the story itself does removes nothing, so the story is stored when it arrives. On Baileys that is a delete made before the story was received, since one made while it is being received keeps it from being stored; on whatsapp-web.js it is also a delete made while the story's media is still downloading. One that arrives while the story is being stored does remove it. A media file that cannot be deleted is left for the orphan sweep, while the story itself is gone.

#### GET /api/sessions/:sessionId/labels

List all labels defined for the session. Labels exist only on a WhatsApp Business account: on whatsapp-web.js a personal account answers `200` with an empty array, not an error. Baileys has no label read and answers `501` on either account type.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |

**Response** `200`

```json
[
  { "id": "1", "name": "New customer", "hexColor": "#FF9485" },
  { "id": "5", "name": "Paid", "hexColor": "#25D366" }
]
```

Bare array — raw return of `engine.getLabels()`; no envelope.

**Errors:** `400` session is not started (no live engine) · `401` missing/invalid API key · `501` the Baileys engine does not implement label reads (whatsapp-web.js only) · `409` conflict or engine not ready (retryable) · `503` the whatsapp-web.js page died mid-read, or WhatsApp Web did not answer within the protocol timeout (retryable)

#### GET /api/sessions/:sessionId/labels/:labelId

Get a single label by its ID.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description |
| --------- | ------ | ----------- |
| sessionId | string | Session ID  |
| labelId   | string | Label ID    |

**Response** `200`

```json
{ "id": "5", "name": "Paid", "hexColor": "#25D366" }
```

The engine resolves `Label | null`; a `null` is mapped to `404` in the service, so a `200` always carries a label.

**Errors:** `400` session is not started · `401` missing/invalid API key · `404` `Label <labelId> not found` · `501` the Baileys engine does not implement label reads (whatsapp-web.js only) · `409` conflict or engine not ready (retryable) · `503` the whatsapp-web.js page died mid-read, or WhatsApp Web did not answer within the protocol timeout (retryable)

#### GET /api/sessions/:sessionId/labels/:labelId/chats

Every chat carrying a label.

**Auth:** API key · **Scope:** session-scoped · **Engines:** whatsapp-web.js only

**Response** `200` — a bare array of `ChatSummary`, the same shape `GET /sessions/:sessionId/chats` returns.

Each row carries the chat's last message, so a key blocked from `chats:read` or `messages:read` is refused here as
on that list, besides one blocked from `labels:read`.

The rows carry no `phone`: a label's chats are read through whatsapp-web.js, which lists none.

**Errors:** `400` session not started (also when the session does not exist) · `401` · `404` no such label (a personal account holds none) · `501` Baileys, which has no label query · `409` conflict or engine not ready (retryable) · `503` the whatsapp-web.js page died or the command timed out, so nothing was read (retryable; says nothing about whether the label exists)

#### PUT /api/sessions/:sessionId/labels/:labelId

Create or update a label.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped · **Engines:** Baileys only

The label id is **yours to choose** and travels in the path. Whether this creates or updates depends
only on whether that id already exists — reusing one rewrites that label rather than failing.
The write replaces the whole label, so send every field it should keep: an omitted name or colour
is not preserved.

**Request body** — `UpsertLabelDto`

| Field   | Type   | Required | Constraints  | Description                                  |
| ------- | ------ | -------- | ------------ | -------------------------------------------- |
| `name`  | string | No       | 1–100 chars  | Not preserved when omitted                   |
| `color` | number | No       | integer 0–19 | WhatsApp's colour **index**, not a hex value |

`color` deliberately does not round-trip with the `hexColor` the read routes return: neither engine
exposes the index-to-hex mapping — whatsapp-web.js passes hex through from the WA Web store and
Baileys only ever speaks in indices — so translating between them here would be guesswork that
silently sets the wrong colour.

```json
{ "name": "VIP customer", "color": 3 }
```

**Response** `200`

```json
{ "success": true }
```

**Errors:** `400` validation, or session not started (also when the session does not exist) · `401` · `403` · `501` whatsapp-web.js, which cannot edit labels · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable)

#### DELETE /api/sessions/:sessionId/labels/:labelId

Delete a label. It disappears from every chat it was on.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped · **Engines:** Baileys only

**Response** `200`

```json
{ "success": true }
```

**Errors:** `400` session not started (also when the session does not exist) · `401` · `403` · `501` whatsapp-web.js, which cannot edit labels · `409` conflict or engine not ready (retryable) · `503` session not ready or dependency unavailable (retryable)

#### GET /api/sessions/:sessionId/labels/chat/:chatId

List the labels currently assigned to a specific chat.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                             |
| --------- | ------ | ------------------------------------------------------- |
| sessionId | string | Session ID                                              |
| chatId    | string | Chat ID (e.g. `6281234567890@c.us` or a group `…@g.us`) |

**Response** `200`

```json
[{ "id": "5", "name": "Paid", "hexColor": "#25D366" }]
```

Bare array — raw return of `engine.getChatLabels(chatId)`. A number the session has no chat with answers an empty one.

**Errors:** `400` session is not started · `401` missing/invalid API key · `501` the Baileys engine does not implement label reads (whatsapp-web.js only) · `409` conflict or engine not ready (retryable) · `503` the whatsapp-web.js page died mid-read, or WhatsApp Web did not answer within the protocol timeout (retryable)

#### POST /api/sessions/:sessionId/labels/chat/:chatId

Add a label to a chat.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description      |
| --------- | ------ | ---------------- |
| sessionId | string | Session ID       |
| chatId    | string | Chat ID to label |

**Request body** — `AddLabelDto`

| Field   | Type   | Required | Constraints      | Description                 |
| ------- | ------ | -------- | ---------------- | --------------------------- |
| labelId | string | yes      | non-empty string | Label ID to add to the chat |

```json
{ "labelId": "5" }
```

**Response** `200`

```json
{ "success": true }
```

The handler always returns the literal `{ "success": true }`.

**Errors:** `400` validation failure (missing/empty/non-string `labelId`, or any unknown body field — strict whitelist), session is not started, or a malformed `chatId` (§6.1) · `401` missing/invalid API key · `403` key lacks `OPERATOR` role · `404` (whatsapp-web.js) the chat does not exist on this session, so nothing was written, or the account has no label with this `labelId` (`Label <labelId> not found`), so the chat's labels are unchanged · `409` conflict or engine not ready (retryable) · `422` labels require a WhatsApp Business account, or the chat type has no labels · `503` session not ready or dependency unavailable (retryable), or on whatsapp-web.js WhatsApp Web did not store the change, so the chat's labels are unchanged

#### DELETE /api/sessions/:sessionId/labels/chat/:chatId/:labelId

Remove a label from a chat.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description        |
| --------- | ------ | ------------------ |
| sessionId | string | Session ID         |
| chatId    | string | Chat ID            |
| labelId   | string | Label ID to remove |

**Response** `200`

```json
{ "success": true }
```

The handler always returns `{ "success": true }`. DELETE default status is `200` (no `@HttpCode` override).

**Errors:** `400` session is not started, or a malformed `chatId` (§6.1) · `401` missing/invalid API key · `403` key lacks `OPERATOR` role · `404` (whatsapp-web.js) the chat does not exist on this session, so nothing was written · `409` conflict or engine not ready (retryable) · `422` labels require a WhatsApp Business account, or the chat type has no labels · `503` session not ready or dependency unavailable (retryable), or on whatsapp-web.js WhatsApp Web did not store the change, so the chat's labels are unchanged

#### GET /api/sessions/:sessionId/status

Get all contact status updates (stories) visible to the session, read from the store (24h TTL, both engines — see the note above). A status its poster has deleted is no longer listed, with the exceptions in the note above.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                 |
| --------- | ------ | --------------------------- |
| sessionId | string | WhatsApp session identifier |

**Response** `200`

```json
{
  "statuses": [
    {
      "id": "false_6281234567890@c.us_3A1F...",
      "contact": { "id": "6281234567890@c.us", "name": "Alice", "pushName": "Alice" },
      "type": "image",
      "caption": "On the road",
      "mediaUrl": "/api/sessions/0a941dac-a965-45e7-b318-74ae8be134f0/status/false_6281234567890@c.us_3A1F.../media",
      "backgroundColor": "#25D366",
      "font": 2,
      "timestamp": "2026-06-25T08:30:00.000Z",
      "expiresAt": "2026-06-26T08:30:00.000Z"
    }
  ]
}
```

The controller wraps the store array in `{ statuses }`, ordered newest-first. `type` is one of `text | image | video | voice` (`voice` was added with the send-voice endpoint below; before that anything that was not an image or a video read back as `text`); `caption`, `backgroundColor`, `font` are optional. `mediaUrl` is present only when the status carried media that the store kept (see the media endpoint below) — it is a same-origin path into this API, not an external WhatsApp CDN link. `timestamp` and `expiresAt` serialize to ISO strings (these are `Date` values, not the epoch-number convention used by message timestamps).

**Errors:** `401` missing/invalid API key · `403` key not scoped to this session

#### GET /api/sessions/:sessionId/status/:id

Get status updates posted by a specific contact, read from the store (24h TTL, both engines). A status its poster has deleted is no longer listed, with the exceptions in the note above.

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                                       |
| --------- | ------ | ----------------------------------------------------------------- |
| sessionId | string | WhatsApp session identifier                                       |
| id        | string | Contact JID/id whose statuses to read (e.g. `6281234567890@c.us`) |

**Response** `200`

```json
{
  "statuses": [
    {
      "id": "false_6281234567890@c.us_3A1F...",
      "contact": { "id": "6281234567890@c.us", "pushName": "Alice" },
      "type": "text",
      "caption": "Hello!",
      "backgroundColor": "#25D366",
      "font": 0,
      "timestamp": "2026-06-25T08:30:00.000Z",
      "expiresAt": "2026-06-26T08:30:00.000Z"
    }
  ]
}
```

Same `{ statuses }` wrapper and `Status` shape as the list-all route. An unknown `contactId` returns `{ "statuses": [] }`, not a `404`.

**Errors:** `401` missing/invalid API key · `403` key not scoped to this session

#### GET /api/sessions/:sessionId/status/:statusId/media

Stream a stored status's media bytes (the file behind a `mediaUrl` returned above).

**Auth:** API key

**Path parameters**

| Name      | Type   | Description                                          |
| --------- | ------ | ---------------------------------------------------- |
| sessionId | string | WhatsApp session identifier                          |
| statusId  | string | The status `id` (e.g. from a `GET /status` response) |

**Response** `200` — the raw media bytes as the response body, served as an **attachment** (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`). `Content-Type` is the essence of the stored mimetype (see below) when that is a single image, video or audio type other than `image/svg+xml`, which is scriptable despite the `image/` prefix, and `application/octet-stream` otherwise, so no stored status media is ever served as active content on the API origin. Streamed via `StreamableFile` from whatever backs `StorageService` (local disk or S3 — the route does not care which).

The bytes are streamed from the store, with `Content-Length` when the store reports a size. On S3 a download counts as a store failure when the store sends nothing for 30 seconds while the gateway waits on it, or when the client's connection takes nothing for 10 minutes: the client stopped reading, or reads so slowly that the network buffers ahead of it stay full that long. A store failure before the first byte answers `500`; one after it aborts the connection rather than end a short body. On S3 one gateway process holds at most 50 media downloads open at once, shared by this route and the chat media route; one more is refused at once with `503` and `Retry-After: 1` rather than left waiting for a free connection to the store, and the dashboard retries it.

Only the essence of the stored mimetype is checked and served: the part before any `;`, trimmed and lowercased, since MIME types are case-insensitive. Parameters are dropped, and a value that is not a single well-formed type (a comma-joined list, for example) is served as `application/octet-stream`.

**Errors:** `401` missing/invalid API key · `403` key not scoped to this session · `404` `Status media not found or expired` — the status is text-only, its media was omitted (e.g. over the configured size cap), the 24h TTL has since purged the row, or its poster deleted it · `503` with `Retry-After: 1` on S3, 50 media downloads already open

Note: `:statusId/media` is a two-path-segment route, so it never collides with the single-segment `GET /status/:id` above regardless of declaration order.

#### POST /api/sessions/:sessionId/status/send-text

Post a text status (story) to the session's status feed. Baileys posts it to the `recipients` given, and requires them. whatsapp-web.js posts it to the account's status-privacy audience, and refuses a request that carries `recipients` with `501`.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                 |
| --------- | ------ | --------------------------- |
| sessionId | string | WhatsApp session identifier |

**Request body** — `SendTextStatusDto`

| Field           | Type     | Required | Constraints                                                          | Description                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | -------- | -------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| text            | string   | yes      | not blank (`@Matches(/\S/)`), `@MaxLength(4096)`                     | Status text body                                                                                                                                                                                                                                                                                                                                                  |
| recipients      | string[] | no       | 0–256 items, each matching `^((?!10)[1-9]\d{4,19}@c\.us\|\d+@lid)$`  | JIDs of the contacts permitted to view the status. **Baileys only** (passed as `statusJidList`), where it is required: an absent or empty list is refused with `400` `recipients is required to post a status on the Baileys engine`. Leave it out on whatsapp-web.js, which can only post to the account's status-privacy audience and refuses a list with `501` |
| backgroundColor | string   | no       | 6-digit hex color matching `^#[0-9A-Fa-f]{6}$`                       | e.g. `#25D366`; bad value → `backgroundColor must be a hex color (e.g., #25D366)`                                                                                                                                                                                                                                                                                 |
| font            | integer  | no       | `@IsIn([0, 1, 2, 6, 7, 8, 9, 10])` — `3`–`5` are rejected with `400` | WhatsApp status font index: `0` (default), `1`, `2`, `6` (bold), `7`, `8`, `9`, `10`. whatsapp-web.js honors only `0`–`7` and clamps anything above back to the default                                                                                                                                                                                           |

```json
{ "text": "Hello from OpenWA!", "recipients": ["6281234567890@c.us"], "backgroundColor": "#25D366", "font": 2 }
```

**Response** `201`

```json
{
  "statusId": "true_status@broadcast_3EB0...",
  "timestamp": "2026-06-25T08:30:00.000Z",
  "expiresAt": "2026-06-26T08:30:00.000Z"
}
```

Returns the engine `StatusResult` directly (no wrapper). POST default status is `201`.

**Recipient JIDs:** `@c.us` (regular phone) recipients are reliable. `@lid` (privacy-id) recipients are best-effort and unverified — WhatsApp may not deliver to an unresolved LID, so prefer `@c.us` where the phone number is known.

**Sender-side caveat:** the posting account's own phone may display a "waiting for this status update" notice in its status feed; this is cosmetic — recipients view the status normally.

**Errors:** `400` validation failure (unknown body field, a JID not matching `@c.us`/`@lid` or a phone id whose digits can be no phone number written with its country code (a leading 0 or 10, fewer than 5 digits or more than 20), more than 256 recipients, `text` over 4096 chars, bad `backgroundColor`/`font`), or (Baileys) no `recipients` or a privacy id among them with a leading 0 or more than 15 digits, or the post was blocked by a plugin · `401` missing/invalid API key · `403` key lacks `OPERATOR` role · `404` session not found / not connected · `409` conflict or engine not ready (retryable); a post cut short while it ran (a WhatsApp Web page reload on whatsapp-web.js, a connection replaced or stopped on Baileys) answers a `409` with no `code` that says it may or may not have been published, so check your status before posting it again (a retry with the same `Idempotency-Key` answers `IDEMPOTENCY_OUTCOME_UNKNOWN`) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `500` engine error; on whatsapp-web.js, `ENGINE_PAGE_ERROR` with the name `StatusNotPosted` when WhatsApp Web reports that the post failed (`ERROR_NETWORK`, `ERROR_UPLOAD` or `ERROR_UNKNOWN`) · `501` on whatsapp-web.js, the request carries `recipients`: that engine cannot limit a status to a list of people, so nothing is posted (a keyed post frees its `Idempotency-Key`); leave `recipients` out there · `503` on Baileys, WhatsApp rate-limited the post (code 429: nothing was posted, and a keyed post frees its `Idempotency-Key`) or timed out a query it awaits (code 408: the outcome is not proven, and a keyed post keeps its `Idempotency-Key` taken), or the connection closed before the message was written (nothing was sent, and a keyed post frees its `Idempotency-Key`)

#### POST /api/sessions/:sessionId/status/send-image

Post an image status (story) from a URL or base64 payload. Baileys posts it to the `recipients` given, and requires them. whatsapp-web.js posts it to the account's status-privacy audience, and refuses a request that carries `recipients` with `501`.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                 |
| --------- | ------ | --------------------------- |
| sessionId | string | WhatsApp session identifier |

**Request body** — `SendImageStatusDto`

| Field          | Type                        | Required | Constraints                                                                                                                                                       | Description                                                                                                                                                                                                  |
| -------------- | --------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| image          | object (`StatusMediaInput`) | yes      | validated nested object; one of `url`/`base64` must be present — an empty `{}` is rejected with `400`                                                             | Media source wrapper                                                                                                                                                                                         |
| image.url      | string                      | no       | a non-empty string when `base64` is absent or empty; an empty `url` beside a non-empty `base64` is ignored (`base64` wins)                                        | Media source URL; redirect destinations blocked by SSRF protection are refused                                                                                                                               |
| image.base64   | string                      | no       | must be a non-empty string whenever `url` is absent **or** `base64` is present at all — `"base64": ""` is rejected with `400` even when a valid `url` is supplied | Base64-encoded media data                                                                                                                                                                                    |
| image.mimetype | string                      | no       | —                                                                                                                                                                 | Media MIME type; if omitted the service defaults to `image/jpeg`                                                                                                                                             |
| recipients     | string[]                    | no       | 0–256 items, each matching `^((?!10)[1-9]\d{4,19}@c\.us\|\d+@lid)$`                                                                                               | JIDs of the contacts permitted to view the status (`statusJidList`). Required in practice on Baileys (it posts to exactly this allow-list). Leave it out on whatsapp-web.js, which refuses a list with `501` |
| caption        | string                      | no       | `@MaxLength(1024)`                                                                                                                                                | Optional caption                                                                                                                                                                                             |

The service resolves the media as `image.base64 || image.url || ''` — `base64` wins when both are supplied — and applies mimetype `image.mimetype ?? 'image/jpeg'`.

```json
{
  "image": { "url": "https://example.com/photo.jpg", "mimetype": "image/png" },
  "recipients": ["6281234567890@c.us"],
  "caption": "My status"
}
```

**Response** `201`

```json
{
  "statusId": "true_status@broadcast_3EB0...",
  "timestamp": "2026-06-25T08:30:00.000Z",
  "expiresAt": "2026-06-26T08:30:00.000Z"
}
```

Returns the engine `StatusResult` directly. POST default status is `201`.

**Recipient JIDs:** `@c.us` (regular phone) recipients are reliable. `@lid` (privacy-id) recipients are best-effort and unverified — prefer `@c.us` where the phone number is known. **Sender-side caveat:** the posting account's own phone may show a "waiting for this status update" notice; recipients view it normally.

**Errors:** `400` validation failure (unknown body field, an empty media wrapper, a JID not matching `@c.us`/`@lid` or a phone id whose digits can be no phone number written with its country code (a leading 0 or 10, fewer than 5 digits or more than 20), more than 256 recipients, or a caption over 1024 chars), or a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached, or (Baileys) no `recipients` or a privacy id among them with a leading 0 or more than 15 digits, or the post was blocked by a plugin · `401` missing/invalid API key · `403` key lacks `OPERATOR` role · `404` session not found / not connected · `409` conflict or engine not ready (retryable); a post cut short while it ran (a WhatsApp Web page reload on whatsapp-web.js, a connection replaced or stopped on Baileys) answers a `409` with no `code` that says it may or may not have been published, so check your status before posting it again (a retry with the same `Idempotency-Key` answers `IDEMPOTENCY_OUTCOME_UNKNOWN`) · `413` base64 or downloaded media over the media cap (see §6.3) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `500` engine error; on whatsapp-web.js, `ENGINE_PAGE_ERROR` with the name `StatusNotPosted` when WhatsApp Web reports that the post failed (`ERROR_NETWORK`, `ERROR_UPLOAD` or `ERROR_UNKNOWN`) · `501` on whatsapp-web.js, the request carries `recipients`: that engine cannot limit a status to a list of people, so nothing is posted (a keyed post frees its `Idempotency-Key`); leave `recipients` out there · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on Baileys, also when WhatsApp rate-limited the post (code 429: nothing was posted, and a keyed post frees its `Idempotency-Key`) or timed out a query it awaits (code 408: the outcome is not proven, and a keyed post keeps its `Idempotency-Key` taken), or the connection closed before the message was written (nothing was sent, and a keyed post frees its `Idempotency-Key`)

#### POST /api/sessions/:sessionId/status/send-video

Post a video status (story) from a URL or base64 payload. Baileys posts it to the `recipients` given, and requires them. whatsapp-web.js posts it to the account's status-privacy audience, and refuses a request that carries `recipients` with `501`.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                 |
| --------- | ------ | --------------------------- |
| sessionId | string | WhatsApp session identifier |

**Request body** — `SendVideoStatusDto`

| Field          | Type                        | Required | Constraints                                                                                                                                                       | Description                                                                                                                                                                                                  |
| -------------- | --------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| video          | object (`StatusMediaInput`) | yes      | validated nested object; one of `url`/`base64` must be present — an empty `{}` is rejected with `400`                                                             | Media source wrapper                                                                                                                                                                                         |
| video.url      | string                      | no       | a non-empty string when `base64` is absent or empty; an empty `url` beside a non-empty `base64` is ignored (`base64` wins)                                        | Media source URL; redirect destinations blocked by SSRF protection are refused                                                                                                                               |
| video.base64   | string                      | no       | must be a non-empty string whenever `url` is absent **or** `base64` is present at all — `"base64": ""` is rejected with `400` even when a valid `url` is supplied | Base64-encoded media data                                                                                                                                                                                    |
| video.mimetype | string                      | no       | —                                                                                                                                                                 | Media MIME type; if omitted the service defaults to `video/mp4`                                                                                                                                              |
| recipients     | string[]                    | no       | 0–256 items, each matching `^((?!10)[1-9]\d{4,19}@c\.us\|\d+@lid)$`                                                                                               | JIDs of the contacts permitted to view the status (`statusJidList`). Required in practice on Baileys (it posts to exactly this allow-list). Leave it out on whatsapp-web.js, which refuses a list with `501` |
| caption        | string                      | no       | `@MaxLength(1024)`                                                                                                                                                | Optional caption                                                                                                                                                                                             |

The service resolves the media as `video.base64 || video.url || ''` — `base64` wins when both are supplied — and applies mimetype `video.mimetype ?? 'video/mp4'`.

```json
{
  "video": { "url": "https://example.com/clip.mp4", "mimetype": "video/quicktime" },
  "recipients": ["6281234567890@c.us"],
  "caption": "Watch this"
}
```

**Response** `201`

```json
{
  "statusId": "true_status@broadcast_3EB0...",
  "timestamp": "2026-06-25T08:30:00.000Z",
  "expiresAt": "2026-06-26T08:30:00.000Z"
}
```

Returns the engine `StatusResult` directly. POST default status is `201`.

**Recipient JIDs:** `@c.us` (regular phone) recipients are reliable. `@lid` (privacy-id) recipients are best-effort and unverified — prefer `@c.us` where the phone number is known. **Sender-side caveat:** the posting account's own phone may show a "waiting for this status update" notice; recipients view it normally.

**Errors:** `400` validation failure (unknown body field, an empty media wrapper, a JID not matching `@c.us`/`@lid` or a phone id whose digits can be no phone number written with its country code (a leading 0 or 10, fewer than 5 digits or more than 20), more than 256 recipients, or a caption over 1024 chars), or a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached, or (Baileys) no `recipients` or a privacy id among them with a leading 0 or more than 15 digits, or the post was blocked by a plugin · `401` missing/invalid API key · `403` key lacks `OPERATOR` role · `404` session not found / not connected · `409` conflict or engine not ready (retryable); a post cut short while it ran (a WhatsApp Web page reload on whatsapp-web.js, a connection replaced or stopped on Baileys) answers a `409` with no `code` that says it may or may not have been published, so check your status before posting it again (a retry with the same `Idempotency-Key` answers `IDEMPOTENCY_OUTCOME_UNKNOWN`) · `413` base64 or downloaded media over the media cap (see §6.3) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `500` engine error; on whatsapp-web.js, `ENGINE_PAGE_ERROR` with the name `StatusNotPosted` when WhatsApp Web reports that the post failed (`ERROR_NETWORK`, `ERROR_UPLOAD` or `ERROR_UNKNOWN`) · `501` on whatsapp-web.js, the request carries `recipients`: that engine cannot limit a status to a list of people, so nothing is posted (a keyed post frees its `Idempotency-Key`); leave `recipients` out there · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on Baileys, also when WhatsApp rate-limited the post (code 429: nothing was posted, and a keyed post frees its `Idempotency-Key`) or timed out a query it awaits (code 408: the outcome is not proven, and a keyed post keeps its `Idempotency-Key` taken), or the connection closed before the message was written (nothing was sent, and a keyed post frees its `Idempotency-Key`)

#### POST /api/sessions/:sessionId/status/send-voice

Post an audio status (story) as a **voice note**, from a URL or base64 payload. Baileys posts it to the `recipients` given, and requires them. whatsapp-web.js posts it to the account's status-privacy audience, and refuses a request that carries `recipients` with `501`.

> **Format matters.** WhatsApp plays a status voice note only when it is Ogg/Opus, and neither engine transcodes — bytes are sent as supplied. Convert first via `POST /api/sessions/:sessionId/media/convert/voice` (§6.4.15) and post the `base64` it returns. Sending another format produces a bubble that will not play.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                 |
| --------- | ------ | --------------------------- |
| sessionId | string | WhatsApp session identifier |

**Request body** — `SendVoiceStatusDto`

| Field           | Type                        | Required | Constraints                                                                                                | Description                                                                                                                                            |
| --------------- | --------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| audio           | object (`StatusMediaInput`) | yes      | validated nested object; one of `url`/`base64` must be present — an empty `{}` is rejected with `400`      | Media source wrapper                                                                                                                                   |
| audio.url       | string                      | no       | a non-empty string when `base64` is absent or empty; an empty `url` beside a non-empty `base64` is ignored | Media source URL; redirect destinations blocked by SSRF protection are refused                                                                         |
| audio.base64    | string                      | no       | must be a non-empty string whenever `url` is absent **or** `base64` is present at all                      | Base64-encoded media data                                                                                                                              |
| audio.mimetype  | string                      | no       | —                                                                                                          | Media MIME type; if omitted the service defaults to `audio/ogg; codecs=opus`                                                                           |
| recipients      | string[]                    | no       | 0–256 items, each matching `^((?!10)[1-9]\d{4,19}@c\.us\|\d+@lid)$`                                        | JIDs permitted to view the status (`statusJidList`). Required in practice on Baileys. Leave it out on whatsapp-web.js, which refuses a list with `501` |
| backgroundColor | string                      | no       | `^#[0-9A-Fa-f]{6}$`                                                                                        | Background colour rendered behind the voice-note bubble. Baileys only; whatsapp-web.js ignores it                                                      |

There is **no `caption`**: WhatsApp has nowhere to render one on a status voice note.

```json
{ "audio": { "base64": "T2dnUwACAAAA..." }, "recipients": ["6281234567890@c.us"] }
```

**Response** `201` — the engine `StatusResult`, identical in shape to the image/video variants.

**Read-back:** a voice status is listed with `"type": "voice"`. That member was added with this endpoint; before it, anything that was not an image or a video was reported as `text`.

**Errors:** `400` validation failure, neither `url` nor `base64` supplied, or a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached, or (Baileys) no `recipients` or a privacy id among them with a leading 0 or more than 15 digits, or the post was blocked by a plugin · `401` missing/invalid API key · `403` key lacks `OPERATOR` role · `404` session not found / not connected · `413` base64 or downloaded media exceeds `MEDIA_DOWNLOAD_MAX_BYTES` · `409` conflict or engine not ready (retryable); a post cut short while it ran (a WhatsApp Web page reload on whatsapp-web.js, a connection replaced or stopped on Baileys) answers a `409` with no `code` that says it may or may not have been published, so check your status before posting it again (a retry with the same `Idempotency-Key` answers `IDEMPOTENCY_OUTCOME_UNKNOWN`) · `422` the `Idempotency-Key` was already used for a different request (see [Idempotent sends](#idempotent-sends)) · `500` engine error; on whatsapp-web.js, `ENGINE_PAGE_ERROR` with the name `StatusNotPosted` when WhatsApp Web reports that the post failed (`ERROR_NETWORK`, `ERROR_UPLOAD` or `ERROR_UNKNOWN`) · `501` on whatsapp-web.js, the request carries `recipients`: that engine cannot limit a status to a list of people, so nothing is posted (a keyed post frees its `Idempotency-Key`); leave `recipients` out there · `503` a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on Baileys, also when WhatsApp rate-limited the post (code 429: nothing was posted, and a keyed post frees its `Idempotency-Key`) or timed out a query it awaits (code 408: the outcome is not proven, and a keyed post keeps its `Idempotency-Key` taken), or the connection closed before the message was written (nothing was sent, and a keyed post frees its `Idempotency-Key`)

#### DELETE /api/sessions/:sessionId/status/:id

Delete one of the session's own posted statuses.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                                                             |
| --------- | ------ | ----------------------------------------------------------------------- |
| sessionId | string | WhatsApp session identifier                                             |
| id        | string | Id of the status to delete (the `statusId` returned by a `send-*` call) |

**Response** `200`

```json
{ "message": "Status deleted successfully" }
```

The service returns `void`; the controller returns a fixed success object. DELETE default status is `200`.

Of a status posted before this session was linked, whatsapp-web.js knows only the contacts who viewed it. It is deleted for the status audience as it is set now: a contact taken out of that audience since the post keeps the status until it expires.

**Errors:** `401` missing/invalid API key · `403` key lacks `OPERATOR` role, or (whatsapp-web.js) the id is not one of the account's own statuses, or (Baileys) this session did not post the status in the last 24 hours, so its recipients are unknown (a status posted from the phone or from another node, or before this session's engine was last created, is refused too: a process restart, a session stop and start, and a reconnect the gateway runs itself, such as after a failed liveness check, each create a new one), or (Baileys) WhatsApp refused the revoke · `404` `Session {id} not found or not connected` · `409` conflict or engine not ready (retryable), or on Baileys the connection was replaced or stopped before WhatsApp confirmed the revoke, which may have been applied · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to revoke a status with, or none to record the audience of a status posted before the session was linked, so nothing was asked of WhatsApp · `503` the whatsapp-web.js page died mid-request, or WhatsApp Web did not answer within the request budget or reported that the revoke failed, so the revoke may not have completed; on whatsapp-web.js, also when the page's status bundle fails to load or stays pending for ten seconds: nothing was asked of WhatsApp; on Baileys, also when WhatsApp answers the revoke with a rate limit, a timeout or a server error (code 429, 408 or 5xx), or does not confirm it within 30 seconds, so it may have been applied

Safe to retry: revoking an already-revoked status converges. The status POST routes deliberately do
NOT answer `503` for the same failure, because whatsapp-web.js can throw after the request is on the
wire and a client replaying on `503` would publish the status a second time. They answer an opaque
`500` there, exactly as the message sends do.

### 6.4.8 Webhooks (management)

Webhooks are configured per session and managed under `/api/sessions/:sessionId/webhooks` (handled by `WebhookController`). Three cross-session endpoints live on `WebhooksListController`: `GET /api/webhooks` (list, **OPERATOR**), `GET /api/webhooks/delivery-failures` (dead-letter log, **ADMIN**) and `POST /api/webhooks/delivery-failures/redrive` (replay of that log, **ADMIN**). Every other route requires an API key with **OPERATOR** role or higher.

Two fields — `secret` and `headers` — are **write-only**: they are accepted on create/update but are never returned by any webhook route (the response DTO has no `@Expose` for them, so `fromEntity` drops them). `GET /api/infra/export-data` also omits both from its `webhooks` rows, so a backup no longer carries webhook credentials — a restored webhook comes back unsigned (`secret` null, `headers` `{}`) until you set them again. The `secret` is used to compute the `X-OpenWA-Signature: sha256=<hex>` HMAC-SHA256 header on deliveries.

The `events` array accepts these members plus the `*` wildcard: `message.received`, `message.sent`, `message.ack`, `message.receipt`, `message.failed`, `message.revoked`, `message.reaction`, `message.edited`, `session.status`, `session.qr`, `session.authenticated`, `session.disconnected`, `session.reconnect_loop`, `session.restriction`, `presence.update`, `event.response`, `poll.vote`, `chat.update`, `call.accepted`, `call.rejected`, `call.missed`, `group.join`, `group.leave`, `group.update`, `group.join_request`, `call.received`, `status.received`. All of them are actively dispatched by at least one engine — none is a reserved placeholder. Six are **Baileys only**, because whatsapp-web.js produces no callback behind them: `message.receipt` (whatsapp-web.js has no per-recipient receipt event), `presence.update` (its prerequisite `POST .../presence/subscribe` answers `501` there, so this one announces itself), `event.response` (accepted on subscribe and never fired) and `call.accepted` / `call.rejected` / `call.missed` (whatsapp-web.js has no call-outcome callback, so these three are accepted on subscribe and then simply never fire). `message.receipt` is the one event a `*` subscription does not receive: it fires once per recipient, so it must be named explicitly. `call.received` is dispatched by both engines but is not reliable on whatsapp-web.js: it fired there in a live test on 2026-09-17 and did not in one on 2026-08-10. See the per-event catalog below for engine scope.

#### GET /api/sessions/:sessionId/webhooks

List all webhooks for a session, ordered by `createdAt` descending.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                       |
| --------- | ------ | --------------------------------- |
| sessionId | string | Session ID to filter webhooks by. |

**Response** `200`

```json
[
  {
    "id": "f1e2d3c4-b5a6-7890-1234-567890abcdef",
    "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
    "url": "https://your-server.com/webhook",
    "events": ["message.received", "session.status"],
    "filters": null,
    "active": true,
    "retryCount": 3,
    "lastTriggeredAt": null,
    "createdAt": "2026-06-25T10:00:00.000Z",
    "updatedAt": "2026-06-25T10:00:00.000Z"
  }
]
```

Returns a bare array; empty array if the session has no webhooks. `secret` and `headers` are never included. Not paginated.

**Errors:** `401` missing/invalid API key · `403` insufficient role

#### GET /api/sessions/:sessionId/webhooks/:id

Get a single webhook by ID, scoped to the session.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type          | Description                                                                                                                                               |
| --------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| sessionId | string        | Session ID. The lookup is `WHERE { id, sessionId }`, so a webhook belonging to a different session resolves to `404` (no cross-session existence oracle). |
| id        | string (uuid) | Webhook ID.                                                                                                                                               |

**Response** `200`

```json
{
  "id": "f1e2d3c4-b5a6-7890-1234-567890abcdef",
  "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "url": "https://your-server.com/webhook",
  "events": ["message.received"],
  "filters": null,
  "active": true,
  "retryCount": 3,
  "lastTriggeredAt": "2026-06-25T11:30:00.000Z",
  "createdAt": "2026-06-25T10:00:00.000Z",
  "updatedAt": "2026-06-25T10:00:00.000Z"
}
```

**Errors:** `401` missing/invalid API key · `403` insufficient role · `404` webhook not found in this session (message `"Webhook with id '<id>' not found"`)

#### GET /api/webhooks

List webhooks visible to the calling API key, scoped to its allowed sessions.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped — derived from the authenticated key, not from any param/query

**Query parameters**

| Name     | Type             | Required | Default | Description                                                                                                                                                |
| -------- | ---------------- | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit`  | integer (1-1000) | No       | `1000`  | Max webhooks to return; oversized/non-finite values are clamped/fallback to the default window.                                                            |
| `offset` | integer          | No       | `0`     | Webhooks to skip for paging; negative/non-finite values resolve to `0`, and a value above `9007199254740991` is capped at it, which returns an empty page. |

**Response** `200`

```json
[
  {
    "id": "f1e2d3c4-b5a6-7890-1234-567890abcdef",
    "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
    "url": "https://your-server.com/webhook",
    "events": ["message.received"],
    "filters": null,
    "active": true,
    "retryCount": 3,
    "lastTriggeredAt": null,
    "createdAt": "2026-06-25T10:00:00.000Z",
    "updatedAt": "2026-06-25T10:00:00.000Z"
  }
]
```

Bare array, ordered by `createdAt` descending, bounded by `limit`/`offset`. If the calling key has a non-empty `allowedSessions` list, results are filtered to `WHERE sessionId IN (allowedSessions)`; a key with null/empty `allowedSessions` (e.g. an unrestricted ADMIN key) sees **all** webhooks. This is the cross-session list; the per-session list lives at `GET /api/sessions/:sessionId/webhooks`.

**Errors:** `401` missing/invalid API key · `403` insufficient role

#### GET /api/webhooks/delivery-failures

List webhook deliveries that exhausted their retries or were not sent (attempts 0), most recent first. A shed or shutdown-refused delivery is replayed by the outbox until its replay budget runs out; an oversize payload or a preflight failure on first dispatch is not replayed. This is the dead-letter trail referenced by §6.6 — a receiver outage longer than the retry window, an over-budget payload, or a blocked (SSRF-guarded) URL lands here instead of vanishing.

**Auth:** API key (ADMIN) · **Scope:** results are confined to the calling key's `allowedSessions`, so a session-restricted ADMIN key cannot read another session's rows via `sessionId`

**Query parameters**

| Name        | Type             | Required | Default | Description                                                                                                                                               |
| ----------- | ---------------- | -------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId` | string           | No       | —       | Narrow to one session. A value outside the key's `allowedSessions` returns `[]` (no cross-session existence oracle).                                      |
| `limit`     | integer (1-1000) | No       | `1000`  | Max records to return; oversized/non-finite values are clamped/fallback to the default window.                                                            |
| `offset`    | integer          | No       | `0`     | Records to skip for paging; negative/non-finite values resolve to `0`, and a value above `9007199254740991` is capped at it, which returns an empty page. |

**Response** `200`

```json
[
  {
    "id": "8c0b1f2e-3d4a-5b6c-7d8e-9f0a1b2c3d4e",
    "webhookId": "f1e2d3c4-b5a6-7890-1234-567890abcdef",
    "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
    "event": "message.received",
    "url": "https://your-server.com/webhook",
    "idempotencyKey": "msg_8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a_3EB0..._f1e2d3c4-b5a6-7890-1234-567890abcdef",
    "deliveryId": "dlv_0f8c1a2b-3c4d-5e6f-7a8b-9c0d1e2f3a4b",
    "attempts": 4,
    "lastStatusCode": 502,
    "lastError": "HTTP 502: Bad Gateway",
    "createdAt": "2026-06-25T11:59:00.000Z",
    "replayable": false
  }
]
```

Bare array of `WebhookDeliveryFailure` rows, ordered by `createdAt` descending. `lastStatusCode` is `null` when the failure was a network/timeout/SSRF error rather than a non-2xx response, and for a redirect: a 3xx answer is not followed (unless `WEBHOOK_SSRF_PROTECT=false` and `WEBHOOK_SSRF_REDIRECTS=true` are both set) and is recorded without its status, as `Destination address is not allowed` while `WEBHOOK_SSRF_PROTECT` is on; `idempotencyKey`/`deliveryId` let you correlate the lost event with your own receiver logs.

`replayable` is `true` when the row still holds the event data and its webhook still exists in the row's session. The event data itself is never returned. Only terminal rows (`attempts` > 0) recorded while `WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS` > 0 keep it, and only until that window passes; with the default `0` every row reads `false`. [`POST /api/webhooks/delivery-failures/redrive`](#post-apiwebhooksdelivery-failuresredrive) replays such a row while its webhook is active and subscribed to the event: a row of a disabled or unsubscribed webhook stays `replayable` and is taken once the webhook is switched back, and a row of a deleted webhook reads `false`.

A delivery shed because the dispatch queue was full, or refused during shutdown, is recorded here with `attempts: 0` while its outbox row stays pending, so the outbox sweep replays it. With the queue disabled, a delivery that shutdown interrupts while it waits out a retry backoff is recorded the same way (`attempts: 0`, `lastError` `ConcurrencyLimiter closed`) if the backoff ends within `WEBHOOK_SHUTDOWN_DRAIN_MS`, although its earlier attempts were sent and their responses are not in the row; one still asleep when the drain ends is only logged (`webhook_delivery_abandoned_shutdown`). Either way its outbox row stays pending, and the replay on the next start replaces or clears the row. Any delivery the receiver accepts with a `2xx`, inline or from a queued job, removes the rows filed under its idempotency key, so a replay that succeeds leaves none. A replay that exhausts its retries files a row carrying the real error and attempt count and only then removes the `attempts: 0` row, so the event stays on record throughout, across a restart or a lost queue job too. A replay that fails before sending (a payload over the size cap after the `webhook:before` hooks, or one that cannot be serialized) gives the `attempts: 0` row that reason instead. A replay that keeps failing files no second row. `openwa_webhook_delivery_failures_total` counts the original shed, and counts once more if a replay also exhausts its retries. It also counts each `message.receipt` dropped past the bound of its webhook (see Delivery semantics), which leaves no row here.

**Errors:** `401` missing/invalid API key · `403` key role below ADMIN

Queued deliveries retain their pre-hook outbox copy until the worker completes delivery or stores a terminal failure. The reconciler checks the current job before replaying, retires the row of a completed job without a replay for as long as the queue still keeps that job (completed jobs are kept for an hour, at most the 10,000 most recent), and keeps rows while Redis cannot be inspected. If failure persistence is unavailable after the replay budget is spent, it retries the storage handoff without another POST. This recovery boundary is best effort before the outbox row is created; receivers must still deduplicate repeated POSTs.

#### POST /api/webhooks/delivery-failures/redrive

Replay recorded webhook deliveries that still hold their event data, in one bounded batch, with the lowest attempt counts first, then oldest first. A row is replayable when it is terminal (`attempts` > 0; an `attempts: 0` row is the outbox's to replay) and was recorded while `WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS` > 0, until that window passes. With the default `0` nothing is kept and this call replays nothing.

Each replay reuses the row's stored `idempotencyKey` (sent as `X-OpenWA-Idempotency-Key`), so receivers can deduplicate a POST that timed out after processing. `webhook:before` hooks run again on the stored pre-hook data. Each row gets **one direct POST** inside the request, including when ordinary dispatch uses the queue. Success removes its row and closes any outbox copy the sweep still holds for that event, so the sweep does not send it again; another failure keeps it and raises its attempt count. A sweep replay of the same event already under way can still POST it again under the same key. Overlapping batches for disjoint sessions run concurrently up to the node concurrency limit, batches sharing a session serialize in arrival order, unscoped batches (`allowedSessions: null` without `sessionId`) run behind an exclusive barrier across all sessions, and excess queued requests are rejected with `503`. Graceful shutdown stops a batch at its next row and waits for the replays still running (at most four), including their `webhook:before` hooks, for at most `WEBHOOK_SHUTDOWN_DRAIN_MS`; each POST is bounded by `WEBHOOK_TIMEOUT`. Rows it did not reach stay for a later call, and a call queued behind it replays nothing. The audit log records counts without payload content.

Choose a batch limit that fits the client's timeout, especially for unavailable receivers. A client
timeout does not cancel the batch; inspect the failure log before retrying it.

**Auth:** API key (ADMIN) · **Scope:** rows are confined to the calling key's `allowedSessions`; the body's `sessionId` can only narrow that (passing a `sessionId` outside `allowedSessions` returns `403`). A row is replayed only to the webhook it was recorded for, and only while that webhook still belongs to the row's session.

**Request body** (every field optional; an empty body `{}` takes the eligible rows with the fewest attempts)

| Field       | Type            | Required | Validation                                   | Description                                                               |
| ----------- | --------------- | -------- | -------------------------------------------- | ------------------------------------------------------------------------- |
| `sessionId` | string          | no       | `@IsString`, `@MaxLength(128)`               | Only rows of this session.                                                |
| `webhookId` | string          | no       | `@IsString`, `@MaxLength(128)`               | Only rows of this webhook.                                                |
| `ids`       | string[]        | no       | `@IsArray`, `@ArrayMaxSize(500)`, each ≤ 128 | Only these failure rows (ids from `GET /api/webhooks/delivery-failures`). |
| `limit`     | integer (1-500) | no       | `@IsInt`, `@Min(1)`, `@Max(500)`             | Max rows replayed by this call. Defaults to `100`.                        |

**Response** `200`

```json
{
  "redriven": 3,
  "delivered": 3,
  "enqueued": 0,
  "failed": 0,
  "skipped": 0,
  "remaining": 0
}
```

`redriven` equals `delivered`; `enqueued` is retained for response compatibility and is always `0`. A row is excluded before applying the limit when it has `attempts: 0`, holds no event data, is past the retention window or out of scope, or its webhook is removed, disabled, unsubscribed from the event or no longer in the row's session. `skipped` counts selected rows cancelled by a hook or invalidated during the call. `skipped` also counts a row whose message has a delete or an edit that is still waiting to be stored: the row is left as it is and is not counted in `remaining`. Once the change is stored, an announced revoke (`message.revoked`) removes the row's event data (it is then listed with `replayable: false` and no call replays it), while a delete through the API or an edit may keep a changed copy (`replayable: true`). On more than one node that hold is known only to the node that keeps the change: a redrive another node answers replays such a row. `remaining` counts eligible rows in the same requested session, webhook and IDs after the call. A replay a hook cancels counts as an attempt on its row, like a failed one, and keeps its payload, so cancelled rows move behind rows with fewer attempts instead of leading every batch. Retry another batch only after resolving persistent failures or hook cancellations; `remaining > 0` alone does not mean another call will succeed.

**Errors:** `400` body fails validation · `401` missing/invalid API key · `403` key role below ADMIN, or `sessionId` outside `allowedSessions` · `503` redrive queue saturated

#### POST /api/sessions/:sessionId/webhooks

Create a webhook for the session.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                                                                                                                                   |
| --------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| sessionId | string | Session the webhook is scoped to; stored as `webhook.sessionId`. The session must exist — an unknown id is refused with `404` at create time. |

**Request body** — `CreateWebhookDto`

| Field      | Type                   | Required | Constraints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------- | ---------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| url        | string                 | yes      | `@IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })` (allows hostnames without a dot, e.g. `http://localhost:3000`), `@MaxCodePoints(2048)`; also run through the SSRF guard, which can reject with `400`.                                                                                                                                                                                                                                                                                                                                                  | Webhook URL to receive events.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| events     | string[]               | no       | `@IsArray`, `@ArrayMinSize(1)`, `@ArrayMaxSize(WEBHOOK_EVENTS.length + 1)`, `@IsIn([...WEBHOOK_EVENTS, '*'], { each: true })`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Event names to subscribe to (see allowed set above). Defaults to `["message.received"]` when omitted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| secret     | string                 | no       | `@IsString`, `@MinLength(16)`, `@MaxCodePoints(255)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | HMAC-SHA256 signing key. **Write-only** — never returned by a webhook route (not returned by `GET /api/infra/export-data` either). Used for `X-OpenWA-Signature`. Defaults to `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| headers    | Record<string,string>  | no       | `@IsHeaderMap()`: flat object (not array), ≤50 entries, names match `/^[A-Za-z0-9-]+$/` and are unique ignoring case, values are strings ≤1024 chars with no C0 control/DEL (CR/LF injection guard) and nothing above U+00FF (Latin-1 only).                                                                                                                                                                                                                                                                                                                                                  | Custom headers added to deliveries. **Write-only** — never returned by a webhook route (not returned by `GET /api/infra/export-data` either). At delivery, `content-type`, `user-agent` and `x-openwa-*` names are stripped, and so are the connection-level names the HTTP client owns: `connection`, `content-length`, `expect`, `keep-alive`, `te`, `trailer`, `transfer-encoding` and `upgrade`. Defaults to `{}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| filters    | WebhookFilters \| null | no       | `@IsValidWebhookFilters()`, i.e. `{ conditions: [...] }`; each condition `{ field, operator('is'\|'isNot'\|'contains'\|'equals'), value(string\|string[]\|boolean), caseSensitive?:boolean }`; bounds: max 20 conditions, 100 values/condition, 128-char id/idArray values, 1000-char text values. Message fields: `sender`, `recipient`, `chatId`, `body`, `type`, `isGroup`, `kind`, `fromMe`, `hasMedia`, `mentions`. An id-valued condition accepts a bare phone number, but a group must be written as its full `<id>@g.us` JID: bare digits canonicalise to `@c.us` and match no group. | Optional AND pre-filter; **all** conditions must match for the webhook to fire. Omit/null = fire on every subscribed event. Defaults to `null`. ⚠️ A condition whose field is DEFINED for the event family but absent from that event's payload does not scope the event, it decides it outright: an `is`, `contains` or `equals` condition cannot match and suppresses the event, while an `isNot` condition passes it, and so does a boolean field compared with `false`, because an absent boolean reads as `false` (a field with no definition for the family is skipped instead). `message.ack`/`message.failed` carry `{ id, messageId, status, ack, chatId? }` and `message.reaction` carries `{ messageId, chatId, reaction, senderId }`, none of which has a sender or body, so a `sender` `is` filter silently drops all three and a `sender` `isNot` filter delivers all three. The `chatId` on an ack or failure is the conversation the acked message belongs to, present whenever the engine's update names the chat (both engines do on the live path), so `chatId` and `kind` conditions scope acks and failures to that chat; on a payload without it the generic absent-field rule above applies. Scope the subscription with `events[]` rather than relying on a filter to be inert. Set `LOG_LEVEL=debug` to see each suppression and the payload fields that were available. |
| retryCount | number (int)           | no       | `@IsInt`, `@Min(0)`, `@Max(5)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Total delivery attempts per event, including the first: `0` and `1` both mean a single attempt with no retry. An event that exhausts them is recorded in `GET /api/webhooks/delivery-failures`; the webhook stays active. Defaults to `3`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

```json
{
  "url": "https://your-server.com/webhook",
  "events": ["message.received", "session.status"],
  "secret": "your-webhook-signing-secret",
  "headers": { "X-Custom-Header": "value" },
  "filters": {
    "conditions": [
      { "field": "sender", "operator": "is", "value": ["1234567890@c.us"] },
      { "field": "body", "operator": "contains", "value": "invoice" }
    ]
  },
  "retryCount": 3
}
```

**Response** `201`

```json
{
  "id": "f1e2d3c4-b5a6-7890-1234-567890abcdef",
  "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "url": "https://your-server.com/webhook",
  "events": ["message.received", "session.status"],
  "filters": {
    "conditions": [
      { "field": "sender", "operator": "is", "value": ["1234567890@c.us"] },
      { "field": "body", "operator": "contains", "value": "invoice" }
    ]
  },
  "active": true,
  "retryCount": 3,
  "lastTriggeredAt": null,
  "createdAt": "2026-06-25T10:00:00.000Z",
  "updatedAt": "2026-06-25T10:00:00.000Z"
}
```

`secret` and `headers` are deliberately excluded from the response. `active` defaults to `true`, `lastTriggeredAt` is `null` on create.

**Errors:** `400` validation failure, unknown body field (whitelist), URL rejection (SSRF guard, or embedded credentials in the URL), or the per-session webhook limit (`WEBHOOK_MAX_PER_SESSION`, default 16 — delete an existing webhook before registering another; webhooks already above the cap are grandfathered and keep working) · `401` missing/invalid API key · `403` insufficient role · `404` session not found (message `"Session with id '<id>' not found"`)

#### PUT /api/sessions/:sessionId/webhooks/:id

Update a webhook. Partial — only fields present in the body are changed.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type          | Description                                                                                        |
| --------- | ------------- | -------------------------------------------------------------------------------------------------- |
| sessionId | string        | Session scope; the webhook is looked up by `(sessionId, id)` first → `404` if not in this session. |
| id        | string (uuid) | Webhook ID.                                                                                        |

**Request body** — `UpdateWebhookDto` (all fields optional; only fields where the value is not `undefined` are applied)

| Field      | Type                   | Required | Constraints                                                                                                                                                                                                                                                 | Description                                                                   |
| ---------- | ---------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| url        | string                 | no       | omit to skip (explicit `null` → `400`), `@IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })`, `@MaxCodePoints(2048)`; re-runs the credential and SSRF checks only when it differs from the stored URL → `400` if blocked. | New URL.                                                                      |
| events     | string[]               | no       | omit to skip (explicit `null` → `400`), `@IsArray`, `@ArrayMinSize(1)`, `@ArrayMaxSize(WEBHOOK_EVENTS.length + 1)`, `@IsIn([...WEBHOOK_EVENTS, '*'], { each: true })`                                                                                       | Same allowed set as create (incl. `*`).                                       |
| secret     | string \| null         | no       | `@IsOptional`, `@IsString`, `@MinLength(16)` (skipped for `""`, which clears it), `@MaxCodePoints(255)`                                                                                                                                                     | **Write-only.** An empty string is normalized to `null`, which disables HMAC. |
| headers    | Record<string,string>  | no       | omit to skip (explicit `null` → `400`), `@IsHeaderMap()` (same constraints as create)                                                                                                                                                                       | **Write-only.** Replaces existing headers wholesale when provided.            |
| filters    | WebhookFilters \| null | no       | `@IsOptional`, `@IsValidWebhookFilters()`; id/idArray values at most 128 characters                                                                                                                                                                         | Set to `null` or `{ conditions: [] }` to clear filters.                       |
| active     | boolean                | no       | omit to skip (explicit `null` → `400`), `@IsBoolean`                                                                                                                                                                                                        | Enable/disable the webhook. (Present only on update, not create.)             |
| retryCount | number (int)           | no       | omit to skip (explicit `null` → `400`), `@IsInt`, `@Min(0)`, `@Max(5)`                                                                                                                                                                                      | Total delivery attempts per event, including the first.                       |

A `null` `secret` clears it like `""`, and a `null` `filters` clears the filters; every other field answers `400` for `null`.

```json
{
  "events": ["*"],
  "active": false,
  "retryCount": 5,
  "filters": null
}
```

**Response** `200`

```json
{
  "id": "f1e2d3c4-b5a6-7890-1234-567890abcdef",
  "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "url": "https://your-server.com/webhook",
  "events": ["*"],
  "filters": null,
  "active": false,
  "retryCount": 5,
  "lastTriggeredAt": null,
  "createdAt": "2026-06-25T10:00:00.000Z",
  "updatedAt": "2026-06-25T12:00:00.000Z"
}
```

Returns the saved entity; `secret` and `headers` excluded.

**Errors:** `400` validation failure, unknown body field (whitelist), or URL rejection (SSRF guard, or embedded credentials in the URL) · `401` missing/invalid API key · `403` insufficient role · `404` webhook not found in this session

#### POST /api/sessions/:sessionId/webhooks/:id/test

Send a synthetic test payload to the webhook URL and report the result. No request body.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type          | Description                                                    |
| --------- | ------------- | -------------------------------------------------------------- |
| sessionId | string        | Session scope; looked up first → `404` if not in this session. |
| id        | string (uuid) | Webhook ID.                                                    |

**Response** `200`

```json
{ "success": true, "statusCode": 200 }
```

On a reachable endpoint the response is `{ success: <response.ok>, statusCode: <response.status> }` — so a non-2xx target returns `200` HTTP with `success: false` and the target's `statusCode`, except a redirect: a 3xx answer is not followed (unless `WEBHOOK_SSRF_PROTECT=false` and `WEBHOOK_SSRF_REDIRECTS=true` are both set) and returns `success: false` with an `error` (`Destination address is not allowed` while `WEBHOOK_SSRF_PROTECT` is on) and no `statusCode`. On an SSRF/timeout/network error the response is `{ "success": false, "error": "<message>" }`. The endpoint never throws on delivery failure; the failure is reflected in the body, not the HTTP status. The test POST sends `{ "event": "test", ... }` with headers `Content-Type`, `User-Agent: OpenWA-Webhook/1.0.0`, `X-OpenWA-Event: test`, `X-OpenWA-Idempotency-Key`, `X-OpenWA-Delivery-Id`, `X-OpenWA-Retry-Count: 0`, and `X-OpenWA-Signature` when a secret is set. Timeout defaults to 10000 ms (`webhook.timeout` config).

Every test call carries a fresh `X-OpenWA-Idempotency-Key` (`test_<deliveryId>_<webhookId>`), so a receiver that dedups on it runs its handler for each test.

**Errors:** `401` missing/invalid API key · `403` insufficient role · `404` webhook not found in this session

#### DELETE /api/sessions/:sessionId/webhooks/:id

Delete a webhook, scoped to the session.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type          | Description                                                    |
| --------- | ------------- | -------------------------------------------------------------- |
| sessionId | string        | Session scope; looked up first → `404` if not in this session. |
| id        | string (uuid) | Webhook ID.                                                    |

**Response** `204`

No content (empty body; explicit `@HttpCode(204)`).

**Errors:** `401` missing/invalid API key · `403` insufficient role · `404` webhook not found in this session

### 6.4.9 API Keys

API keys are managed under `/api/auth/api-keys`. All management routes require an **ADMIN** key without a session or chat scope and with `apikeys:manage` available. A capability-restricted ADMIN may still list and manage keys, within its own limits. On create, the server unions the caller's `deniedPermissions` into the new key and gives it the caller's `allowedIps` and `expiresAt` when the request names none; a caller whose own list holds more than 2000 entries must name `allowedIps`, or the create answers `400`. A caller with an IP list accepts only a list each of whose entries lies within an entry of its own, and a caller that expires only the same or an earlier expiry; any other list or a later expiry is refused with `403`. A caller without an IP list or an expiry does not limit that field. On update, revoke and delete, the target must already block everything the caller blocks, carry an IP list each of whose entries lies within an entry of the caller's `allowedIps` when the caller has a list, and expire no later than the caller when the caller expires; an update must also leave the key within those limits. Anything else is refused with `403`, as is a change to the caller's own blocklist, and a wider IP list or a later expiry for the caller itself. A key may revoke or delete itself. Thus a delegated admin cannot grant a capability it lacks, cannot reach past its own IP list or expiry through a key it manages, and cannot remove a key less limited than itself. An ADMIN key that blocks no capability is not limited this way: its `allowedIps` and `expiresAt` govern where and until when it works, not which keys it manages. The dashboard shows inherited restrictions selected and locked, and offers Edit, Revoke and Delete only on keys that block everything the caller blocks and stay within the caller's IP list and expiry (plus Revoke and Delete on the caller's own key), and its key forms hold back a list or expiry past the caller's own. The plaintext key string is returned **only once**, at creation. Validation of the caller's own key lives at `POST /api/auth/validate` and remains an explicit capability-agnostic self-check; normal IP validation still applies.

There is no rotate route: rotate a key by creating a new one, moving its clients to it, then revoking the old one with `POST /api/auth/api-keys/:id/revoke`.

#### GET /api/auth/api-keys

List all API keys, newest first. The plaintext key is never returned. A key seeded from `API_MASTER_KEY` lists `keyPrefix` as the fixed text `(master key)`; one seeded by an earlier release lists its first 12 characters.

**Auth:** API key (ADMIN)

**Response** `200`

Bare JSON array (no envelope), ordered by `createdAt` DESC. Null array/date fields are omitted. A key stored with an expiry that cannot be read as a date reports `expiresAt` as `1970-01-01T00:00:00.000Z` here and in every other key response, and is refused as expired; give it a new expiry with `PUT /api/auth/api-keys/:id`.

```json
[
  {
    "id": "3f2a1c9e-1b2d-4a5f-9c8e-aa11bb22cc33",
    "name": "Production Bot",
    "keyPrefix": "owa_k1_a1b2c",
    "role": "operator",
    "allowedIps": ["192.168.1.1", "10.0.0.0/8"],
    "allowedSessions": ["session-uuid-1"],
    "isActive": true,
    "expiresAt": "2027-12-31T23:59:59.000Z",
    "lastUsedAt": "2026-06-25T08:14:00.000Z",
    "usageCount": 42,
    "createdAt": "2026-06-01T10:00:00.000Z"
  }
]
```

**Errors:** `401` missing/invalid `X-API-Key` · `403` key role below ADMIN, or the key is session-scoped or restricted with `allowedChats`

#### GET /api/auth/api-keys/:id

Get a single API key's details by id. No plaintext key.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type          | Description                                         |
| ---- | ------------- | --------------------------------------------------- |
| `id` | string (uuid) | API key id. Opaque resource id, not session-scoped. |

**Response** `200`

```json
{
  "id": "3f2a1c9e-1b2d-4a5f-9c8e-aa11bb22cc33",
  "name": "Production Bot",
  "keyPrefix": "owa_k1_a1b2c",
  "role": "operator",
  "allowedIps": ["192.168.1.1", "10.0.0.0/8"],
  "allowedSessions": ["session-uuid-1"],
  "isActive": true,
  "expiresAt": "2027-12-31T23:59:59.000Z",
  "lastUsedAt": "2026-06-25T08:14:00.000Z",
  "usageCount": 42,
  "createdAt": "2026-06-01T10:00:00.000Z"
}
```

**Errors:** `401` missing/invalid key · `403` key role below ADMIN, or the key is session-scoped or restricted with `allowedChats` · `404` `"API key with id '<id>' not found"`

#### POST /api/auth/api-keys

Create a new API key; returns the full plaintext key exactly once.

**Auth:** API key (ADMIN)

**Request body** — `CreateApiKeyDto`

| Field               | Type                                   | Required | Constraints                                                                                                                                                  | Description                                                                       |
| ------------------- | -------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `name`              | string                                 | yes      | length 3–100                                                                                                                                                 | Friendly name for the key.                                                        |
| `role`              | enum `admin` \| `operator` \| `viewer` | no       | `@IsEnum`                                                                                                                                                    | Defaults to `operator` when omitted.                                              |
| `allowedIps`        | string[]                               | no       | each entry a valid **IPv4** address or IPv4 CIDR `/0-32`; IPv6 rejected; at most 2000                                                                        | IP whitelist (IPv4-only by design).                                               |
| `allowedSessions`   | string[]                               | no       | each `@IsString`, `@ArrayUnique`; each entry non-empty, no surrounding whitespace, no comma; at most 2000                                                    | Session IDs this key may access.                                                  |
| `allowedChats`      | string[]                               | no       | unique entries, each a group `<id>@g.us`, a contact `<phone>@c.us` / `<lid>@lid`, or a bare phone number; at most 2000                                       | Chat IDs this key may reach (see [Roles & Authorization](#roles--authorization)). |
| `deniedPermissions` | string[]                               | no       | unique entries from the capability vocabulary (see [Roles & Authorization](#roles--authorization))                                                           | Capabilities this key may NOT use.                                                |
| `expiresAt`         | string (ISO 8601 date)                 | no       | `@IsDateString`, and must parse as a date: an ISO week, ordinal or basic form such as `2026-W40-1` is refused with `400 "expiresAt is not a parseable date"` | Stored as a `Date`.                                                               |

```json
{
  "name": "Production Bot",
  "role": "operator",
  "allowedIps": ["192.168.1.1", "10.0.0.0/8"],
  "allowedSessions": ["session-uuid-1"],
  "expiresAt": "2027-12-31T23:59:59Z"
}
```

**Response** `201` — `ApiKeyCreatedResponseDto`

Same shape as the read DTO **plus** an `apiKey` field carrying the full plaintext key `owa_k1_<64 hex>`. This is the **only** time the plaintext key is returned. `keyPrefix` is the first 12 chars; `usageCount` starts at `0`, `isActive` is `true`. Null `allowedIps`/`allowedSessions`/`expiresAt`/`lastUsedAt` are omitted.

```json
{
  "id": "3f2a1c9e-1b2d-4a5f-9c8e-aa11bb22cc33",
  "name": "Production Bot",
  "keyPrefix": "owa_k1_01234",
  "role": "operator",
  "allowedIps": ["192.168.1.1", "10.0.0.0/8"],
  "allowedSessions": ["session-uuid-1"],
  "isActive": true,
  "expiresAt": "2027-12-31T23:59:59.000Z",
  "usageCount": 0,
  "createdAt": "2026-06-25T09:30:00.000Z",
  "apiKey": "owa_k1_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

**Errors:** `400` validation (bad `name` length, invalid `role` enum, non-IPv4 `allowedIps` entry, more than 2000 `allowedIps`, `allowedSessions` or `allowedChats` entries, bad `expiresAt`, or any non-whitelisted body field), or no `allowedIps` from a key with blocked capabilities whose own list holds more than 2000 entries · `401` missing/invalid key · `403` key role below ADMIN, or the key is session-scoped or restricted with `allowedChats`, or the key has blocked capabilities and either an IP list while the request names an `allowedIps` entry that lies within none of its entries, or an expiry while the request names a later `expiresAt`

#### PUT /api/auth/api-keys/:id

Update mutable fields of an API key. `isActive` is **not** updatable here — use the revoke route to deactivate.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type          | Description |
| ---- | ------------- | ----------- |
| `id` | string (uuid) | API key id. |

**Request body** — `UpdateApiKeyDto`

| Field               | Type                                   | Required | Constraints                                                                                               | Description                                                                                              |
| ------------------- | -------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `name`              | string                                 | no       | length 3–100                                                                                              | Applied only if truthy.                                                                                  |
| `role`              | enum `admin` \| `operator` \| `viewer` | no       | `@IsEnum`                                                                                                 | Applied only if truthy.                                                                                  |
| `allowedIps`        | string[]                               | no       | IPv4 address / CIDR only; at most 2000                                                                    | Applied if not `undefined` (can be set to `[]` to clear).                                                |
| `allowedSessions`   | string[]                               | no       | each `@IsString`, `@ArrayUnique`; each entry non-empty, no surrounding whitespace, no comma; at most 2000 | Applied if not `undefined`.                                                                              |
| `allowedChats`      | string[]                               | no       | same as create                                                                                            | Applied if not `undefined` (`[]` clears it, making the key unrestricted).                                |
| `deniedPermissions` | string[]                               | no       | same as create                                                                                            | Applied if not `undefined` (`[]` clears the blocklist, blocking nothing again).                          |
| `expiresAt`         | string (ISO 8601 date) \| null         | no       | `@IsDateString`, and must parse as a date (same as create)                                                | Applied if not `undefined`; `null` clears the expiry (an empty string fails `@IsDateString` with `400`). |

```json
{
  "name": "Renamed Bot",
  "role": "viewer",
  "allowedIps": ["203.0.113.5"],
  "expiresAt": "2028-01-01T00:00:00Z"
}
```

**Response** `200` — `ApiKeyResponseDto`

Returns the updated key (no plaintext).

```json
{
  "id": "3f2a1c9e-1b2d-4a5f-9c8e-aa11bb22cc33",
  "name": "Renamed Bot",
  "keyPrefix": "owa_k1_a1b2c",
  "role": "viewer",
  "allowedIps": ["203.0.113.5"],
  "isActive": true,
  "expiresAt": "2028-01-01T00:00:00.000Z",
  "usageCount": 42,
  "createdAt": "2026-06-01T10:00:00.000Z"
}
```

**Errors:** `400` validation (incl. `forbidNonWhitelisted` for unknown fields such as `isActive`, and more than 2000 `allowedIps`, `allowedSessions` or `allowedChats` entries), or an `expiresAt` that does not parse as a date · `401` missing/invalid key · `403` key role below ADMIN, or the key is session-scoped or restricted with `allowedChats`, or the key has blocked capabilities and the target lacks one of them, the change would drop one, or it changes the caller's own list, or the target or the change reaches outside the caller's `allowedIps` or past its `expiresAt` · `404` not found · `409` change would remove the last usable admin key, or no other usable admin key lasts at least as long

#### POST /api/auth/api-keys/:id/revoke

Revoke (deactivate) an API key without deleting it. No request body required.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type          | Description |
| ---- | ------------- | ----------- |
| `id` | string (uuid) | API key id. |

**Response** `200` — `ApiKeyResponseDto`

Sets `isActive` to `false` and returns the key with explicit HTTP `200`. After revoke, the key fails validation with `401 "API key is revoked"`.

```json
{
  "id": "3f2a1c9e-1b2d-4a5f-9c8e-aa11bb22cc33",
  "name": "Production Bot",
  "keyPrefix": "owa_k1_a1b2c",
  "role": "operator",
  "isActive": false,
  "usageCount": 42,
  "createdAt": "2026-06-01T10:00:00.000Z"
}
```

**Errors:** `401` missing/invalid key · `403` key role below ADMIN, or the key is session-scoped or restricted with `allowedChats`, or the key has blocked capabilities and the target, other than the caller itself, does not carry all of the caller's limits (blocked capabilities, `allowedIps`, `expiresAt`) · `404` not found · `409` target is the last usable admin key, or no other usable admin key lasts at least as long

#### DELETE /api/auth/api-keys/:id

Permanently delete an API key (hard delete). Also drops any un-flushed usage accumulator.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type          | Description |
| ---- | ------------- | ----------- |
| `id` | string (uuid) | API key id. |

**Response** `204`

`@HttpCode(204)` — no response body.

**Errors:** `401` missing/invalid key · `403` key role below ADMIN, or the key is session-scoped or restricted with `allowedChats`, or the key has blocked capabilities and the target, other than the caller itself, does not carry all of the caller's limits (blocked capabilities, `allowedIps`, `expiresAt`) · `404` `"API key with id '<id>' not found"` · `409` target is the last usable admin key, or no other usable admin key lasts at least as long

#### POST /api/auth/validate

Validate the supplied `X-API-Key` and report its validity, its role, and the engine the gateway runs.

**Auth:** API key (any valid role — VIEWER+)

The key is read from the `X-API-Key` header, not the body; send an empty body. This route sits behind the global guard (it is not `@Public`), so a missing/invalid/revoked/expired key is rejected with `401` at the guard before the handler runs, and a key refused by its `allowedIps` with `403`. On success it returns the caller's role and `engineType`, the engine the process resolved at boot (`whatsapp-web.js` or `baileys`). The engine is reported to every role because `GET /api/infra/engines/current` is ADMIN-only. It also returns `scoped`, true when the key is restricted to selected sessions (a non-empty `allowedSessions`). A key restricted with `allowedChats` is refused with `403 "API key is restricted to selected chats"`: the route is not open to a chat-scoped key.

**Response** `200`

```json
{ "valid": true, "role": "operator", "engineType": "whatsapp-web.js", "scoped": false }
```

**Errors:** `401` missing/invalid/revoked/expired key (raised by the global guard before the handler); `403` a key refused by its `allowedIps` (blocked or undeterminable client IP), or one restricted with `allowedChats`

> Implemented by `AuthValidateController` (`@Controller('auth')`), sharing the same `/api/auth` base.

#### POST /api/auth/session

Exchange an API key header (`X-API-Key` or `Authorization: Bearer`) for an opaque server-side browser session stored in `main.sqlite` (`browser_sessions`), setting the `openwa_session` `HttpOnly; SameSite=Strict` cookie (with `Secure` when `DASHBOARD_SESSION_COOKIE_SECURE=true`, or, while it is unset, when the request carries `X-Forwarded-Proto: https` from a `TRUSTED_PROXIES` peer; the first sign-in forwarded as `https` by a proxy not in `TRUSTED_PROXIES`, while the override is unset, logs one warning that its cookie was issued without `Secure`: add the proxy to `TRUSTED_PROXIES` or set `DASHBOARD_SESSION_COOKIE_SECURE=true`). Lifetime defaults to 12 hours (`DASHBOARD_SESSION_TTL_MS`). Each session issued writes a `browser_session_created` audit row naming the key, client IP and user agent; a live session the request's existing cookie still held is revoked first and recorded as `browser_session_ended` under its own key.

**Auth:** API key header only (any valid role, VIEWER+). Cookie authentication is not accepted on this exchange route, and a key restricted with `allowedChats` is refused with `403`. Non-safe cookie-authenticated requests on other routes require `X-Requested-With: OpenWA-Dashboard` and same-origin `Sec-Fetch-Site`/`Origin` verification.

**Response** `200` (`BrowserSessionResponseDto`)

```json
{
  "valid": true,
  "role": "operator",
  "engineType": "baileys",
  "scoped": false,
  "apiKeyId": "550e8400-e29b-41d4-a716-446655440000"
}
```

**Errors:** `401` missing, invalid, revoked, or expired API key header · `403` key refused by `allowedIps` or restricted with `allowedChats`

#### GET /api/auth/session

Validate the active `openwa_session` cookie (or API key header) and return the bound key's live role, scope, `engineType`, and `apiKeyId`. Re-validates the underlying `api_keys` row, IP allow-list, and scopes on every call.

**Auth:** Browser session cookie (`openwa_session`) or API key (any valid role, VIEWER+)

**Response** `200` (`BrowserSessionResponseDto`)

```json
{
  "valid": true,
  "role": "operator",
  "engineType": "baileys",
  "scoped": false,
  "apiKeyId": "550e8400-e29b-41d4-a716-446655440000"
}
```

**Errors:** `401` missing, expired, or revoked browser session or API key · `403` bound key refused by `allowedIps` or restricted with `allowedChats`

The dashboard asks this route on every start to learn whether it is signed in. A request that carries no API key header and no `openwa_session` cookie gets the same `401` but writes no `api_key_auth_failed` audit row and is not counted against the client's unauthenticated audit budget (`@SignedOutProbe()`). A presented key or cookie that is rejected is recorded as on any other route.

#### DELETE /api/auth/session

Revoke the current browser session in `browser_sessions` (when a valid `openwa_session` cookie is present) and clear the `openwa_session` cookie. Active WebSocket connections authenticated by that browser session are evicted. When an `openwa_session` cookie is present, the route enforces the same CSRF check (`X-Requested-With: OpenWA-Dashboard` plus `Sec-Fetch-Site`/`Origin` verification) before revoking the session; requests without a cookie stay idempotent and clear the cookie. A session this call revokes writes a `browser_session_ended` audit row under the key it belonged to; a cookie already revoked, or unknown, writes none.

**Auth:** public (`@Public()`)

**Response** `200` (`BrowserSessionLogoutResponseDto`)

```json
{ "ok": true }
```

**Errors:** `403` CSRF check failed for a cookie-authenticated logout request

> Implemented by `BrowserSessionController` (`@Controller('auth')`).

### 6.4.10 System (Health, Metrics, Stats, Settings, Audit)

System endpoints expose operational status, Prometheus metrics, aggregate statistics, runtime settings, and the audit log. Health and metrics use non-standard auth (public / Bearer token); stats, settings and audit use the API key, with several routes gated to `ADMIN`.

#### GET /api/health

Basic health check returning status and the current timestamp, and the running app version to an authenticated caller.

**Auth:** public — the check itself needs no credentials, so uptime probes keep working. The `version` field is added only when the request carries a valid API key (`X-API-Key` header or `Authorization: Bearer`); an absent or invalid key still answers `200` without it.

**Response** `200`

```json
{ "status": "ok", "timestamp": "2026-06-25T12:34:56.789Z", "version": "0.7.3" }
```

Notes: `timestamp` is an ISO-8601 string (`new Date().toISOString()`). `version` is read from `package.json` at module load and present only on an authenticated request. That keeps the version out of anonymous health answers; it does not make it private where the gateway serves the dashboard (the image default), because the sign-in page and the public bundle show the version the dashboard was built from, nor where Swagger UI is on (`ENABLE_SWAGGER`; off by default under `NODE_ENV=production`), which publishes it as the API version. To keep the version from anonymous callers altogether, set `SERVE_DASHBOARD=false` and leave Swagger off. Exempt from rate limiting (`@SkipThrottle`).

#### GET /api/health/live

Kubernetes liveness probe — returns a deliberately static body reflecting only process liveness; it does NOT probe dependencies.

**Auth:** public

**Response** `200`

```json
{ "status": "ok" }
```

Notes: always `{ "status": "ok" }`. Intentionally static so a transient dependency outage does not trigger a pod kill. The handler never returns a non-200.

#### GET /api/health/ready

Readiness probe — verifies the `main` (auth/audit) and `data` TypeORM datasources respond to `SELECT 1` (each bounded to a 3000 ms timeout) and reports `503` while the app is draining/shutting down.

**Auth:** public

**Response** `200`

```json
{
  "status": "ok",
  "details": {
    "mainDatabase": { "status": "up" },
    "dataDatabase": { "status": "up" }
  }
}
```

**Errors:** `503` — either datasource fails or exceeds its 3 s `SELECT 1` timeout, or the app is shutting down. The handler throws `ServiceUnavailableException` with the `{ status, details }` object, and NestJS sends that object as the whole body (no `statusCode`/`message`/`error` wrapper):

```json
{
  "status": "error",
  "details": { "mainDatabase": { "status": "up" }, "dataDatabase": { "status": "down" } }
}
```

During shutdown the `details` instead read `{ "shutdown": { "status": "draining" } }`, and that check is made on every request. The two probes run in parallel; requests that arrive while they run share them, and their verdict (up or down) answers the requests of the next second, so a burst of callers costs each database one `SELECT 1` a second. A SQLite data restore, which holds every other statement on the data connection, does not hold this one: it reads no table and answers while the restore runs. There is no `health/detailed` route.

#### GET /api/metrics

Prometheus exposition scrape of OpenWA process + session + message metrics; gated by a `METRICS_TOKEN` bearer (disabled when the token is unset).

**Auth:** Bearer METRICS_TOKEN — `Authorization: Bearer <METRICS_TOKEN>`. This route is `@Public()` (it bypasses the `X-API-Key` guard); access is instead validated inside the service with a constant-time compare. The `Bearer ` prefix is stripped case-insensitively. Published in the OpenAPI spec under the `metrics-bearer` security scheme.

**Response** `200`

Content-Type `text/plain` with the parameters `version=0.0.4` and `charset=utf-8` (the gateway sends `text/plain; charset=utf-8; version=0.0.4`; parameter order is not significant, so do not compare the header as a string), `Cache-Control: no-store`. Raw text (no JSON envelope):

When the data database cannot be read the database-derived series (`openwa_sessions*`,
`openwa_messages*`) are OMITTED rather than reported as zero — a zero would fire an alert
claiming every session had dropped. `openwa_stats_available` is what tells the two cases apart,
so alert on it rather than reading a missing series as zero. A scrape waits at most 2 seconds for
that read and serves the last result it kept, up to 5 minutes after that read started, when it is late; the series are omitted when
the read failed (which also discards the kept result) or no result is that recent, so a database that stalls costs those series and not the
rest of the scrape. `docs/10` lists every series.

```
# HELP openwa_up 1 if the OpenWA process is running
# TYPE openwa_up gauge
openwa_up 1
# TYPE openwa_process_uptime_seconds gauge
openwa_process_uptime_seconds 3600
# TYPE openwa_process_resident_memory_bytes gauge
openwa_process_resident_memory_bytes 187432960
# TYPE openwa_process_heap_used_bytes gauge
openwa_process_heap_used_bytes 64512000
# TYPE openwa_stats_available gauge
openwa_stats_available 1
# TYPE openwa_sessions_total gauge
openwa_sessions_total 3
# TYPE openwa_sessions_active gauge
openwa_sessions_active 2
# TYPE openwa_sessions gauge
openwa_sessions{status="ready"} 2
openwa_sessions{status="disconnected"} 1
# TYPE openwa_messages_total gauge
openwa_messages_total{direction="outgoing"} 1280
openwa_messages_total{direction="incoming"} 940
# TYPE openwa_messages_failed_total gauge
openwa_messages_failed_total 4
```

Values come from `StatsService.getOverview()` plus `process.memoryUsage()`/`process.uptime()`. The render is memoized for 5000 ms to avoid re-running the overview query on every scrape, and `getOverview()` is itself memoized for `STATS_CACHE_TTL_MS` (default 30 s), so the database-derived series and `openwa_stats_available` can trail the data database by up to `STATS_CACHE_TTL_MS` + 5 s plus the time the overview query takes (the memo TTL counts from when the query completes), or by up to 5 minutes plus `STATS_CACHE_TTL_MS` when the database stops answering and the last kept result stands in for the late read.

**Errors:** `401` — `METRICS_TOKEN` is configured but the bearer is missing or does not match (`{ "statusCode": 401, "message": "Invalid metrics token", "error": "Unauthorized" }`) · `404` — `METRICS_TOKEN` is unset/blank, so the endpoint is disabled (`{ "statusCode": 404, "message": "Metrics endpoint is disabled (set METRICS_TOKEN to enable)", "error": "Not Found" }`) · `429`: 10 failed token attempts from one client within a minute; only failures count, and the block lifts as the window slides (`{ "statusCode": 429, "message": "Too many failed metrics token attempts" }`).

The 429 applies to every request from the locked-out client, a valid token included, so scrape from an address that untrusted clients do not share (behind a reverse proxy, set `TRUSTED_PROXIES` so each client resolves to its own address).

#### GET /api/stats/overview

Get overall cross-session aggregate statistics (sessions by status + message totals + today's counts).

**Auth:** API key (ADMIN) that is not restricted to specific sessions — a global cross-tenant aggregate, so a session-scoped key has no claim on it and is rejected with `403` (`@RequireUnscopedKey`).

**Response** `200`

```json
{
  "sessions": {
    "active": 2,
    "total": 3,
    "byStatus": { "ready": 2, "disconnected": 1 }
  },
  "messages": {
    "sent": 1280,
    "received": 940,
    "failed": 4,
    "today": { "sent": 42, "received": 30 }
  }
}
```

Notes: raw handler return (no envelope). `sessions.byStatus` is keyed by the stored `SessionStatus` values — lowercase, per §6.4.1 — with per-status counts; `sessions.active` counts only `ready`. `messages.sent`/`received` are all-time outgoing/incoming COUNTs; `failed` is the `FAILED`-status COUNT; `today.*` are the same counts since local midnight.

**Errors:** `401` — missing/invalid `X-API-Key` · `403` — key role below `ADMIN`, or the key is session-restricted.

#### GET /api/stats/messages

Get message statistics over a period: time series, counts by type, by session, and top chats.

**Auth:** API key (ADMIN) that is not restricted to specific sessions — a cross-session aggregate, so a session-scoped key is rejected with `403` (`@RequireUnscopedKey`).

**Query parameters**

| Name     | Type                     | Required | Default | Description                                                                                                                    |
| -------- | ------------------------ | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `period` | `'24h' \| '7d' \| '30d'` | No       | `24h`   | Window for the report. `@IsIn(['24h','7d','30d'])` — any other value → `400`. Bucket interval is `hour` for `24h`, else `day`. |

**Response** `200`

```json
{
  "timeSeries": [
    { "timestamp": "2026-06-25 10:00:00", "sent": 12, "received": 8 },
    { "timestamp": "2026-06-25 11:00:00", "sent": 20, "received": 14 }
  ],
  "byType": { "text": 180, "image": 24, "unknown": 3 },
  "bySession": [{ "sessionId": "9f1c…", "name": "support-line", "sent": 200, "received": 140 }],
  "topChats": [{ "chatId": "6281234567890@c.us", "chatName": "Customer A", "messageCount": 320 }]
}
```

Notes: raw handler return. `timeSeries.timestamp` is a DB-formatted bucket string — hourly `YYYY-MM-DD HH:00:00` for `24h`, daily `YYYY-MM-DD` for `7d`/`30d` — sorted ascending. `byType` keys are message-type strings (a null type becomes `unknown`), and it counts only messages that carry a body or metadata, so its total can be lower than the totals of `timeSeries` and `bySession`. `bySession.name` is `Unknown` when the session is not found. `topChats` is the top 10 by `messageCount` DESC; each `chatName` is the contact's push name for a 1:1 chat, taken from its incoming messages, and `null` for a group or when none is known. All counts are numbers.

**Errors:** `400` — `period` not in the enum, or any non-whitelisted query field (strict `whitelist` + `forbidNonWhitelisted`) · `401` — missing/invalid API key · `403` — role below `ADMIN`, or the key is session-restricted.

#### GET /api/stats/sessions/:sessionId

Get statistics for a single session: identity, message counts, top chats, and 24 h hourly activity.

**Auth:** API key — any valid key (VIEWER and up); there is no `@RequireRole`. Scope still applies: the global guard feeds the `:sessionId` route param to the key's `allowedSessions`, so a session-scoped key asking for a session outside its list gets `403 "API key not authorized for this session"`. Only an unscoped key can read any session's stats.

**Path parameters**

| Name        | Type   | Description                                                           |
| ----------- | ------ | --------------------------------------------------------------------- |
| `sessionId` | string | Session entity id. No format validation; `404` if no session matches. |

**Response** `200`

```json
{
  "session": { "id": "9f1c…", "name": "support-line", "status": "ready" },
  "messages": { "sent": 200, "received": 140, "today": 18, "failed": 1 },
  "topChats": [
    { "chatId": "6281234567890@c.us", "chatName": "Customer A", "count": 64, "lastActive": "2026-06-25 11:42:07" }
  ],
  "hourlyActivity": [
    { "hour": 0, "sent": 0, "received": 0 },
    { "hour": 1, "sent": 3, "received": 2 }
  ]
}
```

Notes: raw handler return. `session.status` is the `SessionStatus` enum value. `messages.sent`/`received` are all-time outgoing/incoming COUNTs; `today` is the total message count since local midnight; `failed` is the `FAILED`-status count. `topChats` is the top 10 by count DESC, with `lastActive` = `MAX(createdAt)` as zone-less UTC text, `YYYY-MM-DD HH:MM:SS`, on both SQLite and PostgreSQL and `chatName` as in `GET /api/stats/messages`. `hourlyActivity` always has 24 entries (UTC hour `0..23`), missing hours zero-filled, computed over the last 24 h.

**Errors:** `401` — missing/invalid API key · `403` (the key is not scoped to this session) · `404` — session not found (`Session not found`).

#### GET /api/settings

Get application settings (environment-derived; `general`/`api`/`notifications` groups).

**Auth:** API key (ADMIN) that is not restricted to specific sessions. Settings describe the whole deployment, so the route requires an unrestricted key (`@RequireUnscopedKey`): the role check alone does not exclude a key confined to a subset of sessions, which has no claim on deployment-wide configuration, so a session-scoped ADMIN key is rejected with `403`. A key below `ADMIN` is also rejected with `403`.

**Response** `200`

```json
{
  "general": {
    "apiBaseUrl": "http://localhost:2785",
    "autoReconnect": true,
    "debugMode": false
  },
  "api": {
    "rateLimit": 100,
    "rateLimitWindow": 60000,
    "enableDocs": true
  },
  "notifications": {
    "emailEnabled": false,
    "notificationEmail": "",
    "webhookAlerts": false
  }
}
```

Notes: raw return of an in-memory `Settings` object built once in the controller constructor from the environment (snapshotted at construction, not re-read per request). `general.apiBaseUrl` reads `BASE_URL` (default `http://localhost:<PORT>`, with the `BIND_HOST` address in place of `localhost` when the gateway listens on one address) and `general.debugMode` mirrors `DATABASE_LOGGING`. `api.rateLimitWindow` is in ms. `enableDocs` reflects the `ENABLE_SWAGGER` gate (enabled by default outside production; disabled by default in production unless explicitly enabled). `general.autoReconnect` (always `true`) and `notifications.*` (`emailEnabled: false`, `notificationEmail: ''`, `webhookAlerts: false`) are hardcoded; the `notifications.*` fields are fixed placeholders with no feature behind them.

**Errors:** `401` — missing/invalid `X-API-Key` · `403` — API key lacks the ADMIN role, or the key is session-restricted.

#### GET /api/audit

List audit-log entries, newest first. API-key lifecycle changes, dashboard browser sessions opened and ended (`browser_session_created`, `browser_session_ended`), session lifecycle events, send-pacing and rate-limit enforcement, queue-dashboard mutations, webhook changes (`webhook_created`, `webhook_updated`, `webhook_deleted`), webhook delivery redrives, integration-instance changes, plugin management (install, update, uninstall, enable, disable, configuration, session activation), ADMIN infra operations and a number reported under a second privacy id (`phone_second_lid_reported`) land here. **The six actions below are never emitted**, so filtering for any of them returns zero rows by design: `message_sent` and `message_failed` (every send and its outcome is in the `messages` table), `webhook_triggered` and `webhook_failed` (tracked in `webhook_delivery_failures` and the `openwa_webhook_delivery_failures_total` counter), `api_key_used` (it would fire on every authenticated request; failed authentication is audited as `api_key_auth_failed`, except the dashboard's signed-out `GET /api/auth/session` check), and `session_connected` (an engine-level transition already reflected in `sessions.status`; the user-initiated `session_started` and `session_stopped` are audited, and `session_stopped` is also written, with `via: infra_import_data` in its metadata, for each session a data import with `stopOrphans` stops, whether or not the import then commits).

**Auth:** API key (ADMIN) · **Scope:** rows are confined to the calling key's `allowedSessions` — the `sessionId` query may only narrow within that list, never widen it

**Query parameters**

| Name        | Type                          | Required | Default | Description                                                                                                                                                                                                               |
| ----------- | ----------------------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`    | string                        | No       | —       | Filter by `AuditAction` (e.g. `api_key_created`, `session_started`, `infra_data_imported`). Message, `webhook_triggered`, `webhook_failed`, `api_key_used` and `session_connected` actions are never emitted (see above). |
| `severity`  | `'info' \| 'warn' \| 'error'` | No       | —       | Filter by `AuditSeverity`. `error` is reserved and nothing writes it (rows are `info` or `warn`), so that filter returns zero rows.                                                                                       |
| `sessionId` | string                        | No       | —       | Narrow to one session. A value outside the key's `allowedSessions` returns `{ "data": [], "total": 0 }`.                                                                                                                  |
| `apiKeyId`  | string                        | No       | —       | Filter by the acting key's id.                                                                                                                                                                                            |
| `limit`     | integer                       | No       | `50`    | Page size, clamped to a maximum of `200`.                                                                                                                                                                                 |
| `offset`    | integer                       | No       | `0`     | Rows to skip; a negative value resolves to `0`, and a value above `9007199254740991` is capped at it, which returns an empty page.                                                                                        |

**Response** `200`

```json
{
  "data": [
    {
      "id": "6b3f…",
      "action": "session_started",
      "severity": "info",
      "apiKeyId": "1c2d…",
      "apiKeyName": "dashboard",
      "sessionId": "9f1c…",
      "sessionName": "support-line",
      "ipAddress": "203.0.113.7",
      "userAgent": null,
      "method": null,
      "path": null,
      "statusCode": null,
      "metadata": null,
      "errorMessage": null,
      "createdAt": "2026-06-25T11:42:07.000Z"
    }
  ],
  "total": 1
}
```

Unlike the other list routes this one is **not** a bare array: `data` is the page and `total` the unpaginated match count. Nullable columns (`apiKeyId`, `sessionId`, `metadata`, `errorMessage`, …) are `null` when the event has no such dimension. `userAgent` and `statusCode` are reserved columns nothing populates, so rows carry `null`. `method` and `path` are populated only where an emitter passes them explicitly (API-key auth failures, key lifecycle changes, queue-board mutations); session/message-flow rows like the sample leave them `null`.

**Errors:** `400` repeated `action` or `severity`, or a value not in its list · `401` missing/invalid API key · `403` key role below ADMIN

### 6.4.11 Administration (Infrastructure, Plugins, MCP)

Admin-facing operations: infrastructure status & config, the data/storage migration tooling, plugin lifecycle, and the optional MCP transport. Almost every route is **API key (ADMIN)**; the two exceptions are the public `GET /api/infra/health` and the `POST /mcp` JSON-RPC endpoint (see end of section). Every `/api/infra/*` and `/api/plugins/*` route except `GET /api/infra/health` and `PUT /api/plugins/:id/config/:sessionId` also refuses a key restricted to specific sessions (`@RequireUnscopedKey`): a key with a non-empty `allowedSessions` gets `403` `Session-scoped API keys are not permitted on this route` whatever its role, so use an unrestricted ADMIN key.

> Note on the MCP request body: the entire `POST /mcp` envelope (mounted as a raw Express handler, outside the Nest pipe chain) is a **plain TS interface, not a class-validator DTO** — the global `whitelist`/`forbidNonWhitelisted` ValidationPipe does **not** run on it. Unknown fields pass through silently and no type/constraint checks happen, except the few field-level guards noted per endpoint. The `arguments` of a `tools/call` are the exception: each tool checks them against its zod `inputSchema` and refuses a name it does not declare. The infra bodies — `ImportDataDto` (`POST /api/infra/import-data`), `SaveConfigDto` (`PUT /api/infra/config`), `RestartDto` (`POST /api/infra/restart`), `ImportStorageDto` (`POST /api/infra/storage/import`) — and the plugin DTOs (`InstallFromUrlDto`, `PluginConfigDto`, `PluginSessionsDto`) _are_ class-validated and reject unknown fields with `400`. `ImportDataDto` additionally accepts, and ignores, the five metadata fields the export wraps `tables` in, so the backup file posts back unmodified.

---

#### GET /api/infra/health

Public liveness probe. It answers `200` through the shutdown drain and `503` from the moment teardown begins, like every route except `/api/health` and `/api/health/*`; probe `GET /api/health/live` for liveness that survives teardown.

**Auth:** public

**Response** `200`

```json
{ "status": "ok", "timestamp": "2026-06-25T12:00:00.000Z" }
```

**Errors:** `503` shutdown teardown has begun

---

#### GET /api/infra/status

Aggregate infrastructure status (database, Redis, queue, storage, engine).

**Auth:** API key (ADMIN)

**Response** `200`

```json
{
  "database": {
    "connected": true,
    "type": "sqlite",
    "host": "localhost",
    "builtIn": false,
    "running": false,
    "sizeBytes": 1288490189,
    "reclaimableBytes": 681574400
  },
  "redis": {
    "enabled": false,
    "connected": false,
    "host": "localhost",
    "port": 6379,
    "builtIn": false,
    "running": false
  },
  "queue": {
    "enabled": false,
    "webhooks": { "pending": 0, "completed": 0, "failed": 0 }
  },
  "storage": { "type": "local", "path": "./data/media", "builtIn": false, "running": false },
  "engine": {
    "type": "whatsapp-web.js",
    "headless": true,
    "sessionDataPath": "./data/sessions",
    "browserArgs": "--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage --disable-gpu --lang=en-US",
    "webVersion": "2.3000.1040641150-alpha",
    "webVersionSource": "auto"
  },
  "envPinned": ["ENGINE_TYPE"]
}
```

The `queue.webhooks` counters are live BullMQ job counts (`pending` = waiting + active + delayed; plus `completed`/`failed`), degrading to zeros when the queue is disabled or Redis is unreachable. `redis.connected` is a live probe. `database.host` is the configured `DATABASE_HOST` (default `localhost`) and is reported on SQLite too, so read `type`, not `host`, to tell the database apart.

`database.sizeBytes` is the size of the data database on disk: the SQLite file with its write-ahead log, or PostgreSQL's `pg_database_size`. It is absent when it cannot be read. `database.reclaimableBytes` is the part of it that is free space inside a SQLite file created by OpenWA 0.43.0 or older, which new rows use but which only a compaction gives back (`SQLITE_COMPACT_ON_START=true`); it is absent up to 64 MiB and for a file that gives its free space back by itself. The size of the stored media is on `GET /api/infra/storage/files/count`.

`builtIn` (on `database`/`redis`/`storage`) reports whether OpenWA's own bundled container is actually running _and_ backing this service, detected live from the labelled container (on a daemon another OpenWA instance shares, its container counts too while this instance's host is spelled like the bundled one, see [13 - Horizontal Scaling](./13-horizontal-scaling.md)); when Docker is unreachable it falls back to the saved `*_BUILTIN` flag (one pinned by the environment first, else the one in `data/.env.generated`) beside a host that reaches the bundled container: a host name alone counts for nothing there, since an external server may be called `postgres`, and neither does the flag beside another host, which the process dials. `running` (on the same three) reports whether a bundled container OpenWA itself created is up, whether or not the service uses it: one Docker Compose created (it carries Compose's project label) reads `false`, so does one beside a configuration whose `POSTGRES_BUILTIN`, `REDIS_BUILTIN` or `MINIO_BUILTIN` (the environment's first, else the saved one) is not `true` (the container names are fixed per Docker daemon, so another OpenWA instance on the same daemon sees the same containers), and the key is absent while Docker is unreachable, since nothing can be seen or stopped then. In S3 mode `storage` additionally carries `bucket` and `endpoint` (each when one is configured; a bundled MinIO that is stopped still reports `http://minio:9000` here, with `builtIn` false) and `s3Available` (re-probed, throttled, while false; once true it stays true until a restart, so a later outage does not clear it); in local mode neither key is present. `engine.webVersion`/`engine.webVersionSource` (`pinned` / `auto` / `native`) appear only on `whatsapp-web.js` and name the WhatsApp Web build the gateway resolves for sessions to pin, not the build a page runs; `webVersion` is `null` until the auto-resolve first succeeds. A session whose pinned page cannot be downloaded or written starts without a pin and loads the live build: it logs `web_version_html_unavailable` when it starts and the build it runs once it is ready, while this status keeps naming the resolved build. `engine.headless` and `engine.browserArgs` come from the environment: `PUPPETEER_HEADLESS`, and `PUPPETEER_ARGS` (or the four defaults shown) with `--lang=en-US` appended unless a `--lang` flag is already present. A stored whatsapp-web.js plugin config (`puppeteer.headless`, `puppeteer.args`) takes precedence for sessions and is not reflected here.

`envPinned` lists which of the keys `PUT /api/infra/config` writes the host environment or the project `.env` sets, by name only: `DATABASE_TYPE`, `POSTGRES_BUILTIN`, `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USERNAME`, `DATABASE_PASSWORD`, `DATABASE_NAME`, `DATABASE_POOL_SIZE`, `POSTGRES_SCHEMA`, `DATABASE_SSL`, `DATABASE_SSL_REJECT_UNAUTHORIZED`, `REDIS_ENABLED`, `REDIS_BUILTIN`, `REDIS_TLS`, `REDIS_USERNAME`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `QUEUE_ENABLED`, `STORAGE_TYPE`, `MINIO_BUILTIN`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `STORAGE_LOCAL_PATH`, `ENGINE_TYPE`, `PUPPETEER_HEADLESS`, `SESSION_DATA_PATH` and `PUPPETEER_ARGS`. Those layers win over `data/.env.generated`, so a value saved for one of these keys through `PUT /api/infra/config` cannot take effect until that layer is changed. A pinned host also decides whether the bundled container backs its service, whatever `builtIn` is saved. A pinned `POSTGRES_BUILTIN`, `REDIS_BUILTIN` or `MINIO_BUILTIN` participates in container startup: `true` starts the container only while its datastore is in use and the environment does not pin its host to another server. The service uses the container only when its effective host reaches it.

**Errors:** `401` missing/invalid key · `403` key role < ADMIN, or key is session-scoped

---

#### GET /api/infra/engines

List available WhatsApp engine plugins.

**Auth:** API key (ADMIN)

**Response** `200` — bare array

```json
[
  {
    "id": "whatsapp-web.js",
    "name": "WhatsApp Web.js Engine",
    "enabled": true,
    "features": ["text-messages", "media-messages", "group-management", "labels", "channels", "status-updates"],
    "library": { "name": "whatsapp-web.js", "version": "1.34.7" }
  }
]
```

`features` is shortened here. It is the engine plugin's own `getFeatures()` list, so it differs per engine:
Baileys adds `catalog` and omits `labels`, while whatsapp-web.js omits `catalog`. `library` is optional and may be
omitted per engine.

**Errors:** `401` · `403`

---

#### GET /api/infra/engines/current

Get the currently active engine type. A non-admin key reads the same value from `POST /api/auth/validate`.

**Auth:** API key (ADMIN)

**Response** `200`

```json
{ "engineType": "whatsapp-web.js" }
```

**Errors:** `401` · `403`

---

#### GET /api/infra/update-check

Compare the running version with the latest published OpenWA release. The dashboard uses it to show
admins a link to the release notes next to the version. The gateway reads GitHub's latest release
through the SSRF-guarded fetch and caches the answer for six hours (fifteen minutes after a failure).
The request goes out directly, not through `HTTP(S)_PROXY`. A pre-release or draft is never offered. A
failure never becomes an error response: an instance that has never reached `api.github.com` answers
`latest: null`, and one that has keeps the last release it saw. `UPDATE_CHECK_ENABLED=false` turns the
outbound request off.

A running pre-release counts as older than its own final release, so `X.Y.Z` is offered to an
instance on `X.Y.Z-rc.1`.

`current` is the running code's `package.json` version, so a build from `main` reports the last
release number until the next release bumps it.

**Auth:** API key (ADMIN)

**Response** `200`

```json
{
  "current": "0.23.5",
  "latest": "0.23.6",
  "updateAvailable": true,
  "releaseUrl": "https://github.com/rmyndharis/OpenWA/releases/tag/v0.23.6"
}
```

**Errors:** `401` · `403`

---

#### GET /api/infra/config

Read the effective infrastructure config used to hydrate the dashboard form. Each field resolves with the boot precedence: a value pinned by the host environment (e.g. Compose `environment:`) or the project `.env` wins over `data/.env.generated`, while a key that only ever lived in the saved file reports the freshly-saved value even before a restart applies it ("saved, pending restart"). **Secrets are never returned** — only `*Set`/`*CredentialsSet` booleans indicate that a secret is stored. `database.database` is an empty string while the effective database type is `sqlite`, where the stored key holds a file path.

**Auth:** API key (ADMIN)

**Response** `200` — `SavedConfigResponse`

```json
{
  "database": {
    "type": "sqlite",
    "builtIn": false,
    "builtInSet": false,
    "host": "",
    "port": "",
    "username": "",
    "database": "",
    "schema": "public",
    "poolSize": 10,
    "sslEnabled": false,
    "sslRejectUnauthorized": true,
    "passwordSet": false
  },
  "redis": { "enabled": false, "builtIn": false, "builtInSet": false, "host": "", "port": "", "passwordSet": false },
  "queue": { "enabled": false },
  "storage": {
    "type": "local",
    "builtIn": false,
    "builtInSet": false,
    "localPath": "./data/media",
    "s3Bucket": "",
    "s3Region": "",
    "s3Endpoint": "",
    "s3CredentialsSet": false
  },
  "engine": {
    "type": "whatsapp-web.js",
    "headless": true,
    "sessionDataPath": "./data/sessions",
    "browserArgs": "--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage --disable-gpu"
  }
}
```

`builtInSet` says whether the saved configuration states the built-in mode of the database, Redis or storage. It is `false` when a host pinned by the environment (`DATABASE_HOST`, `REDIS_HOST`, `S3_ENDPOINT`) decides the mode, in which case `builtIn` reports the pin (`true` for the bundled host `postgres`, `redis` or `http://minio:9000`, or another spelling that reaches the same container: its container name such as `openwa-postgres`, another letter case, a trailing dot), when the saved file does not select the service (the first boot writes every flag as `false` next to a service that is not in use), when the file holds the bundled host in any of those spellings with the flag not `true` (the next boot dials the container, so `builtIn` is `true`), and when nothing is saved. Read what runs from `GET /api/infra/status` then. Where no host is pinned, the host in the saved file decides `builtIn` (with none the next boot dials the default host, not the bundled container), and a flag pinned by the environment counts as stated: a `*_BUILTIN=true` pinned beside another host reads `builtIn` `false`, since that flag only starts the bundled container at boot.

When nothing supplies a key — no pinned environment value and the file absent or silent about it — empty-string/default values are returned (`schema='public'`, `poolSize=10`, `sslRejectUnauthorized=true`, `engine.type='whatsapp-web.js'`, `headless=true`).

**Errors:** `401` · `403`

---

#### PUT /api/infra/config

Merge-save infrastructure config to `data/.env.generated` (a `0600` secret file). A partial payload preserves untouched keys; empty/omitted secret fields keep the existing stored secret.

**Auth:** API key (ADMIN) with no `allowedSessions`, `allowedChats` or `deniedPermissions`

**Request body** — `SaveConfigDto` (recursively class-validated; unknown or mistyped fields are rejected)

| Field                                                 | Type                     | Required                 | Constraints                               | Description                                                                                                                                                                    |
| ----------------------------------------------------- | ------------------------ | ------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `database`                                            | object                   | No                       | —                                         | DB section (see nested)                                                                                                                                                        |
| `database.type`                                       | `'sqlite' \| 'postgres'` | If none stored or pinned | enum                                      | `sqlite` drops stale postgres keys; `postgres` writes connection keys. Absent keeps the stored selection (else the pinned one); a pin of the other skips the section           |
| `database.builtIn`                                    | boolean                  | No                       | —                                         | When `true`+postgres, pins host `postgres`, port `5432`, user and database `openwa` and schema `public`, or the stored ones (see below), and pushes the `postgres` profile     |
| `database.host` / `.port` / `.username` / `.database` | string                   | No                       | `port` is a string                        | External postgres connection (defaults `localhost`/`5432`/`postgres`/`openwa`)                                                                                                 |
| `database.schema`                                     | string                   | No                       | lower-case, no `pg_` prefix (else 400)    | Postgres schema, saved as `POSTGRES_SCHEMA`; an empty value writes `public` (also forced to `public` when switching to the built-in DB)                                        |
| `database.password`                                   | string                   | No                       | secret                                    | Empty/omitted keeps the existing stored secret; with built-in postgres, the stored password of the built-in database, else `openwa`                                            |
| `database.poolSize`                                   | integer                  | No                       | 0 or more (else `400`)                    | Default 10                                                                                                                                                                     |
| `database.sslEnabled`                                 | boolean                  | No                       | —                                         | Default false; the built-in database writes `false` (the bundled container has no TLS)                                                                                         |
| `database.sslRejectUnauthorized`                      | boolean                  | No                       | —                                         | Only written when `sslEnabled` is true, and dropped for the built-in database; default true                                                                                    |
| `redis.enabled` / `.builtIn`                          | boolean                  | No                       | —                                         | `builtIn` writes host `redis`; the `redis` profile follows only while something uses Redis (see below)                                                                         |
| `redis.host` / `.port`                                | string                   | No                       | `port` is a string                        | Defaults `localhost`/`6379`                                                                                                                                                    |
| `redis.password`                                      | string                   | No                       | secret                                    | Empty keeps existing                                                                                                                                                           |
| `queue.enabled`                                       | boolean                  | No                       | —                                         | Writes `QUEUE_ENABLED`                                                                                                                                                         |
| `storage.type`                                        | `'local' \| 's3'`        | If none stored or pinned | enum                                      | `local` drops stale S3 keys; `s3` drops `STORAGE_LOCAL_PATH`. Absent keeps the stored selection (else the pinned one); a pin of the other skips the section                    |
| `storage.builtIn`                                     | boolean                  | No                       | —                                         | `true`+s3 writes the bundled endpoint, bucket `openwa` and keys `minioadmin`, or the stored bucket and keys the bundled MinIO already uses (see below); pushes `minio`         |
| `storage.localPath`                                   | string                   | No                       | —                                         | Default `./data/media`                                                                                                                                                         |
| `storage.s3Bucket` / `.s3Region` / `.s3Endpoint`      | string                   | No                       | —                                         | External S3                                                                                                                                                                    |
| `storage.s3AccessKey` / `.s3SecretKey`                | string                   | No                       | secret                                    | Empty keeps existing                                                                                                                                                           |
| `engine.type`                                         | string                   | No                       | **must be a known engine id, else `400`** | Saved as `ENGINE_TYPE`                                                                                                                                                         |
| `engine.headless`                                     | boolean                  | No                       | —                                         | Default true; saved as `PUPPETEER_HEADLESS`                                                                                                                                    |
| `engine.sessionDataPath`                              | string                   | No                       | —                                         | Default `./data/sessions`                                                                                                                                                      |
| `engine.browserArgs`                                  | string                   | No                       | —                                         | Saved as `PUPPETEER_ARGS`. Empty saves the default `--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage --disable-gpu`; a non-empty value replaces that list in full |

Built-in flags: a section sent without `builtIn` follows its stored host or endpoint, independently of `POSTGRES_BUILTIN`, `REDIS_BUILTIN` or `MINIO_BUILTIN`. A host that reaches the bundled container applies its connection values again, except when the environment pins that host elsewhere: an omitted choice preserves the stored connection details, including ports, passwords, TLS settings and legacy S3 keys, while the stored selection is still PostgreSQL or S3 (or the section is Redis). Changing from SQLite or local storage applies the new service preset instead of reusing stale connection details. Other hosts keep their external settings, even beside a flag of `true`. A host pin does not replace the stored choice when `builtIn` is omitted; an explicit `builtIn: true` applies the bundled preset. Send `builtIn: false` with external fields to switch away from a stored bundled host, as the dashboard does once that card is edited. A built-in Redis asks for the `redis` profile only while something the next boot runs uses Redis (`REDIS_ENABLED`, `QUEUE_ENABLED` or `CACHE_ENABLED`, pinned, sent or stored); a save where nothing uses it, in the file either, writes `REDIS_BUILTIN=false` whatever `builtIn` says and drops a `REDIS_HOST` that names the bundled container. A built-in save keeps the stored database password and S3 keys (`S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY`, else the legacy `S3_ACCESS_KEY`/`S3_SECRET_KEY`) when the stored selection matches the service and either the stored host or the next boot's pinned host reaches the bundled container, else the ones the running process dials the bundled container with (a switch away saved without a restart, then back), and writes `openwa` or `minioadmin` otherwise. It keeps the stored user, database name and schema (`DATABASE_USERNAME`, `DATABASE_NAME`, `POSTGRES_SCHEMA`), or the stored `S3_BUCKET` and `S3_REGION`, when the stored selection and the next boot are both PostgreSQL or S3 storage on a host that reaches the bundled container (a file that names that container beside a database or bucket of its own), else the ones the bundled container serves the running process, and writes `openwa`, `openwa` and `public`, or `openwa` and `us-east-1`, otherwise. The bundled container counts in any spelling: its alias (`postgres`, `redis`, `minio`) or its container name (`openwa-postgres`, `openwa-redis`, `openwa-minio`), in any letter case, with or without a trailing dot, and for storage as the host of the endpoint URL. A built-in database writes `DATABASE_SSL=false` and drops `DATABASE_SSL_REJECT_UNAUTHORIZED`, since the bundled container has no TLS, except beside a `DATABASE_HOST` the environment pins elsewhere: the next boot dials that server. In that case an omitted `builtIn` choice preserves the stored TLS settings, while an explicit choice writes `sslEnabled` as sent. A boot with `POSTGRES_BUILTIN=true`, `DATABASE_SSL=true` and a `DATABASE_HOST` that reaches the bundled container is refused with a message naming `DATABASE_SSL`.

```json
{
  "database": {
    "type": "postgres",
    "builtIn": false,
    "host": "db.example.com",
    "port": "5432",
    "username": "openwa",
    "password": "s3cret",
    "database": "openwa",
    "poolSize": 10,
    "sslEnabled": true,
    "sslRejectUnauthorized": false
  },
  "redis": { "enabled": true, "builtIn": true },
  "queue": { "enabled": true },
  "storage": {
    "type": "s3",
    "builtIn": false,
    "s3Bucket": "my-bucket",
    "s3Region": "ap-southeast-1",
    "s3AccessKey": "AKIA...",
    "s3SecretKey": "...",
    "s3Endpoint": "https://s3.example.com"
  },
  "engine": {
    "type": "whatsapp-web.js",
    "headless": true,
    "sessionDataPath": "./data/sessions",
    "browserArgs": "--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage --disable-gpu"
  }
}
```

**Response** `200`

```json
{
  "message": "Configuration saved successfully. Docker profiles required: redis. Server restart required to apply changes.",
  "saved": true,
  "envPath": "data/.env.generated",
  "profiles": ["redis"]
}
```

Write/IO errors are caught and returned as HTTP `200` with `{ "saved": false, "envPath": "", "profiles": [], "message": "Failed to save configuration: …" }`. The message names the overlay relative to the working directory and the error code, such as `Failed to save configuration: data/.env.generated could not be written (EROFS). The server log has the cause.`; a failure before the write, such as a saved overlay that cannot be read, answers `Failed to save configuration. The server log has the cause.` The full error, with the host path it carries, is in the server log only. DTO validation, an unknown engine type, an invalid `database.schema`, CR/LF injection, a value that cannot be stored so that it reads back unchanged, and a merged config the production boot guard would reject (an empty or default `DATABASE_PASSWORD` or S3 key on an external datastore, or a placeholder `REDIS_PASSWORD`; message starts `Refusing to save a configuration that would be rejected at production boot.`), and a merged config the boot environment validation rejects, such as a PostgreSQL selection without a host, a pool size that is not an integer, `REDIS_TLS=true` beside the built-in Redis or, in a save that changes `S3_ENDPOINT` or newly selects S3, an `S3_ENDPOINT` that is not an `http(s)` URL while `STORAGE_TYPE=s3` (boot only logs it; message starts `Refusing to save a configuration that fails boot validation.` and carries the boot message), and a local `storage.localPath` the app cannot create or write (message starts `Refusing to save the storage path`; the next start would refuse to boot on it, and a path pinned by the host environment or the project `.env` is not judged, as the boot never reads the submitted one), and a `storage.localPath` or `engine.sessionDataPath` that is not a subdirectory of `./data` (message starts `Refusing to save storage.localPath` or `Refusing to save engine.sessionDataPath`; the path already in effect, as `GET /api/infra/config` reports it, is kept as it is wherever it points, so only a changed path is judged) are real HTTP `400` responses, and nothing is written. `profiles` lists newly-required Docker profiles.

**Errors:** `400` unknown/mistyped body field, a `database.type`/`storage.type` left out with none stored or pinned, unknown
`engine.type`, invalid `database.schema`, CR-LF in a value, a value that cannot round-trip through the
env file, a config the production boot secret guard or the boot environment validation would reject, a local
`storage.localPath` the app cannot create or write, or a changed `storage.localPath` or `engine.sessionDataPath` outside
`./data` · `401` · `403` · `409` a restart request is in progress or the server is already restarting (`code: RESTART_ALREADY_RUNNING`); nothing is written

---

#### POST /api/infra/restart

Request a graceful server restart, optionally orchestrating Docker profiles (add/remove services). Schedules process shutdown as a side-effect.

**Auth:** API key (ADMIN) with no `allowedSessions`, `allowedChats` or `deniedPermissions`

**Request body** — optional `RestartDto` (class-validated; unknown fields and non-string array members reject)

| Field              | Type     | Required | Default | Description                                                          |
| ------------------ | -------- | -------- | ------- | -------------------------------------------------------------------- |
| `profiles`         | string[] | No       | `[]`    | Docker profiles to enable/start (e.g. `postgres`, `redis`, `minio`)  |
| `profilesToRemove` | string[] | No       | `[]`    | Docker profiles whose containers are stopped and kept, never deleted |

```json
{ "profiles": ["postgres", "redis"], "profilesToRemove": ["minio"] }
```

**Response** `200`

```json
{
  "message": "Server is restarting. Enabling: postgres, redis. Disabling: minio.",
  "restarting": true,
  "profiles": ["postgres", "redis"],
  "profilesToRemove": ["minio"],
  "estimatedTime": 53
}
```

`estimatedTime` (seconds, a typical healthy value rather than a bound; teardown is force-exited 82 s after the grace at the default `WEBHOOK_SHUTDOWN_DRAIN_MS`) = base 15 + 20/postgres + 13/redis + 15/minio + 5/removal. The echoed `profilesToRemove`, and the removal count, already omit any bundled service the environment pins the app to (for example `DATABASE_HOST=postgres` set in the host environment or the project `.env`, or the container name `openwa-postgres`, in any letter case); such a service is kept while the next boot uses its datastore, and stopped by the restart once that datastore is switched off (SQLite, local storage, no consumer of Redis), even when the pinned host still names it. Likewise the echoed `profiles` omit a bundled service whose host the environment pins to anything else (for example `DATABASE_HOST=db.example.com`): the next boot dials that host, so its container is not started. `orchestration` is present only when Docker is available and at least one managed profile (`postgres`, `redis`, `minio`) remains in `profiles`; `removal` only when Docker is available and at least one managed profile remains in `profilesToRemove` after dropping pinned services and profiles that are also being started. Without Docker, a `data/.orchestration-request.json` signal file is written instead. With Docker, containers are started before any is stopped. When `profiles` includes `postgres` (the dashboard sends the profiles of its save) and the saved configuration points the next boot at the built-in PostgreSQL but its container does not start, the server is not restarted: the route answers `409` with `code: RESTART_DATABASE_NOT_STARTED`, nothing is stopped, and a configuration saved since this server started is put back to the one it runs (`message` says which, and carries the Docker error); an `INFRA_RESTART_REQUESTED` audit row marked `refused` records it. A server already running on that container restarts as before. A restart requested while another is still running, or once the server is restarting, answers `409` with `code: RESTART_ALREADY_RUNNING`. After responding, `shutdownService.shutdown()` runs (default ~3s grace); readiness returns `503` during drain.

**Errors:** `401` · `403` · `409`

---

#### GET /api/infra/export-data

Export every row of the 18 migration tables from the Data DB as one JSON document. Read-only, and a point-in-time copy: every row is read from one snapshot of the database, taken no later than `exportedAt`, so nothing committed after that instant is in the archive and no session is in it without its rows. Each table is read in batches of at most 500 rows. `messages` and `message_batches` are read as ids and payload sizes first (1,000 at a time), then as full rows in chunks of at most 200 rows and max(`EXPORT_INLINE_MEDIA_BUDGET_BYTES`, 1 MiB) of stored payload each (a larger single row is read on its own). Before the first row is sent, the rows whose payload column is not empty are read newest-first and each chunk's payloads are dropped against the budget below before the next is read; the keys for that are held 100,000 at a time and read again for every further 100,000 such rows. Each table is then written in the order the database returns its rows. A row that carries a payload and kept none of it is read a second time there; every other row is read once.

The snapshot depends on the database. PostgreSQL: one `REPEATABLE READ`, `READ ONLY` transaction, open for as long as the download takes. SQLite in WAL mode (the default): a second, read-only connection on a worker thread, holding one read transaction, so reading a large history from a slow disk does not hold the gateway; the gateway goes on writing, and the write-ahead log cannot be checkpointed past the snapshot until the download ends, so it grows by what is written meanwhile: 288 MB, measured, over a 32-second download during which 66,000 messages were written. After the download the log is checkpointed and written again from its start, and the second commit after that cuts the file back to 64 MiB (`journal_size_limit`); with no write after the download it keeps its size until the next ones, or until the gateway stops cleanly. SQLite with `SQLITE_JOURNAL_MODE=DELETE`: a copy of the database, written beside it as `openwa-export-snapshot-<uuid>.sqlite` a few megabytes at a time (fewer while the disk is slow), read on the worker thread, and removed when the download ends (a copy left by a crash is removed at the next boot). The copy needs as much free space as the database, and leaves a tenth of the database or 256 MiB, whichever is larger, free beside it for the database to go on writing; an export that has no room for both answers `507`.

The document is streamed. It goes out in pieces of about 64 KiB while the rows are still being read, the tables are read no faster than the client downloads, and the response carries no `Content-Length`. While it prepares, or waits on a read, for more than 20 s, it sends a space between the document's tokens, so a proxy or a browser waiting for bytes keeps the response; JSON allows the whitespace. What the export holds in memory is one batch of rows, one window of keys (about 13 MB at most) and the budget's worth of media, never a table and never the document. One export runs at a time: a second one answers `409` `EXPORT_IN_PROGRESS`, and so does `POST /api/infra/import-data`, until the download ends or the client disconnects. A client that takes nothing for 10 minutes is disconnected, and so is one whose download has not finished 60 minutes after the request, so no download can hold the snapshot for good. A stop or restart of the gateway closes the snapshot before anything else shuts down, so the shutdown checkpoint of the write-ahead log is not held back, and the running download is reset.

> **A failed export does not answer with an error status once it has started.** A refusal, or a read that fails before the first byte, answers with its own status; an export that prepares for more than 20 s sends its first byte, a space, then. After that the status line has gone out, so the gateway resets the connection: `curl` exits with a non-zero status (56 when the reset reaches it, 18 through a proxy that ends the response short) and what it received does not parse as JSON. Use `curl -f` and check its exit status. A reset can still be lost on the way (a proxy that buffers the response, a gateway that is killed), so check the file as well: a complete export ends with its last member, `"omittedInlineMedia":{"messages":N,"messageBatches":N}}`, which `tail -c 80 data-backup.json` shows. Rows have left the gateway by the time such an export fails, so the audit log records an export that failed or was abandoned after its first rows went out as `infra_data_exported` too, with `incomplete: true` and the rows written up to that point.

**Auth:** API key (ADMIN) with no `allowedSessions`, `allowedChats` or `deniedPermissions`

**Query parameters**

| Name                   | Type    | Required | Default | Description                                                                                                                                          |
| ---------------------- | ------- | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `includePluginSecrets` | boolean | No       | `false` | Accept `"true"` or `"false"` (any other value answers `400`). When `true`, includes plaintext plugin instance `secret`, `verifyToken`, and `config`. |

> **Inline media is carried up to a budget, then omitted.** `EXPORT_INLINE_MEDIA_BUDGET_BYTES` (8 MiB of encoded base64 by default) bounds how much inline media one export may hold, counted across both `messages` and `messageBatches`. Within each of those tables it is spent newest-first — messages by `timestamp`, batches by `created_at` — so an export that cannot carry everything keeps the most recent media rather than whatever the database happened to return first. Messages are served before batches, so a long history can exhaust the budget before any batch is reached. An over-budget payload on a `messages` row arrives as the omitted marker — `{ mimetype, filename?, omitted: true, sizeBytes }`, the same shape the engine emits when an inbound payload exceeds `MEDIA_DOWNLOAD_MAX_BYTES` — so those messages restore without their pictures. A `messageBatches` entry carries no marker: it simply loses its `base64` and keeps `url`, `mimetype` and `caption`, which is the shape a batch already has once it reaches a terminal state. Without the bound, one 50 MiB attachment becomes 66 MiB of base64 and exceeds the import's own request-body limit (`BODY_SIZE_LIMIT`, 25mb by default), producing a backup this gateway refuses to restore with `413`.
>
> An **http/https** payload is never counted or dropped: `metadata.media.data` holds either base64 or the URL a send was given, and such a URL is a pointer worth a few dozen bytes. The scheme is matched case-insensitively, as both engine adapters do when they fetch it; a URL with any other scheme is treated as bytes.
>
> This bounds the media, not the export — a large enough text-only history still exceeds the import limit, because every row costs a few hundred bytes of scaffolding whatever was said. For a backup that keeps everything, use `scripts/backup.sh`: it snapshots the database file itself (and `pg_dump`s Postgres), so inline media rides along regardless of this budget.

The migration set (`MigrationTables`) is, in payload-key order: `sessions`, `webhooks`, `messages`, `messageBatches`, `messageBatchResults`, `templates`, `baileysStoredMessages`, `lidMappings`, `chatStates`, `pluginInstances`, `conversationMappings`, `ingressEvents`, `webhookDeliveryFailures`, `webhookOutboxEvents`, `integrationDeliveryFailures`, `statusUpdates`, `automationRules`, `pacingChatSpellings`.

**Response** `200`

```json
{
  "exportedAt": "2026-06-25T12:00:00.000Z",
  "dataDbType": "sqlite",
  "tables": {
    "sessions": [
      {
        "id": "s1",
        "name": "main",
        "status": "ready",
        "phone": "15551234567",
        "pushName": "Me",
        "config": {},
        "proxyUrl": null,
        "proxyType": null,
        "connectedAt": "2026-06-25T00:00:00.000Z",
        "lastActiveAt": "2026-06-25T00:00:00.000Z",
        "createdAt": "2026-06-25T00:00:00.000Z",
        "updatedAt": "2026-06-25T00:00:00.000Z"
      }
    ],
    "webhooks": [],
    "messages": [],
    "messageBatches": [],
    "messageBatchResults": [],
    "templates": [],
    "baileysStoredMessages": [],
    "lidMappings": [],
    "chatStates": [],
    "pluginInstances": [],
    "conversationMappings": [],
    "ingressEvents": [],
    "webhookDeliveryFailures": [],
    "webhookOutboxEvents": [],
    "integrationDeliveryFailures": [],
    "statusUpdates": [],
    "automationRules": [],
    "pacingChatSpellings": []
  },
  "counts": {
    "sessions": 1,
    "webhooks": 0,
    "messages": 0,
    "messageBatches": 0,
    "messageBatchResults": 0,
    "templates": 0,
    "baileysStoredMessages": 0,
    "lidMappings": 0,
    "chatStates": 0,
    "pluginInstances": 0,
    "conversationMappings": 0,
    "ingressEvents": 0,
    "webhookDeliveryFailures": 0,
    "webhookOutboxEvents": 0,
    "integrationDeliveryFailures": 0,
    "statusUpdates": 0,
    "automationRules": 0,
    "pacingChatSpellings": 0
  },
  "skippedTables": [],
  "omittedInlineMedia": { "messages": 0, "messageBatches": 0 }
}
```

Rows are raw DB column shapes (e.g. `messageBatches` rows use snake_case columns: `batch_id`, `session_id`, `current_index`, `created_at`, …). **`webhooks` rows omit `secret` and `headers`** (webhook credentials are excluded from backups; they restore as `null`/`{}`). **`pluginInstances` rows redact `secret`, `verifyToken`, and `secret: true` config keys by default** (if the plugin manifest or config schema is unavailable, `config` is omitted rather than exported unredacted), and restored redacted instances are disabled with freshly generated secrets until reconfigured; pass `?includePluginSecrets=true` when migrating plugin credentials and treat the resulting payload as a credential dump. **`sessions` rows have any `user:pass` stripped from `proxyUrl`** (a value that does not parse as a URL exports as `null`), so a restored authenticated proxy reads `hasCredentials: false` and fails on the session's next start until the credentials are re-entered with `PATCH /api/sessions/:sessionId/proxy`. On Postgres the generated `body_ts` FTS column is stripped from `messages` so archives stay dialect-neutral.

`sessions`/`webhooks` are queried directly, so a hard DB error there fails the export. The other 16 are queried tolerantly: a _genuinely missing_ table (an older DB that has not run the migration) exports as `[]` and its name is listed in `skippedTables`; any other error (lock, I/O, timeout) fails the export rather than reporting the table as empty. Check `skippedTables` before restoring: a skipped table is "not migrated yet", not "exported empty".

`omittedInlineMedia` counts, per table, the inline media payloads the `EXPORT_INLINE_MEDIA_BUDGET_BYTES` budget dropped. Zeroes mean everything fitted; an archive with a non-zero count still restores, but those rows come back without their media.

**Errors:** `400` invalid `includePluginSecrets` query parameter (must be `"true"` or `"false"`) · `401` · `403` · `409` `IMPORT_ALREADY_RUNNING` (a data import is running; export after it finishes) or `EXPORT_IN_PROGRESS` (another export is still being downloaded) · `500` DB error before the first byte (a later one resets the connection, see above) · `503` `EXPORT_STOPPED` (the gateway stopped before the first byte; a copy of the database being written for the export is ended and removed) · `507` `EXPORT_NO_ROOM_FOR_SNAPSHOT` (SQLite outside WAL mode only: no room beside the database for the copy the export reads and the headroom it leaves; the message names the bytes the copy needs, the headroom and the bytes free)

---

#### POST /api/infra/import-data

Replace all Data DB rows with the supplied export. **Destructive and transactional (all-or-nothing).**

> **The replace covers all 18 migration tables, not just the ones you send.** Inside the transaction every table in the migration set is emptied first and only then re-populated from the payload, so a table you omit ends up **empty**, not untouched. Always restore a payload produced by `GET /api/infra/export-data` of the same or a newer build; a hand-built body carrying only a subset silently wipes the rest.

**Auth:** API key (ADMIN) with no `allowedSessions`, `allowedChats` or `deniedPermissions`

**Request body** — `ImportDataDto`. Post the whole export file: alongside `tables`, `force` and `stopOrphans`, the DTO accepts and ignores the export's `exportedAt`, `dataDbType`, `counts`, `skippedTables` and `omittedInlineMedia`. Any other property is rejected with `400`.

| Field                         | Type                | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------- | ------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tables`                      | object              | Yes      | Container of per-table row arrays, keyed exactly as the export's `tables`. Absent, `null` or not an object is rejected `400` before the restore runs                                                                                                                                                                                                                                                                                                                              |
| `tables.sessions`             | `SessionRow[]`      | No       | Inserted first; a row whose `id` or `name` is not a safe directory name refuses the whole restore before any engine is stopped or the transaction opens (`imported:false`, the row named in `warnings`; see the orphan-engine pre-flight below). An ACTIVE status in the backup (`ready`, `initializing`, ...) describes the source host's engines: restored as `disconnected` (a notice counts them), unless the session is held by a live peer whose claim the import preserves |
| `tables.webhooks`             | `WebhookRow[]`      | No       | Export rows omit `secret`/`headers`; an absent key restores as `null`/`{}`                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tables.messageBatches`       | `MessageBatchRow[]` | No       | snake_case columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tables.*` (the remaining 15) | `Row[]`             | No       | Same keys as the export; an omitted table restores **zero** rows into an emptied table                                                                                                                                                                                                                                                                                                                                                                                            |
| `stopOrphans`                 | boolean             | No       | Stop the running engines for sessions the backup does not contain, inside this request and before the replace (best-effort, time-bounded per engine). Preferred over `force`                                                                                                                                                                                                                                                                                                      |
| `force`                       | boolean             | No       | Legacy escape hatch: proceed despite orphaned engines and leave them running until a process restart (`restartRequired: true`)                                                                                                                                                                                                                                                                                                                                                    |

```json
{
  "tables": {
    "sessions": [
      {
        "id": "s1",
        "name": "main",
        "status": "ready",
        "phone": "15551234567",
        "pushName": "Me",
        "config": {},
        "proxyUrl": null,
        "proxyType": null,
        "connectedAt": "2026-06-25T00:00:00.000Z",
        "lastActiveAt": "2026-06-25T00:00:00.000Z",
        "createdAt": "2026-06-25T00:00:00.000Z",
        "updatedAt": "2026-06-25T00:00:00.000Z"
      }
    ],
    "webhooks": [],
    "messages": [],
    "messageBatches": [],
    "messageBatchResults": [],
    "templates": [],
    "baileysStoredMessages": [],
    "lidMappings": [],
    "chatStates": [],
    "pluginInstances": [],
    "conversationMappings": [],
    "ingressEvents": [],
    "webhookDeliveryFailures": [],
    "webhookOutboxEvents": [],
    "integrationDeliveryFailures": [],
    "statusUpdates": [],
    "automationRules": [],
    "pacingChatSpellings": []
  },
  "stopOrphans": true
}
```

**Response** `200`

```json
{
  "imported": true,
  "counts": {
    "sessions": 1,
    "webhooks": 0,
    "messages": 0,
    "messageBatches": 0,
    "messageBatchResults": 0,
    "templates": 0,
    "baileysStoredMessages": 0,
    "lidMappings": 0,
    "chatStates": 0,
    "pluginInstances": 0,
    "conversationMappings": 0,
    "ingressEvents": 0,
    "webhookDeliveryFailures": 0,
    "webhookOutboxEvents": 0,
    "integrationDeliveryFailures": 0,
    "statusUpdates": 0,
    "automationRules": 0,
    "pacingChatSpellings": 0
  },
  "warnings": [],
  "notices": [
    "1 imported session(s) carried an active status (the source host's engines): restored as disconnected - start them via POST /api/sessions/:id/start or let auto-start adopt them."
  ],
  "restartRequired": false,
  "orphanedEngines": [],
  "stoppedOrphanEngines": [],
  "failedOrphanEngines": []
}
```

`warnings` are per-row import failures — they force a **rollback** and `imported:false`. On PostgreSQL the import stops at the first row the database rejects, so `warnings` holds that one failure; SQLite lists every rejected row. `notices` are non-fatal operator messages (orphan-engine reconciliation detail, sessions restored as disconnected, a plugin binding re-sync that failed or could not reach a plugin) and never roll anything back. `restartRequired` is `true` from any of four causes: engines left pointing at sessions the restore removed (`force`), an orphan teardown that failed, sessions running on another node, which this request has no channel to stop, or plugin instance bindings that could not be re-synced after the commit. `orphanedEngines` lists the orphaned session ids the restored data no longer contains; `stoppedOrphanEngines`/`failedOrphanEngines` report how teardown went (either before the replace under `stopOrphans`, or after commit for a session started while the restore ran).

**Orphan-engine pre-flight.** An archive with no rows in any table never reaches it: it is refused first with `200`, `imported:false` and the warning `Backup contained no rows to restore; refused to replace existing data. Check the file.`, so no `409` is raised, no engine is stopped and no transaction opens, whatever `force` or `stopOrphans` say. An archive holding a row the import would refuse (an unsafe session id or name, or a session id of more than 128 characters, which no session route takes, malformed webhook events or filters, malformed automation-rule conditions, two templates of one session whose names match once NUL characters are dropped, or JSON text that does not parse in a session `config`, webhook `headers`, plugin instance `config`, conversation mapping `metadata` or message batch `messages`/`options`/`progress`/`results`, which every later read of the row would fail on) is refused the same way, with each such row named in `warnings`. For any other archive, before the transaction opens, any session whose id is absent from `tables.sessions` and that has a running or starting engine on this node, or is waiting to relaunch after a failed reconnect, is an orphan (the replace would delete its DB row, leaving an unstoppable engine writing into freshly restored tables). Default behaviour is to refuse with `409` listing those ids; `stopOrphans: true` stops them in-request and proceeds (a session with no engine yet has its start aborted or its pending relaunch cancelled, and is named in `notices` rather than `stoppedOrphanEngines`); `force: true` proceeds and leaves them running until restart. Any session the restore removes that starts on this node while the restore runs is stopped once the restore commits and is reported in `orphanedEngines` / `stoppedOrphanEngines` / `failedOrphanEngines`, regardless of flags (`force` still keeps the engines the pre-flight found).

Because that pre-flight runs _before_ the transaction, its teardown is not covered by the rollback. A response with `imported:false`, and a `409` raised once the pre-flight has run (`IMPORT_NESTED_TRANSACTION`, `IMPORT_SESSION_DELETE_RUNNING`), therefore still reports the engines it really stopped (`orphanedEngines`, `stoppedOrphanEngines`, `failedOrphanEngines`; such a `409` names in `notices` any start or relaunch the stop cancelled), and `restartRequired` on that path means only that a teardown **failed** — a cleanly stopped orphan leaves its session row intact (restart it with `POST /sessions/{sessionId}/start`), and an engine `force` left running was never orphaned after all, since the data that would have orphaned it was not replaced.

Inside the transaction every migration table is emptied. `webhooks` and `sessions` are DELETEd directly, so a missing table there fails the restore; the other 16 go through a tolerant helper where a _genuinely missing_ table is skipped. Any other DELETE failure propagates to the rollback. Rows are then re-inserted, sessions first. JSON object/array fields are auto-stringified before insert, and the Postgres-form `$N` placeholders are rewritten for SQLite. Two guards return `imported:false` after a rollback: any `warnings`, and a payload that holds rows but restores **zero** of them (a wrong backup would otherwise commit a silent wipe; the response then carries `Backup contained no rows to restore; refused to replace existing data. Check the file.`). On commit the lid→phone mirror is reloaded from the restored rows.

On commit, plugin instance bindings are also re-applied: a session bound only by an enabled instance the backup lacks, restores disabled or binds to another session, is dropped from that plugin's active sessions and its per-session config is cleared, and once no restored instance binds it, enabled or not, the chats the plugin had taken over there are handed back as §6.4.17 describes; then every restored enabled instance is bound again, and a restored takeover on a session its plugin no longer runs on, no restored instance binds and no other node holds on a live lease is handed back too. Sessions activated through `PUT /api/plugins/:id/sessions` with no instance behind them are left alone. A plugin with no recorded activation on this host, such as one installed just before the restore, runs on every session, unless it had an enabled all-sessions instance and the backup restores none enabled: it then runs only on the sessions its restored enabled instances bind, as after deleting its all-sessions instances. Narrow it with `PUT /api/plugins/:id/sessions`. If that re-sync fails, or the restore drops, changes or adds the scope or config of an enabled instance of a plugin that is installed but not loaded, which the re-sync cannot reach, the import still commits, with a notice naming the cause and `restartRequired: true`. A restart re-applies the restored enabled instances but does not retire a binding the restore dropped, so check each plugin, once it is loaded, with `GET /api/plugins/:id` and correct it with `PUT /api/plugins/:id/sessions` and, for a session's config, `PUT /api/plugins/:id/config/:sessionId` with `{"config": {}}`, as the notice says. A session-wide (wildcard) instance's config was merged into the plugin's base config when it was bound. On commit, a restore retracts the secret fields that a wildcard instance it drops, disables, re-scopes or rolls back had contributed, and leaves that instance's other keys in place; overwrite those with `PUT /api/plugins/:id/config`. If the re-sync fails, or the plugin is not loaded, the secrets stay in the base config until they are removed the same way.

**Errors:** `400` `tables` absent/not an object, a table whose value is not an array of rows, a row that is not an object (`null`, a bare string, a nested array), a flag spelled as anything but a boolean or exact `true`/`false`, or a property the route does not accept — nothing is written, and field-level detail is suppressed in production unless `VALIDATION_ERROR_DETAIL=true` · `401` · `403` · `409` refused, with the reason in `code` — `IMPORT_WOULD_ORPHAN_ENGINES` (sessions the backup does not contain are running, starting or waiting to relaunch; retry with `stopOrphans` or `force`), `IMPORT_ALREADY_RUNNING` (another import is running; wait for it), `EXPORT_IN_PROGRESS` (a data export is running; wait for it), `IMPORT_NESTED_TRANSACTION` (another database transaction holds the connection; retry with nothing else in flight), `IMPORT_SESSION_DELETE_RUNNING` (on PostgreSQL, a session is being deleted, or a delete, a takeover or another restore held the database past the lock wait; retry once it has ended) · `413` the body is above `BODY_SIZE_LIMIT` or half the in-flight body budget (raise the limit), or, with code `IMPORT_TOO_LARGE`, within the limit but more than this process has the memory to restore. The body is decoded to one string and parsed whole, which takes about 2.2 bytes of heap per byte of a backup all in ASCII, so before the body is read one larger than the free heap divided by 2.5 is refused (about 411 MB measured on a gateway with a 1 GiB heap), as is any above 536,870,888 bytes. One character outside Latin-1 anywhere in the body (an emoji, a typographic apostrophe; accented letters such as é are Latin-1) makes the whole decoded string two bytes a character, so once the body is read, and before it is decoded, one holding such a character is refused when it is larger than the free heap divided by 4 (about 259 MB on that heap). The message names the size and the limit, and nothing is parsed or written. A caller without an admin key that no session or chat restriction or blocked capability limits, the only kind the route accepts, is refused with that code above 25 MiB (26,214,400 bytes) whatever the memory, and is not told the limit. A body sent without `Content-Length` (chunked) counts as `BODY_SIZE_LIMIT` long, and when that is above the limit the message says the length is needed; `curl --data-binary @file` sends it · `500` unrecoverable DB error · `503` `IMPORT_STOPPED` (the gateway stopped while a SQLite restore ran; the restore was rolled back and the data is as it was, so restore again once the gateway is back)

> A malformed archive is answered before the restore opens its transaction. Every table present is checked for being an array, and every row in it for being an object — not just `sessions`, since the rest are read inside the transaction where the same mistake would fail mid-restore instead of ahead of it. A hand-edited or truncated backup therefore reports `400` naming the offending `tables.<name>[<index>]`, rather than the `500` that told the operator the server had broken when their file was simply wrong.

> **On a SQLite data database the restore holds the data, not the gateway.** It writes on a connection of its own, 500 rows at a time with turns of the event loop between them, so `GET /api/health/live`, `GET /api/health/ready`, websocket clients and WhatsApp sessions keep being served; it pauses briefly while it parses the posted backup, before it starts, and while it commits. Every other read or write of the data database waits until the restore has committed or rolled back, one to two minutes for 500,000 messages on the hosts measured, and then sees the data from before it or after it. A request that carries a body waits with its body unread, at most 256 at once (beyond that `503` with `Retry-After`). A stop rolls the restore back: once the shutdown grace (`SHUTDOWN_DELAY_MS`, 3 s by default) has run out, the restore stops within its next 500 rows, the data stays as it was, and the request is answered `503` `IMPORT_STOPPED`; a restore that ends within the grace completes. A SIGKILL also leaves the database as it was, since the restore is one transaction. On the Helm chart the liveness probe keeps answering, so a long restore is not restarted. [14 - the import notes](./14-migration-guide.md#143-database-migration-sqlite--postgresql) say more. On a PostgreSQL data database the restore does not hold the gateway; it was not measured. It does not run beside a session delete there: when a session is being deleted by the time it takes the database, or it cannot take the database within its lock wait (`DATABASE_STATEMENT_TIMEOUT_MS`), it answers `409` and replaces nothing (orphan engines it stopped by then stay stopped), and a delete begun while it holds the database answers `503`. No lapsed node's session is taken over meanwhile: a stop or delete of one answers `503`, a start does too unless the restore ends while it still waits for the session row, and the takeover sweep tries again.

---

#### GET /api/infra/storage/files/count

File count and total size in the active storage backend. The count follows the export: on S3 a key ending in `/` (a folder placeholder) and a key that is not a safe storage path are left out of both.

**Auth:** API key (ADMIN)

**Response** `200`

```json
{ "storageType": "local", "count": 128, "sizeBytes": 5242880, "sizeMB": "5.00" }
```

**Errors:** `401` · `403` · `409` the local storage directory cannot be enumerated completely, so the count would leave files out: it holds a symbolic link, a directory the app cannot read (permission denied), or one nested 20 levels deep or more; `message` names the path relative to the storage root and the cause, and the export refuses the same store the same way. Replace a link with a bind mount or fix the permissions, then retry · `500` · `503` `STORAGE_TYPE=s3` but the bucket has not been reachable since boot, or its credentials are missing (this route, the export and the import refuse rather than report on the local fallback directory; an outage after the bucket was reachable answers `500`)

---

#### GET /api/infra/storage/export

Export all storage files into a `tar.gz` under `data/exports` and return its **server-side path** (not a download stream).

**Auth:** API key (ADMIN) with no `allowedSessions`, `allowedChats` or `deniedPermissions`

**Response** `200`

```json
{ "message": "Storage export completed", "download": "data/exports/storage-export-1750000000000-abc.tar.gz" }
```

`download` is a server filesystem path — feed it back to `POST /api/infra/storage/import`. The archive is auto-deleted after `STORAGE_EXPORT_TTL_MS` (default 1h). It holds a copy of every stored file, so it is written owner-only (`0600` in a `0700` `data/exports` directory), like the local media store.

**Errors:** `401` · `403` · `409` the local storage directory cannot be enumerated completely, so the archive would leave files out (a symbolic link, a directory the app cannot read, or one nested too deep; `message` names the path relative to the storage root and the cause; nothing is written), or another storage export or import is already in progress · `500` · `503` S3 configured but not reachable since boot (a later outage answers `500`)

---

#### POST /api/infra/storage/import

Import storage files from a `tar.gz` located inside the `data/` directory.

**Auth:** API key (ADMIN) with no `allowedSessions`, `allowedChats` or `deniedPermissions`

**Request body** — `ImportStorageDto` (class-validated; path-safety is additionally enforced manually)

| Field      | Type   | Required | Constraints                                                        | Description                                                     |
| ---------- | ------ | -------- | ------------------------------------------------------------------ | --------------------------------------------------------------- |
| `filePath` | string | Yes      | Must resolve inside `<cwd>/data` **and** exist on disk, else `400` | Path to the archive (constrained to `data/` to block traversal) |

```json
{ "filePath": "./data/exports/storage-export-1750000000000-abc.tar.gz" }
```

**Response** `200`

```json
{ "imported": true, "count": 128, "failed": 0, "storageType": "local" }
```

`failed` counts archive entries the store refused to write; a bad or traversing entry is skipped without failing the rest. `imported` is `false` when entries failed and none was written.

**Errors:** `400` missing/out-of-`data/`/not-found path, or `Storage import failed: <reason>` when the file is not a readable gzip tar archive or exceeds the import resource caps `STORAGE_IMPORT_MAX_BYTES` (per file), `STORAGE_IMPORT_MAX_ENTRIES` or `STORAGE_IMPORT_MAX_TOTAL_BYTES` (an abort keeps the entries written before it, since there is no rollback, and each entry overwrites on a re-run; a re-run under the same caps stops at the same entry, so for a cap abort first raise the matching setting on the destination as the migration guide describes, and for an unreadable archive re-run with a sound copy) · `401` · `403` · `409` another storage import or export is already in progress · `500` · `503` S3 configured but not reachable since boot (a later outage answers `200` with `imported: false` and the entries in `failed`)

---

#### GET /api/plugins

List all loaded plugins (built-in + installed), with secret config values redacted.

**Auth:** API key (ADMIN)

**Response** `200` — `PluginDto[]` (bare array, `[]` if none)

```json
[
  {
    "id": "chat-flow",
    "name": "Chat Flow",
    "version": "1.0.0",
    "type": "extension",
    "description": "Visual reply flows",
    "author": "openwa-plugins",
    "status": "enabled",
    "config": { "apiKey": "***" },
    "builtIn": false,
    "provides": ["message-hook"],
    "ingressCapable": false,
    "sessionScoped": true,
    "activeSessions": ["*"],
    "loadedAt": "2026-06-25T00:00:00.000Z",
    "enabledAt": "2026-06-25T00:01:00.000Z"
  }
]
```

`type` is one of `engine | storage | queue | auth | extension`; `status` is `installed | enabled | disabled | error`. `activeSessions: ["*"]` means all sessions. `ingressCapable` is `true` when the plugin declares an ingress route and the `webhook:ingress` permission. Optional fields: `configSchema`, `configUi`, `i18n`, `sessionConfig` (secrets redacted), `error`.

**Errors:** `401` · `403`

---

#### GET /api/plugins/catalog

List the remote plugin catalog annotated with this instance's install state. (Declared before `:id` so `catalog` is not captured as an id.)

**Auth:** API key (ADMIN)

**Response** `200` — bare array

```json
[
  {
    "id": "group-translate",
    "name": "Group Translate",
    "version": "1.2.0",
    "type": "extension",
    "description": "Auto-translate group messages",
    "author": "openwa-plugins",
    "download": "https://github.com/openwa-plugins/group-translate/releases/download/v1.2.0/group-translate.zip#sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "installed": true,
    "installedVersion": "1.1.0",
    "updateAvailable": true
  }
]
```

The catalog is fetched from `PLUGIN_CATALOG_URL`, which defaults to the OpenWA-plugins `plugins.json` on raw.githubusercontent.com. An empty value falls back to that default, so the catalog cannot be disabled, and on a host that cannot reach it this route answers `400`.

The dashboard installs and updates an entry by passing its `download` URL to `POST /api/plugins/install-url` or `POST /api/plugins/:id/update`, so the pin rule of those routes applies: under `NODE_ENV=production` (unless `PLUGIN_INSTALL_REQUIRE_PIN=false`) an entry whose `download` has no `#sha256=` pin cannot be installed. Every entry in the default catalog carries one.

**Errors:** `400` catalog fetch failed / not a JSON array / an entry without a text `id`, `name` or `version`, or with a non-text optional field · `401` · `403`

---

#### GET /api/plugins/:id

Get a single plugin by id.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Response** `200` — single `PluginDto` (same shape as the list element, secrets redacted).

**Errors:** `401` · `403` · `404` `Plugin {id} not found`

---

#### GET /api/plugins/:id/config-ui

Serve a plugin's sandboxed config-UI entry HTML (for an opaque-origin iframe `srcdoc`; the dashboard
applies its document-specific CSP nonce to inline scripts, shows this editor alone in place of the generated schema form, and shows an error when the editor's bridge does not initialize within 5 s).

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Response** `200` — raw HTML (not JSON). Headers: `Content-Type: text/html; charset=utf-8`, `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`.

**Errors:** `401` · `403` · `404` plugin missing, no `configUi.entry`, file missing, or containment-check failure

---

#### GET /api/plugins/:id/health

Check a plugin's health (delegates to the loader / sandboxed workers).

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Response** `200`

```json
{ "healthy": true }
```

Internal failures are reported in-band as `{ "healthy": false, "message": "…" }` with HTTP 200.

**Errors:** `401` · `403` · `404` unknown id

---

#### POST /api/plugins/install

Install a plugin from an uploaded `.zip` package.

**Auth:** API key (ADMIN)

**Request body** — `multipart/form-data` (no DTO)

| Field  | Type            | Required | Constraints                                  | Description                         |
| ------ | --------------- | -------- | -------------------------------------------- | ----------------------------------- |
| `file` | binary (`.zip`) | Yes      | ≤ 5 MB; must contain a valid plugin manifest | Form field name is literally `file` |

**Response** `201` — the newly installed `PluginDto`.

Reinstalling over a plugin whose code went missing is supported and is the recovery the boot warning
prescribes: its `ctx.storage` directory, config, session activations and enabled-on-boot decision are
all kept. A directory the gateway did not install is still refused. A reinstall that fails leaves that directory as it found it: files the install created are removed, and a stored file that one of its entries replaced is put back.

**Errors:** `400` no file / invalid package / install failed · `401` · `403` · `409` plugin already loaded, or a directory under that id the gateway did not install · `413` package larger than 5 MB

---

#### POST /api/plugins/install-url

Install a plugin by downloading its `.zip` from a URL (SSRF-guarded fetch: host validated, redirects followed with every hop re-validated through the guard and the chain capped at 5 hops, size-capped at `plugins.downloadMaxBytes`, default 5 MB). `https://` is accepted (production also requires the content pin, below); plain `http://` is only accepted when the URL carries a content pin (below) — the package is executable code and must be integrity-protected in transit; private-network targets remain subject to the SSRF guard. A redirect hop that downgrades back to plain `http://` mid-chain is likewise refused (set `PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true` only if your vendor genuinely redirects that way); a chain over the cap fails with an explicit "too many redirects" error.

Content pinning: append `#sha256=<64 hex>` (URL fragment — never sent to the server) to require the downloaded bytes to match that digest; the fragment is the only honored marker — query params are deliberately ignored. A mismatch or a malformed marker fails the install closed. The pin is always REQUIRED over plain HTTP, which is rejected without one. Over HTTPS it is also REQUIRED when `NODE_ENV=production` (the Docker image, compose and Helm default) unless `PLUGIN_INSTALL_REQUIRE_PIN=false`; elsewhere it is optional over HTTPS (TLS + the SSRF guard are the baseline) unless `PLUGIN_INSTALL_REQUIRE_PIN=true`. An unpinned URL the deployment requires a pin for fails with `400`.

**Auth:** API key (ADMIN)

**Request body** — `InstallFromUrlDto` (class-validated; extra fields → `400`)

| Field | Type   | Required | Constraints                                                     | Description                                                                                                        |
| ----- | ------ | -------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `url` | string | Yes      | `@IsUrl({ protocols:['http','https'], require_protocol:true })` | Absolute URL of the package; plain http only with a `#sha256=` digest pin, which production also requires on https |

```json
{
  "url": "https://github.com/openwa-plugins/chat-flow/releases/download/v1.0.0/chat-flow.zip#sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

The digest shown is a placeholder: use the SHA-256 of the `.zip` (`sha256sum chat-flow.zip`).

**Response** `201` — the newly installed `PluginDto`.

**Errors:** `400` invalid URL / download, integrity check, or package invalid · `401` · `403` · `409` already installed, or the plugin is still being restored after startup (retry shortly)

---

#### POST /api/plugins/:id/enable

Enable a plugin.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Response** `200`

```json
{ "success": true, "message": "Plugin chat-flow enabled successfully" }
```

Enable failures are returned in-band as `{ "success": false, "message": "…" }` (still HTTP 200).

**Errors:** `401` · `403` · `404` unknown id · `409` the plugin is still being restored after startup (retry shortly)

---

#### POST /api/plugins/:id/disable

Disable a plugin.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Response** `200`

```json
{ "success": true, "message": "Plugin chat-flow disabled successfully" }
```

The engine plugin `ENGINE_TYPE` selects (`baileys` or `whatsapp-web.js`) cannot be disabled at runtime:
the gateway runs that engine whatever its plugin status says. The request is refused in-band as
`{ "success": false, "message": "…" }` (still HTTP 200) and changes nothing; set `ENGINE_TYPE` and
restart to switch engines.

**Errors:** `401` · `403` · `404` unknown id · `409` the plugin is still being restored after startup (retry shortly)

---

#### PUT /api/plugins/:id/config

Update a plugin's base configuration object.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Request body** — `PluginConfigDto` (class-validated; body must be exactly `{config:{…}}`)

| Field    | Type   | Required | Constraints   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------- | ------ | -------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config` | object | Yes      | `@IsObject()` | Keys to set, merged over the stored config: omitted keys keep their value. Every key sent is stored except a masked key with nothing stored behind it, which keeps its current value; for a built-in engine plugin (`whatsapp-web.js`, `baileys`) a stored key overrides its `.env`-derived setting on every later boot, so send only the keys you mean to change, not the whole object `GET /api/plugins/:id` returns. Masked/sentinel secret values mean "unchanged" and are restored from the stored config, as does an empty string; send `null` for a secret to remove the stored value. On a built-in engine plugin, nested objects merge recursively while arrays and scalars replace, a `null` at any depth removes that stored override so the key takes its `.env`-derived value again, and a running session keeps the launch options it started with until it restarts. An extension plugin's base config merges by top-level key only, and a `null` is stored as sent. |

```json
{ "config": { "apiKey": "sk-...", "replyDelayMs": 1500 } }
```

**Response** `200`

```json
{ "success": true, "message": "Plugin chat-flow configuration updated" }
```

Update failures are returned in-band as `{ "success": false, "message": "…" }` (HTTP 200).

**Errors:** `400` extra top-level field · `401` · `403` · `404` unknown id · `409` the plugin is being uninstalled; nothing was changed · `500` a write that points a `net.allowConfigHosts` key at another origin first clears the secrets the plugin's instances inherit from it, and that step failed; nothing was changed · `503` the database could not serve that step (see the `503` row above), or on SQLite another database transaction stayed open for 10 s; nothing was changed, retry

---

#### PUT /api/plugins/:id/config/:sessionId

Set (or clear) a plugin config override for a specific session.

**Auth:** API key (ADMIN)

**Path parameters**

| Name        | Type   | Description                     |
| ----------- | ------ | ------------------------------- |
| `id`        | string | Plugin id                       |
| `sessionId` | string | Session the override applies to |

**Request body** — `PluginConfigDto`

| Field    | Type   | Required | Constraints   | Description                                                                                                                                                                                                                                   |
| -------- | ------ | -------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config` | object | Yes      | `@IsObject()` | Per-session override slice. Empty `{}` clears the override (falls back to base config). Masked secrets restored from the existing per-session value; a secret sent as `null` is dropped from the override, so the session uses the base value |

```json
{ "config": { "replyDelayMs": 3000 } }
```

**Response** `200`

```json
{ "success": true, "message": "Plugin chat-flow configuration for session session-1 updated" }
```

**Errors:** `400` plugin is global (not session-scoped) / extra field · `401` · `403` · `404` unknown id · `409` the plugin is being uninstalled; nothing was changed

---

#### PUT /api/plugins/:id/sessions

Set which sessions a session-scoped plugin is activated for. This is a **full replacement** of the plugin's global activation set: the supplied `sessions` array overwrites `activeSessions` in its entirety (not a merge), so an omitted session is deactivated and `[]` deactivates the plugin for every session. A session the new set drops has the chats the plugin had taken over there handed back to the bot, unless one of its integration instances, enabled or not, still binds that session or another node holds it on a live lease (§6.4.17).

**Auth:** API key (ADMIN) that is **not restricted to specific sessions** (`@RequireUnscopedKey`). As on the other plugin lifecycle routes, a session-scoped key is rejected with `403` whatever it sends. Here it matters most: because the route replaces the whole activation set, even a request confined to its own `allowedSessions` would silently delete every other session's activation, so the fence refuses scoped keys before the handler runs. Use an unrestricted ADMIN key. (The per-session config override route `PUT /api/plugins/:id/config/:sessionId` is a different operation and stays scoped to the addressed session.)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Request body** — `PluginSessionsDto` (class-validated)

| Field      | Type     | Required | Constraints                              | Description                                             |
| ---------- | -------- | -------- | ---------------------------------------- | ------------------------------------------------------- |
| `sessions` | string[] | Yes      | `@IsArray()`, `@IsString({ each:true })` | Session ids to activate for. `["*"]` = all, `[]` = none |

```json
{ "sessions": ["*"] }
```

**Response** `200` — the updated `PluginDto` (reflecting the new `activeSessions`).

**Errors:** `400` plugin is global · `401` · `403` key is session-scoped (full activation replacement requires an unrestricted key) · `404` unknown id · `409` the plugin is being uninstalled; nothing was changed · `500` the plugin registry could not be written; nothing changed

---

#### POST /api/plugins/:id/update

Update an installed plugin in place from a URL, preserving config + enabled state. The new package is written to a staging sibling and validated BEFORE the running plugin is stopped, then swapped in with two renames (live → backup, staging → live); a failure before or during the swap restores the previous version, and a process crash mid-swap is reconciled at boot (the backup is restored when the live directory is missing), so an interrupted update can never make the plugin silently vanish. An update of a plugin the operator switched on (not one in `error`) that is still applying once shutdown has begun is refused, or rolled back if the swap already happened, and answered with `503`, since the new version cannot be started to prove it works. The URL follows the same transport and pin rules as `install-url`: plain http only with a `#sha256=` digest pin, and https needs the pin too under `NODE_ENV=production` unless `PLUGIN_INSTALL_REQUIRE_PIN=false` (fail-closed on mismatch).

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description                                      |
| ---- | ------ | ------------------------------------------------ |
| `id` | string | Plugin id (must match the package's manifest id) |

**Request body** — `InstallFromUrlDto` (class-validated)

| Field | Type   | Required | Constraints                                                     | Description                                                                                                                      |
| ----- | ------ | -------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `url` | string | Yes      | `@IsUrl({ protocols:['http','https'], require_protocol:true })` | Absolute URL of the new `.zip` (SSRF-guarded download); http only with a `#sha256=` pin, which production also requires on https |

```json
{
  "url": "https://example.com/plugins/chat-flow-1.1.0.zip#sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

**Response** `201` — the updated `PluginDto`.

**Errors:** `400` download/package invalid, manifest id mismatch, or built-in plugin · `401` · `403` · `404` unknown id · `409` the plugin is still being restored after startup (retry shortly) · `503` shutdown began before the update of a plugin the operator switched on finished applying (the previous version is kept)

---

#### DELETE /api/plugins/:id

Uninstall a plugin: dispatch its `onUnload` lifecycle hook, delete its conversation mappings (which hands every chat it had taken over back to the bot), delete its files, remove its `ctx.storage` data directory (`<dataDir>/plugins/<id>` — a separate tree when `PLUGINS_DIR` points outside the data dir), and drop its registry entry last. It first stores the entry emptied of config, session activation, per-session config and the enable decision, so an uninstall that stops part-way leaves the plugin disabled and unconfigured. Built-in plugins are protected. A plugin that is installed but not loaded — one whose code went missing — can be uninstalled too; there is simply no runtime to tear down first. `404` therefore means an id the gateway has no registry entry for.

**Auth:** API key (ADMIN)

**Path parameters**

| Name | Type   | Description |
| ---- | ------ | ----------- |
| `id` | string | Plugin id   |

**Response** `200`

```json
{ "success": true, "message": "Plugin chat-flow uninstalled successfully" }
```

Note: this DELETE returns `200` with a body (not the usual `204`).

**Errors:** `400` cannot uninstall (e.g. built-in, or a package or storage folder that could not be removed; the emptied registry entry stays, so the call can be repeated) · `401` · `403` · `404` unknown id · `409` the plugin is still being restored after startup (retry shortly) · `500` the plugin registry could not be written; nothing was removed

When only the final registry delete fails, the answer is `200` with a message that the emptied entry stayed and that names this call; repeat it once the registry is writable. The plugin is no longer listed by `GET /api/plugins`, so the dashboard has no card left to repeat it from. A `400` raised after the entry was emptied is still audited, as `plugin_uninstalled` with `partial: true` and the error. While the uninstall unloads the plugin, `PUT /api/plugins/:id/config`, `PUT /api/plugins/:id/config/:sessionId` and `PUT /api/plugins/:id/sessions` for it answer `409` and change nothing.

The plugin's integration instances are not removed. Every boot that loads the id (after a reinstall, or with a package a part-way uninstall left behind) projects every enabled instance back onto the plugin: its config (secrets included) and its session scope. For a reinstall that starts with none of them, delete them first with `DELETE /api/integration/plugins/:pluginId/instances/:instanceId`, which works with the plugin gone.

---

#### POST /api/integration/instances/:pluginId/:instanceId/redrive

Re-dispatch one bounded batch of dead-lettered inbound deliveries for an integration instance (see
**doc 25, Integration Fabric** for the DLQ and redrive design). Rows are drained fewest-attempts-first,
then oldest-first, up to `batchSize` (100) — so a row that keeps failing moves behind never-retried
rows instead of livelocking the window, while staying redrivable. `remaining` reports the DLQ depth
still outstanding after this batch. Only rows written under the instance's current session binding are
redriven and counted; rows of an earlier binding stay in the dead-letter table. A row another redrive is
dispatching is left out of the batch but counted in `remaining`, and so is one a redrive took and never
settled (its node stopped, or the database refused the write after the dispatch) until five minutes after
it was taken, when a redrive takes it again and its handler may receive it twice (doc 25, section 25.7).

**Auth:** API key (ADMIN) · **Scope:** session-scoped (a key restricted to `allowedSessions` may only
redrive an instance whose current `sessionScope` is inside that allowlist; out of scope and missing
instances both answer `404`, so redrive can't be used to probe other sessions). An instance that is
disabled, or deleted when the key is not session-restricted, answers `409`: ingress dispatch refuses
such an instance, so its rows could only fail again. Re-enable the instance to replay its backlog.

**Path parameters**

| Name         | Type   | Description                   |
| ------------ | ------ | ----------------------------- |
| `pluginId`   | string | Plugin id owning the instance |
| `instanceId` | string | Instance id to redrive        |

**Response** `201`

```json
{ "redriven": 3, "remaining": 0, "batchSize": 100 }
```

**Errors:** `401` · `403` key role < ADMIN · `404` a **scoped** key's instance that is missing or outside its `allowedSessions` · `409` the instance is deleted or disabled

---

#### POST /mcp

MCP Streamable-HTTP / JSON-RPC 2.0 transport that exposes the agent-tool registry over the Model Context Protocol. **This is a transport, not a REST resource** — there is no NestJS controller, no DTO, and no `{success,data}` shape.

**Auth:** API key — sent as `X-Api-Key: <key>` **or** `Authorization: Bearer <key>`. Every request, including `initialize` and `tools/list`, needs a valid key: a missing, unknown, revoked or expired key, or a key carrying `allowedIps` (there is no genuine client IP on this mount), is refused before any MCP method runs, with an HTTP error, a JSON-RPC error body (`code: -32000`, `id: null`) and `WWW-Authenticate: Bearer` on a `401`. The role, session and chat checks run **per tool call** inside the MCP layer (not by the global Nest guard) and surface in-band.

Key facts:

- **Path is exactly `POST /mcp` — no `/api` prefix.** The global `api` prefix applies only to Nest controllers; this route is mounted straight on Express.
- Gated by **`MCP_ENABLED=true`**. When off, the module/route is never mounted and `POST /mcp` returns `404`.
- MCP is **read-only by default**: only read-tier tools are registered unless you set `MCP_READONLY=false` to expose write tools. Per-key sliding-window rate limit: `MCP_RATE_LIMIT_MAX` (default 60) per `MCP_RATE_LIMIT_WINDOW_MS` (default 60000). `MCP_MAX_RESULT_BYTES` (default 100000 bytes / 100 KB; set to `0` to disable the cap) returns every tool result as one text item, cut at that many bytes, instead of offloading a large one as an embedded base64 resource.
- Stateless transport: no session id and no standalone stream. Every POST must send `Content-Type: application/json` and `Accept: application/json, text/event-stream` (both types, even though the answer is a single message). A `200` answer is `text/event-stream` carrying one `event: message` frame whose `data:` line is the JSON-RPC envelope; a POST that carries only notifications gets `202` with an empty body. `GET /mcp` and `DELETE /mcp` answer `405` with `Allow: POST` and a JSON-RPC error body.
- Pre-auth per-IP throttle: `MCP_IP_RATE_LIMIT_MAX` (default 120) JSON-RPC messages per `MCP_IP_RATE_LIMIT_WINDOW_MS` (default 60000). Each element of a batch counts; an over-budget request gets HTTP `429` with a JSON-RPC error body and runs none of its messages, but still spends whatever budget the IP had left.

**Request body** — JSON-RPC 2.0 envelope (validated by the MCP SDK, **not** the Nest ValidationPipe)

| Field     | Type                     | Required | Description                                                                                                        |
| --------- | ------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `jsonrpc` | string                   | Yes      | Must be `"2.0"`                                                                                                    |
| `id`      | string \| number \| null | No       | Request id echoed back; null/absent for notifications                                                              |
| `method`  | string                   | Yes      | `initialize`, `tools/list`, `tools/call`, plus MCP lifecycle methods. Unknown → JSON-RPC error `-32601`            |
| `params`  | object                   | No       | Method-specific. For `tools/call`: `{ name, arguments }` where `arguments` must match the tool's zod `inputSchema` |

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "MessageSendText",
    "arguments": {
      "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
      "chatId": "6281234567890@c.us",
      "text": "Hello from MCP"
    }
  }
}
```

`MessageSendText` is a write tool: it is listed only with `MCP_READONLY=false` and needs an `OPERATOR` key.

**Response** `200` — `text/event-stream`; the `data:` line of its `event: message` frame is this JSON-RPC 2.0 envelope

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": { "content": [{ "type": "text", "text": "{\"messageId\":\"…\",\"timestamp\":1719312000}" }] }
}
```

For `tools/call` the result is an MCP `CallToolResult` (`content` array of `text` or embedded base64 `resource` items — payloads over 32768 bytes (32 KiB) of UTF-8 become a `resource`). **Tool-level failures are returned in-band as `CallToolResult` with `isError:true`** (HTTP stays 200), including a role, session or chat refusal (`name:'ForbiddenException'`), rate-limit hits (`message:'MCP rate limit exceeded'`), and an unknown tool or arguments that fail the tool's `inputSchema` (text `MCP error -32602: …`).

**Errors:** `401` for a missing or invalid key and `403` for a key carrying `allowedIps`, each with a JSON-RPC error body · `406` when `Accept` does not list both `application/json` and `text/event-stream` · `415` for a non-JSON `Content-Type` · `400` for malformed JSON, or with a `-32700` JSON-RPC error body for JSON that is not a valid JSON-RPC message · in-band JSON-RPC errors `-32601` (unknown method) and `-32603` (params that fail the method's schema, such as a `tools/call` without `name`; the message carries the validation issues), at HTTP 200 · `500` if the key lookup fails for a reason other than a refused key, or if the transport throws before headers are sent · `404` when `MCP_ENABLED` is not `true`

> The full catalog of MCP tools (names, tiers, schemas) is documented separately — see **doc 24, MCP Integration**. This section documents only the transport endpoint.

### 6.4.12 Search

Base path `/api/search`. Cross-session full-text message search over an open `SearchProvider` contract;
the built-in database full-text provider (PostgreSQL `tsvector`/`GIN`, SQLite `FTS5`) answers by
default with zero external dependencies. Search is on by default; set `SEARCH_ENABLED=false` to remove
the route and module entirely (the index is DB-maintained regardless — see
[26 - Global Search](./26-global-search.md)). Requires at least `OPERATOR` role.

**Auth:** API key (≥ `OPERATOR`) · **Scope:** session-scoped — a scoped key's `allowedSessions` is
injected server-side from the key (never from the query), so a scoped key cannot broaden its reach; a
key with a non-empty `allowedSessions` searches only those sessions, whatever its role; a key with a
null or empty `allowedSessions` searches all sessions.

#### GET /api/search

Search messages across sessions (active search provider).

**Query parameters**

| Name        | Type                            | Required | Default | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------- | ------------------------------- | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `q`         | string                          | **Yes**  | —       | Search term. Must be non-empty after trim; `400` for whitespace-only, over 1000 characters, over 32 words (punctuation separates words, a symbol or emoji that stands apart counts as a word, a whitespace-separated word said again counts once), or holding a NUL character. Passed to the active provider's native full-text matcher.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `match`     | enum (`word` \| `contains`)     | No       | `word`  | `word` matches whole words. `contains` matches any part of a word, ignoring case and accents (`voic` finds "Invoice", `cafe` finds "Café"); every term must appear, at least one term needs 3+ characters, on PostgreSQL 3+ letters or digits in a row, the terms together may hold at most 64 characters, spaces not counted (`400` otherwise, so a query of two-character words alone, as most Korean and many Chinese and Japanese words are, needs `word`), and `%`/`_` match literally. It ranks the 1,000 most recently stored matches by match quality (whole word, then word start, then inside a word; newest first within a score), so `total` is at most 1,000. Opt-in on the built-in provider: `501` unless the server sets `SEARCH_CONTAINS_ENABLED=true` and has finished building the index (on PostgreSQL also the `pg_trgm` and `unaccent` extensions). PostgreSQL also folds letters such as `Ł`, `ß` and `Ø` that SQLite keeps. See [26 - Global Search](./26-global-search.md#match-modes). |
| `sessionId` | string                          | No       | —       | Restrict to a single session id (intersected with the key's `allowedSessions` scope).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `chatId`    | string                          | No       | —       | Restrict to a single chat id. With the built-in provider, a phone also matches the chat's other stored forms (the other user dialect, any lid that resolves to it). For a key restricted to selected chats this must name an allowed chat (`403` otherwise), and its hits are also narrowed to the allowlist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `direction` | enum (`incoming` \| `outgoing`) | No       | —       | Filter by message direction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `type`      | string                          | No       | —       | Filter by stored message `type` (e.g. `text`, `image`, `video`). Compared against `messages.type`; not an enum validation, any string is accepted and unmatched values simply return no hits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `from`      | string                          | No       | —       | Filter by sender; with the built-in provider, matches `from` or a group message's `author`, and a phone also matches any lid that resolves to it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `dateFrom`  | integer (epoch ms)              | No       | —       | Inclusive lower bound on `timestamp`. Must be between -9007199254740991 and 9007199254740991; a non-numeric or out-of-range value is rejected with `400`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `dateTo`    | integer (epoch ms)              | No       | —       | Inclusive upper bound on `timestamp`. Must be between -9007199254740991 and 9007199254740991; a non-numeric or out-of-range value is rejected with `400`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `limit`     | integer (≥ 1)                   | No       | `50`    | Max hits to return. Clamped to `SEARCH_LIMIT_MAX` (default `100`). A non-integer value is rejected with `400`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `offset`    | integer (≥ 0)                   | No       | `0`     | Pagination offset, at most `100000`. A non-integer or larger value is rejected with `400`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

**Response** `200` — `SearchResults`

```json
{
  "hits": [
    {
      "messageId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
      "waMessageId": "true_62812...@c.us_3A...",
      "sessionId": "a1b2c3d4-...",
      "chatId": "6281234567890@c.us",
      "body": "full original message body...",
      "snippet": "...order <mark>confirmed</mark> for tomorrow…",
      "timestamp": 1751904000,
      "type": "text",
      "direction": "incoming",
      "from": "6281234567890@c.us",
      "score": 0.075
    }
  ],
  "total": 23,
  "tookMs": 6,
  "provider": "builtin-fts"
}
```

- `snippet` is a text excerpt with `<mark>`/`</mark>` highlight markers around the matched term (both
  dialects emit the same markers). The body text inside it is not HTML-escaped: split on the literal
  markers and render each segment as text, never the raw snippet as HTML.
- `timestamp` is Unix **seconds**, as in the message routes, while the `dateFrom`/`dateTo` bounds are
  epoch **milliseconds**.
- `total` is an exact count for pagination, computed lazily only when the returned page could be full. With
  `match=contains` it counts the ranked window, at most 1,000 matches.
- `provider` names which backend answered (e.g. `builtin-fts`); it is the registered `SearchProvider`
  id, so it is `plugin:<pluginId>` when an enabled search plugin supersedes the built-in provider under
  `SEARCH_PROVIDER=auto` (that variable takes `auto`, `builtin-fts` or `none`, never a plugin id). A plugin provider
  receives `chatId` and `from` as the caller sent them, without the other stored forms the built-in
  provider matches.
- `score` is optional and provider-specific (rank ordering is stable within a provider; cross-provider
  scores are not comparable). Hits come back most relevant first, but the built-in `match=word` score
  runs in opposite directions by database: on SQLite it is FTS5's bm25 rank, negative, lower meaning
  more relevant; on PostgreSQL it is `ts_rank`, higher meaning more relevant. The built-in provider on
  SQLite leaves it out for a key restricted to selected sessions or chats, since it is computed over
  the whole index. With `match=contains` it is the match quality on both dialects (3 per term found as
  a whole word, 2 at a word start, 1 inside a word) and every key gets it, since it reads only its own
  message: its first 4,096 characters (UTF-16 units, an emoji counts two), so a term found only past
  them adds nothing, and a hit with no term in them gets a snippet without `<mark>`.

**Errors:** `400` empty/whitespace `q` or one holding a NUL character, a non-numeric `dateFrom`/`dateTo`/`limit`/`offset`, a `dateFrom`/`dateTo` beyond 9007199254740991 in either direction, an `offset` above `100000`, an unknown `match`, a
`match=contains` query with no term of 3 or more characters (on PostgreSQL, 3 letters or digits in a row) or with more than 64 characters in its terms, or a malformed
SQLite FTS5 query (unbalanced quote/paren, bare operator) — Postgres's `websearch_to_tsquery` is
tolerant and has no equivalent · `401` missing/invalid `X-API-Key` · `403` key role below `OPERATOR`, or a chat-restricted key
that names a `chatId` outside its allowlist or hits a plugin provider without built-in fallback ·
`501` no search provider configured (including a non-FTS5 SQLite build, where the provider is absent), or for
`match=contains` the trigram index is not usable: `SEARCH_CONTAINS_ENABLED` is off, the index is still being built,
or it cannot be (PostgreSQL without `pg_trgm` and `unaccent`, or SQLite older than 3.45); the message says which ·
`502` the active plugin provider returned an invalid result shape (not retryable until the plugin is fixed) ·
`503` the active plugin provider did not answer (worker not running, timed out, or reported a failure;
retryable). The built-in provider returns neither `502` nor `503`.

> Scoping is authoritative: a scoped API key's `allowedSessions` is applied server-side and cannot be
> overridden via the query — there is no `sessionIds` query parameter, and `SearchService` overwrites
> any session scope at the provider boundary. The same holds for the chat scope: a key restricted to
> selected chats sees only hits inside its allowlist with the built-in provider (expanded lid-aware
> before SQL filtering, so `limit`/`offset`/`total` all describe the scoped result set). A compiled
> chat scope with no valid ids returns no hits and a zero total. Under `SEARCH_PROVIDER=auto`,
> chat-restricted searches fall back to `builtin-fts` when it is registered; otherwise plugin search
> refuses these keys before invoking the worker. There is no `chatIds` query parameter.

### 6.4.13 Profile (own account)

Manage the linked account's own profile. All routes are nested under `/api/sessions/:sessionId/profile` and require an **OPERATOR** key.

#### PUT /api/sessions/:sessionId/profile/name

Set the account display name (max 25 chars).

**Auth:** API key (OPERATOR)

```json
{ "name": "ACME Support" }
```

**Response** `200` — `{ "success": true, "message": "Profile name updated" }`

**Errors:** `400` session is not started / invalid name · `401` · `403` the whatsapp-web.js engine refused the change (the Baileys engine has no acceptance signal and answers `200`) · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to change the name with, so nothing was asked of WhatsApp · `503` WhatsApp did not answer within the request budget or the whatsapp-web.js page died mid-request, so the change may or may not have been applied; on whatsapp-web.js, also when the page's profile bundle fails to load or stays pending for ten seconds: nothing was asked of WhatsApp, retry after a pause

#### PUT /api/sessions/:sessionId/profile/status

Set the account about/status text (max 139 chars; empty string clears it).

On whatsapp-web.js the library sets the text through a call that WhatsApp Web builds from about mid November 2026 no longer have: the About text became a status that expires, which the library does not set. On such a build the route answers `501` and changes nothing; on an earlier build it works as before. Baileys is not affected.

**Auth:** API key (OPERATOR)

```json
{ "status": "We reply within one business day" }
```

**Response** `200` — `{ "success": true, "message": "Profile status updated" }`

**Errors:** `400` session is not started / status too long · `401` · `403` · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs no longer has the call the library uses to set the About text, so nothing was asked of WhatsApp · `503` session not ready or dependency unavailable (retryable)

#### PUT /api/sessions/:sessionId/profile/picture

Set the account profile picture from a URL or base64 image (same media DTO conventions as message sends, §6.3).

**Auth:** API key (OPERATOR)

```json
{ "url": "https://example.com/avatar.png" }
```

or

```json
{ "base64": "iVBORw0KGgo...", "mimetype": "image/png" }
```

**Response** `200` — `{ "success": true, "message": "Profile picture updated" }`

**Errors:** `400` neither `url` nor `base64` provided / base64 without `mimetype` / a `url` that answers non-2xx or redirects to a destination blocked by SSRF protection, times out or cannot be reached / an image that cannot be read (Baileys refuses an SVG) · `401` · `403` engine refused the change · `409` conflict or engine not ready (retryable) · `413` base64 or downloaded image over the media cap (see §6.3) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to set the picture with (nothing was asked of WhatsApp, the picture is unchanged) · `503` session not ready, dependency unavailable, or a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault (retryable); on whatsapp-web.js, also when WhatsApp answers the change with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): nothing was changed, retry after a pause

#### DELETE /api/sessions/:sessionId/profile/picture

Remove the account profile picture, leaving the account with WhatsApp's default avatar.

**Auth:** API key (OPERATOR)

No request body.

**Response** `200` — `{ "success": true, "message": "Profile picture removed" }`

Every call sends the removal to WhatsApp, so a repeat sends the same request again and answers what WhatsApp
answers: the route does not promise that removing a picture that is already absent is a no-op. WhatsApp answers `200`
to that removal for a group (see `DELETE /api/sessions/:sessionId/groups/:groupId/picture`); its answer for an
account's own picture has not been observed. The Baileys engine sends the same request for the account.

**Errors:** `400` session is not started · `401` · `403` engine refused the removal · `409` conflict or engine not ready (retryable) · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no job to remove the picture with (nothing was asked of WhatsApp, the picture is unchanged) · `503` session not ready or dependency unavailable (retryable); on whatsapp-web.js, also when WhatsApp answers the removal with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): nothing was removed, retry after a pause

### 6.4.14 Calls

Incoming-call management. A `call.received` webhook/socket event (§6.6) announces an incoming ringing call and carries the `callId` used below.

> **Call rejection and the call outcome events are Baileys only, and `call.received` is not reliable on whatsapp-web.js.** Both engines dispatch `call.received`, but on whatsapp-web.js it fired in a live test on 2026-09-17 and did not in one on 2026-08-10. whatsapp-web.js cannot reject a call: a rejection it sent did not stop the call from ringing in a live test, so the reject route answers `501` there and `autoRejectCalls` logs a failed auto-reject instead. The caller id in `from` may be an `@lid` privacy id on either engine; resolve it with `GET /api/sessions/:sessionId/contacts/:contactId/phone`. `POST .../calls/link` works on both engines.

#### POST /api/sessions/:sessionId/calls/link

Generate a shareable WhatsApp call link.

**Auth:** API key (OPERATOR) · **Scope:** session-scoped

**Request body** — `CreateCallLinkDto`

| Field       | Type   | Required | Constraints                                   | Description                                           |
| ----------- | ------ | -------- | --------------------------------------------- | ----------------------------------------------------- |
| `type`      | string | Yes      | `@IsIn(['audio','video'])`                    | Which kind of call the link opens                     |
| `startTime` | number | Yes      | `@IsInt`; `@Min(1)`; `@Max(8640000000000000)` | Epoch **milliseconds** the call is scheduled to start |

```json
{ "type": "video", "startTime": 1829000000000 }
```

**Response** `200`

```json
{ "link": "https://call.whatsapp.com/video/XxXxXxXxXxXxXx" }
```

> **`startTime` is required on purpose.** whatsapp-web.js generates an _event-linked_ call and has no
> notion of "no start time", so a link for right now is `Date.now()` rather than an omitted field.
> WhatsApp generates no link for a start in the past or more than a year ahead, which is the `403`
> below: that is what a time in seconds instead of milliseconds gets, and what the example above gets
> once its date has passed.

> **`audio` is the neutral spelling; WhatsApp's own URL path is `/voice/`.** Baileys uses `audio`,
> whatsapp-web.js uses `voice`, and the generated link reads
> `https://call.whatsapp.com/voice/…` either way.

> **A refusal is a `403`, never a `200` with an empty link.** whatsapp-web.js returns an empty string
> when generation fails and Baileys returns no token; both become `EngineRefusedError`, because a
> caller handed `{ "link": "" }` — or a bare prefix with nothing after it — would pass it to a user
> before discovering it is dead.

**Errors:** `400` session not ready, or an invalid `type`/`startTime` · `401` missing/invalid API key · `403` WhatsApp generated no link · `409` conflict or engine not ready (retryable) · `500` the whatsapp-web.js page died once the link was asked for, or on Baileys WhatsApp did not answer within the request budget; a link may have been minted on either engine, so this is deliberately not `503`: each call mints a new link, so a client replaying a `503` would create a second one · `501` on whatsapp-web.js, the WhatsApp Web build the session runs has no function to generate a call link with, so nothing was asked of WhatsApp · `503` no link was minted, retry after a pause: on Baileys, WhatsApp rate-limited the request (code 429); on whatsapp-web.js, the page's call link bundle failed to load or stayed pending for ten seconds, or the page died or stopped answering before the link was asked for

#### POST /api/sessions/:sessionId/calls/:callId/reject

Reject a currently ringing incoming call. **Baileys only**: the whatsapp-web.js engine answers `501`. Only a live call can be rejected: the id is valid while the call rings (a short server-side cache); afterwards it expires.

A failed rejection can be retried only while the same call is still ringing; a call that ends or rings again during the attempt is not restored. If the call is accepted, rejected or missed while a rejection is pending, that outcome is reported once as the call's `call.accepted`, `call.rejected` or `call.missed` event, even when the rejection then fails or times out. A rejection that completes after a `terminate` for the same call still reports `call.rejected`. One that no longer belongs to the current call, because the connection was cleared or another caller took the call id meanwhile, reports nothing.

**Auth:** API key (OPERATOR)

**Path parameters**

| Name      | Type   | Description                            |
| --------- | ------ | -------------------------------------- |
| sessionId | string | Session ID                             |
| callId    | string | Call ID from the `call.received` event |

**Request body** — none.

**Response** `200` — `{ "success": true }`

**Errors:** `400` session is not started · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role · `404` call not found or no longer ringing · `409` conflict or engine not ready (retryable) · `501` the whatsapp-web.js engine cannot reject a call · `503` session not ready or dependency unavailable (retryable)

> **Auto-reject per session.** Set `"config": { "autoRejectCalls": true }` when creating a session to have the server reject every incoming call automatically, and the `call.received` event is still dispatched first, so automations keep full visibility. Baileys only; see the note at the top of this section.

### 6.4.15 Media conversion (opt-in)

Server-side transcoding into the shapes WhatsApp clients actually play. Disabled by default; set
`MEDIA_CONVERSION_ENABLED=true`. The official Docker image already ships the `ffmpeg` binary these
endpoints run — on a source install it must be present, or they answer `503`. Video conversion
needs ffmpeg 4.4 or newer.

Nothing is converted implicitly: sends behave exactly as before unless a caller runs media through
these endpoints first and posts the result.

A `url` is fetched by the gateway through the egress proxy of the session in the path, exactly as a
send by URL is (see "Per-session egress proxy" under `POST /api/sessions`); `SESSION_PROXY_URL_FETCH=false`
sends it direct instead. ffmpeg never sees the URL either way: it is handed bytes this gateway already
fetched and checked.

> **Why voice conversion matters.** WhatsApp renders a playable voice-note bubble only for Ogg/Opus.
> Posting MP3 bytes to `send-audio` with `ptt: true` sends those bytes as they are, so the recipient
> gets a mic bubble that will not play. Converting first is what produces a real voice note.

#### GET /api/sessions/:sessionId/media/convert

Report whether conversion is both switched on and actually runnable here, so a client can choose
between converting server-side and converting before it sends.

**Auth:** API key

**Response** `200` — `{ "available": true }`

#### POST /api/sessions/:sessionId/media/convert/voice

Convert audio (or the audio track of a video) into a WhatsApp voice note: Ogg/Opus, mono, 48 kHz,
tuned for speech. Post the returned `base64` to `send-audio` with `ptt: true`.

**Auth:** API key (OPERATOR)

**Request body**

| Name   | Type   | Description                                             |
| ------ | ------ | ------------------------------------------------------- |
| url    | string | Public http(s) URL to fetch (server-side, SSRF-guarded) |
| base64 | string | Inline bytes. Takes precedence when both are given      |

At least one of `url` / `base64` is required; when both are given, `base64` is used.
No `mimetype` is accepted: the input format is
identified from the bytes. Both conversion routes accept single-file media inputs only: MP4, M4A,
3GP and MOV, Matroska and WebM, Ogg, MP3, WAV and W64, AAC, AC-3 and E-AC-3, FLAC, WavPack, AU,
AMR, AVI, MPEG-PS and MPEG-TS, ASF, FLV, CAF, AIFF, GIF, and raw H.264 and HEVC. Anything else,
including playlists and manifests, is refused with `400`.

**Response** `200`

```json
{ "base64": "T2dnUwACAAAA...", "mimetype": "audio/ogg; codecs=opus", "bytes": 14970 }
```

**Errors:** `400` neither field given, a `url` that is not an absolute http(s) URL, answers non-2xx, or redirects to a destination blocked by SSRF protection, times out or cannot be reached, or ffmpeg refused the input (its reason is included) · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role · `413` media above the size cap · `503` conversion is disabled, the ffmpeg binary is not runnable, the conversion queue is saturated, the gateway is shutting down, or a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault

#### POST /api/sessions/:sessionId/media/convert/video

Convert video into an MP4 every WhatsApp client accepts: baseline H.264 with AAC audio, frame
fitted inside 1280x720, or 720x1280 for portrait (never upscaled), frame rate capped at 30 fps, index moved to the front so playback can start before the whole
file arrives.

**Auth:** API key (OPERATOR)

**Errors:** `400` neither field given, a `url` that is not an absolute http(s) URL, answers non-2xx, or redirects to a destination blocked by SSRF protection, times out or cannot be reached, or ffmpeg refused the input (its reason is included) · `401` missing/invalid `X-API-Key` · `403` key lacks OPERATOR role · `413` media above the size cap · `503` conversion is disabled, the ffmpeg binary is not runnable, the conversion queue is saturated, the gateway is shutting down, or a `url` fetch through the session's egress proxy failed before any response, the proxy or the target at fault

**Response** `200`

```json
{ "base64": "AAAAIGZ0eXBpc29t...", "mimetype": "video/mp4", "bytes": 90660 }
```

**Size note.** Both endpoints return the converted media inline, so the response is bounded by the
same `MEDIA_CONVERSION_MAX_OUTPUT_BYTES` cap (default 50 MiB) — and a client posting it onward is
still bound by `BODY_SIZE_LIMIT` (default 25 MiB) on that next request.
ffmpeg stops writing once its output passes that cap, and such a conversion fails with `400`.

### 6.4.16 Automation rules (autoreply)

Single-message autoreply rules, managed under `/api/sessions/:sessionId/automation-rules`
(`AutomationRuleController`). Every route requires an API key with **OPERATOR** role or higher.

When an inbound message arrives, the session's enabled rules are evaluated in order — creation
time, `id` as the same-second tiebreak — and the **first** rule whose `conditions` match replies
into the chat with its `replyText`. The reply goes through the ordinary send path, so send pacing
and plugin vetoes apply to it like any other outbound message. Evaluation is fire-and-forget off
the receive path and runs at most once per message (engine re-fires are deduplicated).

`conditions` uses the **webhook filter format** (`message` family — see 6.4.8): a flat AND list of
conditions over `sender`, `recipient`, `chatId`, `body`, `type`, `isGroup`, `kind`, `fromMe`, `hasMedia`, `mentions`.
Omitted or empty conditions match every inbound message except channel, broadcast-list and status
messages: a rule answers those only when its conditions include a `kind` condition that matches
them (for example `kind is channel`). A rule without one skips those chats, because a reply into a
channel the account administers is published to every follower, and anywhere else WhatsApp refuses
it. On Baileys a message the account received through a contact's broadcast list is filed under the
sender's own chat (`kind` `individual`), as WhatsApp lists it, so a rule without a `kind` condition
matches it.

A photo or video that arrives with a copy (see `hdCopyOf`) is answered once: a rule never answers the copy.

Loop safety: a rule never answers the account's own (`fromMe`) messages, messages older than
5 minutes get no automated answer (so a reconnect never burst-replies the offline-queued backlog),
and `cooldownSeconds` (default 60, `0` disables, max 86400) keeps the rule quiet per chat after it
fires. Be clear about what this guarantees: the cooldown **rate-bounds** an
autoreply-vs-autoreply exchange with another bot, it does not terminate one — and
`cooldownSeconds: 0` removes that bound entirely, so disable it only for rules whose conditions
cannot match another bot's replies. The cooldown state is in-process: it resets on restart. It is
kept per chat id as the message arrives: one contact who writes under both the `<lid>@lid` and the phone
form of a 1:1 chat can be answered once under each, because a lid's phone can belong to someone else
after a number is reassigned, so the two forms are kept apart. Rules also skip a chat while an installed
integration plugin holds a non-`bot` handover state (`human` or `closed`) on its conversation mapping;
cooldown is not consumed during handover, and if the handover lookup fails, rules fail open so replies
are not silently stalled.

#### POST /api/sessions/:sessionId/automation-rules

Create a rule. **Auth:** API key (OPERATOR)

**Request body**

| Field           | Type    | Required | Description                                                                                 |
| --------------- | ------- | -------- | ------------------------------------------------------------------------------------------- |
| name            | string  | yes      | Display name, max 100 chars.                                                                |
| replyText       | string  | yes      | Reply content, max 4096 chars (the send-text limit).                                        |
| conditions      | object  | no       | Webhook-filter conditions (`message` family). Omitted = match all (see above for channels). |
| cooldownSeconds | number  | no       | Per-chat quiet period, 0–86400. Default `60`.                                               |
| enabled         | boolean | no       | Default `true`.                                                                             |

**Response** `201`

```json
{
  "id": "f1e2d3c4-b5a6-7890-1234-567890abcdef",
  "sessionId": "0d7a2a4e-...",
  "name": "Greet new enquiries",
  "enabled": true,
  "conditions": { "conditions": [{ "field": "body", "operator": "contains", "value": "price" }] },
  "replyText": "Thanks for reaching out — we reply within the hour.",
  "cooldownSeconds": 60,
  "createdAt": "2026-08-04T10:00:00.000Z",
  "updatedAt": "2026-08-04T10:00:00.000Z"
}
```

`400`: invalid conditions (unknown field/operator, over-limit values, or id/idArray values longer than 128 characters) or over-limit text, or the session already holds `AUTOMATION_MAX_PER_SESSION` rules (default 32; `0` disables the cap). `404` when no session has this id.

#### GET /api/sessions/:sessionId/automation-rules

List the session's rules in evaluation order. **Auth:** API key (OPERATOR) · **Response** `200` — array of the shape above.

#### GET /api/sessions/:sessionId/automation-rules/:ruleId

Get one rule. **Auth:** API key (OPERATOR) · `200` or `404` when the rule does not belong to the session.

#### PUT /api/sessions/:sessionId/automation-rules/:ruleId

Partial update (any subset of the create fields). **Auth:** API key (OPERATOR) · `200`, `400` for an invalid field (same rules as create), or `404`.

#### DELETE /api/sessions/:sessionId/automation-rules/:ruleId

Delete a rule. **Auth:** API key (OPERATOR) · **Response** `204`.

### 6.4.17 Integration fabric (ingress & instances)

The operator surface of the Integration Fabric — **doc 25** holds the design (DLQ, ordering,
per-instance fairness); this section is the route reference. An ADMIN key provisions per-plugin
instances — one bound provider account, e.g. one Chatwoot inbox — and each instance gets one
ingress URL per route the plugin declares. Only a plugin that declares an ingress route AND the
`webhook:ingress` permission can have instances; any other plugin is rejected before persistence.

An instance's ingress `secret` and `verifyToken` are revealed **once** — in the create and
regenerate-secret responses — and masked (`***`) on every later read. `config` fields flagged
`secret` in the plugin's config schema stay masked even in those one-shot reveal responses.

Every instance route is session-scope aware: a key restricted to `allowedSessions` only sees
instances bound to one of its own sessions, and an out-of-scope instance answers `404` (identical
to a missing one), so the routes cannot probe which instances exist on other sessions. The DLQ
redrive route is documented with the administration routes in §6.4.11. A key with blocked
capabilities (`deniedPermissions`) is refused with `403` on every instance route and on redrive, as
on `PUT /api/plugins/:id/config/:sessionId`.

A plugin hands back a chat it took over (`ctx.handover`) only in a session it runs on. So when an
instance change takes the plugin off a session (a delete, a move to another `sessionScope`, or, with
a key not restricted to sessions, a binding to one session that narrows a plugin running on all
sessions or a disable that ends such an all-sessions activation), the chats the plugin had taken over
in that session go back to the bot, unless another of its instances, enabled or not, still binds that
session. They stay with the bot if the plugin comes back to the session later. An update that changes
neither an instance's `sessionScope` nor `enabled`, such as a config edit, takes the plugin off no
session; for an enabled instance it adds the instance's session if the plugin is not on it. A disabled
instance runs its plugin on no session, so editing, moving or deleting one takes the plugin off none.
A disabled instance keeps the takeovers on its own session, so every other plugin stays silent in
those chats, and its plugin handles them again once it is enabled. Moving or deleting it hands back
the ones on its old session, or on every session for an all-sessions instance, in each session the
plugin does not run on and no other of its instances binds. A global plugin, and one that is not
loaded, keep theirs until their uninstall, apart from the chats filed under a deleted instance's id,
which the delete hands back as `DELETE` below describes. `PUT /api/plugins/:id/sessions` and a data
import follow the same rule. Each start of the gateway and each data import also hands back the
takeovers a plugin holds in a session it no longer runs on and no instance of it binds, such as those
an earlier version left in place or a backup restores. Apart from the chats filed under a deleted
instance's id, none of these hands back the takeovers on a session another node holds on a live lease:
a plugin's activation is each node's own, so activate it alike on every node
([13 - Horizontal Scaling](./13-horizontal-scaling.md)). Such a session is looked at again once
`SESSION_LEASE_TTL_MS` has passed, by when a node that stopped without handing it back holds it no
more.

While a plugin is installed but not loaded, an update or delete of its instances answers `409` and
changes nothing: the sessions the plugin runs on and its config are recorded with the plugin, where
the change cannot reach them, so the plugin would load again bound as before the change. Retry once
it is loaded. The instances of a plugin that is uninstalled, or that has no session activation and
no config recorded, as an uninstall that stopped part-way leaves it, can still be deleted, and
updated without `config`.

#### POST /api/integration/plugins/:pluginId/instances

Create an instance of an ingress-capable plugin.

**Auth:** API key (ADMIN)

**Path parameters**

| Name       | Type   | Description                                                      |
| ---------- | ------ | ---------------------------------------------------------------- |
| `pluginId` | string | Plugin to instantiate (must declare ingress + `webhook:ingress`) |

**Request body** — `CreateInstanceDto`

| Field          | Type   | Required | Constraints                                 | Description                                                                                |
| -------------- | ------ | -------- | ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `instanceId`   | string | Yes      | `^[a-zA-Z0-9_-]{1,64}$`                     | Operator-chosen id, unique within the plugin; namespaces the ingress URL and the secret    |
| `sessionScope` | string | No       | non-empty when present, ≤ 256 chars         | Session id the instance is bound to. Omit for all sessions                                 |
| `verifyToken`  | string | No       | ≤ 512 chars                                 | Token echoed in the provider's verification handshake. Auto-generated when omitted         |
| `secret`       | string | No       | 16–512 chars                                | Ingress HMAC secret shared with the provider. Omit to auto-generate a random 64-hex secret |
| `config`       | object | No       | shape defined by the plugin's config schema | Per-instance config slice passed to the adapter                                            |

```json
{ "instanceId": "chatwoot-prod-1", "sessionScope": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a" }
```

**Response** `201` — the `InstanceView`, with the plaintext `secret` and `verifyToken` revealed
**in this response only** — store them immediately.

```json
{
  "id": "chatwoot:chatwoot-prod-1",
  "pluginId": "chatwoot",
  "instanceId": "chatwoot-prod-1",
  "sessionScope": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "secret": "9f2c…64-hex…",
  "verifyToken": "a1b2c3d4e5f6",
  "config": { "inboxId": 42 },
  "enabled": true,
  "createdAt": "2026-08-01T10:00:00.000Z",
  "updatedAt": "2026-08-01T10:00:00.000Z",
  "ingressUrls": [
    { "route": "chatwoot", "url": "https://wa.example.com/api/ingress/chatwoot/chatwoot-prod-1/chatwoot" }
  ]
}
```

`ingressUrls[].url` is absolute when `BASE_URL` is set, otherwise a relative path to prepend with
the deployment's own host.

**Errors:** `400` validation, or the plugin is not ingress-capable · `401` · `403` key role < ADMIN, or `sessionScope` outside the key's `allowedSessions` · `404` unknown plugin · `409` instance id already exists · `503` the database could not serve the binding of the new instance: its row is deleted again, so retry; a message that says the change could not be undone means the instance and its binding may disagree (see the audit log)

#### GET /api/integration/plugins/:pluginId/instances

List the plugin's instances visible to the calling key (secrets masked).

**Auth:** API key (ADMIN)

**Response** `200` — bare array of `InstanceView`. An instance whose `sessionScope` is outside the
key's `allowedSessions` is filtered out of the list.

**Errors:** `401` · `403`

#### GET /api/integration/plugins/:pluginId/instances/:instanceId

Get one instance (secret masked).

**Auth:** API key (ADMIN)

**Path parameters**

| Name         | Type   | Description |
| ------------ | ------ | ----------- |
| `pluginId`   | string | Plugin id   |
| `instanceId` | string | Instance id |

**Response** `200` — the `InstanceView`.

**Errors:** `401` · `403` · `404` unknown instance, or one outside the key's `allowedSessions`

#### PATCH /api/integration/plugins/:pluginId/instances/:instanceId

Update an instance (secret masked in the response). Any subset of:

| Field          | Type           | Description                                                                                                                                                                                                                  |
| -------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`      | boolean        | Whether ingress is accepted and dispatch is active                                                                                                                                                                           |
| `sessionScope` | string \| null | Re-bind to another session, or `null` to serve all sessions again (the new scope must be inside the key's `allowedSessions`, so a key restricted to sessions cannot send `null`; the old scope's binding is torn down first) |
| `config`       | object         | Replace the per-instance config slice; a masked secret is restored from the stored one, and a secret sent as `null` is removed                                                                                               |

A move to another `sessionScope` hands back the chats the plugin had taken over in a session it leaves, as the start of this section describes. Disabling the instance keeps those on its own session, but a disable with a key not restricted to sessions that ends the plugin's all-sessions activation hands back the ones on every other session.

**Auth:** API key (ADMIN)

**Response** `200` — the updated `InstanceView`.

**Errors:** `400` validation · `401` · `403` key role < ADMIN, or the new `sessionScope` outside the key's `allowedSessions` (`null` included) · `404` unknown instance, or one outside the key's scope · `409` the plugin is installed but not loaded with its sessions or config recorded, as the start of this section describes, or the body changes `config` while the plugin is not loaded; nothing is written · `503` the database could not serve the binding of the change: the row is written back as it was read while it still holds what the change wrote and no host of the plugin moved, and a scope a move tore down is bound again, with the sessions the plugin ran on unless they were set since, so retry, though the takeovers the move handed back stay handed back; a message that says the change could not be undone means the instance and its binding may disagree (see the audit log)

#### DELETE /api/integration/plugins/:pluginId/instances/:instanceId

Delete the instance and tear down its session-scope binding. A chat the instance had taken over is handed back to the bot, with a key restricted to sessions only in those sessions, and so is one its plugin had taken over in a session the delete takes the plugin off, as the start of this section describes. In the session named like the instance, a chat filed under its id goes back with it only when the instance was enabled and served that session, by its scope or as an all-sessions instance with no instance scoped to that session: a plugin that keys its rows by session, such as chatwoot-adapter, files them so for the instance that serves the session, so one the instance did not serve is left to that second rule. Its conversation mappings stay, so the same instance provisioned again keeps its provider conversations.

**Auth:** API key (ADMIN)

**Response** `204`

**Errors:** `401` · `403` · `404` unknown instance, or one outside the key's scope · `409` the plugin is installed but not loaded with its sessions or config recorded, as the start of this section describes (nothing is deleted; retry once it is loaded) · `503` on SQLite, another database transaction stayed open for 10 s (nothing is deleted; retry), or the database could not serve the teardown of the binding: the instance is put back while no host of the plugin moved, so retry, and the takeovers the delete handed back stay handed back; a message that says the change could not be undone means the instance and its binding may disagree (see the audit log)

#### POST /api/integration/plugins/:pluginId/instances/:instanceId/regenerate-secret

Rotate the instance's ingress HMAC secret.

**Auth:** API key (ADMIN)

**Response** `200` — the `InstanceView` with the **new** plaintext `secret` revealed in this
response only; the `verifyToken` is also shown (unchanged).

**Errors:** `401` · `403` · `404` unknown instance, or one outside the key's scope

#### GET /api/ingress/:pluginId/:instanceId/:path

**Errors:** `400` an encoded NUL (`%00`) in the path or query, or a JSON body that does not parse · `401` signature verification failed (missing, stale, or wrong per-instance secret) · `403` `GET` verification challenge failed on a route that declares `challenge` (`verifyToken` mismatch) · `404` unknown pluginId/instanceId, or no such claimed route · `413` payload too large · `415` body in a content type no parser reads · `429` rate limit exceeded · `503` a route that declares a response contract, while its plugin is still being restored after startup or when its `session-alive` preflight finds the bound session without a running engine or with a failed one

#### POST /api/ingress/:pluginId/:instanceId/:path

**Errors:** `400` an encoded NUL (`%00`) in the path or query, or a JSON body that does not parse · `401` signature verification failed (missing, stale, or wrong per-instance secret) · `404` unknown pluginId/instanceId, or no such claimed route · `413` payload too large · `415` body in a content type no parser reads · `429` rate limit exceeded · `503` a route that declares a response contract, while its plugin is still being restored after startup or when its `session-alive` preflight finds the bound session without a running engine or with a failed one

#### PUT /api/ingress/:pluginId/:instanceId/:path

**Errors:** `400` an encoded NUL (`%00`) in the path or query, or a JSON body that does not parse · `401` signature verification failed (missing, stale, or wrong per-instance secret) · `404` unknown pluginId/instanceId, or no such claimed route · `413` payload too large · `415` body in a content type no parser reads · `429` rate limit exceeded · `503` a route that declares a response contract, while its plugin is still being restored after startup or when its `session-alive` preflight finds the bound session without a running engine or with a failed one

#### PATCH /api/ingress/:pluginId/:instanceId/:path

**Errors:** `400` an encoded NUL (`%00`) in the path or query, or a JSON body that does not parse · `401` signature verification failed (missing, stale, or wrong per-instance secret) · `404` unknown pluginId/instanceId, or no such claimed route · `413` payload too large · `415` body in a content type no parser reads · `429` rate limit exceeded · `503` a route that declares a response contract, while its plugin is still being restored after startup or when its `session-alive` preflight finds the bound session without a running engine or with a failed one

#### DELETE /api/ingress/:pluginId/:instanceId/:path

One route, any HTTP method: the inbound webhook endpoint an external provider delivers to. The
trailing `:path` is the plugin-declared route, a single path segment (e.g. `chatwoot`): only the
first segment selects the route and any further segments are ignored. A plugin whose manifest
declares a route with a `/` is refused at install and at boot. A delivery to a route the plugin did
not claim is a `404`.

**Auth:** **none** — `@Public` by design, because a provider cannot present an API key. What
authenticates a delivery is the per-instance HMAC signature over the exact raw body bytes (the body
is read raw, never DTO-bound, so the signed bytes reach the verifier unchanged). A `GET` on a route
that declares `challenge` is the provider's verification handshake and answers only when its
`verifyToken` matches; any other request, a `GET` included, is a signed delivery.

**Response** — the primary success path is `202`: the delivery is persisted and handed to
its plugin. With the queue on it is queued for async plugin processing, and dispatched inline only
while Redis is unreachable. With the queue off (the default) the `202` of a route without a response
contract comes after the plugin ran inline, for at most 5 s (`INGRESS_DISPATCH_TIMEOUT_MS`, fixed, not a setting), and a
route with one is answered first and dispatched inline after, without the queue's retries; a failed
inline dispatch files a dead letter and the ingress reconciler, while enabled, replays the stored
delivery. `200` means the
`GET` verification-challenge echo, or a route whose declared `ack` sets it. A route may shape the
synchronous status/body/headers the provider sees via its declarative `ack` config (doc 25); that ack
never waits for the plugin. A re-delivery of an
already-persisted event is answered with the route's ack, with the same status and headers as the
first delivery, and is not enqueued again. The ack is rendered from the retry, so `{timestamp}` in
an ack body is the retry's time and `{rawBody}` is the retry's body. A retry still passes the checks
that run before dedup: on a route that declares a response contract it gets the `503`, with a
`Retry-After` header, while the route's plugin is still being restored after startup, or while a
`session-alive` route's bound session has no running engine or its engine has failed. A route without a
response contract is accepted while its plugin restores: the delivery is stored and dispatched once the
plugin is up (a queued job waits without spending a retry attempt; with the queue off the reconciler
dispatches the stored row).

**Errors:** `400` an encoded NUL (`%00`) in the path or query, or a JSON body that does not parse · `401` signature verification failed (missing, stale, or wrong secret) · `403` `GET` verification challenge failed on a route that declares `challenge` (`verifyToken` mismatch) · `404` unknown pluginId/instanceId, or no such claimed route · `413` body over the route's `maxBodyBytes` · `415` a body in a content type no parser reads (only `application/json` and `application/x-www-form-urlencoded` are read) · `429` rate limit: the per-instance bucket (`INGRESS_INSTANCE_LIMIT`, counted only for deliveries that pass signature verification) or the per-client-IP bucket (`INGRESS_IP_LIMIT`), both per `INGRESS_INSTANCE_TTL`; the global per-IP tiers skip this route, so these two are its bounds, and `Retry-After-instance` / `Retry-After-ingress-ip` names the one that shed the request, alongside a plain `Retry-After` carrying the same delay · `503` a route that declares a response contract, while its plugin is still being restored after startup or when its `session-alive` preflight finds the bound session without a running engine or with a failed one (a session that is starting, reconnecting, waiting for a QR scan, or disconnected but still loaded is answered with the route's ack and queued): the delivery is not persisted, so the provider's retry is treated as a new delivery, and `Retry-After` carries the delay

## 6.5 Real-time API (WebSocket)

Live events are delivered over a **Socket.IO** connection (not a raw WebSocket). The server mounts a single Socket.IO namespace, **`/events`**, on the same port as the REST API. There are no REST routes in this module.

### Connecting

Point a Socket.IO client at `<host>:2785` with path-less namespace `/events`:

```
ws://<host>:2785/events      (or wss:// behind TLS)
```

The client must authenticate during the Socket.IO handshake. Two sources are accepted, in this precedence order:

1. **Handshake `auth` (recommended)** — `io(url, { auth: { apiKey } })`. Not written to URLs or access logs.
2. **Header** — `x-api-key: <key>`.

> The former `?apiKey=<key>` query fallback was **removed** — it leaked the credential into proxy/access logs. Pass the key via the handshake `auth` field or the `x-api-key` header only.

If no key is supplied, or the key is refused, the server emits an `error` message (`code: "UNAUTHORIZED"`) on the `message` event and immediately disconnects the socket. If the key could not be checked because its key store failed, the error is `INTERNAL_ERROR` instead, also followed by a disconnect; the key was not judged, so the client may reconnect with it. CORS for the namespace reuses the HTTP `CORS_ORIGINS` policy (dev allows any origin; production uses the allowlist).

### Protocol — client → server

All client commands are sent on the Socket.IO event named **`message`** using a single **flat** envelope:

```
{ type, sessionId, events, requestId }
```

| Field       | Type                                     | Applies to             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------- | ---------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`      | `"subscribe" \| "unsubscribe" \| "ping"` | all                    | Command discriminator.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `sessionId` | string                                   | subscribe, unsubscribe | A session id, or `"*"` for all sessions.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `events`    | string[]                                 | subscribe, unsubscribe | Event names to subscribe to, or `["*"]` for all. Optional on `unsubscribe`: it then leaves only the rooms of these events, so a client can give up part of a session without a moment in which it holds none of it; a `"*"` subscription is left only by an unsubscribe that names no event (`events` absent, `null` or empty) or names `"*"`, except that a key with a blocked capability holds the concrete rooms the wildcard expanded to, so naming one of them leaves it. |
| `requestId` | string (optional)                        | all                    | Echoed back on the matching server reply for correlation. At most 128 characters; any other value is dropped and the reply carries none.                                                                                                                                                                                                                                                                                                                                       |

A `ping` carries only `{ type: "ping", requestId? }`.

### Protocol — server → client

All server replies and pushed events also arrive on the Socket.IO event named **`message`**.

Command acknowledgements are **flat** and include an ISO-8601 `timestamp`:

```json
{
  "type": "subscribed",
  "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "events": ["message.received", "session.status"],
  "requestId": "r1",
  "timestamp": "2026-06-25T10:00:00.000Z"
}
```

```json
{
  "type": "unsubscribed",
  "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "requestId": "r2",
  "timestamp": "2026-06-25T10:00:01.000Z"
}
```

An `unsubscribe` that named `events` is answered with the events it left, as `"events": ["message.ack"]`; one that named none, or `"*"`, leaves every room of the session and is answered without `events`. An `unsubscribe` whose `events` is not an array, or names no recognized event, is rejected with `INVALID_EVENTS` and leaves every room in place.

```json
{ "type": "pong", "requestId": "r3", "timestamp": "2026-06-25T10:00:02.000Z" }
```

```json
{
  "type": "error",
  "code": "FORBIDDEN_SESSION",
  "message": "API key is not authorized for this session",
  "requestId": "r1",
  "timestamp": "2026-06-25T10:00:00.000Z"
}
```

Live events are pushed as a **nested** envelope (note: `data` is under `payload`, and there is no `requestId`):

```json
{
  "type": "event",
  "timestamp": "2026-06-25T10:00:05.000Z",
  "payload": {
    "event": "message.received",
    "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
    "data": { "id": "ABCD1234", "from": "6281234567890@c.us", "body": "hi", "timestamp": 1750000000 }
  }
}
```

`payload.data` has the fields the [webhook event catalog](#event-catalog) sketches for the same event, with two differences. The session events (`session.status`, `session.qr`, `session.authenticated`, `session.disconnected` and `session.restriction`) leave `sessionId` out of `data`, since `payload.sessionId` carries it. And `session.qr` names its PNG data URL `qrCode`: its socket `data` is `{ qrCode }`, where the webhook's is `{ sessionId, qr }`.

Error `code` values include `UNAUTHORIZED`, `INVALID_MESSAGE`, `INVALID_SESSION`, `INVALID_EVENTS`, `FORBIDDEN_SESSION`, `FORBIDDEN_EVENTS`, `TOO_MANY_SUBSCRIPTIONS`, `SUBSCRIPTION_CANCELLED`, `RATE_LIMITED`, and `INTERNAL_ERROR`. `INTERNAL_ERROR` means the server could not check the API key (its key store failed), not that the key was refused: on connect it is followed by a disconnect, on a subscribe the socket stays open and the subscribe can be retried. `RATE_LIMITED` is followed by a disconnect when a handshake exceeds the per-IP connection-attempt window or the key's concurrent-socket cap; a frame over the per-key frame budget gets `RATE_LIMITED` and is dropped undispatched, and the socket stays open. A subscribe answers `INVALID_SESSION` when `sessionId` is missing, or is neither `"*"` nor a session id of at most 128 letters, digits and hyphens. It checks only that form: with a key not restricted to sessions, a subscribe that names a session by its name, or by an id no session has, is answered `subscribed` and never receives an event. An unsubscribe answers `INVALID_SESSION` when `sessionId` is missing, empty, not a string, or neither `"*"` nor such a session id. A subscribe still checking the API key when an unsubscribe for the same session, or for `"*"`, arrives answers `SUBSCRIPTION_CANCELLED` and joins no rooms; when that unsubscribe names events, the subscribe joins its other events instead and its `subscribed` reply lists only those, and answers `SUBSCRIPTION_CANCELLED` only when none is left (a subscription that stays a `"*"` room is not narrowed this way, as it is left only by an unsubscribe that names no event or names `"*"`). A subscribe answers `TOO_MANY_SUBSCRIPTIONS` when it would take the connection past 4096 rooms; chat-restricted subscriptions count every literal chat address form for each session and event. When the rooms already held are the cause, unsubscribe before subscribing to more. A chat-restricted frame can also need more than 4096 on its own (its address forms times the events it names); unsubscribing cannot help there: name fewer events or subscribe with `"*"`, and a list stored before the 2000-entry bound whose address forms alone exceed 4096 has to be shortened.

### Subscribable events

`events` accepts the wildcard `"*"` (all of the below except `message.receipt`, which must be named explicitly) or any of these exact names:

```
message.received
message.sent
message.ack
message.receipt
message.revoked
message.reaction
message.edited
session.status
session.qr
session.authenticated
session.disconnected
session.restriction
presence.update
event.response
poll.vote
chat.update
group.join
group.leave
group.update
group.join_request
call.received
call.accepted
call.rejected
call.missed
status.received
```

A subscribe request whose `events` array contains no recognized name (after filtering) is rejected with `INVALID_EVENTS`. Unknown names mixed with valid ones are silently dropped; the `subscribed` reply echoes only the accepted events.

> `message.failed` and `session.reconnect_loop` are webhook-only — they are not subscribable on the socket.

### Wildcards and scoping

- **Chat-restricted keys receive only events for `allowedChats`.** Message, presence, `event.response`, `poll.vote` and `chat.update` events require `data.chatId`; group events require `data.groupId`. Persisted phone/LID aliases are matched at delivery time, including mappings learned after subscribing. An event without a resolvable chat is omitted. Account events, calls, statuses, QR codes, and `group.join_request` (it names people outside the allowed chats, as the membership-request routes do) are omitted even with `events: ["*"]`; a request containing only account events answers `FORBIDDEN_EVENTS`. These filters apply across Redis replicas. A changed chat authorization disconnects the socket on its next subscribe.
- **`sessionId: "*"`** subscribes to every session; **`events: ["*"]`** subscribes to every subscribable event except `message.receipt`, whose per-recipient volume makes it opt-in by name. They combine (e.g. `"*"` + `["*"]` = every wildcard-covered event of every session).
- The API key is **re-validated on every `subscribe`** (not just at connect), so a key revoked or expired mid-connection is caught — the server replies `UNAUTHORIZED` and disconnects.
- **Per-key session scope is enforced** against the fresh key: a key restricted via `allowedSessions` may NOT subscribe to `"*"` and may NOT subscribe to a session outside its allowlist — either is rejected with `FORBIDDEN_SESSION`. An unrestricted key (no `allowedSessions`) may subscribe to anything, including `"*"`.
- **Live sockets are re-validated against the database once a minute**, with no client activity required. A socket carries the key as it stood when it connected, and rooms joined earlier are never revisited, so both each subsequent `subscribe` and the periodic sweep compare that connect snapshot against the current row. Whenever `role`, `allowedIps`, `allowedSessions`, `allowedChats`, `deniedPermissions` (a name this release does not know included, which blocks every capability), or `expiresAt` has moved, `subscribe` immediately answers `UNAUTHORIZED` (`API key authorization changed; please reconnect`) and disconnects the socket rather than reusing earlier rooms. The periodic sweep closes the key's sockets with an `UNAUTHORIZED` frame naming the cause: `API key has been deleted`, `API key has been revoked`, `API key has expired`, or `API key authorization changed; please reconnect`. A change made through this API evicts synchronously on the handling node; when `MAIN_DATABASE_TYPE=postgres` and `REDIS_ENABLED=true`, it also publishes on `openwa:ws:evict` so peer replicas evict matching sockets promptly (and sweep again on Redis reconnect). With per-node SQLite (`MAIN_DATABASE_TYPE=sqlite`), API keys remain per node (see [13 - Horizontal Scaling](./13-horizontal-scaling.md)) and changes must be repeated on each node. The sweep is what catches an expiry, a direct database edit, or a change committed while a socket was connecting. A rename, and the usage counters the gateway itself writes, evict nobody. Treat these frames as "reconnect and resubscribe", not as fatal.
- **`session.qr` requires the OPERATOR role**, matching `GET /api/sessions/{sessionId}/qr`. A VIEWER key may still subscribe to it, by name or through a wildcard, but the QR is never delivered to its sockets; every other event is. Because `role` is part of the authorization snapshot, a key demoted to VIEWER after connecting is evicted immediately by the API update (and across replicas when sharing PostgreSQL main with Redis), and any `subscribe` arriving before eviction immediately disconnects with `UNAUTHORIZED` so the client reconnects under its updated role.

### Example (socket.io-client)

```js
import { io } from 'socket.io-client';

const socket = io('ws://localhost:2785/events', {
  auth: { apiKey: process.env.OPENWA_API_KEY },
});

socket.on('connect', () => {
  socket.emit('message', {
    type: 'subscribe',
    sessionId: '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a', // the session id, not its name
    events: ['message.received', 'message.ack', 'session.status'],
    requestId: 'sub-1',
  });
});

socket.on('message', msg => {
  if (msg.type === 'event') {
    console.log(`[${msg.payload.event}]`, msg.payload.sessionId, msg.payload.data);
  } else {
    console.log('reply:', msg); // subscribed | unsubscribed | pong | error
  }
});
```

## 6.6 Webhook Events & Delivery Semantics

Every registered webhook receives an HTTP `POST` with a JSON body of this shape:

```json
{
  "event": "message.received",
  "timestamp": "2026-02-02T10:00:00.000Z",
  "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
  "idempotencyKey": "msg_8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a_3EB0ABC123_f1e2d3c4-b5a6-7890-1234-567890abcdef",
  "deliveryId": "dlv_550e8400-e29b-41d4-a716-446655440000",
  "data": {}
}
```

`event`, `timestamp` (ISO-8601 dispatch time), `sessionId`, `idempotencyKey`, and `deliveryId` are always present; `data` holds the event-specific payload. The same values are mirrored into request headers (below). The HMAC `signature` is **not** in the body — it travels in the `X-OpenWA-Signature` header.

### Event catalog

These are the events OpenWA actually emits. A webhook is registered with an `events` list; an event is delivered to a webhook when its `events` array includes the event name or `"*"` (`"*"` excludes `message.receipt`, which is delivered only when named).

| Event                                             | When it fires                                                                                                                                                                                                                         | `data` payload sketch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.received`                                | An inbound message arrives                                                                                                                                                                                                            | The message object: `id`, `from`, `to`, `body`, `type`, `timestamp` (epoch **seconds**), `isGroup`, `kind` (user-facing chat discriminator of `chatId` — `individual\|group\|channel\|status\|broadcast\|unknown`), `fromMe`, `chatId`, `media{mimetype,filename?,data?,omitted?,sizeBytes?}` (media messages only), `contact{…}` (plus optional `senderPhone` for `@lid` senders, `order{orderId,token?}` / `product{productId,…}` on `order` / `product` messages, and `poll{name,options,allowMultipleAnswers}` on a poll creation message; on Baileys also `buttons:[{id,text}]` on a WhatsApp Business prompt that offers choices, and `button{id,text?}` when the sender tapped one)    |
| `message.sent`                                    | An outbound message is created/sent from this session                                                                                                                                                                                 | Same message object shape as `message.received`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `message.ack`                                     | A delivery/read receipt updates an outbound message. On Baileys a 1:1 receipt advances it, and a group message advances once every member has received or read it; a status post stays at `sent`, see below                           | `{ id, messageId, status, ack, chatId? }` — `status` is the canonical state (`pending`/`sent`/`delivered`/`read`/`failed`); `ack` is the deprecated legacy integer derived from it; `chatId` is the conversation the acked message belongs to, present whenever the engine's update names the chat (both engines do on the live path)                                                                                                                                                                                                                                                                                                                                                         |
| `message.receipt`                                 | One recipient receives, reads or plays a group or status message the account sent (**Baileys only**; not included in `*`)                                                                                                             | `{ id, messageId, chatId, participant, status, timestamp }` ; one event per recipient and status; `status` is `delivered`/`read`/`played`, `timestamp` is epoch **seconds**. Receipts from the account's own linked devices are not reported. On Baileys 7.3.1 a played voice note in a group or status still reports `read`. Nothing is stored, and the receipts of a group message also feed its aggregate `message.ack` (see below); per session a quarter of `WEBHOOK_DISPATCH_CONCURRENCY` deliveries run at once, split among its receipt webhooks; per webhook three quarters of `WEBHOOK_DISPATCH_MAX_QUEUED` events wait and more are dropped, not replayed (see Delivery semantics) |
| `message.failed`                                  | A receipt resolves to `failed` (dispatched in addition to `message.ack`)                                                                                                                                                              | `{ id, messageId, status: "failed", ack: -1, chatId? }`; `chatId` follows the same rules as `message.ack`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `message.revoked`                                 | A message is deleted/recalled                                                                                                                                                                                                         | `{ id, revokedId?, chatId, from, to, type: "revoked", body: "", timestamp }` — **reconcile on `revokedId`** (the original deleted message's id), falling back to `id`. On whatsapp-web.js `id` is the _revocation notification_ (a distinct message that won't match a stored id) and `revokedId` may be absent when the original isn't cached locally; on Baileys the two coincide                                                                                                                                                                                                                                                                                                           |
| `message.reaction`                                | A reaction is added, changed, or removed                                                                                                                                                                                              | `{ messageId, chatId, reaction, senderId, reactions? }` — `reactions` is the post-apply `{ senderId: emoji }` snapshot, omitted when the gateway holds no stored copy of the message to compute it from (an ephemeral message, or one predating the session going live); treat it as unknown rather than empty and keep the map you already hold. `reaction` is empty when removed                                                                                                                                                                                                                                                                                                            |
| `message.edited`                                  | A message body or media caption is edited                                                                                                                                                                                             | `{ messageId, chatId, body, senderId, from, to, fromMe, isGroup, type, hasMedia, author?, mentionedIds?, timestamp }` — `messageId` is the original message id, `body` is the latest text/caption, and `timestamp` is the edit occurrence time in epoch **seconds** (not the original creation time)                                                                                                                                                                                                                                                                                                                                                                                          |
| `session.qr`                                      | A new pairing QR is generated                                                                                                                                                                                                         | `{ sessionId, qr }` — `qr` is a **PNG data URL** (`data:image/png;base64,…`), the same rendered value `GET /api/sessions/{sessionId}/qr` returns as `qrCode`, not the raw `2@…` linking ref. Render it directly in an `<img src>`; the raw ref never leaves the engine adapter                                                                                                                                                                                                                                                                                                                                                                                                                |
| `session.authenticated`                           | The session pairs and becomes ready                                                                                                                                                                                                   | `{ sessionId, phone, pushName }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session.disconnected`                            | The session disconnects on the engine or WhatsApp side (drop, conflict, or a phone-initiated unlink). Not fired for API-initiated stop/logout/delete — those are acknowledged by the API response and the `session.status` transition | `{ sessionId, reason }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `session.reconnect_loop`                          | Every 5th consecutive reconnect attempt is scheduled (attempt 5, 10, 15, …) — the session is failing to come back up                                                                                                                  | `{ sessionId, attempts, nextDelayMs }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `presence.update`                                 | A subscribed chat's presence changed — someone came online, started typing, or stopped. Only actual CHANGES are dispatched: WhatsApp repeats itself freely, and every repeat would otherwise be a delivery                            | `{ sessionId, chatId, participants: [{ id, state, lastSeen? }], groupOnlineCount? }` — `state` is `available`/`unavailable`/`composing`/`recording`/`paused`; `lastSeen` is epoch **seconds** and absent when the contact hides it. Requires `POST .../presence/subscribe` first, and Baileys — whatsapp-web.js cannot observe presence                                                                                                                                                                                                                                                                                                                                                       |
| `event.response`                                  | A guest answered a WhatsApp event invitation (going, not going, maybe). **Baileys only**; see the payload note below                                                                                                                  | `{ sessionId, eventMessageId, chatId, responderId, contact?, fromMe, response, extraGuestCount?, eventName?, responseMessageId, timestamp }`. `response` is `going`/`not_going`/`maybe`/`unknown`; `timestamp` is epoch **seconds** on the guest's clock. Order a guest's answers by `timestamp`, not by delivery                                                                                                                                                                                                                                                                                                                                                                             |
| `poll.vote`                                       | A voter selected or cleared options on a poll; see the payload note below                                                                                                                                                             | `{ sessionId, pollMessageId, chatId, voterId, selectedOptions, pollName?, timestamp, timestampMs }`. `selectedOptions` holds the option texts now selected, `[]` when the vote was cleared; `timestamp` is epoch **seconds** and `timestampMs` the same instant in milliseconds, both on the voter's clock. Order a voter's changes by `timestampMs`, not by delivery                                                                                                                                                                                                                                                                                                                         |
| `chat.update`                                     | A chat was muted, unmuted, archived or unarchived, on the phone, another client or through the API; see the payload note below                                                                                                        | `{ sessionId, chatId, muted, muteExpiration?, archived, changedAt }`: the chat's whole mute and archive state after the change, mapped as `GET /api/sessions/:sessionId/chats` maps them. `muteExpiration` is epoch **milliseconds**, `0` for a mute with no end, absent when not muted                                                                                                                                                                                                                                                                                                                                                                                                       |
| `session.restriction`                             | WhatsApp places a restriction on the account, or lifts one. Deduped: an unchanged restriction is not re-announced, and a lift is only sent when one was in force                                                                      | `{ sessionId, active, kind, code, expiresAt }` — `active` is `false` for a lift and `kind`/`code` then describe the restriction that ended; `expiresAt` is an ISO timestamp or `null`. See `restriction` on the session response for the `kind` values                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.status`                                  | The session status transitions                                                                                                                                                                                                        | `{ sessionId, status }` where `status` is one of `created` / `initializing` / `qr_ready` / `authenticating` / `ready` / `disconnected` / `action_required` / `failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `group.join`                                      | Participant(s) are added to or join a group this session is in                                                                                                                                                                        | `{ groupId, actorId?, participantIds, timestamp }`. `actorId` is the admin/inviter when known. **Baileys**: a session added to or joining a group reports only its own id in `participantIds` (members added with it are not listed)                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `group.leave`                                     | Participant(s) leave or are removed from a group                                                                                                                                                                                      | `{ groupId, actorId?, participantIds, timestamp }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `group.update`                                    | Group metadata changes (subject, description, announce/locked settings)                                                                                                                                                               | `{ groupId, actorId?, participantIds, changes?, timestamp }` — `changes` carries only the fields that changed: `subject?`, `description?`, `announce?`, `locked?`. It is empty for any other setting, such as a new invite link, the join approval or, on Baileys, a group WhatsApp suspended or released                                                                                                                                                                                                                                                                                                                                                                                     |
| `group.join_request`                              | Someone asked to join a group this session administers (join-approval mode on)                                                                                                                                                        | `{ groupId, actorId?, participantIds, timestamp }` — `participantIds` are the users asking to join; `actorId` is who created the request when the engine reports one (differs from the requester on a non-admin add). Act on it via `GET/POST .../groups/:groupId/membership-requests[...]` **Baileys caveat**: the library (7.3.1) emits this only for non-admin-add requests — an invite-link self-request may produce no event there (upstream TODO); the membership-requests list endpoint still reports it.                                                                                                                                                                              |
| `call.received`                                   | An incoming voice/video call starts ringing. Dispatched by both engines, but **not reliable on whatsapp-web.js**: it fired in a live test on 2026-09-17 and did not in one on 2026-08-10                                              | `{ callId, from, isVideo, isGroup, timestamp }` — `callId` is the id to pass to `POST /sessions/:sessionId/calls/:callId/reject` (Baileys only). `from` may be an `@lid` privacy id on either engine; resolve it with `GET /api/sessions/:sessionId/contacts/:contactId/phone`                                                                                                                                                                                                                                                                                                                                                                                                                |
| `call.accepted` / `call.rejected` / `call.missed` | A ringing call ended, whether answered, declined, or never picked up. **Baileys only**: whatsapp-web.js emits no call-outcome event                                                                                                   | `{ sessionId, callId, from, outcome, isVideo, isGroup, timestamp }`. `callId` matches the `call.received` that preceded it, so the pair can be correlated. The engines report _what_ happened, never _who_ did it: an accept can come from any linked device. An outcome is only sent for a call this session saw ring, and offline-replayed signalling for calls that ended while disconnected is dropped. WhatsApp's `terminate` is deliberately unmapped: it covers both a caller hanging up before answer and either side ending an answered call, with nothing to tell them apart                                                                                                        |
| `status.received`                                 | A contact posts a status/story (opt-in — see below)                                                                                                                                                                                   | `{ sessionId, statusId, contact: { id, name?, pushName? }, type, caption?, hasMedia, mediaOmitted, omitReason?, postedAt, expiresAt }` — `statusId` is the store's `id` (usable with the status endpoints below); `postedAt`/`expiresAt` are epoch **milliseconds** (unlike the epoch-seconds convention for message timestamps), matching the `GET /status` store's own `Date`-backed fields                                                                                                                                                                                                                                                                                                 |

A `message.received` payload also carries, each only when the message has it: `author` (the sender of a message in a group, a status or a broadcast list, where `from` is the group, the status feed or the list), `mentionedIds`, `isForwarded` and `forwardingScore`, `isAiGenerated` (see below), `quotedMessage{id,body}`, `location{latitude,longitude,description?,address?,url?}`, `call{video,missed}`, `isLidSender`, `isStatusBroadcast`, `ephemeralDuration`, `adReferral` (Baileys, see below), and for a text status post `backgroundColor` and `font`.

> **A document that arrives without a caption.** On whatsapp-web.js its `body` is the file name, because WhatsApp Web fills the missing caption with it; on Baileys its `body` is empty. `media.filename` names the file on both, also when the content is omitted, so a consumer that acts on typed text can skip a `document` whose `body` equals `media.filename`. A document WhatsApp Web holds no file for carries no `media`, so its `body` can be a file name with nothing to compare it to. A document the account sends from its phone reads the same way in `message.sent`.

> **`message.ack` on Baileys.** An own group message reaches `delivered` once every member other than this account has received it, and `read` once every member has read it (a played voice note counts as read), judged against the roster read at the first receipt (at a later one when that read fails), less any member who leaves the group afterwards, a leave during that read included. A member whose device never reports (a phone that stays offline, for instance) keeps the message at the lower status, and so does a member who joined between the send and that first receipt, who is waited for although the message never reached them, and a member who leaves while the gateway is disconnected, whose leave is not applied unless WhatsApp replays it. Receipts that arrive while the roster cannot be read are held back (up to 5000) and counted when a later receipt of the message finds it readable, so a failed read postpones `delivered` until then. A receipt whose id cannot be matched to a roster row, even through the session's lid mappings, is not counted. The receipts are followed in memory, up to 500 messages per session (fewer for very large groups), for 7 days after the last receipt of each; a restart, and a message that the limits dropped, forgets its receipts, so a later receipt starts it over and can report an ack again (webhooks and the stored status absorb the repeat; a socket client or a `message:ack` hook sees it). An ack below the status the stored message already has is not reported: each device of the recipient confirms a message on its own, and so does each other device of the account, as `sent`, so one that was off can do so long after the message was delivered. `failed` stands between `sent` and `delivered` here: once a recipient has the message, WhatsApp refusing a copy that is sent again to one device is no failure of the message. For a group, a status or a broadcast list it is none before that either, as a device asks only for what WhatsApp passed on, unless everybody it went to has asked for it again from their phone, every device of theirs that did was refused its copy and nobody has confirmed it: then nobody may have it. For a group message sent before a restart, or more than 256 group messages and statuses ago, everybody is whoever the group's list names at that moment; with that list not kept (`BAILEYS_GROUP_METADATA_CACHE_TTL_MS=0`) such a refusal is not reported. The same status can be reported more than once, by one device after another. Acks are reported only for messages the account sent: when the account reads a received message on another of its devices, a channel post included, no `message.ack` fires for it and its stored copy keeps its status. Nor does a receipt from the account's own devices count for a message it sent: one to a broadcast list reaches `delivered` when a recipient has it. An own status post reports no `delivered` or `read` ack: it stays at `sent` unless the server rejects it, which still arrives as `failed`, and its receipts arrive one viewer at a time as `message.receipt` instead. An own channel post reports neither as well: WhatsApp tells of a channel's readers by a number of views, not by receipts. To count the viewers of a status, subscribe to `message.receipt` by name and count the distinct `participant` values with `status` `read` for the status id under the chat `status@broadcast`. A viewer whose read receipts are off never appears in that count, and the per-webhook bound on `message.receipt` applies (see Delivery semantics).

> **An ack waits for a message still being processed.** A `message.ack` that reaches the gateway while its message is still being processed (its media fetched, its `message:sent` hooks run, its row written) is dispatched after the message's `message.sent`, and so are the `message.failed` that goes with a failed one and the `message:ack` plugin hook. This is the order of dispatch, not of arrival: each delivery is a request of its own and does not wait for the one before it, so a receiver can still be handed the ack first, most likely when the message carries inline media. An ack that comes before a send through the API returns, as one of a channel post on Baileys can, does not wait. With SQLite, an ack past what the engine adapter keeps for messages still being fetched goes out as it arrives: on Baileys 64 changes at once, each for at most three times `MEDIA_DOWNLOAD_TIMEOUT_MS`, and on whatsapp-web.js 64 changes per message, for 5,000 messages at once. A `message.receipt` is always dispatched as it arrives, which for a message still being processed is before its `message.sent`.

> **`status.received` is opt-in and carries no media blob.** `status.received` is only delivered to a webhook whose `events` list explicitly includes `"status.received"` (or `"*"`) — registering for other events does not implicitly subscribe you to it. The payload never embeds media bytes: when `hasMedia` is `true`, fetch the file separately via `GET /api/sessions/:sessionId/status/:statusId/media`. Your own posted statuses never trigger this event — only inbound stories from contacts (an own-send echo is dropped before ingest).

> **`STORE_EPHEMERAL_MESSAGES=false` affects `message.received`.** When `STORE_EPHEMERAL_MESSAGES` is set to `false`, incoming disappearing messages (those with `ephemeralDuration > 0`) are **not** persisted nor dispatched — no DB insert, no webhook delivery, and no websocket event. Webhook and WebSocket consumers stop receiving them, and the stored message list (`GET /api/sessions/:sessionId/messages`, which the dashboard reads) no longer holds them. On Baileys the engine keeps no copy of such a message either, so an operation that needs it (reply, forward, react, edit, star, pin, unpin, vote-poll, delete by id, click-button, or a send that quotes it) answers `404`, a group read receipt that names it leaves it out, an encrypted edit, reaction or poll vote aimed at it is not delivered once it has been processed, and an RSVP to an event it carries is not reported. A plain edit, reaction or delete of it is still announced as `message.edited`, `message.reaction` or `message.revoked`, and a message the account sent or typed on its phone in such a chat keeps its copy. While such a message is a chat's newest, Baileys lists the chat with an empty `lastMessage`. A copy written before the flag was turned off stays until `BAILEYS_MESSAGE_STORE_LIMIT` evicts it. whatsapp-web.js keeps no store of its own: WhatsApp Web holds the message until it expires, so the reads that go through the page (`GET /api/sessions/:sessionId/messages/:chatId/history`, which the dashboard thread merges in, and the chat list's `lastMessage`) still return it. Default is `true` (backward compatible — store and dispatch everything).

> **`album` marks a photo or video of an album (Baileys).** `message.received` and `message.sent`, and the websocket events of the same names, carry `album: { id }` on a photo or video that belongs to a WhatsApp album: `id` is the id of the album's header message, which the gateway neither stores nor announces. WhatsApp acknowledges the header too, so a `message.ack` can name this id. Only a photo of an album this gateway sent also carries `index`, its place in the request. The stored message keeps it as `metadata.album`. whatsapp-web.js does not set it.

> **`hdCopyOf` marks a copy of a photo or video.** WhatsApp can send a photo or video twice: as one message, and as a copy in HD, in another encoding (such as HEVC) or in the original quality, which is a message of its own tied to the first. The copy carries `hdCopyOf`, the id of the message it copies, in `message.received`, `message.sent`, the websocket events of the same names, `metadata.hdCopyOf` and the chat history, on its own or in an album. A client that wants each picture once skips a message that has it. The copy of a status photo or video is neither stored nor announced: `status.received` fires for the first one alone.

> **`adReferral` names the ad that brought a contact (Baileys).** When a contact taps a Meta Click-to-WhatsApp ad on Facebook or Instagram, their WhatsApp app attaches the ad's attribution to the message they send. `message.received`, the websocket event of the same name and `metadata.adReferral` on the stored message carry it as `adReferral`, an object whose members are each present only when the message carried them: `sourceType` (`ad`, or `post` when the contact came from the Send-message button of a promoted Facebook post), `sourceId` (the ad's or post's id), `sourceUrl`, `sourceApp` (`facebook`, `instagram`, …), `title`, `body`, `mediaType` (`image` or `video`), `thumbnailUrl` (on Meta's CDN; it expires), `ctwaClid` (Meta's click id, for reporting the conversion back), `greetingMessageBody`, `automatedGreetingMessageShown`, `showAdAttribution`, `conversionSource` (such as `FB_Ads`), `entryPointConversionSource` (`ctwa_ad`), `entryPointConversionApp`, `entryPointConversionExternalSource` and `entryPointConversionExternalMedium`. It is set only on a clear ad signal: `sourceType` `ad`, a `sourceId`, a `ctwaClid` or a `conversionSource`. A rich link preview, which WhatsApp builds from the same proto field, never carries it, and neither does a later message of the conversation that carries only the `entryPointConversion*` fields: usually only the first message has `adReferral`, so keep it from there. The values are whatever the sender's client put in the message and nothing verifies them, so a modified client can invent them or attach them to a message that came from no ad: read `adReferral` as the sender's report, not as proof of an ad click. A message the account itself wrote from an ad carries it the same way, in `message.sent`, the websocket event of the same name and `metadata.adReferral` of the outgoing stored message, so check `fromMe` (`direction` on a stored message) before counting a message as a lead. Nothing binary is passed on (the thumbnail and the opaque `ctwaPayload` and `conversionData` blobs are dropped). A message deleted for everyone loses it with the rest of its content. Messages synced from history keep it in `metadata.adReferral`. whatsapp-web.js does not set it. An abridged `data` of such a `message.received`:

```json
{
  "id": "3EB0A1B2C3D4E5F6",
  "chatId": "6281234567890@c.us",
  "body": "Hi, I'd like more information",
  "type": "text",
  "adReferral": {
    "sourceType": "ad",
    "sourceId": "120000000000000001",
    "sourceUrl": "https://fb.me/EXAMPLE",
    "sourceApp": "facebook",
    "title": "Example Ad · Summer Sale",
    "mediaType": "image",
    "ctwaClid": "ExampleClickId",
    "conversionSource": "FB_Ads",
    "entryPointConversionSource": "ctwa_ad"
  }
}
```

> **`isForwarded` and `forwardingScore` mark a forwarded message.** `message.received` and `message.sent`, and the websocket events of the same names, carry `isForwarded: true` only when WhatsApp marks the message as forwarded, together with `forwardingScore` (how many times it has been forwarded) when the engine reports a positive value. Both fields are absent on every other message, so a consumer never reads `false`. Both engines set them. Stored-message responses (`GET /api/sessions/:sessionId/messages`) do not carry them; the live chat-history route does, on whatsapp-web.js only.

> **`isAiGenerated` marks a message the AI agent of a business wrote.** A WhatsApp Business account can let Meta's Business AI agent answer its customers, and WhatsApp's apps label those messages "AI". `message.received` and `message.sent`, the websocket events of the same names and `metadata.isAiGenerated` on the stored message carry `isAiGenerated: true` for them, so a bot can leave another bot's answer alone. In `message.sent` it is the account's own agent that wrote the message; on Baileys that is not known when the recipient runs such an agent too. The field is absent on every other message, so a consumer never reads `false`, and its absence does not say that a person wrote the message: WhatsApp labels no message of another company's automation, nor of a bot that sends through an API like this one. Both engines set it (the mark was read from WhatsApp Web's scripts, not seen on a live session). On Baileys the messages a history sync stores carry it too, and on whatsapp-web.js the live chat-history route does. whatsapp-web.js leaves it off an own message when it cannot tell the account's agent from the recipient's (see [the capability matrix](./29-engine-capability-matrix.md)). A message deleted for everyone loses it with the rest of its content.

> **`senderPhone` on `message.received` is opt-in (`RESOLVE_LID_TO_PHONE`).** When a sender is identified by a WhatsApp privacy id (`…@lid`) rather than a phone number, setting `RESOLVE_LID_TO_PHONE=true` attaches a best-effort `senderPhone` — MSISDN digits, or `null` when the engine cannot map the id — before dispatch, so the webhook and the websocket event both carry it in the same pass. Default is **off**, and while it is off the field is absent from every payload: resolving costs a per-sender lookup (cached). Only inbound privacy-id senders are resolved — a sender that already is a phone number needs no lookup, and own-sends are skipped. The on-demand `GET /api/sessions/:sessionId/contacts/:contactId/phone` works regardless of this flag.

Cached answers are checked again on the first message at least five minutes later and are discarded when the session engine stops or is replaced. Both engines can answer from local cache, so rechecking does not guarantee a fresh network identity check. Cache-only mappings remain available for display but cannot authorize phone/LID aliases or expand chat filters. A conflicting cached lookup disables alias matching until an engine mapping report confirms the phone. Baileys learns those reports from message identity fields and contact updates carrying a phone; its signal-key and send-time cache lookups remain display data. After a send addressed to a phone number goes out to the contact's LID, Baileys asks WhatsApp for that phone's LID with the public LID query and reports the pair only when the answer names the LID the send used; a send that went through reports nothing by itself. That query runs after the send and one at a time. On one connection a pair WhatsApp has not confirmed is asked about again at most once in 15 minutes while it is among the 5000 pairs asked about last (a pair dropped from that memory is asked about on its next send), and after a rate-limited answer no pair is asked about for 15 minutes, whether or not the connection drops and comes back meanwhile; a session that is stopped and started again starts without that pause. A refused, rate-limited or unanswered query leaves the pair display data until a later send asks again. A cached Baileys answer can revoke a contradictory reported alias but cannot grant either phone. whatsapp-web.js can also confirm a mapping through its send-time number query, except over a phone already reported for that LID, which it keeps. After a failed mapping write, another actual report retries it; a message without a new mapping does not re-report a cached Baileys answer.

Baileys preserves raw LIDs in message, contact and chat identities, with phone numbers kept separately for display. Older phone-keyed message rows keep their original ids. Cross-form edits, deletes and reactions require a reported pairing; one without it changes no stored row, is not announced (`message.edited`, `message.revoked`, `message.reaction`) and is logged as a warning. Explicit API actions that need such a pairing can confirm it through the public WhatsApp LID query before acting. A cached phone alone cannot redirect an operation to an older row or attach another chat's preview. A successful shared-table lookup with no mapping does not reuse a resident alias, including after a data import removes that row.

Existing stored mappings from older releases have mixed origins, so an upgrade retains their display data but requires a new mapping report before phone/LID alias matching resumes. Exact phone or LID grants still match the chat id explicitly named. Upgrade every process sharing the database together: older readers do not enforce this distinction. Backups preserve mapping origin; older backups without it restore conservatively as display data.

> **`contact` on `message.received` is minimal unless you opt in (`WEBHOOK_CONTACT_DETAILS`).** By default the payload carries only `contact { name?, pushName? }`. Setting `WEBHOOK_CONTACT_DETAILS=true` adds `id`, `number`, `shortName`, `type`, `isMyContact`, `isWAContact`, `isBusiness`, `isEnterprise`, `verifiedName`, `verifiedLevel`, `isBlocked` and `labels`, each present only when the engine has a value for it. Every field is copied from the contact record the engine has already loaded for the message, so opting in costs no extra WhatsApp lookup and cannot add rate-limiting pressure. The same enrichment reaches the websocket event, since both are dispatched from one payload. `contact` itself is omitted entirely when the engine has no value for any of its fields, so treat the whole object as optional rather than just its members. **whatsapp-web.js only** — the Baileys path emits `contact { pushName }` when a push name is available, and never reads this flag.

> **`edited` on `message.received` and `message.sent`.** When an edit reached a message before the gateway stored it, or while only a request for its file had stored it, the message is announced with the edited `body` and `edited: true`, as its stored row carries `metadata.edited`. This holds when a later edit restored the text it arrived with too, and the `body` is then that text; edit events that each repeat the text set neither, except on a message only a request for its file had stored. Its `message.edited` can arrive before the message itself, so a client that holds no copy of it yet reads the mark from here. An own message the engine delivers again after an edit marked its stored row is announced in `message.sent` with `edited: true` too, after the `message.edited` of an edit that reached the gateway first (it remembers up to 500 marked messages per session, the oldest forgotten first, while the session has an engine). A message announced deleted (`type: 'revoked'`) carries an empty `body` and never the field. The field is absent otherwise.

> **A message delivered already deleted.** whatsapp-web.js raises its message events for a message that WhatsApp Web adds already deleted for everyone, with no revoke before it (not yet seen on a live session). Its `message.sent`, and its `message.received` when it is the first delivery of the id, carry `type: 'revoked'` and an empty `body`; the `message:sent` and `message:received` plugin hooks get it with no content, and it is stored as a deleted message. The message already stored under its id, unless it is of another chat or sender, is cleared as a revoke clears it; no `message.revoked` goes out for that.

> Before either message hook, a content delivery with an id makes one indexed lookup of its stored tombstone, so a later duplicate stays deleted across restarts. The new delivery lends no in-flight quote until the lookup finishes. If the lookup fails, the gateway logs a warning and keeps the delivery to preserve message receipt during storage failures; suppression based on a stored tombstone is unavailable for that delivery.

> **System notices are not messages.** When WhatsApp Web adds one of the bubbles it draws in a chat by itself (a contact's security code changed, the encryption notice, business and broadcast notices) as a new message, whatsapp-web.js hands it over like any other message (not yet seen on a live session). It carries nothing a person sent, so the gateway drops it: no `message.received` or `message.sent`, no `message:received` or `message:sent` plugin hook, no stored row and no `message.ack` for it. A call log is a message and still arrives as `type: 'call'`. A row an earlier version may have stored for such a notice stays where it is.

> **Large media is not inlined into webhook payloads.** A `media` blob whose decoded size exceeds `WEBHOOK_MEDIA_INLINE_MAX_BYTES` (default **1 MiB**; `0` = never inline) is replaced (before the payload is fanned out to your webhook) with the marker form `media: { mimetype, filename?, omitted: true, sizeBytes }`, the same shape the engine emits for capped inbound media. Media at or under the cap stays inline unchanged. Additionally, if the serialized body still exceeds `WEBHOOK_MAX_PAYLOAD_BYTES` (default **1 MiB**) after `webhook:before` hooks ran, any remaining inline media is shed the same way so the event is still delivered; only a payload that is over budget _without_ inline media is dropped (recorded in `GET /api/webhooks/delivery-failures`). Because shedding happens before enqueue, queued and failed BullMQ jobs in Redis never carry the blob either; failed-job retention is bounded by the queue's `removeOnComplete`/`removeOnFail` windows (1h/10,000 completed, 24h/5000 failed). The two limits compound: `WEBHOOK_MAX_PAYLOAD_BYTES` is measured on the serialized JSON body after `WEBHOOK_MEDIA_INLINE_MAX_BYTES` has been applied, and base64 inflates media by a third, so at the defaults media above roughly **768 KiB** reaches your webhook as the omitted marker. To inline larger media, raise both together and keep the payload limit at least 4/3 of the inline limit plus room for the rest of the event (for example `5242880` inline with `7340032` payload). The **WebSocket** `message.received` / `message.sent` events apply only the inline cap, with the same marker: an over-cap blob is never broadcast to subscribed sockets (or, with the Redis adapter enabled, replicated across every replica's pub/sub link). On either sink, media the engine downloaded stays retrievable from [`GET /api/sessions/:sessionId/messages/:chatId/:messageId/media`](#get-apisessionssessionidmessageschatidmessageidmedia), which returns `404` when nothing was stored.

> **`event.response` reports RSVPs to WhatsApp events (Baileys only).** A WhatsApp event (the calendar-style invitation created from the attach menu, with "Going" / "Not going" / "Maybe" buttons) arrives as an ordinary `message.received` when it is posted. Each answer to it arrives as `event.response`:
>
> ```json
> {
>   "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
>   "eventMessageId": "3EB0C767D26B8A3F1A2B",
>   "chatId": "120363000000000000@g.us",
>   "responderId": "6281111111111@c.us",
>   "fromMe": false,
>   "response": "going",
>   "extraGuestCount": 1,
>   "eventName": "Game night",
>   "responseMessageId": "3EB0D1E2F3A4B5C6D7E8",
>   "timestamp": 1786000000,
>   "contact": { "name": "Ada Lovelace", "pushName": "Ada" }
> }
> ```
>
> `response` is one of `going`, `not_going`, `maybe` or `unknown`. A guest who changes their answer sends a new RSVP with a new `responseMessageId`, so the event with the latest `timestamp` per `responderId` is the current answer. Order by `timestamp` rather than by arrival: delivery order is not guaranteed (see the note below). `timestamp` has one-second resolution, so two answers of one guest inside the same second cannot be told apart by it. `extraGuestCount` is present only when WhatsApp sends it, and `eventName` only when the event's creation message can still be read from the message store; it is the name the event was created with, and a later rename is not reflected. `contact` names the responder like `message.received` names its sender: `name` from the account's addressbook, `pushName` from their own profile, each present only when known, and the whole field absent when neither is. It is read from the contacts the session already holds, with no WhatsApp lookup per answer, so a responder the session knows nothing about yet arrives without one. Webhook `filters` define no fields for this event, so a webhook's conditions do not narrow it: scope RSVPs to a chat by checking `chatId` on receipt.
>
> WhatsApp encrypts every RSVP with a key derived from the event creation message, so only answers to an event whose key the session holds are reported: one in its message store, or one evicted past `BAILEYS_MESSAGE_STORE_LIMIT` or brought by the history sync while it is among the 10,000 messages whose keys a session keeps, for up to 30 days. An event posted before the number was linked that the history sync did not bring, and one received in a disappearing-messages chat while `STORE_EPHEMERAL_MESSAGES=false`, yield no `event.response`. This covers events in groups and in 1:1 chats, and answers from the person who posted the event, whether another person or this account answering its own event from its phone (before 0.37.0 such an answer was dropped in a 1:1 chat, and in a group when it did not name its poster). Answers given while the session was offline are reported when WhatsApp replays them on reconnect. whatsapp-web.js accepts the subscription and never fires the event.

> **`poll.vote` reports poll votes.** A poll (sent with [`send-poll`](#post-apisessionssessionidmessagessend-poll) or from the phone) arrives as an ordinary `message.received` or `message.sent` when it is posted. Each time a voter changes their selection, the whole new selection arrives as `poll.vote`:
>
> ```json
> {
>   "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
>   "pollMessageId": "true_6281111111111@c.us_3EB0C767D26B8A3F1A2B",
>   "chatId": "6281111111111@c.us",
>   "voterId": "6281111111111@c.us",
>   "selectedOptions": ["Done"],
>   "pollName": "Did you finish the report?",
>   "timestamp": 1786000000,
>   "timestampMs": 1786000000123
> }
> ```
>
> `selectedOptions` are the selected option texts as they appear on the poll (the same strings [`vote-poll`](#post-apisessionssessionidmessagesvote-poll) takes), capped on both engines to at most 32 options of 1024 characters (`pollName` is also capped at 1024 characters). It is the voter's whole current selection, not a delta: `[]` means they cleared their vote, and the event with the latest `timestampMs` per `voterId` is the current state. Order by `timestampMs` rather than by arrival: `timestamp` has one-second resolution, so a voter's changes within one second share it. Vote counts are not kept by the gateway: tally them from these events. Webhook `filters` define no fields for this event, so a webhook's conditions do not narrow it: scope votes to a chat by checking `chatId` on receipt. On whatsapp-web.js, `pollName` is present only when WhatsApp Web still holds the poll creation message; without it whatsapp-web.js cannot name the options either, so a vote on such a poll is not reported (a cleared vote still is, with `[]`). On Baileys a vote is read with the poll creation message in the session's message store (`BAILEYS_MESSAGE_STORE_LIMIT`): a vote on a poll the store no longer holds (or never held: a poll received in a disappearing-messages chat while `STORE_EPHEMERAL_MESSAGES=false` is not kept), one that does not authenticate against it, one sent from a chat other than its poll (except a 1:1 vote on the account's own broadcast-list poll), or one naming an option the poll does not have is not reported, a cleared vote included, and votes cast before the store held the poll are not backfilled. There the account's own vote is reported as well, with the account as `voterId`, whether it was made on the phone or with [`vote-poll`](#post-apisessionssessionidmessagesvote-poll).

> **`chat.update` reports mute and archive changes.** Whenever a chat is muted, unmuted, archived or unarchived, on the phone, on another linked device or through the API, both engines send the chat's whole state after the change:
>
> ```json
> {
>   "sessionId": "8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a",
>   "chatId": "6281111111111@c.us",
>   "muted": true,
>   "muteExpiration": 1786003600000,
>   "archived": false,
>   "changedAt": 1786000123456
> }
> ```
>
> Both flags are always present, so replace what you hold for the chat rather than merging. `changedAt` is when the gateway reported the change, in epoch **milliseconds**; a retry or a redrive of a delivery sends the same value, and two updates one gateway process reports for a session never share one (a change reported in the millisecond of the last is stamped a millisecond after it). Deliveries are not ordered, so when two updates of one chat reach you out of order, keep the one with the larger `changedAt`. `muted` and `muteExpiration` mean what they mean on the chat list: `muteExpiration` is epoch **milliseconds**, `0` for a mute with no end, and absent when the chat is not muted. Baileys sends no event when a timed mute runs out, and whatsapp-web.js sends one only if WhatsApp Web clears the mute then: compare `muteExpiration` with the clock. Pin and unread changes are not reported. Only changes are sent: the state a pairing or a history sync brings in is not announced (on Baileys a newly linked account's mute and pin are kept for chats its recent history does not carry too, and so is its archive while the account keeps chats archived (one a new message undoes belongs to the chat's messages, and is dropped without them), and such a chat is listed with them; a mute, archive or deletion made before the link is that state even when WhatsApp syncs it later), and a change made while the session was offline is announced when it reconnects. On Baileys, whether a change came before or after the link is read from the times the phone, the acting device and the gateway give it, so where their clocks disagree, a change made within moments of the link can go unannounced, or one made just before it be announced. Deleting a muted or archived chat, on the phone or through the API, sends one event with both flags `false` on both engines; on Baileys a chat a later message re-creates starts unmuted and unarchived. `chatId` is the id `GET /api/sessions/:sessionId/chats` lists the chat under, the one its messages carry. On Baileys a chat listed under both its `@lid` and its phone gets one event under each, and a chat the list does not hold is named by its phone (`@c.us`) once the gateway knows the pair, else by the id WhatsApp used. A key blocked from `chats:read` cannot subscribe to it. Webhook `filters` define no fields for this event, so a webhook's conditions do not narrow it.

> WhatsApp also sends a contact's edit, and a reaction in some chats, encrypted under a secret carried by the message it changes. On Baileys they are read with the stored copy of that message, or, for one evicted past `BAILEYS_MESSAGE_STORE_LIMIT` or brought by the history sync, with its secret while that is among the 10,000 a session keeps, for up to 30 days. An edit or reaction of a message neither covers is not delivered, and neither is one of a message received in a disappearing-messages chat while `STORE_EPHEMERAL_MESSAGES=false`. An edit the account makes from its own phone to its own message is applied under the account's own id the same way, whether it arrives as a plain or as an encrypted edit. whatsapp-web.js gets both already decrypted from WhatsApp Web.

> There is **no** `contact.update` event. `presence.update` is emitted only for chats you have subscribed to (see the presence-subscription endpoint); call outcomes are reported as `call.accepted`, `call.rejected` and `call.missed` alongside `call.received`.

> **Group-event timing caveat (Baileys).** Membership/metadata changes that occurred while a Baileys session was offline are replayed by WhatsApp on reconnect and are dispatched like live events — but the engine does not forward their original occurrence time, so they carry the **receipt time** as `timestamp`. Treat `group.*` payloads as change notifications rather than a precise clock; stale offline _calls_ are never emitted this way (they are filtered by the `offline` flag).

### Delivery semantics — at-least-once

Webhook delivery is **at-least-once**. A consumer can legitimately receive the same logical event more than once because:

- The underlying WhatsApp engine can re-fire an event for a single message.
- On Baileys with PostgreSQL, an edit or a reaction of a message whose processing a stop cut short is announced once more at the next start, behind that message and under a new key.
- A failed delivery (non-2xx response, timeout, or network error) is retried.

**Crash boundary.** For an ordinary dispatch, a successfully written outbox record retains the pre-hook event data until delivery succeeds, the subscription becomes ineligible, or the terminal failure is stored. Queued records keep this copy even after enqueue; the worker retires it only after one of those outcomes. If failure recording fails, the copy remains eligible for recovery. The bounded sweep (`WEBHOOK_RECONCILE_INTERVAL_MS`, default 60s) checks the stored job before replaying, leaves active jobs alone, retires the row of a completed job without a replay for as long as the queue still keeps that job (completed jobs are kept for an hour, at most the 10,000 most recent), and reuses the stored `X-OpenWA-Idempotency-Key`. If Redis cannot confirm the job state, replay waits. A missing or failed job, or a stranded direct delivery, can be replayed within `WEBHOOK_RECONCILE_MAX_ATTEMPTS`; a completed job already evicted from the queue reads as missing. A replay sent directly (the queue off, or its enqueue failed) that exhausts its retries stores its terminal failure row but keeps the outbox copy pending, so later sweeps replay it until that budget is spent; exhausting it retires the outbox only after terminal failure recording succeeds. Once a replay to a webhook has failed, that webhook's remaining rows in the same sweep make one direct attempt each, so a receiver that is down does not hold the sweep for a full retry schedule per row. A pending row whose stored payload does not parse (imported or hand-edited history on SQLite) is logged as `webhook_outbox_row_unreadable` and left untouched: the sweep sets it aside for an hour (it remembers up to 1000 such rows, and a restart forgets them) and replays the rows behind it. Receiver deduplication remains necessary because a crash after receiver processing can cause another POST.

A message the engine hands over is stored in one transaction with the outbox records of its `message.received` or `message.sent` deliveries. Its row is written without them when the session's webhooks cannot be read, when that transaction fails, or when an API send stored the row first; the delivery then creates its outbox record afterwards, as every other event does. That creation is best effort: a write failure, or a crash before the record exists, can still lose the webhook delivery. Failure records with zero attempts are excluded from operator redrive. Capacity and shutdown rejections can still be recovered from an unsettled outbox record; shutdown during retry backoff may follow earlier POSTs. The direct dispatcher leaves its local in-flight work alone during reconciliation. Graceful shutdown drains current queue jobs for at most 10 s; direct sends, an operator redrive replay in flight, and an outbox replay in flight with its plugin hooks, get up to `WEBHOOK_SHUTDOWN_DRAIN_MS` (default 5s). That replay sends at most one more POST, bounded by `WEBHOOK_TIMEOUT`, and no further row is replayed; the next start replays what it left pending.

**Opt-in events are bounded, not replayed.** `message.receipt` fires once per recipient and status, so one flush of buffered receipts can be thousands of events in a tick. Each webhook that names it has a queue of its own before the shared dispatch pool: a quarter of `WEBHOOK_DISPATCH_CONCURRENCY` deliveries run at once, divided among the session's webhooks that name `message.receipt` (the session as a whole never runs more than that quarter at once, however many webhooks name it), and up to three quarters of `WEBHOOK_DISPATCH_MAX_QUEUED` more receipts wait their turn. With the defaults a flush of 500 is delivered in full and at least 750 of a flush of 2000 (754 with one webhook, 751 with four). A flush drains at that quarter of the pool: 750 receipts to a receiver that takes 30 ms each take about 6 s, or about 24 s when four webhooks share the quarter. Any further receipt is dropped for that webhook: it leaves no outbox or failure row, is not replayed, and is counted in `openwa_webhook_delivery_failures_total` once for each webhook it is dropped for. It is logged once per burst and webhook (`webhook_opt_in_dropping` when the webhook starts dropping, then `webhook_opt_in_dropped` with the count). A webhook's queue is its own, so a receiver of it that never answers holds only that webhook's places: the session's other webhooks and its other events are not slowed as long as the quarter has a place for each webhook that names `message.receipt` (four at the defaults). With more webhooks, or one added after another's queue was sized, a receiver that never answers can hold the places its siblings need until its `WEBHOOK_TIMEOUT`. Between sessions the isolation has a limit, because the dispatch pool is shared. A receiver that never answers holds its places for a `WEBHOOK_TIMEOUT`; a session holds at most a quarter of the pool at once, four at the defaults, however many webhooks name `message.receipt` and whenever they were added. An event of another session waits for a slot once such sessions together hold all `WEBHOOK_DISPATCH_CONCURRENCY` of them, which at the defaults is four sessions: it then waits one `WEBHOOK_TIMEOUT` with four or five, two with eight. The receipts waiting in all queues together are not capped. Receipts still waiting at shutdown are dropped without being counted.

Before downgrading to a version that does not recognize the `queued` outbox state, drain or recover those records and take a backup. Its cleanup may otherwise treat an unsettled queued record as settled. Reverting the terminal-identity migration removes its index but does not restore historical duplicates.

**A message taken back or edited after its delivery was dispatched.** A revoke withdraws the deliveries of the message that have not gone out: pending and queued outbox rows are closed, a queued job or a retry waiting in its backoff sends nothing and leaves no delivery-failure row, and a failure row keeps no copy of the event for a redrive. The message's `message.edited` deliveries go with it. A delete through the API (`POST /api/sessions/:sessionId/messages/delete`) sends the placeholder instead: the delivery carries `type: "revoked"` and an empty `body`, without media or a quoted message. An edit rewrites those copies with the new text, or withdraws one whose webhook's filters no longer take it; an earlier `message.edited` delivery keeps its own text. A POST already on the wire when the change arrives is not taken back.

**A database that fails.** A received message whose row the database refuses is kept and stored once it answers, with `message:persisted` then; its announcement goes out on its own, once. A Baileys encrypted edit or reaction, poll vote or RSVP that could not be read because the message it changes could not be read is kept, and read once the database answers; later edits, reactions, votes and RSVPs of that message wait behind it, and so does every change of a message whose Baileys copy the database refused, until that copy is written. A change the database refuses is kept and written once it answers; meanwhile the message's deliveries are held: the sweep replays none, a delivery made meanwhile waits before its first attempt, and a retry or a queued job waits without spending an attempt; a revoke or delete, once written, withdraws the deliveries made while it was kept as well. An event whose webhooks cannot be read, or whose outbox rows cannot be written, is kept too, and dispatched once the database answers under the idempotency key it was given; its inline media is shed. A session status the database refuses is kept and written once it answers, then announced as `session.status`, and so are the number a READY links or an unlink or a logout clears and an operator's stop record, unless a later write reached the row first. What is kept, its bounds, and the log lines of what is lost are in the database runbook (doc 11, Database Unavailable). It is journaled to `RECOVERY_JOURNAL_PATH`, so a restart finds it again; a session's state events are not, since a dead process's state would go out as current.

**Design your handler to be idempotent**, keyed on `delivery.idempotencyKey` inside the verified JSON payload (see below; HTTP headers are not covered by the HMAC signature). If a webhook subscribes to both `message.received` and `message.sent` (or `*`), deduplicate on `(delivery.event, delivery.idempotencyKey)` rather than `delivery.idempotencyKey` alone: a Note-to-Self message emits both events under the same `msg_{sessionId}_{messageId}_{webhookId}` key. As a server-side safety net, OpenWA de-duplicates inbound `message.received` before dispatch (a re-fired event for an already-persisted message is dropped), so one webhook normally sees each inbound message once, though this is best-effort defense-in-depth and does not remove the need for consumer-side idempotency.

### HMAC signature

When a webhook is registered with a `secret`, each delivery carries:

```
X-OpenWA-Signature: sha256=<hex>
```

The hex is an HMAC-SHA256 computed over the **raw JSON request body** (exactly the bytes sent) using the webhook's `secret`. Verify by recomputing over the raw body — not over a re-serialized parse — and compare in constant time:

```javascript
const crypto = require('crypto');

function verify(rawBody, header, secret) {
  if (typeof header !== 'string') return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on a length mismatch, so a short or forged header must return false first.
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

Complete Express and FastAPI receivers are in [`examples/webhook-signature-verification.md`](examples/webhook-signature-verification.md). Since SDK 0.5.1, the SDKs ship this check: `verifyWebhookSignature` (JavaScript), `verify_webhook_signature` (Python), `VerifyWebhookSignature` (Go), `WebhookSignature.verify` (Java) and `WebhookSignature::verify` (PHP).

If no `secret` is configured the `X-OpenWA-Signature` header is omitted entirely.

### Idempotency & delivery headers

Every delivery includes the following HTTP headers. Note that `X-OpenWA-Signature` signs **only the raw JSON request body**, so all `X-OpenWA-*` headers are unsigned metadata: always route on `delivery.event` and deduplicate on `delivery.idempotencyKey` from the verified JSON body rather than relying on headers (or on `(delivery.event, delivery.idempotencyKey)` when subscribed to both `message.received` and `message.sent`, or `*`, because Note-to-Self emits both under the same `msg_{sessionId}_{messageId}_{webhookId}` key):

| Header                     | Meaning                                                                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X-OpenWA-Event`           | Unsigned convenience header mirroring `delivery.event` (route using the verified payload field)                                                                                                                                                |
| `X-OpenWA-Idempotency-Key` | Unsigned convenience header mirroring `delivery.idempotencyKey`; **stable across retries** (always deduplicate using the verified payload, pairing with `delivery.event` when subscribed to both `message.received` and `message.sent` or `*`) |
| `X-OpenWA-Delivery-Id`     | `dlv_<uuid>` per webhook per event, **same on every automatic retry**; replays get a new one. Not for dedup.                                                                                                                                   |
| `X-OpenWA-Retry-Count`     | Retry attempt number (`0` = first attempt)                                                                                                                                                                                                     |
| `X-OpenWA-Signature`       | HMAC (only when a secret is set; covers only the raw JSON body)                                                                                                                                                                                |

**Idempotency key derivation.** The key is content-derived so duplicates of the same logical event collapse to one value. Every key below is then suffixed with `_{webhookId}`, so two webhooks subscribed to the same event never share a key:

- `message.received` / `message.sent`: `msg_{sessionId}_{messageId}`, or `msg_{sessionId}_noid_{occurrenceId}` when the engine could not read the message id (whatsapp-web.js then reports it empty): such a message has nothing to dedupe on, so each dispatch of one is its own event. Note-to-Self emits both `message.received` and `message.sent` under the same `msg_{sessionId}_{messageId}_{webhookId}` key, so consumers subscribed to both (or `*`) should deduplicate on `(delivery.event, delivery.idempotencyKey)` rather than `delivery.idempotencyKey` alone
- `message.ack`: `ack_{sessionId}_{messageId}_{status}`
- `message.receipt`: `receipt_{sessionId}_{messageId}_{participant}_{status}`
- `message.failed`: `failed_{sessionId}_{messageId}_{status}`
- `message.revoked`: `rev_{sessionId}_{messageId}`, or `rev_{sessionId}_noid_{occurrenceId}` when the notification's id could not be read
- `message.edited`: `edit_{sessionId}_{messageId}_{occurrenceId}`
- `message.reaction`: `react_{sessionId}_{messageId}_{senderId}_{occurrenceId}`
- `session.qr`: `qr_{sessionId}_{hash(qr)}`
- `session.status`: `sess_{sessionId}_{status}_{occurrenceId}`
- `session.authenticated`: `auth_{sessionId}_{hash(data)}_{occurrenceId}`
- `session.disconnected`: `disc_{sessionId}_{hash(reason)}_{occurrenceId}`
- `session.reconnect_loop`: `loop_{sessionId}_{attempts}_{occurrenceId}`
- `group.join` / `group.leave`: `grp_{groupId}_{hash(participantIds)}_{join|leave}_{occurrenceId}`
- `group.update`: `grp_{groupId}_update_{hash(changes)}_{occurrenceId}`
- `group.join_request`: `grp_{groupId}_{hash(participantIds)}_join_request_{occurrenceId}` (salted like `group.join` — a rejected user can legitimately ask again)
- `call.received`: `call_{sessionId}_{callId}` (a call id is unique per call, so no `occurrenceId` salt)
- `call.accepted` / `call.rejected` / `call.missed`: `call_{sessionId}_{callId}_{outcome}` (each call ends once, so no `occurrenceId` salt)
- `session.restriction`: `restr_{sessionId}_{kind}_{active}_{occurrenceId}`
- `presence.update`: `pres_{sessionId}_{chatId}_{hash(participants)}_{occurrenceId}`
- `chat.update`: `chat_{sessionId}_{chatId}_{hash(muted, muteExpiration, archived)}_{occurrenceId}` (muting, unmuting and muting again repeats the payload, so each change is salted; the state is hashed in so two changes of one chat in one instant stay distinct)
- `event.response`: `rsvp_{sessionId}_{responseMessageId}` (every answer is its own message with its own id, so no `occurrenceId` salt)
- `poll.vote`: `vote_{sessionId}_{pollMessageId}_{voterId}_{timestampMs}_{hash(selectedOptions)}` (each change of a selection carries the voter's own millisecond timestamp and the selection is hashed in, so changes within one second stay distinct, including a return to an earlier selection, and no `occurrenceId` salt is needed)
- `status.received`: `status_{sessionId}_{statusId}`, or `status_{sessionId}_noid_{occurrenceId}` when `statusId` is missing or blank
- any other event: `evt_{event with . replaced by _}_{hash(data)}`

Recurring lifecycle events (and `message.reaction` / `message.edited` / `presence.update` / `chat.update`) carry the same content across occurrences — the same phone on every reconnect, a constant disconnect reason, a re-applied emoji, or editing the same message multiple times — so they are salted with an `occurrenceId`, a random id minted **once per dispatch and reused across that dispatch's retries**; it is not a timestamp, so two occurrences within the same millisecond still get distinct keys. This gives distinct occurrences distinct keys while keeping retries of one occurrence stable. Message keys are scoped by `sessionId` because WhatsApp message ids are unique per account, not globally.

### Retries with exponential backoff

When the queue is enabled, a non-2xx response, timeout (`WEBHOOK_TIMEOUT`, default `10000` ms), or network error schedules a retry. The number of attempts comes from the webhook's `retryCount` (default `3`) and the delay grows **exponentially** from a base of `WEBHOOK_RETRY_DELAY` (default `5000` ms). Each retry reuses the same `idempotencyKey` and increments `X-OpenWA-Retry-Count`. If Redis/BullMQ rejects the initial enqueue, OpenWA logs a `webhook:error` hook event and falls back to direct delivery with the same inline retry budget. When the queue is disabled, delivery is direct with the same retry budget and the same exponential backoff applied inline. Every retry, queued or direct, re-reads the webhook first: a webhook deleted, disabled or unsubscribed from the event since the dispatch gets no further attempt and no delivery-failure row, and a changed URL, secret or header map applies from the next attempt. With the queue disabled, a delivery that waited behind the failing-webhook cap (`WEBHOOK_DEGRADED_SESSION_CONCURRENCY`) re-reads the webhook the same way before its first attempt; if that read fails, the attempt uses the webhook as loaded at dispatch.

### SSRF guard on registration

Webhook URLs are validated at **registration time**, not just at delivery. When SSRF protection is enabled (the default), creating a webhook, or updating one to a different URL, with a URL that resolves to a private/internal/loopback address is rejected synchronously with `400 Bad Request` instead of failing silently later at delivery. The `SSRF_ALLOWED_HOSTS` escape-hatch applies equally to registration and delivery. Independently of the SSRF flag, a URL embedding credentials (`https://user:pass@host/hook`) is rejected with `400` — such credentials would otherwise be persisted and echoed into delivery logs and dead-letter rows. An update that re-sends the stored URL unchanged skips both checks, so a webhook whose host became blocked can still be deactivated or re-filtered; delivery still applies the SSRF guard. Operator-supplied custom headers that target reserved names (`Content-Type`, `User-Agent` or any `X-OpenWA-*`, in any letter case) are stripped, so a webhook config cannot forge the signature, event, or idempotency headers. A header map with two names that differ only in case is rejected with `400`. The connection-level names the HTTP client owns (`Connection`, `Content-Length`, `Expect`, `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`) are stripped as well, since setting one would fail or corrupt the delivery.
