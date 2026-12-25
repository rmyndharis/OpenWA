# 04 - Security Design

## 4.1 Security Overview

```mermaid
flowchart TB
    subgraph External["External Threats"]
        A1[Unauthorized Access]
        A2[Data Breach]
        A3[DDoS Attack]
        A4[Injection Attack]
    end

    subgraph Defense["Defense Layers"]
        D1[Authentication]
        D2[Key Hashing, TLS at the Proxy]
        D3[Rate Limiting]
        D4[Input Validation]
        D5[Audit Logging]
    end

    A1 --> D1
    A2 --> D2
    A3 --> D3
    A4 --> D4

    D1 --> APP[Application]
    D2 --> APP
    D3 --> APP
    D4 --> APP
    APP --> D5
```

## 4.2 Authentication

### API Key Authentication Flow

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Auth Guard
    participant S as Service
    participant DB as Database

    C->>G: Request + X-API-Key
    G->>G: Hash API Key
    G->>DB: Find by hash
    alt Key Valid
        DB-->>G: API Key record
        G->>G: Check permissions
        G->>G: Check expiration
        G->>S: Forward request
        S-->>C: Response
    else Key Invalid
        G-->>C: 401 Unauthorized
    end
```

### API Key Format

```
Format: owa_k1_<64 hex chars>   (32 random bytes, hex-encoded — 71 characters in total)
Example: owa_k1_3f9c1d0a7b2e4c5680a1f2d3e4b5c6a7980b1c2d3e4f50617283940a1b2c3d4e

Storage: SHA-256 hash only (never store plain key); `keyPrefix` keeps the first 12 characters
```

Every key minted through the API-keys endpoints uses that format. The bootstrap seed key is the only
exception: an explicit `API_MASTER_KEY` is taken verbatim (surrounding whitespace is stripped), and `ALLOW_DEV_API_KEY=true` opts into the
fixed `dev-admin-key`; with neither set, the seed key is generated in the format above. The `keyPrefix` of a key seeded from
`API_MASTER_KEY` is the fixed text `(master key)`, because every character of a chosen key is secret. A key seeded by an earlier release
keeps its first 12 characters as the prefix, which every ADMIN key with no session or chat restriction can read in the key list, and which
the database and its backups hold: replace it with a minted key (see the rotation note in §4.12) rather than keeping a chosen passphrase
as the admin key. The startup banner of a later boot prints the first 8 characters of a key only when its row says the key was generated.
A chosen key in the `owa_k1_` shape that an earlier release seeded cannot be told from a generated one once `API_MASTER_KEY` is removed
from the environment or set to another value, and still shows them until it is replaced.

### Permission Model

Authorization is a role hierarchy on the key itself, plus three scoping dimensions and an optional
capability blocklist, all enforced by `ApiKeyGuard`. A key with no `deniedPermissions` carries no
capability fence, which is how every key minted before that field existed still behaves.

| Role       | Rank | Meaning                                                                                             |
| ---------- | ---- | --------------------------------------------------------------------------------------------------- |
| `admin`    | 3    | Satisfies every `@RequireRole` level, including API-key management                                  |
| `operator` | 2    | Satisfies `operator` and `viewer` routes — the default for a new key                                |
| `viewer`   | 1    | Satisfies `viewer` routes only; includes avatar lookups, channel metadata and group invite previews |

A route declares its minimum level with `@RequireRole(...)`; a key passes when its role ranks at or
above that level (`AuthService.hasPermission`). A key below it is rejected with `403 Forbidden`.
Profile-picture and phone-resolution reads are open to VIEWER keys; the dashboard uses them for avatars and
contact phone labels. Channel metadata and group invite previews are also readable. Number-existence checks and phone-to-LID
lookups require OPERATOR. These permissions still apply within the key's IP, session and chat scopes.

| Scope     | Field               | Effect                                                                                                                                                                                                              |
| --------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source IP | `allowedIps`        | Empty/absent = unrestricted; non-empty = fail-closed IP whitelist (see §4.3)                                                                                                                                        |
| Sessions  | `allowedSessions`   | Empty/absent = every session; non-empty = a session named in the route path outside the list is rejected with `403`, and a `sessionId` filter in the query or body is narrowed to the list (an empty result, `200`) |
| Chats     | `allowedChats`      | Empty/absent = every chat; non-empty = default-deny: only chat-scoped routes, MCP tools and events, only for a listed chat, else `403` (an event outside the list is never delivered); Bull Board refuses it        |
| Blocked   | `deniedPermissions` | Empty/absent = nothing blocked; each entry turns off the routes tagged with that capability, else `403` (see "Blocked capabilities")                                                                                |

Scope a chat-restricted key by the number WhatsApp holds for a contact (the number check returns it).
A key scoped to another spelling of that number, a Brazilian mobile with or without its ninth digit for
one, can send to it but reads neither the contact's replies nor the rows of its own sends: both are
stored under the number WhatsApp holds.

The key-lifecycle routes (`/api/auth/api-keys`) are fenced with `@RequireUnscopedKey()`: session- and
chat-scoped keys are refused. A capability-restricted ADMIN may manage keys unless it blocks
`apikeys:manage`, within three limits of its own: the capabilities it blocks, its `allowedIps` and its
`expiresAt`. A key it creates inherits all of its blocked capabilities, its IP list when it has one,
unless the request names one each of whose entries lies within an entry of its own, and its expiry
when it expires, unless the request names the same or an earlier one. An IP list longer than the 2000
entries a key may hold, stored before that bound, is not inherited: the request must name one, or it
is refused with `400`. An admin without an IP list or an
expiry does not limit that field. It may update, revoke or delete only a key that already carries
those limits (it blocks everything the admin blocks, each entry of its IP list lies within an entry
of the admin's, it expires no later), and an update must leave the key within them. Any
other request is refused with `403`, as is a change to its own blocklist and a wider IP list or later
expiry for itself; it may revoke or delete itself. Each such refusal is audited as `api_key_auth_failed`,
naming the target key when there is one. It therefore cannot mint, widen or remove
credentials beyond its own confinement. Narrowing its own IP list or bringing its own expiry forward
is allowed, and it costs the admin the keys it created before: they keep the wider list or the later
expiry, so they no longer carry its limits and it can no longer change or remove them. An ADMIN that
blocks no capability can, as it is not fenced this way: its IP list and expiry govern where and until
when the key works, not which keys it manages. The
session-scope fence also covers other routes that act on the whole deployment:
every `/api/infra` route, the plugin routes (except the per-session config override), `GET /api/settings`,
`GET /api/stats/overview` and `/messages`, `POST /api/sessions` and the proxy setter. `SECURITY.md` lists them.

### Blocked capabilities

`deniedPermissions` on a key removes **surfaces** from what the role and the three scopes already
allow. It is a blocklist, not an allowlist: a key with an empty list behaves exactly as before this
field existed, and each entry turns off the routes tagged with that capability. An authenticated
route without capability metadata is refused to a capability-restricted key (fail closed). Only
public routes and explicitly capability-agnostic self-checks (`POST /api/auth/validate` and the
dashboard browser-session endpoints) bypass that classification.

| Group        | Capabilities                                                                                                   | Turns off                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Messages     | `messages:read`, `messages:send`, `messages:edit`, `messages:delete`, `messages:moderate`                      | History/reactions/receipts/media/batch status; every send, reply, forward, react, bulk, send-product, typing and presence write; edit; delete message or clear a chat; pin/unpin/star/vote-poll           |
| Chats        | `chats:read`, `chats:manage`                                                                                   | A session's chat list and presence reads; mark read/unread, archive, mute, pin, delete a chat                                                                                                             |
| Contacts     | `contacts:read`, `contacts:write`                                                                              | The directory, lookups, profile pictures, blocked list; upsert/delete/block/unblock                                                                                                                       |
| Groups       | `groups:read`, `groups:manage`, `groups:invite`                                                                | Detail, settings, membership-request and picture reads; create/settings/participants/subject/description/member label/leave/picture/membership decisions; join preview, join, invite-code read and revoke |
| Sessions     | `sessions:read`, `sessions:create`, `sessions:lifecycle`, `sessions:pair`, `sessions:config`, `sessions:proxy` | List/detail/config reads and session stats; create; start/stop/logout/force-kill/delete; QR and pairing code; tunable config, also at creation; the egress proxy, also at creation                        |
| Labels       | `labels:read`, `labels:write`                                                                                  | Label lists, a label's chats and a chat's labels; label create/update/delete and assignment                                                                                                               |
| Profile      | `profile:write`                                                                                                | Name, status and picture changes                                                                                                                                                                          |
| Catalog      | `catalog:read`, `catalog:send`                                                                                 | Product catalogue reads; send-product                                                                                                                                                                     |
| Templates    | `templates:read`, `templates:write`                                                                            | Template reads; create/update/delete                                                                                                                                                                      |
| Webhooks     | `webhooks:read`, `webhooks:write`                                                                              | Webhook reads and delivery failures; create/update/test/delete and redrive                                                                                                                                |
| Automation   | `automation:read`, `automation:write`                                                                          | Rule reads; create/update/delete                                                                                                                                                                          |
| Channels     | `channels:read`, `channels:write`                                                                              | Channel reads and messages; create/delete/mute/moderate/transfer/subscribe                                                                                                                                |
| Status       | `status:read`, `status:send`, `status:delete`                                                                  | Status reads; posting; deleting                                                                                                                                                                           |
| Media        | `media:convert`                                                                                                | Voice/video conversion tooling                                                                                                                                                                            |
| Calls        | `calls:manage`                                                                                                 | Accepting or rejecting a call link                                                                                                                                                                        |
| Search       | `search:read`                                                                                                  | `GET /api/search`                                                                                                                                                                                         |
| Events       | `events:read`                                                                                                  | The `/events` WebSocket: the handshake is refused (`UNAUTHORIZED`)                                                                                                                                        |
| Audit        | `audit:read`                                                                                                   | The audit log                                                                                                                                                                                             |
| Stats        | `stats:read`                                                                                                   | Deployment statistics                                                                                                                                                                                     |
| Settings     | `settings:read`                                                                                                | Deployment settings                                                                                                                                                                                       |
| Infra        | `infra:read`, `infra:write`                                                                                    | Status, engines, storage counts, update checks; config/restart, data and storage export/import                                                                                                            |
| Plugins      | `plugins:read`, `plugins:write`                                                                                | Catalogue and state; install/update/enable/disable/config/uninstall                                                                                                                                       |
| Integrations | `integrations:manage`                                                                                          | Integration instances and redrive                                                                                                                                                                         |
| API keys     | `apikeys:manage`                                                                                               | Key lifecycle (create/list/get/update/revoke/delete)                                                                                                                                                      |

A route that touches more than one surface lists every capability (forwarding needs `messages:send`
and `messages:read`, since it hands a stored message to another chat; so does a send that names a
`quotedMessageId`, which copies the quoted message into the chat it sends to, except a reply, whose
quote resolves inside that chat; and a chat list, a label's included, needs `chats:read` and
`messages:read`, since each row carries the chat's last message), and blocking **any** of them
refuses it — the safe direction, since the operator blocked a
capability for the data it reaches.
The role is still checked first: blocking nothing cannot lift a `viewer` key above its role, and
blocking `messages:send` on an `admin` key only removes the send routes. A stored list holding a name
this release does not know (a hand edit, or a value another release wrote) blocks every capability,
so only the self-checks answer until an unrestricted admin sets the list again.

The practical shapes this enables: an `operator` key that keeps everything except `messages:read`
(so integration code can push messages but never read history or receive message events), a key that
keeps `sessions:read` but blocks `sessions:create` and `sessions:lifecycle` (so it can inspect
sessions without touching them), or a key blocked from `apikeys:manage` so it can never mint a wider
credential.

An `admin` key with a non-empty `deniedPermissions` list stops counting as a **usable admin** for
the last-admin invariant, and setting one on the last usable admin is refused with `409`: like a
session/chat scope, such a key can authenticate but may be blocked from key management, so counting
it as a surviving admin would bless a management lockout.

`POST /mcp` and the Bull Board queue dashboard refuse a key with any blocked capability (`403`):
neither surface is split into capability-classified handlers, so the blocklist cannot be enforced
there. Infrastructure data and storage export and import, `PUT /api/infra/config`,
`POST /api/infra/restart` and the plugin lifecycle writes require a fully unrestricted key.
Integration instances, redrive and the per-session plugin config refuse a key
with any blocked capability, and keep their session fence for a session-scoped key. API-key management
instead follows the rules above.

The dashboard receives the active key's blocklist in the browser-session metadata. A page whose
primary read capability is blocked is absent from the sidebar and its route is not mounted, so a
direct URL is redirected to the first page the key may use. Inside a page, a read or write the page
would send on its own for a blocked capability (a picker's session list, a contact picture, marking an
opened chat read) is not sent, and a tab or search box the key cannot read is not offered, since
every refusal is audited as a failed authentication. This is only navigation hardening; the API guard
remains the authorization boundary for every request and for write actions inside a readable page.
When `events:read` is blocked, the dashboard does not open its Socket.IO connection:
the Sessions and Chats pages show their live-updates banner, whose Refresh reads the page's data
again, and the QR modal reads the session itself until a code exists.

A session's egress proxy (`proxyUrl` on `POST /api/sessions`, `PATCH /api/sessions/:sessionId/proxy`)
is set only by an unscoped `admin` key; any other key gets `403`. The proxy is trusted egress chosen by
the administrator, so its host is deliberately not checked against internal addresses (a loopback or
private-network proxy sidecar works). The destinations of caller-supplied URLs fetched through it are
still vetted by the SSRF guard. However, when `SESSION_PROXY_URL_FETCH=true` (the default) and the
proxy uses `http://` or `https://`, the proxy resolves the target hostname itself rather than dialing
OpenWA's pinned IP, leaving DNS rebinding and split-horizon internal DNS names reachable from the
proxy's network namespace. Deployments using an HTTP/HTTPS session proxy must configure proxy-side
egress ACLs blocking loopback (`127.0.0.0/8`, `::1`), RFC 1918 private ranges (`10.0.0.0/8`,
`172.16.0.0/12`, `192.168.0.0/16`), link-local and cloud metadata addresses (`169.254.0.0/16`
including `169.254.169.254`, `fe80::/10`), and IPv6 unique-local addresses (`fc00::/7`), or switch to
a SOCKS proxy (`socks4://` / `socks5://`) or `SESSION_PROXY_URL_FETCH=false` to keep DNS pinning.
Reading the proxy (`GET /api/sessions/:sessionId/proxy`) returns only the masked host, type and a
`hasCredentials` flag.

