# 13 - Horizontal Scaling Guide

> ## Multi-Replica HA (Opt-In via `MAIN_DATABASE_TYPE=postgres`)
>
> **Single-replica remains the default (`replicaCount: 1` on SQLite).** Multi-replica HA is an
> opt-in topology supported when all replicas share PostgreSQL for both `data` and `main`
> (`DATABASE_TYPE=postgres`, `MAIN_DATABASE_TYPE=postgres`), Redis (`REDIS_ENABLED=true`), shared
> media storage (`STORAGE_TYPE=s3`, required by the Helm chart when `replicaCount > 1` unless
> explicitly opted out via `storage.allowLocalWithMultipleReplicas=true`), and a shared
> `SESSION_PROXY_SECRET` plus per-replica `NODE_ID` and `NODE_URL` (injected automatically by the
> Helm chart via Downward API and headless Service when `replicaCount > 1`). Every replica must
> also share the same `API_KEY_PEPPER`. Note that with default per-pod `ReadWriteOnce` PVCs,
> multi-replica HA provides cross-node request routing and lease isolation rather than automatic
> session-auth failover (see per-pod volume limits and remaining process-local components below).
>
> **Shared control plane (`MAIN_DATABASE_TYPE=postgres`).** Opting into `MAIN_DATABASE_TYPE=postgres`
> stores `api_keys`, `audit_logs`, `browser_sessions`, `plugin_registry`, and `plugin_kv` in
> PostgreSQL under its own `migrations_main` ledger with a dedicated boot migration advisory lock
> (`POSTGRES_MAIN_BOOT_MIGRATION_LOCK_KEYS`) and a transactional initial-admin bootstrap advisory
> lock (`pg_advisory_xact_lock`) so concurrent first boots seed a single admin key without races.
> With `REDIS_ENABLED=true`, API key and browser session mutations broadcast immediate invalidations
> over Redis pub/sub (`openwa:auth-index:changed`) so `ActiveKeyIndex` evicts stale entries across
> peers immediately (with a 10 s fallback refresh and full resync on Redis reconnect), and
> `EventsGateway` broadcasts immediate cross-replica WebSocket evictions over `openwa:ws:evict`
> (with a reconnect sweep and the 1-minute `sweepApiKeyAuthorization` sweep as fallback). Plugin
> registry mutations (`plugin_registry`) serialize cross-replica updates with PostgreSQL
> `SELECT ... FOR UPDATE` row locks, broadcast over `openwa:plugin-registry:changed`, and run a
> periodic 15-second resync fallback (`PLUGIN_REGISTRY_RESYNC_INTERVAL_MS` / `plugins.registryResyncIntervalMs`, default `15000` ms) so
> replicas converge even if a Redis notification was dropped; per-plugin `ctx.storage` KV lives in
> `plugin_kv` with transactional quota enforcement. At boot, `PluginLoaderService` and
> `EngineFactory` await `PluginStorageService` hydration before scanning packages or registering
> built-in engines so a one-time legacy `registry.json` import finishes before built-in engine rows
> are written. When `MAIN_DATABASE_TYPE=postgres`, dashboard cookie requests (`openwa_session`) are
> forwarded across replicas to the session owner (forwarding only the `openwa_session` cookie and
> `X-Requested-With` CSRF header). Existing single-node PostgreSQL installs keep
> `MAIN_DATABASE_TYPE=sqlite` by default; when migrating an existing SQLite `main.sqlite` install onto
> `MAIN_DATABASE_TYPE=postgres`, run `npm run migrate:main-to-postgres` (or
> `node dist/database/migrate-main-sqlite-to-postgres.js` in the container image) before any node boots on the PostgreSQL main so existing API keys,
> audit logs, plugin registry entries, and plugin KV are copied without overwriting rows already present (differences are reported; see [docs/11](./11-operational-runbooks.md#runbook-migrate-main-database-sqlite-to-postgresql)) with `API_KEY_PEPPER`
> preserved.
>
> **What now exists.** Sessions carry an owner (`nodeId`) and a renewed lease
> (`leaseExpiresAt`). A process claims a session before starting its engine and refuses
> when another node holds a live claim, so two replicas can no longer both launch the same
> session — which is what corrupted the shared LocalAuth directory. A booting process also
> resets only the sessions it may claim (its own, unowned ones, and those whose holder's lease
> has lapsed), instead of reporting a peer's sessions as disconnected while its lease is live.
> Claims are released on a clean shutdown and expire otherwise, so failover
> does not depend on one. `NODE_ID` names the process; it defaults to the hostname and must
> be stable across restarts and unique per running process: two processes sharing a hostname
> (host networking, pm2 cluster mode) must each set it, and a node that sees another process
> renewing leases under its `NODE_ID` logs `duplicate_node_id`.
>
> A node that loses its claim gives up the engine. A lease can lapse while the process is
> perfectly healthy — a slow query is enough — after which a peer may legitimately take the
> session; while the holder can reach the database, renewal detects the loss and tears the local
> engine down at the next heartbeat, so any two-engine overlap is bounded to roughly one heartbeat
> interval (and a teardown failure is logged as an error rather than silently retried). A failed
> renewal is deliberately not read as a loss: the TTL is sized to absorb a database blip, and
> concluding otherwise would stop every healthy engine on the node. The price is the partition case:
> a holder that cannot reach the database keeps its engines, a peer may adopt the session once the
> lease lapses, and both engines run until the holder's first successful renewal after it
> reconnects, so the overlap lasts as long as the outage plus up to one heartbeat.
>
> Changes a node keeps while the database is away follow the same limit. They hold that node's
> deliveries of their messages, and once the database answers again every sweep waits one grace period
> (`WEBHOOK_RECONCILE_GRACE_MS`) so they land first. A node partitioned from the database cannot hold
> a healthy peer: the peer's sweep, a delivery-failure redrive the peer answers, or a queued attempt
> its worker runs may send a delivery of a message the partitioned node is about to withdraw. A
> redrive or a queued attempt on a peer can do the same in the seconds after a database outage,
> before the node that keeps the change has written it; the sweep waits one grace period for that.
> The recovery journal (`RECOVERY_JOURNAL_PATH`) belongs to one process: never share the file.
> A delivery queued while its outbox row could not be written has its copy only in the memory of the node that
> queued it, which writes what a worker of another node needs into the job itself: the copy as a change left it
> (withdrawn, the placeholder of a delete through the API, or the edited text, or dropped by its bound, which stops
> the job and records it as a delivery failure), and, while it keeps a change of
> the message the database has not taken, a hold it renews every 20 s as a 60 s lease, so a node that stopped
> holds the job no longer than that. The lease is a key Redis expires itself, so no node's clock is read against
> another's; a worker that cannot ask Redis for it waits, spending no attempt. With
> neither, the worker judges the job by the message's stored rows: nothing is sent once any row under the id was
> taken back, and an edit is sent from a row judged the message's own (lid and phone of one contact only once the
> pair is reported). Not covered: a change landing during an attempt already under way, a write Redis has not
> taken yet (`webhook_job_mark_failed`, tried again every 20 s), and an edit of a message whose author's lid and
> phone are not reported as a pair, whose job then sends the text from before the edit, followed by `message.edited`.
>
> Bulk-send batches follow the same rule. A batch is only ever driven by the process
> holding its session's engine, so a booting replica now reaps only the batches whose
> sessions it may claim, instead of declaring a peer's in-flight batches FAILED while they
> are still sending. A data import likewise reports the sessions it could not reconcile
> because another node is running them.
>
> **Credential-aware placement and failover on per-pod volumes.** Each StatefulSet replica owns its
> own `ReadWriteOnce` auth volume (`sessions/`, `baileys/`), so WhatsApp credentials live on the pod
> where the session was paired. When a linked session reaches `READY`, OpenWA records `pairedNodeId`,
> `pairedNodeUrl` (normalized), a SHA-256 fingerprint of the active credential set (`pairedCredential`),
> and that `READY` timestamp (`pairedCredentialAt`, cleared together on logout, terminal unlink, or
> relink), and at boot a routed node refreshes `pairedNodeUrl` on rows paired to it so a changed
> `NODE_URL` is followed. The recorded fingerprint is trusted only while `pairedCredentialAt` equals
> `connectedAt`, so a `READY` written by an earlier release turns the check into unknown instead of
> blocking on a stale fingerprint. Boot auto-start
> and the periodic takeover sweep (default every 30s, `SESSION_TAKEOVER_SWEEP_MS`) check local
> credentials before adopting a linked session and skip sessions whose credentials are absent or
> differ from the recorded `READY` set (including an untokened `whatsapp-web.js` profile against a
> current record) instead of hijacking them into `qr_ready` or reconnecting a superseded device on a
> peer pod. When `POST /api/sessions/:sessionId/start`
> or `DELETE /api/sessions/:sessionId` lands on a non-owner while the session is stopped or unowned,
> OpenWA forwards the request to `pairedNodeUrl` if reachable. When `SESSION_PROXY_SECRET` is set,
> the forwarding node first sends a credential-free `GET /api/health/live` probe carrying a random
> 64-hex `x-openwa-node-challenge` header and forwards only after the answering node returns
> `x-openwa-node-proof` (with `Cache-Control: no-store`), an HMAC-SHA256 bound to that challenge
> and the normalized stored `pairedNodeUrl`. If a reachable server answers without a valid proof
> (for example an older `0.39.2` node during a rolling upgrade or a node with a different secret), OpenWA
> logs `paired_node_proof_failed` on the sender and answers `503` without sending the caller's
> credentials; a connect-stage failure still falls back as below. **Mixed-version asymmetry during
> rolling upgrades:** while some replicas are still on `0.39.2`, an upgraded node answers `503` to
> paired-node forwards targeting a `0.39.2` node (no proof endpoint) when `SESSION_PROXY_SECRET` is
> set, and from `0.41.0` to every request for a session a `0.39.x` node runs, a `0.39.2` node answers `409` where an upgraded node answers `421`, and a `0.39.2` node relays
> an upgraded peer's `421` to the client; finish rolling all replicas before relying on paired-node
> forwarding. A forwarded paired request runs on the
> receiving node only when its hop signature verifies (with `SESSION_PROXY_SECRET` set), the stored
> `pairedNodeUrl` matches that node's own `NODE_URL` (normalized), and the node holds current local
> credentials for the session; otherwise it answers `421` with nothing done, and the sender treats
> `421` like a refused connection. After a forwarded `DELETE /api/sessions/:sessionId` succeeds and
> the row is gone, the forwarding node also purges its own local auth directories for that session.
> When `NODE_URL` is set on the node,
> if local credentials are absent and this node does not own the pairing (the paired pod is
> unavailable, credentials belong to another node, or no pairing node is recorded yet), `POST /start`
> refuses with `409 Conflict` (`code: SESSION_CREDENTIALS_ON_OTHER_NODE`) rather than silently
> dropping the link; pass explicit `POST /api/sessions/:sessionId/start?relink=true` to intentionally
> start fresh QR re-pairing on a replacement pod. When local credentials differ from the recorded
> `READY` fingerprint on a node with `NODE_URL` set that did not pair the session, `POST /start`
> refuses with `409 Conflict` (`code: SESSION_CREDENTIALS_SUPERSEDED`). If the paired pod is
> unreachable (or answers `421`) on `DELETE /api/sessions/:sessionId`, OpenWA deletes locally when
> this node holds the current recorded credential set (a shared auth volume), and otherwise answers
> `503` and deletes nothing so the stored WhatsApp login is not left behind on that pod; if the
> paired pod is gone for good, start the session with `POST /api/sessions/:sessionId/start?relink=true`
> on a live node, then delete it, and remove the gone pod's session directory (or retained volume)
> and the old linked device by hand.
>
> Per-pod volumes give a linked session no failover. Its credentials exist only on the pod that
> paired it, so when that pod is down the session stays down: the other pods skip it at boot and in
> the takeover sweep, `POST /start` answers `409 SESSION_CREDENTIALS_ON_OTHER_NODE`, and `DELETE`
> answers `503` (nothing is deleted). It comes back when its pod returns, or after
> `POST /start?relink=true` pairs it again on another pod. A relink leaves the old credentials on the
> previous pod and the old device linked on the phone; that pod refuses to start the session from
> them (`409 SESSION_CREDENTIALS_SUPERSEDED`), and both should be removed (see
> [the operational runbooks](./11-operational-runbooks.md)). Failover without a new pairing needs a
> volume every pod shares. All of this needs `NODE_URL` on every node: without it a node cannot tell
> a peer's pairing from its own under an earlier hostname, and a plain start pairs the session fresh
> on whichever node receives it. Without `SESSION_PROXY_SECRET`, paired-node forwards and live-owner
> relays stay unverified as before and a node with `NODE_URL` logs a warning at boot
> (`session_proxy_secret_missing`) because both carry the caller's credentials without checking which
> server answers there.
> Use `https` `NODE_URL` values or a private inter-node network so forwarded credentials and proofs
> stay encrypted in transit.
>
> **Takeover sweep and stale-claim recovery.** The periodic takeover sweep adopts eligible lapsed
> sessions that hold current local credentials (a pod recreated against the same volume, or a
> shared-auth volume). Only authenticated
> sessions in a running-or-should-be state are adopted; mid-pairing and operator-`failed`
> ones are left alone, and a cleanly stopped session releases its claim so it is never
> "lapsed". Adopting a session fails its stuck in-flight batches (no auto-resume, because the dead
> node's already-sent messages are unknowable), and so does an explicit `POST /start` or `POST /stop`
> of a session whose holder's lease lapsed. The sweep's adoption is gated by the same
> `AUTO_START_SESSIONS` flag as boot auto-start; the sweep itself is not, and runs on every node,
> because it also has a job that starts nothing: a row a vanished node left `ready`, `initializing`,
> `authenticating` or `action_required` is marked disconnected once its lease expired more than two
> TTLs ago, which is three TTLs after the holder's last renewal plus up to one sweep interval. A
> `qr_ready` row is marked too while it has no phone, since the sweep never adopts a row without one;
> a `qr_ready` row with a phone keeps its status, so the correction never makes it adoptable.
> Nothing else revisits such a row, since the boot reset skips a foreign claim that is still live.
> An adoption whose launch fails before its engine exists releases the claim and marks the row disconnected,
> so the session is not offered to the sweep again: it waits for an explicit `POST /start` or the next boot's
> auto-start. One whose engine fails to initialize is left failed, for an operator, like any failed start;
> one whose initialization times out is left disconnected, so the next boot auto-starts it.
> A session an operator stopped (`POST /stop` or `/force-kill`), or whose `DELETE` failed part-way or
> died with its node, is never adopted, even when its claim did lapse, until an explicit `POST /start`.
> While versions are mixed during an upgrade, a node still on 0.25.0 does not read a `DELETE`'s record:
> it can adopt such a session, and a `POST /start` it serves leaves the record in place.
> A stop during a delete preserves its claim, including repeated stops after its lease expires or
> becomes NULL. If another node takes over an expired claim, each later removal transaction checks
> the new owner and refuses the old delete. No transaction remains open across a hook.
> Successful adoption cleanup commits with its claim or expired-claim release, so delayed cleanup cannot fail
> a later owner's new batches. Older nodes do not preserve these delete holds, fence each removal
> transaction, or serialize adoption cleanup with ownership changes. Upgrade every
> node before relying on them; older backup importers also treat the combined delete/stop record
> as unknown. Older nodes also lack the final ownership check on a stop write, so they can still report a stop
> as successful while a peer starts the session. Upgrade every node before relying on that fence.
>
> Known limitation: a holder that is alive but cannot reach the database for more than three lease
> TTLs minus one heartbeat (160s at defaults) is marked disconnected by a peer too, and does not write its status back when it reconnects. Its
> renewal still finds its own claim, so it detects no loss, and a steadily connected engine emits no
> new status. The row reads `disconnected` until that engine's status next changes.
>
> Known limitation: the boot reset takes a lease that lapsed by any amount, where the sweep's status
> correction above waits for more than two TTLs. A healthy peer's lease can lapse for a second, so a node
> that boots in that moment marks the peer's `ready` session `disconnected`. With `AUTO_START_SESSIONS` on,
> that node then claims the session, when the row has a phone, carries no operator stop or delete marker and the
> node passes the normal capacity and lease checks, and the peer gives up its engine at its next heartbeat, as in an
> adoption. When it does not (auto-start off, the node at its session cap, or the peer renewing first),
> nothing writes the status back while the peer keeps renewing: the row reads `disconnected` until that
> engine's status next changes. A peer's `qr_ready` session that has a phone is reset the same way, and
> with auto-start on boot launches it under the same conditions, a start the sweep avoids by leaving such a row as it is. The reset
> stays this broad because a single node recreated under a new hostname (`NODE_ID` unset) finds its
> previous identity's rows foreign: narrower, a `qr_ready` row with a phone would keep its status with no
> engine behind it, and `ready` rows would read active until the sweep corrects them minutes later.
> In multi-replica StatefulSet deployments, pin a stable `NODE_ID` per pod (the Helm chart injects
> `metadata.name` automatically when `replicaCount > 1`).
>
> **Request routing now exists, opt-in via `NODE_URL`.** When every node sets its own
> reachable URL (e.g. `NODE_URL=http://openwa-0.openwa-headless.default.svc.cluster.local:2785`), a session-scoped request landing on
> a non-owner is forwarded to the live owner and the owner's response is relayed back
> (`x-openwa-served-by` names it). `NODE_URL` must be a name for this node alone that stops
> resolving when the node is gone; sharing one URL across multiple nodes lets a paired-node forward
> land on whichever replica answers, and never reuse an address across nodes that no longer hold the
> old node's sessions because paired-node forwards carry the caller's credentials. The forward happens after API-key auth, carries the
> caller's credentials, is bounded by
> `SESSION_PROXY_TIMEOUT_MS` (default 60s), and is one hop only — a forwarded request is
> never forwarded again; one that still lands on a live non-owner (stale ownership, or a
> client-forged hop marker) is refused with a retryable 409 rather than executed there (on a paired-node
> route it runs only when verified, its normalized `NODE_URL` matches `pairedNodeUrl`, and local
> credentials exist, otherwise answering `421`). A
> lapsed owner is deliberately NOT forwarded to: the local node handles the request,
> which is exactly how a takeover begins. Without `NODE_URL` the whole path is inert and
> single-node deployments pay nothing.
>
> A path on `NODE_URL` is kept (0.23.7 and later) and put in front of the forwarded request's own
> path, which already starts with `/api`. Give one only when the node is reached through a reverse
> proxy under that prefix (`NODE_URL=https://gw.example.com/node-a`); a node reached directly takes
> none. A `NODE_URL` ending in `/api` forwards to `/api/api/...`, and every routed request answers
> `404`.
>
> **How forwarded requests authenticate on the owner.** The owner re-authenticates every forwarded
> request against its `main` database. With `MAIN_DATABASE_TYPE=postgres` (the supported HA setup),
> every replica shares the same `api_keys`, `browser_sessions`, and `audit_logs` tables and uses
> Redis pub/sub invalidation (`openwa:auth-index:changed`) so API keys created, updated, revoked,
> or deleted on one replica take effect cluster-wide, and cookie-authenticated dashboard requests
> (`openwa_session`) forward transparently to the session owner (carrying only the `openwa_session`
> cookie and `X-Requested-With` header, stripping unrelated domain cookies). When `MAIN_DATABASE_TYPE`
> stays on its default `sqlite` (`MAIN_DATABASE_NAME`, default `./data/main.sqlite`), API keys,
> browser sessions, and audit logs remain node-local: cookie-only cross-node forwarding returns `409`
> because the forwarding node never holds the raw API key, and each node's key store must match
> independently.
>
> **List and stats routes answer from the node that received them.** `GET /api/sessions` and
> `GET /api/sessions/stats/overview` name no session, so they are never forwarded. `lastError`,
> `restriction`, the stats `active` count and `memoryUsage` are that node's own view, not the owner's:
> the first two come from what this node's engines recorded, `active` counts only this node's engines,
> and `memoryUsage` is this process's. `engineLoaded` is the exception, since it also counts a live
> claim by another node. With routing on, `GET /api/sessions/:sessionId` is forwarded to the owner, so
> its answer is the owner's; `start`, `stop`, `logout` and `force-kill` are forwarded the same way, so a
> `true` means `stop`, `logout` and `force-kill` can act (and `start` answers `400`, as it does on the
> owner). Without `NODE_URL` nothing is forwarded, so a node that does not hold the
> session still reports `true` but cannot act on it: `start` and `stop` answer `409` there, and `logout`
> and `force-kill` answer `400`.
>
> **A failed forward says whether the owner could have acted.** When the owner cannot be
> reached at all (connection refused, unresolvable or unusable `NODE_URL`), the answer is
> `503` and the request was not carried out, so it is safe to retry. A timeout answers `504`
> (no reply within `SESSION_PROXY_TIMEOUT_MS`), and any other failure answers `502` (the
> connection broke, possibly after the request was sent; a TLS certificate the forwarding
> node does not trust also lands here, with the cause code in its warning log): the owner
> may already have carried it out, so a non-idempotent call such as a message send must not
> be repeated blindly on either. On Baileys, a send whose recipient lookup goes unanswered, or a channel
> message edit or delete waiting for WhatsApp's acknowledgement, can take the library's own 60 s, so with the
> default `SESSION_PROXY_TIMEOUT_MS` the forwarding node may answer `504` before the owner's `503`.
>
> **The owner lookup can fail first.** A node with `NODE_URL` reads a session's owner before it routes any
> request for the session. When the database cannot serve that read for the moment (a dropped, refused or timed-out
> connection, a connection limit, a locked SQLite file, a database starting up or shutting down), the node answers
> `503` and nothing was done, so the request is safe to retry; a statement the database rejects stays `500`.
>
> **A large answer is relayed as it arrives.** The forwarding node holds an answer of up to
> 4 MiB whole: a read that fails answers `502` or `504`, and nothing of the owner's status
> or headers is passed on. A larger answer, such as a media download, is passed on as it
> arrives instead, so that concurrent downloads through a node that does not own the session
> do not each hold a copy in its memory. It carries the owner's `Content-Length` when the
> owner sent one and the body was not encoded. `SESSION_PROXY_TIMEOUT_MS` then covers the owner's reply up to those first
> 4 MiB and no more, so a slow client is not cut by it, and an owner that stops sending is
> ended by the HTTP client's own limit of 5 minutes without data. A failure once the relay has
> begun can no longer answer `502`: the connection to the client is cut, so a short body
> cannot pass for the whole one, and the client should repeat the download.
>
> **On PostgreSQL, leases and expiry checks use the database clock (`clock_timestamp() AT TIME ZONE 'UTC'`).**
> Every lease write (`claimedAt`, `leaseExpiresAt`) and every lease predicate (claiming, starting,
> renewing, releasing, proxy owner lookup, `engineLoaded` reads, retirement checks, takeover
> sweeps, and stranded-row status corrections) is evaluated against PostgreSQL's UTC clock
> ([05 - Database Design](./05-database-design.md#timestamps-on-postgresql-are-utc)), and `renew()`
> records the DB-written expiry via `UPDATE ... RETURNING` so duplicate-`NODE_ID` detection compares
> database timestamps against database timestamps. A node whose local clock drifts ahead or behind
> the database cannot falsely steal a healthy peer's session, mark it disconnected, or log false
> `duplicate_node_id` alerts. SQLite remains a single-node dialect and uses the local process clock.
> Keep ordinary NTP sync enabled on peer nodes anyway, both for mixed-version rolling upgrades
> (older nodes write local process timestamps) and for the 30-second timestamp window of
> `SESSION_PROXY_SECRET` inter-node hop signatures.
>
> **Hot-path engine status, metadata writes, and notifications are SQL-fenced on `nodeId`.** In
> addition to checking in-memory ownership before acting, `SessionStatusBroadcaster.updateStatus`,
> `SessionEngineControls.logout`, `SessionEngineEventWiring`, and `SessionEngineLifecycle`
> (`handleEngineReady`, `handleEngineDisconnected`, `handleEnginePushName`, `initializeEngine`,
> `rejectRebind`, `scheduleReconnect`, `executeReconnect`, and terminal unlink handling) fence row
> updates on `{ id, nodeId }` (with `nodeId IS NULL` permitted only on retirement/cleanup paths
> where a claim may already have been released) and confirm live row ownership before launching
> reconnect engines or emitting external side effects. When a peer takes over a row mid-flight, a
> stale node's write matches zero rows and suppresses status, QR, ready, disconnect, restriction,
> reconnect-loop, and error webhooks, WebSocket events, audits, and hooks. A write that fails with a
> database error proves nothing about the owner: it is logged, and the QR, ready and disconnect
> notifications still go out while this node owns the session and the engine is the live one, as does
> the `session:error` hook of a failed or given-up session while this node owns it. The same holds for
> the read that confirms ownership before a restriction, an operator-action reason or a reconnect-loop
> notice: one that fails is logged, and the notice goes out while this node owns the session.
>
> **Forwarded requests can be single-counted with `SESSION_PROXY_SECRET`.** Without
> `SESSION_PROXY_SECRET`, a forwarded request is throttled on both nodes: the receiving node counts
> it before forwarding, and the owner counts it again on arrival (with `REDIS_ENABLED=true` and each
> peer listed in the owner's `TRUSTED_PROXIES`, both counts land in the same shared bucket; without
> `TRUSTED_PROXIES`, the owner pools all forwarded traffic from a peer into a bucket keyed on that
> peer's address). Setting the same `SESSION_PROXY_SECRET` (at least 16 characters) on every node
> authenticates inter-node hops with an HMAC-SHA256 signature (`x-openwa-forwarded`,
> `x-openwa-forwarded-ts`, `x-openwa-forwarded-sig`) bound to the forwarding node ID, HTTP method,
> request path, and a 30-second timestamp window. When the owner verifies that signature, its
> throttler skips the hop so each forwarded request consumes one token (on the receiving node, whose
> `X-RateLimit-*` response headers remain intact). Missing, forged, tampered, or expired hop headers
> fail closed and are throttled normally.
>
> Setting `SESSION_PROXY_SECRET` also gates both live-owner session relays and paired-node forwards
> (`POST /api/sessions/:sessionId/start` and `DELETE /api/sessions/:sessionId` on a stopped
> session): before forwarding the caller's `X-API-Key`/`Authorization` (or, when
> `MAIN_DATABASE_TYPE=postgres`, the dashboard `openwa_session` cookie and `X-Requested-With` CSRF
> header; cookie-only dashboard forwarding returns `409` when `MAIN_DATABASE_TYPE=sqlite`) to
> `targetNodeUrl`, the sender probes `GET /api/health/live` with `x-openwa-node-challenge`
> (3-second timeout) and requires a valid `x-openwa-node-proof` response header
> (`Cache-Control: no-store`) bound to the challenge and the normalized target URL. Paired-node
> forwards always run a fresh probe; for live-owner relays, verified proofs are cached in a bounded
> in-memory LRU cache (20-second TTL, max 256 entries, keyed by normalized `nodeUrl`, `nodeId`, and
> secret digest) with single-flight deduplication per peer and immediate invalidation on transport
> errors, 5xx, `401`, `409`, `421`, or a failed probe. If a live owner fails or
> cannot prove cluster membership, the forwarding node fails closed with `503` without sending
> credentials or falling back to local execution. `SESSION_PROXY_SECRET` is required by the Helm
> chart when `replicaCount > 1` (note the `existingSecret` caveat below), and remains optional in
> Compose/bare-metal deployments (boot logs `session_proxy_secret_missing` when `NODE_URL` is set
> without it). Upgrade every node to `>= 0.40.0` (which serves `x-openwa-node-proof` on
> `/api/health/live`) before enabling `SESSION_PROXY_SECRET`, because older nodes lack the proof
> header and fail verification with `503`. If the secret is already set on `0.39.x`, upgrade every node to
> `0.40.x` first, or (outside Helm, which requires it) unset it until every node is upgraded. Because a verified proof stays cached for up to 20
> seconds, rapid pod or IP reuse within that window still requires unique per-node DNS (`NODE_URL`,
> such as StatefulSet pod DNS) plus mTLS or an isolated private network for full network-level
> protection.
>
> Forwards carry the client address in `x-forwarded-for` (inbound chain preserved, the
> observed peer appended). For an `allowedIps`-restricted key or the per-IP throttler to see
> the REAL client on forwarded calls, each node must list its peer nodes' addresses in its
> `TRUSTED_PROXIES` — otherwise the owner (correctly) ignores the chain and every forwarded
> request appears to come from the peer node itself.
>
> **WebSocket events now fan out across replicas** when Redis is enabled (`REDIS_ENABLED=true`,
> the same flag the throttler and cache already use). The gateway broadcasts to rooms; a Redis
> pub/sub adapter attached to Socket.IO relays those broadcasts to every replica, so a client
> connected to node A receives an event raised on node B. Scope honestly: this distributes event
> **fan-out only**. The per-key WS rate-limit buckets (counted per replica) and the engine registry
> are still process-local. Without `REDIS_ENABLED` the adapter is inert and delivery is single-node,
> exactly as before. With it, each replica holding at least one chat-restricted socket registers a
> lightweight Redis presence lease (`openwa:ws:restricted-nodes` set plus a 30-second per-node TTL
> key refreshed every 10 seconds and removed on disconnect or shutdown) and, on a `0 -> 1` restricted
> socket transition, publishes an invalidation notice on `openwa:ws:restricted-invalidate` so peers
> clear their 2-second negative check cache (`invalidateCheckCache()`) right away. When Redis confirms zero
> restricted nodes exist cluster-wide, emitting nodes skip `lid_mappings` lookups and chat-room
> fan-out completely. If the Redis presence client is absent, disconnected, or errors, or Redis
> refuses writes (over `maxmemory`, or a read-only replica), the emitting node fails open and
> expands the chat so restricted subscribers on peers never miss events. It also keeps expanding for
> one heartbeat (10 seconds) after it prunes a node whose lease ran out, which a refused renewal can
> cause unseen: that is the time the node takes to register again. When
> chat-restricted expansion runs (because this node or a peer holds a restricted socket, or during a
> fail-open fallback), an event of a one-to-one chat costs the emitting node one or two `lid_mappings`
> lookups (one for a `@lid` chat, none for a group). Events about one chat of one session that are
> raised together share an in-flight lookup, and both mapped and unmapped answers are reused for 5
> seconds (for up to 1,000 chats). Newly learned mappings persisted locally immediately evict stale
> negative entries for both the LID and phone JID; a mapping learned on another replica can be seen up
> to 5 seconds late, and after a mapping is removed or moved, events of that chat can keep reaching
> sockets restricted to the old identity for up to 5 seconds.
>
> **The fan-out to other replicas is best effort and keeps no replay queue.** A Redis that pauses for less
> than 10 s (a snapshot fork, a slow fsync) answers afterwards, and every event raised meanwhile reaches the
> other replicas late, at up to about 1,200 events a second; above that the cap described below applies
> first and drops the frames beyond it. A longer silence, a restart, a failover or an outage drops the
> connection a node publishes on, and what was written to it may be lost with it, or may still reach the
> other replicas late and after newer events, which their clients then apply out of order. The events that
> node raises while it is disconnected, plus its reconnect backoff of up to 5 s once Redis is back, are
> dropped for the clients connected to the other replicas: they are not delivered late and not twice.
> Clients connected to the node that raised an event are served directly, and webhooks do not use this path,
> so neither is affected. Memory is bounded in two ways. A Redis that sends nothing for 10 s has the
> connection destroyed, and the node holds nothing more for it; what it had already held, at most 10 s of
> events, is freed once the node has reconnected. A Redis that keeps answering, but slower than events are
> raised, is never silent for 10 s, so a cap bounds it instead: once the node holds 12,000 unanswered events
> (10 s at 1,000 events a second, with a fifth to spare) and the backlog has outlived 2 s, meaning the count
> has not been below 6,000 for that long, it drops further frames for the other replicas until the count is
> back below 6,000, with a warning when dropping starts and another, with the count, when it ends. The node
> can hold the traffic of those 2 s on top of the 12,000. A burst raised in a single tick is not cut as long
> as raising it past its 6,000th frame takes under 2 s: a healthy Redis answers it right after, and the node
> holds it until then. A synchronous burst that takes longer than that to raise past 6,000 frames is cut at
> 12,000 even against a healthy Redis, and the warning names the unanswered count. A replica whose own Redis
> connection is reconnecting also misses what the others publish meanwhile. The connection a replica receives
> on only listens, so it is pinged every 15 s and replaced when an answer takes over 30 s: one that stops
> answering without being closed (a proxy in the path that keeps its side open, a NAT or a firewall that drops
> the flow) costs that replica at most about 45 s of the others' events before it subscribes again. A Redis
> that pauses for up to 30 s keeps that connection, so the replica still receives late what the others had
> written before their own 10 s deadline; a longer silence while a ping waits replaces it, and what the others
> had published into that silence is then lost for that replica.
>
> **Mid-connection key eviction.** The node that processes a revoke, delete, narrowing, or browser
> session logout/revocation tears down matching local sockets synchronously in the same request.
> With `MAIN_DATABASE_TYPE=postgres` and `REDIS_ENABLED=true`, it also broadcasts an immediate
> cross-replica WebSocket eviction over Redis pub/sub (`openwa:ws:evict`) so peer replicas disconnect
> matching live API-key and browser-session sockets right away; on Redis reconnect, each replica
> triggers an immediate `EventsGateway.sweepApiKeyAuthorization` sweep to catch any evictions missed
> while disconnected. As a fallback (and when Redis is disabled or a row is changed directly in the
> database), every node also re-validates the keys and browser sessions behind its live sockets
> against its `main` database once a minute (`EventsGateway.sweepApiKeyAuthorization`, one batched
> read of the key ids currently holding sockets) and evicts on a row that is gone, inactive,
> expired, or whose role, `allowedIps`, `allowedSessions`, `allowedChats`, `deniedPermissions`, or expiry no longer
> matches the snapshot the socket authenticated with. With SQLite `main`, each node checks only its
> own `main.sqlite`.
>
> **Multi-replica background coordination.** Overlapping `POST /api/webhooks/delivery-failures/redrive`
> batches for the same session serialize in arrival order while disjoint sessions run concurrently
> up to the node limit, unscoped batches (`sessionScope === null`) take an exclusive barrier across all
> sessions, and excess queued callers are rejected with `503`. `IngressReconcilerService` uses a
> pre-dispatch compare-and-swap (`dispatchState`) transition before inline replay, backed by the
> `UQ_integration_delivery_failures_open_delivery` partial unique index on open unclaimed
> `integration_delivery_failures` rows so concurrent replicas cannot insert duplicate dead letters.
> Daily retention and prune intervals (`MessageRetentionService`, `IntegrationRetentionService`,
> `SendIdempotencyService`, and `WebhookOutboxService`) apply randomized jitter across replicas to
> avoid synchronized DB load.
>
> **Remaining pod-local limits in multi-replica HA mode.**
>
> - **Third-party `.zip` plugin code bundles are pod-local.** With `MAIN_DATABASE_TYPE=postgres`,
>   plugin registry entries (`plugin_registry`: operator enablement, base config, session activation,
>   per-session overrides) and plugin `ctx.storage` KV (`plugin_kv`) are shared in PostgreSQL. Boot
>   hydration awaits `PluginStorageService` before scanning packages or registering built-in engines
>   so a first-boot `registry.json` import lands intact; mutations serialize cross-replica updates
>   with `SELECT ... FOR UPDATE`, broadcast over Redis pub/sub (`openwa:plugin-registry:changed`), and
>   converge via a periodic 15-second resync fallback (`PLUGIN_REGISTRY_RESYNC_INTERVAL_MS` / `plugins.registryResyncIntervalMs`, default `15000` ms). Remote
>   uninstall reconciliation unloads the deleted plugin's live runtime on peer pods, while on-disk
>   package files under `PLUGINS_DIR` remain pod-local (only the pod handling the uninstall removes
>   its local directory). Bake custom plugins into your image or mount an identical read-only plugin
>   bundle across all replicas rather than uploading a `.zip` to only one pod, and remove the
>   pod-local bundle on peers or roll out an image without it when retiring a plugin so `scanAtBoot()`
>   does not rediscover it on restart. A node's first boot on the PostgreSQL main imports only its own `plugins/registry.json` and only into an empty table; `ctx.storage` values move only through the helper. When moving an existing single-node SQLite install to HA, run `node dist/database/migrate-main-sqlite-to-postgres.js`
>   (or `npm run migrate:main-to-postgres`) before first HA boot so existing API keys, audit logs,
>   plugin registry entries, and plugin KV are migrated without overwriting rows already present (differences are reported; see [docs/11](./11-operational-runbooks.md#runbook-migrate-main-database-sqlite-to-postgresql)).
> - **Per-process runtime state.** WebSocket per-key rate-limit buckets, engine liveness watchdogs
>   and reconnect timers, in-flight `BulkMessageService` batch drivers (a takeover fails an interrupted
>   batch rather than resuming it), and MCP/agent tool invocations remain process-local. A key
>   restricted to selected chats matches `@lid` and phone forms through the shared `lid_mappings`
>   table; while a node cannot read that table, it falls back to in-memory pairings.
> - **Session auth volumes.** Each StatefulSet replica owns its own persistent volume for WhatsApp
>   engine auth (`sessions/`, `baileys/`). Never mount a single ReadWriteMany LocalAuth/Baileys
>   directory concurrently across replicas without session leases.

This guide explains how to deploy OpenWA in a horizontally scaled environment for high availability and increased capacity using shared PostgreSQL (`DATABASE_TYPE=postgres` + `MAIN_DATABASE_TYPE=postgres`), Redis (`REDIS_ENABLED=true`), and the Helm chart (`replicaCount > 1`).

## 13.1 Architecture Overview

```mermaid
flowchart TB
    subgraph LB["Load Balancer"]
        NGINX[Nginx/Traefik]
    end

    subgraph Nodes["OpenWA Nodes"]
        N1[OpenWA Node 1]
        N2[OpenWA Node 2]
        N3[OpenWA Node 3]
    end

    subgraph Storage["Shared Storage"]
        PG[(PostgreSQL)]
        REDIS[(Redis)]
        S3[S3/MinIO<br/>Media Storage]
    end

    LB --> N1
    LB --> N2
    LB --> N3

    N1 --> PG
    N2 --> PG
    N3 --> PG

    N1 --> REDIS
    N2 --> REDIS
    N3 --> REDIS

    N1 --> S3
    N2 --> S3
    N3 --> S3
```

### Key Principles

| Principle            | Description                                                   |
| -------------------- | ------------------------------------------------------------- |
| **Session Affinity** | WhatsApp sessions are stateful and must stay on the same node |
| **Shared Database**  | PostgreSQL stores all persistent data across nodes            |
| **Redis for State**  | Shared cache and queue coordination                           |
| **Sticky Sessions**  | Load balancer routes session requests to the correct node     |

## 13.2 Session Affinity Strategy

Since WhatsApp sessions maintain active connections (a browser instance for `whatsapp-web.js`, or a WebSocket for `baileys` — set via `ENGINE_TYPE`), they cannot be freely moved between nodes.

### Strategy 1: Session-to-Node Mapping (Recommended)

This mapping ships: each `sessions` row records its owner in `nodeId`, `nodeUrl`, `claimedAt` and
`leaseExpiresAt` (migrations `AddSessionOwnership` and `AddSessionNodeUrl`). No load balancer reads it:
a node that receives a request for a session it does not own forwards it to the owner's `NODE_URL`, as
the routing paragraph at the top of this guide describes.

### Strategy 2: Consistent Hashing

Route sessions based on session ID hash. **(Not implemented — no such routing helper exists in
code; the sketch below is illustrative of the future design.)**

```typescript
function getNodeForSession(sessionId: string, nodes: string[]): string {
  const hash = crypto.createHash('md5').update(sessionId).digest('hex');
  const index = parseInt(hash.substring(0, 8), 16) % nodes.length;
  return nodes[index];
}
```

### Strategy 3: Session Claim

Each node "claims" sessions on startup and releases them on shutdown. This is implemented: see the claim, lease and takeover description at the top of this guide.

## 13.3 Docker Swarm Deployment

### docker-compose.swarm.yml

```yaml
version: '3.8'

services:
  openwa:
    image: ghcr.io/rmyndharis/openwa:latest
    # Teardown takes up to 80 s with every datastore on; raise this by the amount SHUTDOWN_DELAY_MS or
    # WEBHOOK_SHUTDOWN_DRAIN_MS exceeds its default, or the 10 s default kills the task mid-teardown.
    stop_grace_period: 90s
    deploy:
      replicas: 1 # Keep at 1 with the local volume below: co-located Swarm tasks share one volume and corrupt WhatsApp auth; use the Kubernetes StatefulSet (13.4) for multi-replica HA
      update_config:
        parallelism: 1
        delay: 30s
      restart_policy:
        condition: on-failure
        max_attempts: 3
      resources:
        limits:
          memory: 2G
        reservations:
          memory: 512M
    environment:
      - NODE_ENV=production
      - DATABASE_TYPE=postgres
      - DATABASE_HOST=postgres
      - DATABASE_NAME=openwa
      - DATABASE_USERNAME=openwa
      - DATABASE_PASSWORD=${DB_PASSWORD}
      - REDIS_HOST=redis
      - QUEUE_ENABLED=true
      # The session-ownership identity: it names which process holds each session's engine, and
      # it must be STABLE across restarts (a value that changes makes the restarted process a new
      # node, which has to wait out its own previous lease). Defaults to the container hostname.
      - NODE_ID={{.Node.Hostname}}-{{.Task.Slot}}
    volumes:
      # The whole data tree, not only sessions/: main.sqlite (API keys, audit log), baileys/,
      # media and the generated secrets live there too, and a replaced task would lose them.
      - openwa-data:/app/data
    networks:
      - openwa-net
    depends_on:
      - postgres
      - redis

  postgres:
    image: postgres:16-alpine
    deploy:
      replicas: 1
      placement:
        constraints:
          - node.role == manager
    environment:
      - POSTGRES_DB=openwa
      - POSTGRES_USER=openwa
      - POSTGRES_PASSWORD=${DB_PASSWORD}
    volumes:
      - postgres-data:/var/lib/postgresql/data
    networks:
      - openwa-net

  redis:
    image: redis:7-alpine
    deploy:
      replicas: 1
      resources:
        limits:
          memory: 512M
    # maxmemory at half the limit, like the bundled container: a full Redis refuses new jobs (the
    # gateway then delivers directly) instead of being OOM-killed while an AOF rewrite copies pages.
    command: redis-server --appendonly yes --maxmemory 256mb --maxmemory-policy noeviction
    volumes:
      - redis-data:/data
    networks:
      - openwa-net

  # NOTE (v0.4.0): OpenWA no longer ships a bundled Traefik container.
  # For TLS / public exposure, bring your own reverse proxy (Traefik, nginx,
  # Caddy, a cloud load balancer, etc.) and point it at openwa:2785.
  # See section 13.5 for Traefik / nginx config examples.

volumes:
  postgres-data:
  redis-data:
  openwa-data:

networks:
  openwa-net:
    driver: overlay
```

### Deploy to Swarm

```bash
# Initialize swarm (if not already)
docker swarm init

# Deploy stack
docker stack deploy -c docker-compose.swarm.yml openwa

# Check status
docker service ls
docker service ps openwa_openwa
```

> **Do not scale this single-volume Swarm service** (`docker service scale openwa_openwa=N`). The
> `openwa-data` volume above uses the default local driver (not per-replica storage), so Swarm
> creates one volume per node: replicas co-located on the same node share that directory and corrupt
> WhatsApp auth state, while replicas scheduled on other nodes get an empty volume and lack the
> shared HA control-plane configuration (`MAIN_DATABASE_TYPE=postgres`, `REDIS_ENABLED=true`,
> `SESSION_PROXY_SECRET`, `NODE_URL`, and `API_KEY_PEPPER`). For supported multi-replica HA with
> per-replica persistent volumes and automatic `NODE_ID`/`NODE_URL` wiring, deploy the Kubernetes
> StatefulSet in section 13.4 (or the [`charts/openwa`](../charts/openwa) Helm chart).

## 13.4 Kubernetes Deployment

### k8s/namespace.yaml

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: openwa
```

### k8s/configmap.yaml

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: openwa-config
  namespace: openwa
data:
  NODE_ENV: 'production'
  DATABASE_TYPE: 'postgres'
  MAIN_DATABASE_TYPE: 'postgres'
  DATABASE_HOST: 'postgres-service'
  DATABASE_PORT: '5432'
  DATABASE_NAME: 'openwa'
  REDIS_ENABLED: 'true'
  REDIS_HOST: 'redis-service'
  REDIS_PORT: '6379'
  QUEUE_ENABLED: 'true'
  PORT: '2785'
```

### k8s/secret.yaml

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: openwa-secrets
  namespace: openwa
type: Opaque
stringData:
  DATABASE_USERNAME: openwa
  DATABASE_PASSWORD: your-secure-password
  API_KEY_PEPPER: replace-with-random-shared-pepper
  SESSION_PROXY_SECRET: replace-with-random-proxy-secret-min-16-chars
```

### k8s/deployment.yaml

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: openwa
  namespace: openwa
spec:
  serviceName: openwa-headless # must match the headless Service declared in k8s/service.yaml
  replicas: 1 # Default single replica; raise to 2+ for opt-in HA with the PostgreSQL (data + main), Redis, and SESSION_PROXY_SECRET settings above
  selector:
    matchLabels:
      app: openwa
  template:
    metadata:
      labels:
        app: openwa
    spec:
      # The teardown can take up to 80 s on a clustered replica (src/common/services/shutdown-budget.ts), so
      # Kubernetes' default grace of 30 s would SIGKILL a slow stop half way. Match the shipped chart.
      terminationGracePeriodSeconds: 90
      # The app never calls the Kubernetes API; do not mount a token it cannot use.
      automountServiceAccountToken: false
      # The app reads no Docker-link variables, and a Service named redis or database in the namespace
      # would otherwise set REDIS_PORT or DATABASE_PORT to tcp://<ip>:<port> and fail boot validation.
      enableServiceLinks: false
      # OS-level containment is defence in depth for the plugin sandbox (see docs/30-plugin-sandboxing.md):
      # it limits the privileges the API process holds, not what a plugin inside that process can reach.
      # Without it the API process, and every plugin loaded into it, keeps whatever the container runtime
      # grants by default, so a plugin that abuses Node built-ins (fs, net) can read host files / open raw
      # sockets outside the capability model. The shipped compose file runs the image read-only +
      # cap_drop:ALL, and the node process runs as the non-root openwa user; the manifest below mirrors
      # that so a k8s deploy is not silently weaker. By default the entrypoint starts as root to chown
      # /app/data, then drops to openwa (uid/gid 997) via gosu. To run non-root from the start instead,
      # add runAsNonRoot: true, runAsUser: 997 and runAsGroup: 997 here and remove the capabilities `add`
      # list below; the entrypoint then skips the chown and the drop (see podSecurityContext in
      # charts/openwa/values.yaml). fsGroup makes the volume writable by openwa in either mode;
      # OnRootMismatch re-owns it only when its root is wrong, not every file on every mount.
      securityContext:
        fsGroup: 997
        fsGroupChangePolicy: OnRootMismatch
      containers:
        - name: openwa
          image: ghcr.io/rmyndharis/openwa:latest
          ports:
            - containerPort: 2785
              name: http
          envFrom:
            - configMapRef:
                name: openwa-config
            - secretRef:
                name: openwa-secrets
          env:
            # Stable per-pod identity and headless-Service URL for session ownership and inter-node
            # request forwarding. A StatefulSet gives each replica a stable ordinal name across
            # restarts (a Deployment's pod name changes on restart and costs one lease TTL per
            # rollout). POD_NAME must precede NODE_URL so Kubernetes expands $(POD_NAME).
            - name: POD_NAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
            - name: NODE_ID
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
            - name: NODE_URL
              value: 'http://$(POD_NAME).openwa-headless.openwa.svc.cluster.local:2785'
          # Container-level hardening. readOnlyRootFilesystem requires every writable path to be an
          # explicitly mounted volume — /app/data (SQLite, sessions, media, plugin storage) and /tmp
          # (Chromium needs a writable HOME/XDG for whatsapp-web.js).
          securityContext:
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
            capabilities:
              drop: ['ALL']
              # The root entrypoint's chown, the gosu privilege drop, and init forwarding signals after it.
              add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL', 'SETGID', 'SETUID']
          resources:
            requests:
              memory: '512Mi'
              cpu: '250m'
            limits:
              memory: '2Gi'
              cpu: '1000m'
          volumeMounts:
            - name: openwa-data
              mountPath: /app/data
            - name: tmp
              mountPath: /tmp
          # Same probes as charts/openwa/templates/statefulset.yaml. The startupProbe holds liveness
          # off during boot (migrations, connect retry, plugin load, backfills), and every timeoutSeconds is
          # explicit because the 1s kubelet default is shorter than /ready's 3s database bound.
          startupProbe:
            httpGet:
              path: /api/health/live
              port: 2785
            periodSeconds: 5
            timeoutSeconds: 5
            failureThreshold: 60
          livenessProbe:
            httpGet:
              path: /api/health/live
              port: 2785
            initialDelaySeconds: 30
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 6
          readinessProbe:
            httpGet:
              path: /api/health/ready
              port: 2785
            initialDelaySeconds: 10
            periodSeconds: 5
            timeoutSeconds: 5
      volumes:
        - name: tmp
          emptyDir:
            sizeLimit: 512Mi
  volumeClaimTemplates:
    - metadata:
        name: openwa-data
      spec:
        accessModes: ['ReadWriteOnce']
        resources:
          requests:
            # 10Gi assumes auth + light traffic; MESSAGE_RETENTION_DAYS=0 + MESSAGE_INLINE_MEDIA=inline can fill it rapidly on media-heavy accounts.
            storage: 10Gi
```

### k8s/service.yaml

```yaml
apiVersion: v1
kind: Service
metadata:
  name: openwa-service
  namespace: openwa
spec:
  type: ClusterIP
  selector:
    app: openwa
  ports:
    - port: 80
      targetPort: 2785
      name: http
---
apiVersion: v1
kind: Service
metadata:
  name: openwa-headless
  namespace: openwa
spec:
  clusterIP: None
  publishNotReadyAddresses: true
  selector:
    app: openwa
  ports:
    - port: 2785
      name: http
```

### k8s/ingress.yaml

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: openwa-ingress
  namespace: openwa
  annotations:
    nginx.ingress.kubernetes.io/affinity: 'cookie'
    nginx.ingress.kubernetes.io/session-cookie-name: 'openwa-session'
    nginx.ingress.kubernetes.io/session-cookie-max-age: '172800'
    # ingress-nginx refuses a request body over 1m by default, which base64 media sends exceed.
    # Keep this at or above BODY_SIZE_LIMIT (25mb by default).
    nginx.ingress.kubernetes.io/proxy-body-size: '25m'
spec:
  ingressClassName: nginx
  rules:
    - host: openwa.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: openwa-service
                port:
                  number: 80
  tls:
    - hosts:
        - openwa.example.com
      secretName: openwa-tls
```

### Deploy to Kubernetes

The maintained chart is [`charts/openwa`](../charts/openwa), a StatefulSet defaulting to
`replicaCount: 1` with opt-in multi-replica HA (validating `DATABASE_TYPE=postgres`,
`MAIN_DATABASE_TYPE=postgres`, `REDIS_ENABLED=true`, `STORAGE_TYPE=s3` unless
`storage.allowLocalWithMultipleReplicas=true` is explicitly opted in, and `SESSION_PROXY_SECRET`,
and automatically injecting Downward-API `POD_NAME`/`NODE_ID` plus headless `NODE_URL` when
`replicaCount > 1`); prefer it over hand-applied manifests. **Helm `existingSecret` caveat:** when
`replicaCount > 1` and `existingSecret` is set, `charts/openwa/templates/statefulset.yaml` ignores
`secretEnv` and checks only that `existingSecret` is non-empty, so Helm cannot verify at render
time that the externally managed Secret defines `SESSION_PROXY_SECRET`, `API_KEY_PEPPER`, or
database credentials; ensure those keys exist in that Secret before deploying. When running behind
an Ingress or reverse proxy, set `env.TRUSTED_PROXIES` (such as `"loopback, linklocal, uniquelocal"`
or your proxy CIDRs) so `allowedIps` and per-IP rate limiting evaluate the forwarded client IP
across hops. The chart also supports opt-in `networkPolicy`
(`charts/openwa/templates/networkpolicy.yaml`, admitting same-release pod ingress on port 2785 when
`ingressFrom` is configured and auto-injecting same-release pod egress on TCP 2785 when `egress` is
configured), `updateStrategy`, `topologySpreadConstraints`, and `podDisruptionBudget.maxUnavailable`
(mutually exclusive with `minAvailable`). The raw manifests here stay for operators who do not use
Helm.

```bash
# Apply the namespace first: a directory is applied in file-name order, and the other files name it
kubectl apply -f k8s/namespace.yaml

# Apply all manifests
kubectl apply -f k8s/

# Check pods
kubectl get pods -n openwa

# Check logs
kubectl logs -f statefulset/openwa -n openwa
```

> **Multi-replica StatefulSet scaling (`kubectl scale statefulset openwa --replicas=N`).** Scaling
> above 1 is supported when every replica shares PostgreSQL for both `data` and `main`
> (`DATABASE_TYPE=postgres`, `MAIN_DATABASE_TYPE=postgres`), Redis (`REDIS_ENABLED=true`), a shared
> `SESSION_PROXY_SECRET` and `API_KEY_PEPPER`, and per-pod `NODE_ID` plus `NODE_URL` (all wired in
> the manifests above). Each pod keeps its own `ReadWriteOnce` PVC for session auth (`sessions/`,
> `baileys/`), and PostgreSQL session leases ensure only one replica launches a given session at a
> time; never mount a shared `ReadWriteMany` session directory without leases, and deploy or mount
> any third-party `.zip` plugin packages identically across replicas.

## 13.5 Load Balancer Configuration

### Traefik Dynamic Config

```yaml
# traefik/dynamic-scaling.yml
http:
  routers:
    openwa:
      rule: 'Host(`openwa.example.com`)'
      service: openwa
      middlewares:
        - sticky-session

  middlewares:
    sticky-session:
      headers:
        customResponseHeaders:
          X-OpenWA-Node: '{{.Node}}'

  services:
    openwa:
      loadBalancer:
        sticky:
          cookie:
            name: openwa_node
            secure: true
            httpOnly: true
        servers:
          - url: 'http://openwa-1:2785'
          - url: 'http://openwa-2:2785'
          - url: 'http://openwa-3:2785'
        healthCheck:
          path: /api/health
          interval: 10s
          timeout: 3s
```

### Nginx Upstream Config

```nginx
upstream openwa {
    ip_hash;  # Sticky sessions based on client IP

    server openwa-1:2785 weight=1 max_fails=3 fail_timeout=30s;
    server openwa-2:2785 weight=1 max_fails=3 fail_timeout=30s;
    server openwa-3:2785 weight=1 max_fails=3 fail_timeout=30s;
}

server {
    listen 80;
    server_name openwa.example.com;

    # nginx refuses a request body over 1m by default, below the 25mb OpenWA itself accepts
    # (BODY_SIZE_LIMIT), so base64 media sends would answer 413 before reaching a node.
    client_max_body_size 25m;

    location / {
        proxy_pass http://openwa;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # Session affinity cookie
        proxy_cookie_path / "/; SameSite=Strict; HttpOnly";
    }

    location /api/health {
        proxy_pass http://openwa;
        proxy_connect_timeout 5s;
        proxy_read_timeout 5s;
    }
}
```

## 13.6 Capacity Planning

### Resource Requirements per Node

Measured process baselines show `~143-188 MiB` RSS with no active sessions and `~239 MiB` steady
RSS for one light Baileys session (browser-free). By contrast, `whatsapp-web.js` spawns a Chromium
process per session (`~300-500 MB` when light/idle, higher during QR/init), and **busy linked
`whatsapp-web.js` accounts can exceed `3 GiB` RSS on a single session**, outgrowing the default `2g`
Compose (`OPENWA_MEM_LIMIT`) and `2Gi` Helm (`resources.limits.memory`) limits. Treat the table below
as light-traffic starting guidance for Baileys or idle sessions (not a hard guarantee for busy
`whatsapp-web.js` accounts), and raise memory limits above `2 GiB` or switch to `ENGINE_TYPE=baileys`
for active multi-session workloads:

| Sessions (light / Baileys) | Memory | CPU      | Disk  |
| -------------------------- | ------ | -------- | ----- |
| 1-5                        | 1 GB   | 0.5 vCPU | 5 GB  |
| 5-10                       | 2 GB   | 1 vCPU   | 10 GB |
| 10-25                      | 4 GB   | 2 vCPU   | 25 GB |
| 25-50                      | 8 GB   | 4 vCPU   | 50 GB |

### Scaling Guidelines

Single-replica deployments (`replicaCount: 1`, the default) scale **vertically** by adjusting the
`resources` limits/reservations in the manifests above. For **horizontal** scaling (`replicaCount > 1`),
opt into multi-replica HA on Kubernetes StatefulSets (section 13.4 or `charts/openwa`) with shared
PostgreSQL (`DATABASE_TYPE=postgres`, `MAIN_DATABASE_TYPE=postgres`), Redis (`REDIS_ENABLED=true`),
shared `SESSION_PROXY_SECRET` and `API_KEY_PEPPER`, and per-pod `NODE_ID`/`NODE_URL` on per-replica
PVCs. Single-volume Docker Swarm deployments (section 13.3) remain single-replica unless you split
sessions across independent deployments with separate volumes.

On one Docker daemon, the built-in datastores Dashboard > Infrastructure starts are shared, not per
instance: their container names (`openwa-postgres`, `openwa-redis`, `openwa-minio`), their volumes and
the `openwa-network` network are fixed, so a second instance that turns on Use Built-in attaches to the
first instance's container and data. Let at most one instance on a daemon use them, and point the
others at datastores of their own with their Use Built-in toggles off.

Each instance finds a bundled container by its `com.openwa.service` label anywhere on the daemon. Its
status reads a running one as the datastore it uses whenever its own host for that datastore is spelled
like the bundled one: `postgres`, `redis`, `minio` or the container name, in any letter case, with or
without a trailing dot. A dashboard restart that then switches that datastore off or to another host
stops the first container on the daemon with that label, which can be the other instance's. So give the
other instances' datastores host names of their own and no `com.openwa.*` labels; a second copy of the
shipped compose file needs its own project name and container names, and its app must reach its
datastores under names other than `postgres`, `redis` and `minio`. An instance set up that way whose
`*_BUILTIN` flags are not `true` leaves the other instance's containers running: its dashboard counts
a container OpenWA created as its own only beside its own flag, and asks to stop none of them.

| Metric                            | Threshold  | Action                                                                                                                  |
| --------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| CPU > 80%                         | 5 minutes  | Raise `limits.cpu` (StatefulSet); the Swarm block above declares no CPU constraint, so add one                          |
| Memory > 85%                      | 5 minutes  | Raise the memory limit                                                                                                  |
| CPU < 30%                         | 15 minutes | Lower `requests.cpu`: that is what the scheduler reserves; lowering `limits.cpu` only tightens throttling               |
| Active sessions per instance > 20 | -          | Scale up StatefulSet replicas (with HA prerequisites enabled) or move sessions to a second instance with its own volume |

### Throughput Projections

Design targets for 2 vCPU / 4GB RAM nodes, **not measurements**: no benchmark artifact in this
repository backs any row (single-node or multi-replica HA), so measure against your own workload
and engine before sizing production capacity:

| Nodes | Sessions | Messages/sec | p95 Latency |
| ----- | -------- | ------------ | ----------- |
| 1     | 10       | 50           | 150ms       |
| 3     | 30       | 150          | 180ms       |
| 5     | 50       | 250          | 200ms       |

## 13.7 Monitoring

### Prometheus Metrics

OpenWA exports Prometheus text exposition at `GET /api/metrics` (`openwa_*` gauges and counters).
The endpoint returns `404` until `METRICS_TOKEN` is set, and then requires that token as a Bearer:

```yaml
# prometheus/prometheus.yml
scrape_configs:
  - job_name: 'openwa'
    static_configs:
      # Swarm service name (13.3). On Kubernetes there is no Service called `openwa` — scrape the
      # pod through the headless Service instead, e.g.
      # openwa-0.openwa-headless.openwa.svc.cluster.local:2785
      - targets: ['openwa:2785']
    metrics_path: '/api/metrics'
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/metrics_token
```

```yaml
# prometheus/openwa-rules.yaml
groups:
  - name: openwa
    rules:
      - alert: HighMemoryUsage
        expr: container_memory_usage_bytes{container="openwa"} > 1.8e9
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: 'OpenWA node high memory usage'

      - alert: NodeDown
        expr: up{job="openwa"} == 0
        for: 1m
        labels:
          severity: critical
        annotations:
          summary: 'OpenWA node is down'
```

### Health Check Endpoints

| Endpoint            | Purpose                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `/api/health`       | Basic health check — returns `status` and `timestamp`; `version` only for an authenticated caller            |
| `/api/health/live`  | Liveness probe (static `ok`; reflects process liveness only)                                                 |
| `/api/health/ready` | Readiness probe — verifies the main + data databases respond (returns 503 while draining or if a DB is down) |

---

<div align="center">

[← 12 - Troubleshooting & FAQ](./12-troubleshooting-faq.md) · [Documentation Index](./README.md) · [Next: 14 - Migration Guide →](./14-migration-guide.md)

</div>