### Recovering a lost admin key

Keys are stored as one-way hashes, so a lost key cannot be read back from the database: it is either
found where it was saved, or replaced. Try these in order. If every key stopped working at once after
`API_KEY_PEPPER` was set or changed, follow the pepper recovery in §4.4 instead.

1. **The bootstrap key file or `API_MASTER_KEY`.** Whenever `api_keys` is empty (first boot, or
   after step 4 or the §4.4 pepper reset), the gateway seeds an ADMIN key, set to `API_MASTER_KEY`
   when that is set, and keeps it in `data/.api-key` (or the `BOOTSTRAP_KEY_FILE` path) until that
   key is no longer active (revoked, expired or deleted). The seeding boot prints a generated key once
   in the startup banner and no part of an `API_MASTER_KEY`, for which the banner names the file when it could be written.
   While the file holds a live key, the startup banner ends with `(full key in <path>)`. Read it with
   `cat data/.api-key`, with `docker compose exec openwa-api cat /app/data/.api-key` on the compose
   deployment, or with `kubectl exec openwa-0 -- cat /app/data/.api-key` on the Helm chart (release `openwa`). The file has no
   trailing newline, so the shell prompt follows the key on the same line: copy only the key. The key
   manages keys only while it is an active, unexpired `admin` key without `allowedSessions` or
   `allowedChats`, used from an address its `allowedIps` (when set) admits, that leaves `apikeys:manage`
   available; other `deniedPermissions` hold it to its own limits, as in step 2. Once it is demoted from `admin`,
   given any `allowedSessions` or `allowedChats`, given `allowedIps` that exclude your address, or
   blocked from `apikeys:manage`, the file and the banner line remain but key management is refused;
   go on to step 2 or 3.

2. **Another ADMIN key.** Any active, unexpired `admin` key without `allowedSessions`,
   `allowedChats` or `deniedPermissions`, used from an address its `allowedIps` (when set) admits,
   can manage keys: mint a replacement with `POST /api/auth/api-keys` (`{"name": "Admin", "role": "admin"}`;
   the raw key is returned once, in `apiKey`), then revoke the lost one with
   `POST /api/auth/api-keys/:id/revoke`, or do both from the dashboard's API Keys page. An `admin`
   key with `deniedPermissions` that leave `apikeys:manage` available manages keys only within its
   own limits: its replacement inherits them, and it cannot revoke a key less limited than itself.

3. **Replace the key in the main database.** With no usable ADMIN key left, give the lost key's row
   a new key; every other key keeps working. Stop the instance and copy the main database aside. Then
   generate a key and its hash with the gateway's own hash function and configuration (process env,
   `.env` and `data/.env.generated`, so the same `API_KEY_PEPPER`). Run it from the gateway's install
   directory, the one holding `dist/` and `data/`, so it reads that install's configuration. When a
   service manager (systemd, pm2) sets `API_KEY_PEPPER` only in its unit, export the same value in
   the shell first, or the hash will not match:

   ```bash
   GEN="require('./dist/config/load-env'); const key = 'owa_k1_' + require('crypto').randomBytes(32).toString('hex'); console.log('key:', key); console.log('prefix:', key.slice(0, 12)); console.log('hash:', require('./dist/modules/auth/api-key-hash').hashApiKey(key, process.env.API_KEY_PEPPER))"
   node -e "$GEN"                                               # source install, after npm run build
   docker compose run --rm --no-deps openwa-api node -e "$GEN"  # compose deployment
   ```

   Find the row and write the new hash and prefix into it. On SQLite (the default), the main
   database is `MAIN_DATABASE_NAME` (`data/main.sqlite` by default); on the compose deployment run
   `sqlite3` as `docker compose run --rm --no-deps openwa-api sqlite3 /app/data/main.sqlite "..."`:

   ```bash
   sqlite3 data/main.sqlite "SELECT id, name, keyPrefix, isActive, expiresAt, deniedPermissions FROM api_keys WHERE role = 'admin'"
   sqlite3 data/main.sqlite "UPDATE api_keys SET keyHash = '<hash>', keyPrefix = '<prefix>', isActive = 1, expiresAt = NULL, allowedIps = NULL, allowedSessions = NULL, allowedChats = NULL, deniedPermissions = NULL WHERE id = '<id>'"
   ```

   When `MAIN_DATABASE_TYPE=postgres`, take a `pg_dump` backup first and run the same statements
   with `psql` against your PostgreSQL main database (host, port, user and password are
   `MAIN_DATABASE_HOST`, `MAIN_DATABASE_PORT`, `MAIN_DATABASE_USERNAME` and `MAIN_DATABASE_PASSWORD`,
   falling back to `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USERNAME` and `DATABASE_PASSWORD` when
   unset; the database is `MAIN_DATABASE_NAME`, else `DATABASE_NAME` when `DATABASE_TYPE=postgres`,
   else `openwa`; pass the password via `PGPASSWORD`; `psql` is in the OpenWA image; quote camelCase
   identifiers and schema-qualify `"api_keys"` when `MAIN_DATABASE_SCHEMA` / `POSTGRES_SCHEMA` is
   not `public`):

   ```bash
   psql -h <host> -p <port> -U <user> -d <database> -c "SELECT id, name, \"keyPrefix\", \"isActive\", \"expiresAt\", \"deniedPermissions\" FROM \"api_keys\" WHERE role = 'admin'"
   psql -h <host> -p <port> -U <user> -d <database> -c "UPDATE \"api_keys\" SET \"keyHash\" = '<hash>', \"keyPrefix\" = '<prefix>', \"isActive\" = true, \"expiresAt\" = NULL, \"allowedIps\" = NULL, \"allowedSessions\" = NULL, \"allowedChats\" = NULL, \"deniedPermissions\" = NULL WHERE id = '<id>'"
   ```

   On the Helm chart (release `openwa`), run the generator in the running pod before stopping it,
   since only that pod has the release's Secret and so its `API_KEY_PEPPER`:
   `kubectl exec openwa-0 -- node -e "$GEN"`. For SQLite `main`, scale the StatefulSet to 0, start the
   `openwa-restore` helper pod on the release's data PVC as
   [11 - Runbook: Restore from Backup](./11-operational-runbooks.md#runbook-restore-from-backup)
   does, copy the database aside and run both `sqlite3` commands there with
   `kubectl exec openwa-restore --` against `/app/data/main.sqlite`, then delete the pod and scale
   back to 1. For PostgreSQL `main`, scale the StatefulSet to 0, run the `psql` `SELECT` and `UPDATE`
   commands above against the shared PostgreSQL main database, and scale back up.

   Start the instance and use the new key. The update also clears the row's revoked state, expiry,
   IP, session, chat, and `deniedPermissions` restrictions, so it can manage keys again; narrow it
   afterwards through the API if it carried any. The old key no longer authenticates.

4. **Reset the key table.** When no row is worth keeping, empty `api_keys` as the pepper recovery in
   §4.4 describes: the next boot seeds a new ADMIN key (from `API_MASTER_KEY` when set), prints a
   generated one once and never an `API_MASTER_KEY`, and writes either to the key file. Every other
   key must then be re-issued.

With `MAIN_DATABASE_TYPE=sqlite`, keys live in each node's own main database, so recovery applies only
to the node it ran on. With `MAIN_DATABASE_TYPE=postgres` ([13 - Horizontal Scaling](./13-horizontal-scaling.md)),
every replica shares one `api_keys` table, so updating or resetting that table applies cluster-wide.

## 4.3 IP Whitelisting

IP whitelisting adds an extra security layer by restricting API key access to specific IP addresses.

### IP Whitelist Flow

```mermaid
flowchart TB
    REQ[Incoming Request] --> AUTH[API Key Valid?]
    AUTH -->|No| R401[401 Unauthorized]
    AUTH -->|Yes| WL{IP Whitelist Enabled?}
    WL -->|No| ALLOW[Allow Request]
    WL -->|Yes| CHECK{IP in Whitelist?}
    CHECK -->|No| RIP[403 Forbidden]
    CHECK -->|Yes| ALLOW
    ALLOW --> PROCESS[Process Request]
```

### Managing the whitelist

There is **no `/whitelist` sub-resource**. A key's allowed source IPs are the `allowedIps` field on the API key itself, set when you create or update the key via the API-keys endpoints (see §6.4.9 in the [API Specification](./06-api-specification.md)):

```http
POST /api/auth/api-keys
PUT  /api/auth/api-keys/:id
```

```json
{
  "name": "production-server",
  "allowedIps": ["203.0.113.50", "10.0.0.0/24"]
}
```

`allowedIps` accepts exact IPs and CIDR ranges. An empty or absent list means the key is **not** IP-restricted; a non-empty list fails closed (a request whose client IP can't be determined, or isn't in the list, is rejected). To change the whitelist, `PUT` the key with the new `allowedIps` array.

### Implementation

There is no dedicated whitelist guard, service or table — no `IpWhitelistGuard`, no whitelist
sub-resource, no per-entry `active` flag. Enforcement lives in two places:

- **Client IP resolution** — `ApiKeyGuard` calls `resolveClientIp(request, TRUSTED_PROXIES)`
  (`src/common/utils/ip.ts`). `X-Forwarded-For` is client-controllable, so it is honored **only**
  when the request actually arrives from a configured trusted proxy; with no trusted proxies set the
  header is ignored entirely and the direct socket address is used. That is what prevents a caller
  from spoofing its way past the whitelist with a forged header (see §4.6 for `TRUSTED_PROXIES`).
- **Matching** — `AuthService.validateApiKey` compares that IP against the key's `allowedIps` with
  the shared `ipMatches` helper, which accepts an exact address or CIDR notation and returns `false`
  on a malformed entry rather than coercing it into range. With a whitelist configured, an
  undeterminable client IP throws `ForbiddenException` (`403`) straight away, with no log line;
  an IP outside the list writes a `logger.warn` with `action: 'ip_rejected'` first, then throws the
  same `403`. The key itself is valid, so the refusal is a `403` like the role and chat refusals, and
  a client does not read it as a key to discard.

### Best Practices

| Practice              | Description                                               |
| --------------------- | --------------------------------------------------------- |
| **Use CIDR notation** | For IP ranges, use CIDR instead of multiple entries       |
| **Trusted Proxies**   | Configure trusted proxies for accurate client IP          |
| **Regular Review**    | Review whitelist entries regularly                        |
| **Audit Logging**     | Log all blocked attempts for monitoring                   |
| **Fallback Plan**     | Prepare a process to update the whitelist when IPs change |

### IPv6 Support

`allowedIps` accepts IPv4 addresses and IPv4 CIDR ranges only; the API rejects an IPv6 entry. An
IPv6 address or range already stored on a key created before v0.4.3, when the API started rejecting
them, is matched as written. An IPv4-mapped client address (`::ffff:203.0.113.50`) is normalized to its bare IPv4 address before
matching. `TRUSTED_PROXIES` accepts IPv4 and IPv6 addresses and CIDR ranges (for example `fd00::/8`);
an entry that is neither is ignored, with a warning at boot. A trusted proxy that appends a port to
an `X-Forwarded-For` hop (`203.0.113.7:51000`, `[2001:db8::1]:443`) resolves to the bare address.

## 4.4 Data Encryption

### In Transit

OpenWA serves plain HTTP on its port; terminate **TLS at your reverse proxy / load balancer** (nginx, Traefik, Caddy) and expose the gateway only over HTTPS in production. The API key is bearer-equivalent and is sent on every request, so it must never traverse plaintext `http://` outside local development.

Run directly on a host (without Docker), the gateway listens on every interface. When the reverse proxy runs on the same machine, set `BIND_HOST=127.0.0.1` so the plain HTTP port is not reachable from the network.

### At Rest

> **There is currently no application-level encryption at rest.** API keys are stored **hashed** (one-way) in the database, but the first-boot key file and other sensitive values are stored as plaintext in the database / on disk and are protected by filesystem and database permissions, not by encryption. Encryption at rest for these fields is a roadmap item, not a shipped feature — do not assume it.

| Data                                                                | At rest                                                                                                                                      | How it is protected                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API keys                                                            | **Hashed** — SHA-256 with an optional `API_KEY_PEPPER` HMAC; never reversible                                                                | A database leak alone cannot recover the keys; with a pepper set, hashes can't be precomputed offline. See §4.2.                                                                                                                                                                                                                      |
| Session auth state (WhatsApp credentials)                           | Plaintext on disk (the engine's auth store under the data volume)                                                                            | Filesystem permissions on the data volume — keep it private.                                                                                                                                                                                                                                                                          |
| Webhook secrets and custom headers                                  | Plaintext: `webhooks.secret` (`varchar`) and custom `webhooks.headers` (JSON, may carry receiver credentials)                                | Database access control; never returned by the webhook read DTOs (write-only) and omitted from `GET /api/infra/export-data` webhook rows.                                                                                                                                                                                             |
| Proxy credentials                                                   | Plaintext — `sessions.proxyUrl` may embed `user:pass`                                                                                        | Database access control; never returned by the session read DTOs — only masked `proxyHost`, `proxyType` (derived from the URL scheme), and `hasCredentials` on `GET/PATCH /proxy`. The userinfo is also stripped from `GET /api/infra/export-data` session rows; scheme and host survive so a restore cannot silently connect direct. |
| Bootstrap admin key file (`data/.api-key`, or `BOOTSTRAP_KEY_FILE`) | Plaintext raw ADMIN key, written `0600` on first boot                                                                                        | Owner-only file permissions; removed when the key it holds is revoked or deleted. Delete it once the key is stored elsewhere.                                                                                                                                                                                                         |
| Plugin instance secrets                                             | Plaintext: `plugin_instances.secret`, `verifyToken`, `config`                                                                                | Database access control; `secret`, `verifyToken` and the config fields a plugin marks secret are masked on API reads. `GET /api/infra/export-data` leaves them out unless `?includePluginSecrets=true`, which exports them verbatim, so treat such an export file as a secret.                                                        |
| Generated config (`data/.env.generated`)                            | Plaintext file, written `0600`                                                                                                               | Owner-only file permissions.                                                                                                                                                                                                                                                                                                          |
| Recovery journal (`RECOVERY_JOURNAL_PATH`)                          | Plaintext JSON lines, `0600`: kept changes (edited text), event data, delivery copies, sent bulk items, send-pacing chat ids (phone numbers) | Owner-only file permissions; written while the database refuses work, while chat ids wait to be written and while a cleared chat's deletions (message, chat and session ids) still go to plugins, emptied once nothing is kept.                                                                                                       |
| Queued webhook jobs (Redis, with `QUEUE_ENABLED=true`)              | Plaintext JSON: the body to post, and the pre-hook data while failure payloads are retained (`replayData`)                                   | Redis access control. A job also holds, when its outbox row could not be written, the pre-hook data (`unwritten`) and the change of the message the queuing node wrote (`unwrittenChange`, a 60 s `held:` key); a `webhook:before` redaction does not apply to them in Redis. Kept: completed 1 h or 10,000, failed 24 h or 5,000.    |
| Media files (`STORAGE_TYPE=local`, under `STORAGE_LOCAL_PATH`)      | Plaintext files: `0600` in `0700` directories, under a root set `0700` at every boot when the gateway owns it                                | Owner-only permissions; the gateway warns at boot when it does not own the root. Files written before 0.31.0 keep their mode but sit under the `0700` root. With `STORAGE_TYPE=s3` the bucket policy protects the objects; the root, set the same way, can hold what was stored before the move and any outage fallback.              |
| Storage export archive (`data/exports/`)                            | Plaintext `tar.gz` of every stored file, written `0600` in a `0700` directory                                                                | Owner-only permissions, so as private as the media it copies, on `local` and `s3` alike. Deleted after `STORAGE_EXPORT_TTL_MS` (default 1 h), or by the boot sweep once older than `STORAGE_EXPORT_SWEEP_MAX_AGE_MS` (default 24 h). Treat it as the media store itself.                                                              |
| Message content                                                     | Plaintext in the `messages` table                                                                                                            | Database access control.                                                                                                                                                                                                                                                                                                              |

**Hardening you can apply today:** set `API_KEY_PEPPER`; restrict the data volume and database to the app's user; and encrypt at the infrastructure layer (LUKS / cloud-provider encrypted volumes / an encrypted managed Postgres) rather than relying on application-level field encryption, which is not implemented. On a host other users can log in to (a source install, not the image or the chart, whose `/tmp` stays inside the container), also run the gateway with `TMPDIR` set to a directory only its user can enter: the engine libraries stage the media of an upload in the system temporary directory for the length of that upload, as files created with the process umask, which other users can read under the common `022`.

**Setting or changing `API_KEY_PEPPER` on an existing install invalidates every key, the admin key included.** No stored hash matches any more, minting a key needs a valid ADMIN key, and a key is seeded only into an empty `api_keys` table, so nothing can be re-issued through the API. Set the pepper before first boot. On a running install: stop all instances, set the same pepper on every replica, empty `api_keys` in the main database (on SQLite, the `MAIN_DATABASE_NAME` path, `data/main.sqlite` by default: source install `sqlite3 data/main.sqlite "DELETE FROM api_keys"`, compose `docker compose run --rm --no-deps openwa-api sqlite3 /app/data/main.sqlite "DELETE FROM api_keys"`; on PostgreSQL when `MAIN_DATABASE_TYPE=postgres`: `psql -h <host> -p <port> -U <user> -d <database> -c 'DELETE FROM "api_keys"'`, taking the connection settings from `MAIN_DATABASE_*` / `DATABASE_*` as in §4.2 and schema-qualifying `"api_keys"` when `MAIN_DATABASE_SCHEMA` / `POSTGRES_SCHEMA` is not `public`), start the instance(s), take the new ADMIN key from `data/.api-key` on the seeding node or from its startup banner when generated (or set `API_MASTER_KEY` beforehand to choose it; it is never printed), then re-issue the other keys. On the Helm chart with SQLite `main`, empty the table while the StatefulSet is at 0 from the `openwa-restore` helper pod of [11 - Runbook: Restore from Backup](./11-operational-runbooks.md#runbook-restore-from-backup) (`kubectl exec openwa-restore -- sqlite3 /app/data/main.sqlite "DELETE FROM api_keys"`), delete the pod, and only then set the pepper in the release's Secret (`secretEnv.API_KEY_PEPPER`, or the `existingSecret`) and scale back to 1; with PostgreSQL `main`, scale the StatefulSet to 0, run `psql -h <host> -p <port> -U <user> -d <database> -c 'DELETE FROM "api_keys"'`, update the shared `API_KEY_PEPPER` in the release's Secret, and scale back up; a `helm upgrade` that sets the pepper also scales back to `replicaCount`. Read the new key with `kubectl exec openwa-0 -- cat /app/data/.api-key` (or from the seeding pod's startup log in HA).

## 4.5 Input Validation

### Validation Rules

```mermaid
flowchart TB
    INPUT[User Input] --> V1{Type Check}
    V1 -->|Pass| V2{Length Check}
    V1 -->|Fail| ERR[400 Error]
    V2 -->|Pass| V3{Format Check}
    V2 -->|Fail| ERR
    V3 -->|Pass| V4{Sanitize}
    V3 -->|Fail| ERR
    V4 --> SAFE[Safe Input]
```

### Validation Examples

| Field                        | Rules                                                                                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chatId`                     | Non-empty string of at most 255 characters in the form `localpart@host`: one `@` and no whitespace, so a bare phone number is refused with `400`. The host is not checked, so `@c.us`, `@g.us`, `@lid`, `@newsletter` and `status@broadcast` all pass and the engine resolves the id |
| `phoneNumber` (pairing code) | Pattern: `^[0-9]{6,15}$` — digits only, international format                                                                                                                                                                                                                         |
| `url`                        | Valid URL (`require_tld: false`, so single-label hosts like `http://localhost:3000` pass); HTTPS is a recommendation, not enforced                                                                                                                                                   |
| `text`                       | Max 4096 chars (`send-text`)                                                                                                                                                                                                                                                         |
| `sessionName`                | Alphanumeric + hyphen, 3-50 chars                                                                                                                                                                                                                                                    |

### DTO Validation

```typescript
// src/modules/message/dto/send-message.dto.ts
export class SendTextMessageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(CHAT_ID_MAX_LENGTH) // 255
  @Matches(CHAT_JID_PATTERN, { message: CHAT_JID_MESSAGE }) // /^[^\s@]+@[^\s@]+$/: localpart@host
  chatId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH) // 4096, shared with the agent-tool input schemas
  text: string;
}

// src/modules/webhook/dto/webhook.dto.ts
export class CreateWebhookDto {
  // require_tld:false allows hostnames without a dot (e.g. http://localhost:3000); the SSRF
  // guard still decides whether the host may actually be delivered to. The scheme is required
  // and must be http(s); 2048 is the column width.
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })
  @MaxCodePoints(2048)
  url: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  // The full WEBHOOK_EVENTS catalog (message.*, status.received, session.*, presence.update,
  // event.response, poll.vote, chat.update, group.*, call.*) plus '*' for subscribe-all.
  @IsIn([...WEBHOOK_EVENTS, '*'], { each: true })
  events?: string[];
}
```

## 4.6 Rate Limiting

### Rate Limit Configuration

```mermaid
flowchart LR
    REQ[Request] --> RL{Rate Limiter}
    RL -->|Under Limit| APP[Application]
    RL -->|Over Limit| ERR[429 Too Many Requests]

    subgraph Limits["Windows (per route, per client IP)"]
        T1[short: 10 / 1s]
        T2[medium: 100 / 60s]
        T3[long: 1000 / 1h]
    end
```

### Windows

Each window is counted **per route handler per client IP** (the IP resolved through `TRUSTED_PROXIES`) by a global `ThrottlerGuard`, so a client gets the full budget on every endpoint; for an aggregate per-client cap, add a limiter at your reverse proxy. There is **no per-endpoint limit table**: these three windows apply to every non-exempt REST controller route, and exceeding any one returns `429 Too Many Requests`:

| Window   | Default limit | Window length | Env overrides                                       |
| -------- | ------------- | ------------- | --------------------------------------------------- |
| `short`  | 10 requests   | 1 s           | `RATE_LIMIT_SHORT_TTL` / `RATE_LIMIT_SHORT_LIMIT`   |
| `medium` | 100 requests  | 60 s          | `RATE_LIMIT_MEDIUM_TTL` / `RATE_LIMIT_MEDIUM_LIMIT` |
| `long`   | 1000 requests | 3600 s        | `RATE_LIMIT_LONG_TTL` / `RATE_LIMIT_LONG_LIMIT`     |

TTL values are in milliseconds. The `/api/metrics` and `/api/health*` routes are exempt (`@SkipThrottle`), and the ingress route has its own windows (below); `/api/health` still looks up at most 30 failed key presentations per client per minute, and past that answers without `version` and without a key lookup. The MCP endpoint (`/mcp`) and the Bull Board UI (`/api/admin/queues`) are raw Express mounts the guard never sees: RATE_LIMIT_* does not apply to them, and each is bounded by its own pre-auth per-IP throttle (`MCP_IP_RATE_LIMIT_MAX` / `MCP_IP_RATE_LIMIT_WINDOW_MS`). To enforce tighter per-route limits, lower the global windows or add a limiter at your reverse proxy.

An IPv6 client is keyed on its /64, so rotating addresses inside one allocation does not mint fresh buckets. The same key is used by every other per-client limit: the MCP and Bull Board pre-auth throttles, the WebSocket limits below, the per-client share of the in-flight body budget for requests without an API key, the health route's key-lookup budget and auth-failure audit bound, and the REST, queue-dashboard and MCP auth-failure audit bound. `allowedIps` matching and audit rows still see the full address.

### Response on limit

Exceeding a window returns `429 Too Many Requests`. Because the windows are **named** throttlers (`short` / `medium` / `long`), `@nestjs/throttler` suffixes every rate-limit header with the throttler name, so there are no unsuffixed `X-RateLimit-*` headers. `Retry-After` is the exception: on a `429` the guard emits the plain spelling too, because no HTTP client reads a suffixed one.

- On success, each response carries one header triple per window: `X-RateLimit-Limit-short` / `-Remaining-short` / `-Reset-short`, plus the `-medium` and `-long` equivalents.
- On `429`, the exceeded window sets `Retry-After-short`, `Retry-After-medium`, or `Retry-After-long` (seconds until the block expires), and the guard mirrors that value into a plain `Retry-After`. Read the plain one; the suffixed name is what tells an operator which window shed the request.

The ingress route (`ALL /api/ingress/:pluginId/:instanceId/*path`) is exempt from the global per-IP tiers (their 100/min medium window sits below the per-instance limit, so a provider fanning every tenant's webhooks through one egress IP was shed before the per-instance bound could fire). It carries its own two windows instead, both on `INGRESS_INSTANCE_TTL` (default 60000 ms):

- `instance`, keyed on `(pluginId, instanceId)`, env `INGRESS_INSTANCE_LIMIT`, default 120. Sheds one noisy tenant on this bucket without spending its neighbours'. Charged only once a delivery passes signature verification, so unknown-instance, failed-challenge and oversized requests never touch it. A route declaring signature scheme `none` (allowed only with `ALLOW_UNSIGNED_INGRESS=true`) passes every request, so there any caller can spend this bucket.
- `ingress-ip`, keyed on the client (proxy-aware, see `TRUSTED_PROXIES`), env `INGRESS_IP_LIMIT`, default 1200. It is checked before anything else and is the only bound on traffic that fails verification. Every ingress request counts against it, including one the `instance` window then sheds, so a tenant that pushes a shared provider IP past it sheds its neighbours on that IP too. It is sized 10x the per-instance default; raise it for a high-volume provider that delivers many tenants from one egress IP.

Every response the per-IP window admits carries `X-RateLimit-*-ingress-ip`, an acknowledged delivery also carries `X-RateLimit-*-instance`, and a `429` carries the `Retry-After-*` of whichever window shed the request, mirrored into a plain `Retry-After`.

The API exposes the rate-limit headers via CORS (`exposedHeaders`) so browser clients can read them, the plain `Retry-After` included. The simplest backpressure signal remains the `429` status itself, with `Retry-After` as the retry delay.

### In-flight request bodies

The windows above run at the routing layer, after a request body has been buffered, so they cannot bound memory held by slow uploads. A pre-routing middleware does: it caps the request-body bytes in flight across all connections at `INFLIGHT_BODY_BUDGET_BYTES` (default 4 x `BODY_SIZE_LIMIT`) and answers a request that would cross it with `503` and `Retry-After`, before reading its body. A request whose declared `Content-Length` could not fit even on an idle server (above the whole budget, its caller's share or the unkeyed pool) gets `413` instead, without `Retry-After`, since retrying it cannot succeed.

- Requests without an active API key (public ingress webhooks, unauthenticated callers) share a pool of a quarter of the budget, never less than twice `BODY_SIZE_LIMIT` (so half of the default budget), and are charged at most `BODY_SIZE_LIMIT` each. The rest is kept for requests that carry an active key. With `INFLIGHT_BODY_BUDGET_BYTES` below three times `BODY_SIZE_LIMIT` that reserve is smaller than one full-size body, and at twice `BODY_SIZE_LIMIT` or less there is none.
- A request with an active key may hold at most half of the budget per key, wherever it connects from. An unkeyed client (IPv6 on its /64) may hold at most half of the unkeyed pool, or one `BODY_SIZE_LIMIT` if that is larger, so one full-size body from one address leaves room for other unkeyed senders once `INFLIGHT_BODY_BUDGET_BYTES` is at least twice `BODY_SIZE_LIMIT`; below that the room left is the budget minus one `BODY_SIZE_LIMIT`, and at a budget equal to `BODY_SIZE_LIMIT` a single full-size unkeyed body refuses every other body-carrying request, ingress deliveries included, with `503` until its body has been read. Behind a reverse proxy without `TRUSTED_PROXIES`, every unkeyed request, ingress included, keys on the proxy address and draws on that one share, so at the defaults a single full-size unkeyed upload refuses ingress deliveries with `503` until its body has been read.
- Keys are recognised from an in-memory index of active keys, refreshed at once when this node changes a key, and otherwise every 30 seconds on a SQLite main (keys are per node there) or every 10 seconds on a PostgreSQL main, where a change made on another node also arrives at once over Redis when Redis is enabled. The index only picks the tier; the API-key guard still authorises every request.
- A request holds its declared `Content-Length` while its body is being received and gives it back as soon as the body has been read or the response finishes first. What a handler holds of the parsed body afterwards is not counted: the budget bounds the bytes arriving on the wire, not the memory a running handler keeps. After a 15-second grace it must keep up the pace that lands the whole body within `REQUEST_TIMEOUT_MS` (by default 25 MiB in 300 seconds, about 85 KiB/s); a request that falls behind is dropped and its reservation released. A chunked body holds a 1 MiB placeholder, or the bytes that have arrived once they pass it, and must deliver the placeholder at the same pace (about 3.4 KiB/s by default). If that growth crosses the budget, its client's share, or (without a key) the unkeyed pool, that request is aborted.
- A body that sends nothing for 15 seconds is dropped and its reservation released.
- Each drop is logged as one warning naming the reason, the client address, the sizes and the path (at most ten a minute), and counted in `http_requests_total` as `408` for a body that stalled or fell behind and `503` for a chunked body that outgrew the budget, its client's share or the unkeyed pool. The client only sees its connection close. A client that abandons a body while it is arriving is not a drop: the body parser answers an aborted request with `400`, which is what counts (`499` for a multipart upload that a route is reading), and a body that Node's own request timeout cuts is counted the same way.
- Requests without a body are never refused for lack of budget.

### Request body width

The validation pipe copies a whole body before any validator can refuse it, and it scans the keys of each object once per key, so a body padded with array items or object keys can hold the process for seconds to minutes. A step ahead of that pipe refuses such a body with `400`, naming the limit it exceeded, for about the cost of reading it:

- an array of more than 10,000 items (the longest list a request field caps is 2,000, the allowed chats of an API key; the allowed IPs and sessions, the restart profiles, a plugin's sessions and any list inside a plugin's or integration instance's config have no cap of their own and stop at this limit; a session's config is held to 16 KiB as a whole);
- an object of more than 1,000 keys (the scan makes an object quadratic in its keys; the free-form maps a request carries are a message's template variables, limited by the 4,096 characters of its text, a webhook's headers, at most 50, and the config objects, where those of plugins and integration instances have the keys their schema declares and a session's is held to 16 KiB with four recognised keys);
- more than 250,000 array items and object keys in the whole body (the largest documented request, a bulk send of 100 messages that each tag 1,024 mentions, holds about 104,000).

It checks only a body that a request DTO defines. The data import is exempt, since its tables hold as many rows as the database does, and so are the routes whose body the gateway does not validate against a DTO: integration ingress and plugin-hosted webhooks.

### WebSocket (`/events`) limits

Socket.IO frames never pass through the Nest enhancer pipeline, so the HTTP windows above do **not** apply to the WebSocket surface. `EventsGateway` enforces its own in-process limits instead (all keyed in-memory per process; a blank env value falls back to the default, and one that is not a positive integer fails the boot):

| Limit                                                               | Keyed on                                                        | Default                                | Env overrides                                                       |
| ------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------- |
| Client frames (subscribe/unsubscribe/ping) — token bucket           | API key (IP, IPv6 on its /64, before auth completes)            | 60 frames/s sustained, 120-frame burst | `WS_RATE_LIMIT_FRAME_PER_SECOND` / `WS_RATE_LIMIT_FRAME_BURST`      |
| New handshakes — sliding window, enforced **before** key validation | client IP (resolved through `TRUSTED_PROXIES`, IPv6 on its /64) | 10 per 60 s                            | `WS_RATE_LIMIT_HANDSHAKE_MAX` / `WS_RATE_LIMIT_HANDSHAKE_WINDOW_MS` |
| Simultaneous sockets                                                | API key                                                         | 16                                     | `WS_MAX_SOCKETS_PER_KEY`                                            |
| Size of one client frame                                            | connection                                                      | 8 KiB (a larger frame closes it)       | none, fixed in code                                                 |

The frame budget is sized ~6x above legitimate traffic: the dashboard emits ~8 subscribe frames at page mount and only occasional ping/unsubscribe frames afterwards (server→client event fan-out is not limited). The handshake window stops an unauthenticated connection flood from forcing a DB `validateApiKey` per attempt; Socket.IO's exponential-backoff reconnect (~6 attempts/min per tab) stays under it. The socket cap covers multi-tab dashboards and SDK clients sharing one key. A rejected handshake or excess socket is answered with a `RATE_LIMITED` error frame and a clean disconnect; an over-budget frame gets a `RATE_LIMITED` error frame and is not dispatched. A frame over 8 KiB closes the connection (close code `1009`) without an answer, and a polling client learns the bound in the handshake and splits its batches to it; the longest legal frame is under 1 KiB. Violations are audited as `rate_limit_exceeded`, sampled to at most one row per subject+kind per minute (suppressed occurrences are counted into the next row) so the audit trail itself cannot become the flood.

## 4.7 CORS Configuration

### CORS Settings

```typescript
// resolveCorsPolicy (src/config/bootstrap-security.ts): CORS_ORIGINS is a comma-separated
// allowlist; unset defaults to the wildcard. In production a wildcard is REFUSED — the policy
// collapses to same-origin only, with credentials off, so a misconfigured deployment cannot
// reflect arbitrary origins with credentials.
const corsPolicy = resolveCorsPolicy(process.env.CORS_ORIGINS, process.env.NODE_ENV);

app.enableCors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, Postman, server-to-server)
    if (!origin) return callback(null, true);

    if (corsPolicy.allowAnyOrigin || corsPolicy.origins.includes(origin)) {
      callback(null, true);
    } else {
      // Deny WITHOUT throwing — throwing surfaced as a 500 Internal Server Error (#250).
      // Returning false simply omits the CORS headers, so the browser blocks the genuine
      // cross-origin request itself while same-origin traffic keeps working.
      callback(null, false);
    }
  },
  credentials: corsPolicy.credentials, // false whenever the allowlist is a wildcard
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // X-Requested-With is the CSRF header the dashboard sends on cookie-authenticated mutations.
  allowedHeaders: ['Content-Type', 'X-API-Key', 'Authorization', 'X-Request-ID', 'Idempotency-Key', 'X-Requested-With'],
  // Throttlers are named, so rate-limit headers carry a per-window suffix
  // (see "Response on limit" above); there are no unsuffixed variants.
  exposedHeaders: ['X-RateLimit-Limit-short', 'X-RateLimit-Remaining-short', '...', 'Idempotent-Replayed'],
  maxAge: 86400, // 24 hours
});
```

## 4.8 Webhook Security

### Webhook Signature

```mermaid
sequenceDiagram
    participant OW as OpenWA
    participant WH as Webhook Endpoint

    OW->>OW: Create payload
    OW->>OW: Sign with HMAC-SHA256
    OW->>WH: POST + X-OpenWA-Signature
    WH->>WH: Verify signature
    WH->>WH: Process if valid
    WH-->>OW: 200 OK
```

### Signature Verification

```typescript
// OpenWA: Generate signature
function signPayload(payload: object, secret: string): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(JSON.stringify(payload));
  return 'sha256=' + hmac.digest('hex');
}

// Client: Verify signature
function verifySignature(payload: string, signature: string | undefined, secret: string): boolean {
  if (typeof signature !== 'string') return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);

  // timingSafeEqual throws on a length mismatch, so a short or forged header must return false first.
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

### Fan-out and Payload Bounds

A single inbound event is delivered to **every** matching webhook of the session, and media arrives
from unauthenticated WhatsApp senders — so the copy amplification is bounded at four points:

| Bound                         | Knob                                      | Default                              | Behavior                                                                                                                                                                             |
| ----------------------------- | ----------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Webhooks per session          | `WEBHOOK_MAX_PER_SESSION`                 | 16 (`0` = unlimited)                 | Creating a NEW webhook at/over the cap is rejected with `400`; existing webhooks are grandfathered                                                                                   |
| Autoreply rules per session   | `AUTOMATION_MAX_PER_SESSION`              | 32 (`0` = unlimited)                 | Creating a NEW rule at/over the cap is rejected with `400`; existing rules are grandfathered. Every inbound message is evaluated against every rule of its session                   |
| Inline media in payloads      | `WEBHOOK_MEDIA_INLINE_MAX_BYTES`          | 1 MiB (`0` = never inline)           | Larger media is replaced once, before per-webhook cloning and WebSocket broadcast, with `media: { mimetype, filename?, omitted: true, sizeBytes }`                                   |
| Serialized body size          | `WEBHOOK_MAX_PAYLOAD_BYTES`               | 1 MiB                                | Over-budget bodies shed any remaining inline media (marker form) and are re-checked; still over budget → recorded as undelivered, never sent/queued                                  |
| Failed-job retention in Redis | queue `removeOnComplete` / `removeOnFail` | 1h/10,000 completed, 24h/5000 failed | Finished jobs auto-evict; payloads were already media-shed before enqueue, so retained jobs stay small. The durable record of a lost delivery is the `webhook_delivery_failures` row |

Each webhook still receives its own copy of the event data — a `webhook:before` hook may mutate
`payload.data` in place and must not bleed into sibling deliveries — but the copy is taken after
media shedding, so it is small. The HMAC signature is computed over the exact shed bytes sent.

The two media bounds compound. `WEBHOOK_MAX_PAYLOAD_BYTES` is measured on the serialized JSON body
and applies after `WEBHOOK_MEDIA_INLINE_MAX_BYTES`; base64 inflates media by a third, so at the
defaults media above roughly 768 KiB reaches webhooks as the omitted marker. Raise both together,
with the payload limit at least 4/3 of the inline limit plus room for the envelope. The WebSocket
gateway applies only the inline limit. Media the engine downloaded stays retrievable from
`GET /api/sessions/:sessionId/messages/:chatId/:messageId/media` (`404` when nothing was stored).

A `webhook_delivery_failures` row holds no event data by default. With
`WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS` > 0 a terminal row also keeps the pre-hook event data
(already media-shed, so at most about `WEBHOOK_MEDIA_INLINE_MAX_BYTES` of media) so an ADMIN can
replay it with `POST /api/webhooks/delivery-failures/redrive`. That is message content at rest in
the data database: it is cleared once the window passes (checked at startup and then hourly; setting
the knob back to `0` clears every stored copy on the next start), it is never returned by the list
route, and `GET /api/infra/export-data` drops it from backups. With the queue enabled each job also
carries the copy in Redis for the queue's retention window.

## 4.9 Security Headers

### Helmet Configuration

The shipped configuration lives in `src/configure-app.ts` (the HTTP stack `main.ts` and the e2e suites both install), and that file is the source of truth:

```typescript
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // The dashboard bundles its fonts; Bull Board's Google Fonts link is blocked (system-font fallback).
      styleSrc: ["'self'", "'unsafe-inline'"],
      // Per-response nonce; the served dashboard document carries the same value.
      scriptSrc: ["'self'", (_req, res) => `'nonce-${res.locals.cspNonce}'`],
      // blob: for the outgoing attachment preview, data: for chat media rendered inline.
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      mediaSrc: ["'self'", 'data:', 'blob:', 'https:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      // On in production, unless CSP_UPGRADE_INSECURE_REQUESTS opts an HTTP-only
      // private-network deployment out (#611).
      upgradeInsecureRequests: isUpgradeInsecureRequestsEnabled(...) ? [] : null,
    },
  },
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  noSniff: true,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // API usage
}));
```

### Security Headers Checklist

| Header                      | Value                                          | Purpose                                                                       |
| --------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` | Force HTTPS                                                                   |
| `X-Content-Type-Options`    | `nosniff`                                      | Prevent MIME sniffing                                                         |
| `X-Frame-Options`           | `SAMEORIGIN`                                   | Prevent clickjacking (helmet's default; not overridden)                       |
| `X-XSS-Protection`          | `0`                                            | Helmet 8 deliberately disables the legacy auditor — the CSP is the protection |
| `Referrer-Policy`           | `strict-origin-when-cross-origin`              | Control referrer                                                              |

## 4.10 Audit Logging

### What Gets Logged

> **Reality check:** persisted audit coverage currently includes API-key create/update/revoke/delete
> (updates carry before/after authorization state), rejected authentication, dashboard browser sessions
> opened and ended (`browser_session_created`, `browser_session_ended`), session lifecycle
> (including disconnects caused by WhatsApp unlinking the device, account restrictions and their
> lifting, and refused rebinds), a privacy id newly reported for a phone number the lid table already
> maps to another (`phone_second_lid_reported`), integration-instance creation, update, secret rotation, deletion,
> redrive, and scope-binding bridge failures, plugin install, update, uninstall, enable, disable, configuration and session
> activation, webhook delivery-failure redrive batches, send-pacing refusals (sampled) and breaker trips, the
> infra operations (config save, restart request, data export/import, storage export/import),
> WebSocket rate-limit violations (sampled — see §4.6), and Bull Board queue mutations. Enum
> members for API-key use, session connected, message sends, and webhook lifecycle are explicitly
> registered as intentionally unemitted; application logs cover those operational events until dedicated
> audit callsites are added. There is no global audit interceptor.

```mermaid
flowchart TB
    subgraph Events["Logged Events"]
        AUTH[Authentication attempts]
        SESS[Session operations]
        MSG[Message sends]
        WH[Webhook changes]
        ERR[Security errors]
    end

    Events --> LOG[Audit Log]
    LOG --> STORE[(Storage)]
    LOG --> ALERT[Alerts]
```

### Log Format

```json
{
  "id": "uuid",
  "action": "session_started",
  "severity": "info",
  "apiKeyId": "uuid",
  "sessionId": "sess_123",
  "ipAddress": "192.168.1.1",
  "method": "POST",
  "path": "/api/sessions/sess_123/start",
  "statusCode": 201,
  "userAgent": "MyApp/1.0",
  "metadata": {},
  "createdAt": "2026-02-02T10:00:00.000Z"
}
```

`action` is an `AuditAction` enum value (snake_case); `severity` is `info` / `warn` / `error`. There is no `requestId` or `responseTime` **column**, but the active request id is merged into the `metadata` object of every row written inside a request scope, so an entry still correlates with the application log lines for that request. There is no global request-logging interceptor — entries are written explicitly by the code paths that emit them.

### Security Alerts

> **Not implemented.** There is no alerting or automatic temp-block subsystem; the table below is a design target, not shipped behavior. The signals do get recorded: rejected authentication and WebSocket rate-limit violations write persisted audit rows, and an IP-restricted key used from a disallowed IP also emits a `logger.warn`; but nothing acts on them. A REST, queue-dashboard or MCP rejection that names no stored key (missing or unknown) is capped at 10 rows per client IP per minute; a rejection of a stored key (revoked, expired, IP or session refused, insufficient role) by the API-key guard, the queue dashboard or MCP is recorded every time. Four refusals that depend on the request body or query run after the guard and write no row: a chat-restricted key listing messages without `chatId`, a key without the ADMIN role creating a session with `proxyUrl`, a session-scoped key binding an integration instance outside its sessions, and a chat-restricted key searching through a plugin search provider. The public `/api/health` route bounds every auth-failure row it writes, stored key or not, at 10 per client IP per minute. Rate-limit violations are sampled. Forward the audit log / application log to your SIEM to build these alerts.

| Event                | Severity | Intended action (roadmap) |
| -------------------- | -------- | ------------------------- |
| Multiple failed auth | High     | Alert + temp block        |
| Rate limit exceeded  | Medium   | Log + block               |
| Invalid signature    | Medium   | Log                       |
| Unusual activity     | Low      | Log                       |

## 4.11 Security Checklist

### Development

- [ ] Input validation on all endpoints
- [ ] SQL injection prevention (parameterized queries)
- [ ] XSS prevention (output encoding)
- [ ] CSRF protection (if using cookies)
- [ ] Secure dependencies (npm audit)
- [ ] No secrets in code

### Deployment

- [ ] HTTPS only (TLS 1.2+)
- [ ] Security headers configured
- [ ] Rate limiting enabled
- [ ] CORS properly configured
- [ ] Firewall rules set
- [ ] Regular security updates
- [ ] Release image (releases after 0.23.7; earlier images carry no attestation) verified as built by the release workflow at its tag: `gh attestation verify oci://ghcr.io/rmyndharis/openwa:<version> --repo rmyndharis/OpenWA --signer-workflow rmyndharis/OpenWA/.github/workflows/release.yml --source-ref refs/tags/v<version>` (the same digest, and so the same check, applies to `docker.io/rmyndharis/openwa`)

### Operations

- [ ] Audit logging enabled
- [ ] Log monitoring setup
- [ ] Backup encryption
- [ ] Incident response plan
- [ ] Regular security audits

---

## 4.12 Secrets Management

### Secrets Inventory

| Secret                                                                       | Storage                                                                                                                                                                                                                    | Rotation guidance                                                  |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Database credentials                                                         | Environment variable                                                                                                                                                                                                       | 90 days                                                            |
| Redis password                                                               | Environment variable                                                                                                                                                                                                       | 90 days                                                            |
| API master key (`API_MASTER_KEY`)                                            | Environment variable (first-boot seed only)                                                                                                                                                                                | Not via the env var; see the note below                            |
| API key pepper (`API_KEY_PEPPER`)                                            | Environment variable                                                                                                                                                                                                       | Rotating it invalidates all existing key hashes (recovery in §4.4) |
| Webhook secrets and custom headers (`webhooks.secret`, `headers`)            | Database: **plaintext** (custom headers may carry receiver credentials); not in the webhook read DTOs, and omitted from `GET /api/infra/export-data` webhook rows                                                          | Per webhook                                                        |
| Bootstrap admin key file (`data/.api-key`, or `BOOTSTRAP_KEY_FILE`)          | File system: raw ADMIN key in **plaintext**, `0600`; removed when that key is revoked or deleted                                                                                                                           | Delete it once the key is stored elsewhere                         |
| Plugin instance secrets (`plugin_instances.secret`, `verifyToken`, `config`) | Database: **plaintext**; `secret`, `verifyToken` and secret-marked config are masked on API reads and omitted from `GET /api/infra/export-data` unless `?includePluginSecrets=true` is passed, which exports them verbatim | Per instance (regenerate-secret)                                   |
| Session auth state                                                           | File system (data volume) — **not encrypted**                                                                                                                                                                              | Never (tied to the WA session)                                     |

> `API_MASTER_KEY` only seeds the first ADMIN key, and is read only while the key table is empty. Changing it later has no effect: the new value never authenticates and the seeded key stays valid. A value that is set must still be at least 32 characters and not a known default on every production boot, or the boot refuses to start; unset it after rotating. Rotate by minting a new ADMIN key with `POST /api/auth/api-keys` and revoking the seeded `Default Admin Key`.

> There is no application `ENCRYPTION_KEY` — OpenWA does not encrypt data at rest (see §4.4). The rotation cadences above are operational recommendations, not enforced by the app.

### Environment Variables Security

```bash
# ❌ BAD: Secrets hard-coded in a committed file (docker-compose.yml, Dockerfile, source)
DATABASE_PASSWORD=password123

# ✅ GOOD: Use .env file (not committed)
DATABASE_PASSWORD=${DATABASE_PASSWORD}

# ✅ BETTER: Use Docker secrets or vault
docker secret create db_password ./secret.txt
```

### Docker Secrets

> **Caveat:** the `*_FILE` convention shown below requires a secret-file reader in the app (see "Reading Secrets" below), which is **not currently implemented** — OpenWA reads secrets straight from environment variables. Until that helper exists, pass secrets as plain env vars (e.g. an `.env` file with restricted permissions) rather than `_FILE` paths.

```yaml
# Illustrative overlay — not the docker-compose.yml shipped in this repo
services:
  app:
    image: openwa:latest
    secrets:
      - db_password
      - api_master_key
    environment:
      - DATABASE_PASSWORD_FILE=/run/secrets/db_password

secrets:
  db_password:
    external: true
  api_master_key:
    external: true
```

### Reading Secrets in Application

> **Not implemented as shown.** OpenWA does **not** read `<NAME>_FILE` Docker-secret files — there is no `getSecret()` helper today. Secrets come straight from `process.env`, layered at boot as `process.env` → `.env` → `data/.env.generated` (`override:false`, so a real environment value wins). The function below is a suggested pattern to add if you want Docker-secret `_FILE` support; as-is, `DATABASE_PASSWORD_FILE` is not consulted.

```typescript
// config/secrets.ts
import { readFileSync, existsSync } from 'fs';

export function getSecret(name: string): string {
  // Try file-based secret first (Docker secrets)
  const filePath = process.env[`${name}_FILE`];
  if (filePath && existsSync(filePath)) {
    return readFileSync(filePath, 'utf8').trim();
  }

  // Fall back to environment variable
  const envValue = process.env[name];
  if (!envValue) {
    throw new Error(`Secret ${name} not configured`);
  }

  return envValue;
}

// Usage
const dbPassword = getSecret('DATABASE_PASSWORD');
const masterKey = getSecret('API_MASTER_KEY');
```

### Key Rotation Procedure

> **Not applicable today.** OpenWA stores no encrypted-at-rest data (see §4.4), so there is no data-encryption key to rotate and no `rotateEncryptionKey()` in the codebase. The flow below is illustrative for if/when field-level encryption is added. To rotate the key seeded from `API_MASTER_KEY`, mint a new ADMIN key through the API-key endpoints (§4.2) and revoke the seeded one; editing the env var has no effect after first boot. Rotating `API_KEY_PEPPER` invalidates every existing key hash; see §4.4 for the recovery.

```mermaid
flowchart TB
    A[Generate New Key] --> B[Update Secret Store]
    B --> C[Deploy with Both Keys]
    C --> D[Re-encrypt Data with New Key]
    D --> E[Verify All Data Accessible]
    E --> F[Remove Old Key]
    F --> G[Deploy with New Key Only]
```

```typescript
// Key rotation for encrypted data
async function rotateEncryptionKey(oldKey: string, newKey: string): Promise<void> {
  // 1. Get all encrypted records
  const sessions = await sessionRepo.find();

  for (const session of sessions) {
    // 2. Decrypt with old key
    const authState = decrypt(session.authState, oldKey);

    // 3. Re-encrypt with new key
    session.authState = encrypt(authState, newKey);

    await sessionRepo.save(session);
  }

  logger.log('Key rotation completed', {
    recordsUpdated: sessions.length,
  });
}
```

## 4.13 Dependency Security

### npm Audit Workflow

```bash
# Check for vulnerabilities
npm audit

# Auto-fix non-breaking vulnerabilities
npm audit fix

# View detailed report
npm audit --json > audit-report.json
```

### GitHub Dependabot Configuration

```yaml
# .github/dependabot.yml, root npm ecosystem only (the file also covers /dashboard,
# /sdk/javascript, /sdk/python, /sdk/java, /sdk/php, /sdk/go, github-actions, docker and docker-compose). The comment above each
# ignore is omitted here.
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
      day: monday
    open-pull-requests-limit: 5
    groups:
      minor-and-patch:
        update-types:
          - minor
          - patch
        exclude-patterns:
          - '@whiskeysockets/baileys'
      major:
        update-types:
          - major
        exclude-patterns:
          - '@whiskeysockets/baileys'
    labels:
      - dependencies
    ignore:
      - dependency-name: 'typescript'
        versions: ['>=7.0.0']
      - dependency-name: 'better-sqlite3'
        versions: ['>=14.0.0']
      - dependency-name: 'puppeteer'
        versions: ['>=26.0.0']
      - dependency-name: 'audio-decode'
        versions: ['>=3.0.0']
      - dependency-name: '@types/node'
        versions: ['>=23.0.0']
      - dependency-name: '@nestjs/*'
        versions: ['>=12.0.0']
      - dependency-name: 'tar-stream'
        versions: ['>=3.2.1']
```

Majors arrive as their own grouped PR, separate from the minor/patch group. Six ignores freeze a
major line (TypeScript 7, better-sqlite3 14, puppeteer 26, audio-decode 3, @types/node 23 and later,
NestJS 12) and one freezes the line in use (tar-stream from 3.2.1); puppeteer stays on the 25.x line
it shares with whatsapp-web.js. Each ignore's reason and lift condition is the comment above it in
`.github/dependabot.yml`. Baileys is excluded from both groups and arrives as its own PR: its pin is
exact and the image build patches its source, so a version change has to move the patchers and
`docs/29-engine-capability-matrix.md` with it, and would otherwise hold a whole group back.

### Security Scanning in CI

> **Aspirational template, not in the repo.** There is no Snyk workflow today; CodeQL SAST already runs in `.github/workflows/codeql.yml` on pushes and pull requests to `main`, weekly on Thursdays at 04:00 UTC, and on demand across `javascript-typescript`, `go`, `python`, and `java-kotlin`. The actual dependency check is a dedicated `audit` job ("Security audit") in `ci.yml`, on push/PR. It is deliberately its own job rather than a step inside Lint: an advisory published against an unrelated dependency would otherwise abort the job before ESLint, the type-check and the drift gates ever ran. It runs `scripts/check-audit.mjs` once for each npm tree: `npm run check:audit` for the root, and the same script started from `dashboard/` and from `sdk/javascript/`. All three checks use the HIGH threshold to block HIGH and CRITICAL advisories, applied per advisory instead of all-or-nothing: an advisory with no patched version can be excused by id in `scripts/check-audit.mjs`, with the trees it covers, its reason and its removal condition recorded beside it, rather than dropping the whole job to `critical`; an allowlist entry whose advisory has since gone from a tree it names fails that tree's check too, so an exception cannot outlive its cause. Between releases, `.github/workflows/security-scan.yml` (Scheduled Security Scan) repeats that job every Wednesday at 03:00 UTC and on demand, together with the release Trivy scan against the published `latest` image on amd64 and arm64, and a `base-image-drift` job that fails when the Dockerfile's two `node:22-slim` FROM digests disagree, or when the pin differs from what the tag serves today and either the tag has served that image for 7 or more days, or for 3 or more days with the pin last changed 28 or more days ago, and a `chrome-drift` job that compares the amd64 Chrome for Testing pin in the `Dockerfile` against the Chrome for Testing Stable channel and fails once a newer Stable build has been live (from its `Last-Modified` header) for 7 or more days, or for 3 or more days with the pin last changed 28 or more days ago (falling back to a 7-day pin-age grace if the header cannot be read), and also checks the arm64 `EXPECTED_ARM64_CHROMIUM_MAJOR` pin in the `Dockerfile` against Debian `bookworm-security/main/binary-arm64/Packages.xz`, failing when upstream moves to a new Chromium major (and warning if the mirror or index cannot be read). The workflow below is a recommended setup to add if you want Snyk; its scheduled `npm audit` and CodeQL SAST are already covered by `security-scan.yml` and `codeql.yml`.

```yaml
# .github/workflows/security.yml
name: Security Scan

on:
  push:
    branches: [main]
  schedule:
    - cron: '0 0 * * 1' # Weekly on Monday

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Install dependencies
        run: npm ci

      - name: Run npm audit
        run: npm audit --audit-level=high

      - name: Run Snyk security scan
        uses: snyk/actions/node@master
        env:
          SNYK_TOKEN: ${{ secrets.SNYK_TOKEN }}
        with:
          args: --severity-threshold=high

      - name: SAST with CodeQL
        uses: github/codeql-action/analyze@v2
```

### Allowed/Blocked Packages

Security pins for transitive dependencies live in the `overrides` field of `package.json` (for example `"multer": "2.5.0"` and `"ip-address": "^10.7.1"`), and the `audit` CI job gates regressions through `npm run check:audit` (see above). No install hook fetches an unpinned package: `postinstall` runs `npm ci` against the dashboard lockfile and the repository's own patch scripts.

### Vulnerability Response Matrix

| Severity | Response Time | Action                     |
| -------- | ------------- | -------------------------- |
| Critical | 24 hours      | Immediate patch or disable |
| High     | 72 hours      | Patch in next release      |
| Medium   | 2 weeks       | Plan for next sprint       |
| Low      | 1 month       | Backlog item               |

## 4.14 Incident Response

### Incident Severity Levels

| Level         | Description               | Example                | Response Time |
| ------------- | ------------------------- | ---------------------- | ------------- |
| P1 - Critical | Service down, data breach | Auth bypass, data leak | 15 minutes    |
| P2 - High     | Major feature broken      | Session creation fails | 1 hour        |
| P3 - Medium   | Partial degradation       | Slow webhook delivery  | 4 hours       |
| P4 - Low      | Minor issue               | UI glitch              | 24 hours      |

### Incident Response Flow

```mermaid
flowchart TB
    DETECT[Detect Incident] --> ASSESS[Assess Severity]
    ASSESS --> CONTAIN[Contain Threat]
    CONTAIN --> NOTIFY[Notify Stakeholders]
    NOTIFY --> INVESTIGATE[Investigate Root Cause]
    INVESTIGATE --> REMEDIATE[Remediate]
    REMEDIATE --> RECOVER[Recover Service]
    RECOVER --> POSTMORTEM[Post-mortem]
    POSTMORTEM --> IMPROVE[Implement Improvements]
```

### Security Incident Checklist

```markdown
## Immediate Actions (First 15 Minutes)

- [ ] Confirm incident is real (not false positive)
- [ ] Assess severity level
- [ ] Create incident channel/thread
- [ ] Assign incident commander

## Containment (First Hour)

- [ ] Identify affected systems
- [ ] Isolate compromised components
- [ ] Preserve evidence (logs, snapshots)
- [ ] Block attacker if identified

## Investigation

- [ ] Timeline of events
- [ ] Entry point identification
- [ ] Scope of compromise
- [ ] Data accessed/exfiltrated

## Recovery

- [ ] Patch vulnerability
- [ ] Reset compromised credentials
- [ ] Restore from clean backup if needed
- [ ] Verify system integrity

## Post-Incident

- [ ] Document lessons learned
- [ ] Update security controls
- [ ] Notify affected users if required
- [ ] Schedule blameless post-mortem
```

### Emergency Contacts

A template for an operator to fill in and keep outside the repository — OpenWA ships no
`config/incident-response.yml` and reads no such file. The only contact the project itself
publishes is the vulnerability-reporting channel in [SECURITY.md](../SECURITY.md); the on-call,
channel and status-page entries below are placeholders with no upstream default.

```yaml
# config/incident-response.yml — operator-supplied, not shipped
contacts:
  primary_oncall:
    name: 'On-Call Engineer'
    phone: '+62xxx'
    slack: '@oncall'

  security_lead:
    name: 'Security Lead'
    email: 'yudhi@rmyndharis.com' # see SECURITY.md — GitHub Security Advisories preferred

  escalation:
    - level: 1
      wait: 15m
      contact: primary_oncall
    - level: 2
      wait: 30m
      contact: security_lead

communication:
  internal_channel: '' # e.g. a chat channel you own
  status_page: '' # e.g. a status page you own; the project publishes none
```

### Runbooks

```markdown
## Runbook: Suspected Data Breach

### Detection Signals

- Unusual API access patterns
- Large data exports
- Authentication from new locations
- Failed auth attempts spike

### Immediate Steps

1. Rotate all API keys for affected accounts
2. Enable IP whitelisting if not already
3. Check audit logs for scope
4. Snapshot affected database

### Evidence Collection

- Capture the audit log (the `audit_logs` table / audit query API) and the application logs (`docker compose logs openwa-api`) — there is no `logs:export` script
- Database query logs
- Network traffic captures
- System metrics at incident time
```

### Post-Mortem Template

```markdown
# Incident Post-Mortem: [Title]

**Date:** YYYY-MM-DD
**Severity:** P1/P2/P3
**Duration:** X hours
**Author:** [Name]

## Summary

Brief description of what happened.

## Impact

- Users affected: X
- Data compromised: None/Partial/Full
- Revenue impact: $X

## Timeline

| Time (UTC) | Event                 |
| ---------- | --------------------- |
| 10:00      | Alert triggered       |
| 10:05      | Incident confirmed    |
| 10:15      | Containment started   |
| 11:00      | Root cause identified |
| 12:00      | Service restored      |

## Root Cause

Technical explanation of what went wrong.

## What Went Well

- Detection was quick
- Communication was clear

## What Went Wrong

- Missing monitoring for X
- Delayed response due to Y

## Action Items

| Item                 | Owner     | Due Date   | Status |
| -------------------- | --------- | ---------- | ------ |
| Add monitoring for X | @eng      | 2026-02-15 | Open   |
| Update runbook       | @security | 2026-02-10 | Open   |

## Lessons Learned

Key takeaways for preventing future incidents.
```

---

<div align="center">

[← 03 - System Architecture](./03-system-architecture.md) · [Documentation Index](./README.md) · [Next: 05 - Database Design →](./05-database-design.md)

</div>
