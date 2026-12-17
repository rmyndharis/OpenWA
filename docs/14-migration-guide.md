# 14 - Migration Guide

## 14.1 Overview

This document provides a comprehensive guide for migrating OpenWA, including:

- Database migration (SQLite → PostgreSQL)
- Version upgrades within the 0.x line
- Transfer session authentication state
- Rollback procedures

```mermaid
flowchart TB
    subgraph Migration Types
        DB[Database Migration]
        VER[Version Upgrade]
        ENV[Environment Migration]
    end

    subgraph Targets
        DB --> PG[SQLite → PostgreSQL]
        DB --> SCALE[Single → Multi-node]
        VER --> MINOR[Minor Upgrade]
        VER --> MAJOR[Major Upgrade]
        ENV --> DEV[Dev → Staging]
        ENV --> PROD[Staging → Production]
    end
```

## 14.2 Pre-Migration Checklist

### Universal Checklist

```markdown
## Pre-Migration Checklist

### Backup

- [ ] Database backup completed (both connections: ./data/main.sqlite + the data store)
- [ ] Session auth backed up (SESSION_DATA_PATH, default ./data/sessions)
- [ ] Baileys auth backed up, if used (BAILEYS_AUTH_DIR, default ./data/baileys)
- [ ] Environment variables documented
- [ ] Docker volumes backed up (if applicable)

### Documentation

- [ ] Current version documented
- [ ] Active sessions list exported
- [ ] Webhook configurations exported
- [ ] API keys documented

### Communication

- [ ] Maintenance window scheduled
- [ ] Users notified
- [ ] Rollback plan prepared
- [ ] Support team briefed

### Verification

- [ ] Target environment ready
- [ ] Network connectivity tested
- [ ] Disk space sufficient (2x current size)
- [ ] New version tested in staging
```

## 14.3 Database Migration: SQLite → PostgreSQL

### When to Migrate

```mermaid
flowchart TD
    A[Current Setup] --> B{Check Conditions}
    B -->|Sessions > 5| C[Consider PostgreSQL]
    B -->|Messages > 100K| C
    B -->|Need HA| C
    B -->|Concurrent writes high| C
    B -->|Sessions ≤ 5| D[Stay with SQLite]
    B -->|Low volume| D
    C --> E[Plan Migration]
    D --> F[Optimize SQLite]
```

| Condition          | SQLite OK  | Migrate to PostgreSQL |
| ------------------ | ---------- | --------------------- |
| Sessions           | 1-5        | 6+                    |
| Messages/day       | < 10,000   | > 10,000              |
| Concurrent users   | < 10       | > 10                  |
| High Availability  | Not needed | Required              |
| Horizontal scaling | Not needed | Required              |

### API-Based Migration (Recommended for v0.2+)

OpenWA v0.2+ includes built-in migration API endpoints that leverage the **Dual-Database Architecture**:

```bash
# Step 1: Export all Data DB tables. -f keeps an error answer out of the file; a non-zero exit
#   status means the file is not a backup (see the note on the streamed export below).
curl -fsS 'http://localhost:2785/api/infra/export-data' \
  -H 'X-API-Key: YOUR_KEY' > data-backup.json

# Step 2: Change the database configuration
# Dashboard: Infrastructure > PostgreSQL + "Use Built-in PostgreSQL Container"; save, then
#   restart from the dashboard, which starts the container itself (skip Step 3).
# Or in the .env next to docker-compose.yml (compose does not forward POSTGRES_BUILTIN, so
#   name the host and set a real password):
#   DATABASE_TYPE=postgres
#   DATABASE_HOST=postgres
#   DATABASE_USERNAME=openwa
#   DATABASE_PASSWORD=<strong password>

# Step 3: Restart with the new configuration (.env route)
docker compose --profile postgres up -d

# Step 4: Import data to new database
curl -X POST 'http://localhost:2785/api/infra/import-data' \
  -H 'X-API-Key: YOUR_KEY' \
  -H 'Content-Type: application/json' \
  -d @data-backup.json
```

> [!IMPORTANT]
> Post the whole exported file, as the `-d @data-backup.json` above does. The import empties all 18
> migration tables before repopulating, so a hand-built body carrying only some keys restores the rest
> **empty**. The export also bounds the inline media it carries
> (`EXPORT_INLINE_MEDIA_BUDGET_BYTES`, 8 MiB by default); for a byte-exact copy including media, use
> `scripts/backup.sh`, which snapshots the database file itself.

> [!IMPORTANT]
> **The export is streamed, so its size does not have to fit in memory.** It is written while the
> rows are read, at the pace the client downloads, a batch of rows at a time. It is a point-in-time
> copy: every row comes from one snapshot of the database, taken when the export starts, and the
> gateway goes on working meanwhile. On SQLite with `SQLITE_JOURNAL_MODE=DELETE` that snapshot is a
> copy of the database file written beside it for the length of the download, so the data volume
> needs as much free space as the database, plus a tenth of it or 256 MiB, whichever is larger,
> left for the database to go on writing (`507` otherwise); in WAL mode, the default, the
> write-ahead log grows by what is written during the download instead, and the second write
> after it cuts the file back to 64 MiB. One export runs at a time, and one that has not finished
> after 60 minutes is ended.
>
> A failure after the download has started cannot answer with a status any more: the gateway resets
> the connection instead, and `curl` exits with a non-zero status (56 when the reset reaches it, 18
> through a proxy that ends the response short). Check that exit status, and check the file too,
> because a reset can be lost behind a proxy that buffers the response. A complete export ends with
> its last member:
>
> ```bash
> tail -c 80 data-backup.json   # ..."omittedInlineMedia":{"messages":0,"messageBatches":0}}
> ```
>
> Do not go on to Step 2 with a file that ends any other way. The import is not streamed: it parses
> the file whole, so compare the file's size with the limit in the next note before Step 2, while
> the old database is still the one in use.

> [!IMPORTANT]
> **The import is one request, bounded by the target's `BODY_SIZE_LIMIT`** (default `25mb`); a larger
> file is refused with `413`, as is one above half the in-flight body budget (twice `BODY_SIZE_LIMIT`
> at the default budget). Retrying does not help either way; raise the limit as below, which clears
> both because the default budget scales with it. Compare
> `ls -l data-backup.json` with that limit before Step 4. If the file is bigger, set `BODY_SIZE_LIMIT`
> on the target to at least its size (for example `50mb`) and restart, since the value is read at
> boot; put it back afterwards, because it applies to every route.
> An explicit `INFLIGHT_BODY_BUDGET_BYTES` must stay at least twice the file size, because one caller
> may hold only half of it; a body above that share is refused with `413`. `EXPORT_INLINE_MEDIA_BUDGET_BYTES`
> bounds inline media only, so a long text history can still pass the limit and needs the memory to
> parse it on the target.
>
> **Raising the limit does not make every backup restorable.** The import decodes the file to one
> string and parses it whole, which takes about 2.2 bytes of heap for every byte of a file all in
> ASCII. A file above the default `25mb` is therefore also checked against the memory the target has
> free, and refused with `413` `IMPORT_TOO_LARGE` before it is read when it is larger than the free
> heap divided by 2.5. Measured on a gateway started with a 1 GiB heap (`--max-old-space-size=1024`,
> close to what the default 2 GiB container gets), the limit its refusal named was about 411 MB: a
> 376 MB export (700,000 text messages) was restored and a 429 MB one was refused, where a 483 MB
> one ran the gateway out of memory before this check existed. Every such file is checked once more
> after it is read and before it is decoded, against the memory free by then, so a restore sent
> while another one is still arriving is weighed against what that one holds. One character outside
> Latin-1 anywhere in the file, an emoji or a typographic apostrophe, which a real WhatsApp history
> nearly always holds, makes the whole decoded string two bytes a character, so this second check
> weighs such a file against the free heap divided by 4: about 259 MB on that heap. There a 402 MB
> export all in ASCII was restored, and the same file with one emoji in it was refused instead of
> running the gateway out of memory as it did before this check; with an emoji in every message, a
> 246 MB export was restored and a 324 MB one was refused. Accented letters such as é or ñ are
> Latin-1 and cost no more than ASCII. No file above 536,870,888 bytes (512 MiB) can be restored
> through the API whatever the memory, because a string cannot be longer: with a 4 GiB heap a 536.6
> MB export (1,000,000 messages) was restored and a 644 MB one was refused.
> The limit weighs the heap alone, and resident memory is higher: the 402 MB restore all in ASCII
> peaked at about 1.9 GB of it. That is close to the 2 GiB memory limit that `docker-compose.yml`
> (`OPENWA_MEM_LIMIT`) and the Helm chart (`resources.limits.memory`) set by default, which the
> Chromium of every whatsapp-web.js session shares. In a container, stop those sessions or raise the
> limit before restoring hundreds of megabytes, or restore with `scripts/restore.sh`.
>
> Move a database whose export is larger with `scripts/backup.sh` and `scripts/restore.sh`, which
> work when both sides use the same database type; between types the import is the only way, and
> an export above the limit cannot be moved with it.
>
> **On a SQLite target the restore holds the data, not the gateway.** It writes on a connection of
> its own, 500 rows at a time (fewer where the rows keep media or event payloads inline) with turns of the event loop between them, so the gateway goes on
> answering `GET /api/health/live`, its websocket clients and its WhatsApp sessions. It still pauses
> briefly while it parses the posted backup, before the restore starts, and while the restore
> commits, both for longer on a larger backup. Every other read or write of the data database waits
> until the restore has committed or rolled back, and then sees the data from before it or after it,
> never a half state; a message that arrives meanwhile is stored once the restore has ended. That
> wait lasts as long as the restore: one to two minutes for 500,000 messages on the hosts measured.
> A PostgreSQL target does not hold the gateway. On either target, an integration instance created,
> updated, deleted or given a new secret through the API while the import runs waits until the import
> has ended and rebound its plugins, then acts on the instances the import left; one already under way
> when the import starts finishes first. A plugin config change that moves a host key to another
> origin waits for the restore to end before it strips the secrets of the instances that inherit it,
> and until it has, every read of that plugin's instances waits with it: its ingress routes, the
> dispatch of its events and its outbound requests. On PostgreSQL, a `PUT /api/plugins/:id/sessions`
> that takes a plugin off a session where it holds a taken-over chat waits for the restore to commit
> before it answers, at most `DATABASE_STATEMENT_TIMEOUT_MS`. When the restore outlasts that, the
> chats go back to the bot once the import commits, or at the next start of the gateway if the restore
> rolls back. Another gateway on the same PostgreSQL database holds none of
> its instance changes: one waits for the restore to commit, then acts on the restored rows, or answers
> `503` without writing anything when the restore outlasts `DATABASE_STATEMENT_TIMEOUT_MS`. Its plugin
> bindings stay as they were. Restart it to bind the restored instances, then check each plugin there
> against them (`GET /api/plugins/:id`) and remove what an instance the import dropped or disabled
> left, secrets included: its session with `PUT /api/plugins/:id/sessions`, that session's config with
> `PUT /api/plugins/:id/config/:sessionId` and `{"config": {}}`, and a session-wide instance's keys in
> the base config with `PUT /api/plugins/:id/config`.
> A request that carries a body waits with its body unread, ahead of the in-flight body
> budget, and goes on once the restore ends; one whose client left meanwhile is dropped. At most 256
> such requests wait at once; beyond that a request is refused with `503` and `Retry-After`, its body
> unread. Node still ends a request that is not complete within `REQUEST_TIMEOUT_MS` (300 s by
> default) with `408`, so on a restore that runs longer a client should send its write again.
>
> `GET /api/health/ready` keeps answering `200` while a SQLite restore runs: its database check reads
> no table, so the restore's lock does not make it wait, and a single-node gateway is neither taken
> out of rotation nor restarted in the middle of a restore. It still answers `503` while the gateway
> drains for shutdown and when a database does not answer.
>
> A stop rolls a SQLite restore back. Once the shutdown grace (`SHUTDOWN_DELAY_MS`, 3 s by default)
> has run out, the restore stops within its next 500 rows and the data stays as it was; the request
> is answered `503` with code `IMPORT_STOPPED`, so restore again once the gateway is back. A restore
> that ends within the grace completes. The restore is one transaction, so a gateway killed with
> SIGKILL during one also comes back with the data it had before.
>
> **On the Helm chart the liveness probe keeps answering during a restore**, so a long one is not
> restarted. When both sides use the same database type, a `scripts/backup.sh` archive can also be
> restored with `scripts/restore.sh`, with the StatefulSet scaled to 0, as
> [11 - Runbook: Restore from Backup](./11-operational-runbooks.md#runbook-restore-from-backup)
> shows for the chart.
>
> **Webhook, proxy, and plugin credentials do not travel by default.** Webhooks are restored without their `secret` and
> custom `headers`, so deliveries go unsigned until you set them again with
> `PUT /api/sessions/:sessionId/webhooks/:id`. A session `proxyUrl` keeps its host but loses its
> `user:pass`, so a proxy that needs authentication fails the session's next start until you re-enter
> it with `PATCH /api/sessions/:sessionId/proxy`.
> Plugin instance ingress `secret`, `verifyToken`, and `secret: true` `config` fields are redacted by
> default (if a plugin manifest or config schema is unavailable, `config` is omitted rather than
> exported unredacted), and restored redacted instances are saved disabled with freshly generated
> secrets until reconfigured. When migrating plugin credentials intentionally, pass
> `?includePluginSecrets=true` on `GET /api/infra/export-data` (or check the opt-in toggle in the
> dashboard export dialog), treat `data-backup.json` as a secret, and delete it after the import.

> [!NOTE]
> **Session statuses in the backup describe the source host.** An active status (`ready`,
> `initializing`, ...) is restored as `disconnected` (the import response counts them in a notice),
> so the migrated sessions are immediately startable - via `POST /api/sessions/:id/start`, or by
> the auto-start/takeover paths - without restarting the process. A session held by a live peer
> whose claim the import preserves keeps the backup's status.

> [!NOTE]
> **Dual-Database Architecture**
>
> OpenWA separates databases:
>
> - **Main DB** (`MAIN_DATABASE_TYPE=sqlite` by default, or opt-in `postgres` for HA): API keys, browser sessions, audit logs, and shared plugin registry/KV tables - not included in the data-DB export/import routes
> - **Data DB** (Pluggable: `sqlite` or `postgres`): Sessions, webhooks, messages, and integration tables - this is what gets migrated
>
> See [05 - Database Design: Dual-Database Architecture](./05-database-design.md#dual-database-architecture)

**Export Response Example:**

```json
{
  "exportedAt": "2026-02-05T02:30:00.000Z",
  "dataDbType": "sqlite",
  "tables": {
    "sessions": [...],
    "webhooks": [...],
    "messages": [...],
    "messageBatches": [...],
    "messageBatchResults": [...],
    "templates": [...],
    "baileysStoredMessages": [...],
    "lidMappings": [...],
    "chatStates": [...],
    "pluginInstances": [...],
    "conversationMappings": [...],
    "ingressEvents": [...],
    "webhookDeliveryFailures": [...],
    "webhookOutboxEvents": [...],
    "integrationDeliveryFailures": [...],
    "statusUpdates": [...],
    "automationRules": [...],
    "pacingChatSpellings": [...]
  },
  "counts": {
    "sessions": 5,
    "webhooks": 12,
    "messages": 1500,
    "messageBatches": 3,
    "messageBatchResults": 45,
    "templates": 4,
    "baileysStoredMessages": 0,
    "lidMappings": 87,
    "chatStates": 24,
    "pluginInstances": 2,
    "conversationMappings": 31,
    "ingressEvents": 12,
    "webhookDeliveryFailures": 0,
    "webhookOutboxEvents": 0,
    "integrationDeliveryFailures": 0,
    "statusUpdates": 19,
    "automationRules": 7,
    "pacingChatSpellings": 3
  },
  "skippedTables": []
}
```

> [!NOTE]
> `skippedTables` lists optional tables absent from an older schema; the import tolerates them.

> [!NOTE]
> **Timestamps travel as UTC.** Every stamp in the archive is UTC. A PostgreSQL-made archive writes each
> as ISO 8601 with an explicit `Z`; a SQLite-made one keeps SQLite's own text for the created and updated
> columns (`YYYY-MM-DD HH:MM:SS`, sometimes with `.SSS`, no zone, still UTC) and ISO 8601 with `Z` for
> the others. Both dialects store either form as the same instant, so an archive moves between SQLite
> and PostgreSQL in either direction without shifting and a repeated restore is a no-op. On PostgreSQL
> that is the connection's UTC pin ([05 - Database Design](./05-database-design.md#timestamps-on-postgresql-are-utc)),
> not a property of the host: a gateway restoring under `TZ=Asia/Jakarta` writes the same rows as one on UTC.
> An archive taken by 0.23.5 or earlier from a PostgreSQL gateway that ran off UTC carries that host's
> offset in its `DEFAULT now()` stamps, and one more offset in every stamp for each restore the table
> had been through; read the 0.23.6 upgrade notes in `CHANGELOG.md` before restoring one.

### Storage Migration (Local ↔ S3/MinIO)

OpenWA v0.2+ supports migrating media files between storage backends:

On an S3/MinIO backend, confirm `GET /api/infra/status` reports `storage.s3Available: true` before the
export (S3 to Local) and before the import (Local to S3). Until the bucket has been reachable once since
boot, these routes answer `503` instead of running against the local fallback directory. `s3Available`
does not go back to `false` until a restart, so it shows the bucket came up, not that it is still up: an
outage after that makes the count and the export fail with `500`, and the import answer `imported: false`
with the entries counted in `failed`.

Check the import caps before the switch. The import counts every byte it extracts from the archive and
stops before it would write past `STORAGE_IMPORT_MAX_TOTAL_BYTES` (default `10737418240`, 10 GiB), or
past `STORAGE_IMPORT_MAX_ENTRIES` files (default `100000`), so when Step 1's `sizeBytes` or `count` is
larger, set a higher value in the `.env` with the Step 3 changes. Compose passes `.env` values to the
container only when it creates it, so the Step 4 `docker compose up -d` applies the value and a
dashboard restart, which reuses the container, does not: on the dashboard route run
`docker compose up -d` before Step 5, or set the value in `data/.env.generated` instead, which every
restart reads (under compose it lives in the `openwa-data` volume, so edit it through
`docker compose exec openwa-api`). The import also stops at any single file above
`STORAGE_IMPORT_MAX_BYTES` (default `209715200`, 200 MiB). It holds each file in memory, about twice its
size at peak, so raise that cap only while `OPENWA_MEM_LIMIT` (default `2g`) leaves that much headroom
beside the running sessions, or the container can be killed mid-import. The export logs a warning for
each of these three caps the archive is above, measured against the lower of this deployment's value and
the shipped default, so a warning whose "this deployment" value is already above the archive's figure
needs no change on this gateway. An aborted import keeps what it wrote, and a re-run under the same caps
stops at the same file, so raise the matching setting on the destination as above (`.env` plus
`docker compose up -d`, or `data/.env.generated` plus a restart) before re-running Step 5.

```bash
# Step 1: Check current storage file count
curl -s 'http://localhost:2785/api/infra/storage/files/count' \
  -H 'X-API-Key: YOUR_KEY'
# Response: { "storageType": "local", "count": 150, "sizeBytes": 15000000 }
# Compare sizeBytes with STORAGE_IMPORT_MAX_TOTAL_BYTES and count with STORAGE_IMPORT_MAX_ENTRIES
# (see above) before Step 3.

# Step 2: Export all files as tar.gz
curl -s 'http://localhost:2785/api/infra/storage/export' \
  -H 'X-API-Key: YOUR_KEY'
# Response: { "message": "Storage export completed", "download": "data/exports/storage-export-xxx.tar.gz" }
# The archive is auto-removed after STORAGE_EXPORT_TTL_MS (default 1h), so re-import it before then.
# It is written under data/ so it survives the restart in Step 4 and stays import-able.
# Before Step 3, check `docker compose logs openwa-api` for an "Export contains" warning: one about
#   the per-entry import limit means raising STORAGE_IMPORT_MAX_BYTES with the Step 3 changes,
#   unless its "this deployment" value is already above the file's size.

# Step 3: Change the storage configuration
# Dashboard: Infrastructure > Amazon S3 + "Use Built-in MinIO Container"; save, then
#   restart from the dashboard, which starts the container itself (skip Step 4).
# Or in the .env next to docker-compose.yml (compose does not forward MINIO_BUILTIN, so
#   name the endpoint and set real keys):
#   STORAGE_TYPE=s3
#   S3_ENDPOINT=http://minio:9000
#   S3_ACCESS_KEY_ID=<user>
#   S3_SECRET_ACCESS_KEY=<strong password>
# For external S3, set STORAGE_TYPE=s3, S3_BUCKET, S3_REGION and that store's keys instead
#   (S3_ENDPOINT only for an S3-compatible store), and drop --profile minio in Step 4.

# Step 4: Restart with the new configuration (.env route)
docker compose --profile minio up -d

# Step 5: Import files to new storage
curl -X POST 'http://localhost:2785/api/infra/storage/import' \
  -H 'X-API-Key: YOUR_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"filePath": "data/exports/storage-export-xxx.tar.gz"}'

# Step 6 (Local to S3): clean up STORAGE_LOCAL_PATH. On S3 the store still reads that directory as its
#   fallback: what is left there is listed, served when the bucket has no copy, and archived by
#   scripts/backup.sh. Media written between Step 2 and Step 4, and any file whose import failed, live
#   there alone, so never empty it outright. Once Step 5 answers "failed": 0, stop the sessions and
#   run Steps 2 and 5 again: on S3 the export reads the local directory too, so this copies what only
#   it held into the bucket. When that import also answers "failed": 0, move the directory's contents
#   aside (keep the directory: writes land there while the bucket is down). Or delete only the local
#   files whose key the bucket already holds.
```

| Scenario                     | Support | Method                   |
| ---------------------------- | ------- | ------------------------ |
| Local → Built-in MinIO       | ✅      | Export → Config → Import |
| Local → External S3          | ✅      | Export → Config → Import |
| Built-in MinIO → External S3 | ✅      | Export → Config → Import |
| S3 → Local                   | ✅      | Export → Config → Import |

The built-in storage (the compose `minio` profile and the dashboard's built-in option) runs
`pgsty/silo`, a maintained MinIO fork, on the same `openwa_minio-data` volume. An `openwa-minio`
container keeps the image it was created from (the older `minio/minio`, or an earlier `pgsty/silo`
release) until it is recreated: on the
compose route run `docker compose --profile minio pull minio && docker compose --profile minio up -d minio`;
for the dashboard built-in run `docker rm -f openwa-minio`, then restart OpenWA or re-save the
built-in storage. The recreated dashboard built-in container publishes no host ports: the older one
published the S3 API and console on `127.0.0.1:9000` and `127.0.0.1:9001`, and OpenWA reaches the new
one over the Docker network alone. For host access to either, run storage through the compose `minio`
profile, which still publishes both on loopback. The compose `minio` service no longer starts without `S3_ACCESS_KEY_ID` and
`S3_SECRET_ACCESS_KEY` in the `.env` next to `docker-compose.yml`: a container that ran with neither
set used `minioadmin`/`minioadmin`, so set them to the pair OpenWA uses before recreating it. If
OpenWA uses the dashboard built-in storage, drop the `minio`/`full` profile and take the dashboard
route instead. The volume and its media are kept either way.

### Redis Migration (Cache)

Redis in OpenWA holds only **ephemeral** state: BullMQ jobs (see below), and — when `REDIS_ENABLED` — the rate-limit hit counters. No request reads the cache, so there is nothing to migrate.

**No migration API needed** - just change configuration:

```bash
# Switch from built-in to external Redis
REDIS_ENABLED=true
REDIS_BUILTIN=false      # Do not start the bundled container
REDIS_HOST=your-redis-host.com
REDIS_PORT=6379
REDIS_USERNAME=optional
REDIS_PASSWORD=optional
REDIS_TLS=false          # true for a managed Redis that requires TLS
```

> Setting `REDIS_BUILTIN` in `.env` **pins** it: the env value wins, and it decides only whether
> OpenWA starts the bundled container at boot. `true` starts it at every boot while Redis is in use
> and `REDIS_HOST` is not pinned elsewhere, even after the dashboard saved an external host;
> `false` never starts it. Which Redis the app uses
> follows `REDIS_HOST`, as the dashboard writes it. That is the right trade for a deployment
> whose configuration lives in `.env` — but if you manage datastores from the dashboard, leave the
> key unset (as the shipped templates do) and set only the connection details above. The same holds
> for `POSTGRES_BUILTIN` and `MINIO_BUILTIN`.
>
> This applies to a bare-metal install that reads the project `.env`. Compose does not forward
> `REDIS_BUILTIN` (nor `POSTGRES_BUILTIN` or `MINIO_BUILTIN`), so on compose clear "Use Built-in Redis
> Container" in Dashboard > Infrastructure (or set `REDIS_BUILTIN=false` in `data/.env.generated`), and
> put only the forwarded `REDIS_ENABLED`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_USERNAME`,
> `REDIS_PASSWORD`, `REDIS_TLS`, `REDIS_CONNECT_TIMEOUT_MS` and `REDIS_CACHE_DB` in the `.env` next
> to `docker-compose.yml`.

| Scenario                  | Support | Notes                              |
| ------------------------- | ------- | ---------------------------------- |
| Built-in → External Redis | ✅      | Config change only                 |
| External → Built-in Redis | ✅      | Config change only                 |
| Enable → Disable Redis    | ✅      | Cache no-ops (no request reads it) |
| Disable → Enable Redis    | ✅      | Config change only                 |

### BullMQ Migration (Queue System)

BullMQ stores job data in Redis. When switching Redis instances, pending jobs may be lost.

**Best Practice - Drain Queue Before Switching:**

```bash
# Step 1: Read both queues' depth from Bull Board's JSON route. Bull Board takes an ADMIN key only in
# a request header (X-API-Key or Authorization: Bearer), never in the URL, so a plain browser tab on
# /api/admin/queues gets 401; open the HTML board through a reverse proxy or client that adds one.
curl -s 'http://localhost:2785/api/admin/queues/api/queues' \
  -H 'X-API-Key: ADMIN_KEY' | jq '.queues[] | {name, waiting: .counts.waiting, active: .counts.active, delayed: .counts.delayed}'

# Step 2: Wait until waiting, active and delayed are 0 for both webhook-queue and ingress-queue
# (there is no MESSAGE queue). /api/infra/status is a shortcut for the webhook queue only: it does
# not count ingress-queue, and it reports zeros when Redis is unreachable.
curl -s 'http://localhost:2785/api/infra/status' \
  -H 'X-API-Key: ADMIN_KEY' | jq '.queue.webhooks.pending'
# Wait for: 0

# Step 3: Change Redis configuration
REDIS_HOST=new-redis-host.com

# Step 4: Restart application
docker compose up -d
```

| Scenario                  | Support | Notes             |
| ------------------------- | ------- | ----------------- |
| Queue Disabled → Enabled  | ✅      | Config change     |
| Queue Enabled → Disabled  | ⚠️      | Drain queue first |
| Built-in → External Redis | ⚠️      | Drain queue first |

> [!WARNING]
> **Job Loss Prevention**: Always ensure the `webhook-queue` and `ingress-queue` queues are empty before switching Redis instances (there is no MESSAGE queue). Check both with the header-authenticated Bull Board JSON route in Step 1; the `/api/admin/queues` board needs an ADMIN key in the `X-API-Key` header or as an `Authorization: Bearer` token (never in the URL), so a browser reaches it only through a reverse proxy that adds one.

### Infrastructure Migration Summary

| Component    | Migration Method     | API Endpoint                                             |
| ------------ | -------------------- | -------------------------------------------------------- |
| **Database** | Export/Import JSON   | `/api/infra/export-data`, `/api/infra/import-data`       |
| **Storage**  | Export/Import tar.gz | `/api/infra/storage/export`, `/api/infra/storage/import` |
| **Redis**    | Config change only   | N/A (no request reads the cache)                         |
| **BullMQ**   | Drain then config    | N/A (wait for empty queues)                              |

### Migration Script (Legacy)

> **Note:** This is an illustrative standalone script, not a shipped one — there is no
> `scripts/migrate-sqlite-to-postgres.ts` in the repo. Save it locally before running it, and prefer
> the export/import API above, which always covers the full table set. The script copies only the
> tables named in its `migrationOrder`, which mirrors `EXPORT_TABLES` in
> `src/modules/infra/export-tables.ts` as of this release; a table added later is skipped silently.
>
> It uses the standalone `sqlite3` npm package, which is no longer part of
> OpenWA's dependencies (the app itself uses `better-sqlite3`). Install it ad hoc before running:
> `npm install --no-save sqlite3`.
>
> The `SQLITE_PATH` / `DATABASE_URL` variables below are inputs to this standalone script only —
> they are **not** OpenWA configuration. The application itself reads `DATABASE_TYPE` plus
> `DATABASE_NAME` / `DATABASE_HOST` / `DATABASE_PORT` / `DATABASE_USERNAME` / `DATABASE_PASSWORD`
> (see `src/config/configuration.ts`).

```typescript
// migrate-sqlite-to-postgres.ts — illustrative, not shipped in the repo

import { DataSource } from 'typeorm';
import * as sqlite3 from 'sqlite3';
import { Client } from 'pg';

interface MigrationConfig {
  sqlitePath: string;
  postgresUrl: string;
  batchSize: number;
}

interface MigrationResult {
  table: string;
  rowsMigrated: number;
  duration: number;
  errors: string[];
}

async function migrateSqliteToPostgres(config: MigrationConfig): Promise<MigrationResult[]> {
  const results: MigrationResult[] = [];

  // 1. Connect to both databases
  console.log('🔌 Connecting to databases...');

  const sqliteDb = new sqlite3.Database(config.sqlitePath);
  const pgClient = new Client({ connectionString: config.postgresUrl });
  await pgClient.connect();

  // 2. Get list of tables
  const tables = await getSqliteTables(sqliteDb);
  console.log(`📋 Found ${tables.length} tables to migrate`);

  // 3. Migration order (respect foreign keys). Data-DB tables only: the Main DB
  //    (api_keys, audit_logs, browser_sessions, plugin_registry, plugin_kv) defaults to
  //    local SQLite and is migrated separately via `migrate:main-to-postgres`
  //    (`node --run migrate:main-to-postgres:prod`) when moving to opt-in
  //    MAIN_DATABASE_TYPE=postgres.
  const migrationOrder = [
    'sessions',
    'webhooks',
    'messages',
    'message_batches',
    'message_batch_results',
    'templates',
    'baileys_stored_messages',
    'lid_mappings',
    'chat_states',
    'plugin_instances',
    'conversation_mappings',
    'ingress_events',
    'webhook_delivery_failures',
    'webhook_outbox_events',
    'integration_delivery_failures',
    'status_updates',
    // ON DELETE CASCADE FK to sessions, so they must follow them.
    'automation_rules',
    'pacing_chat_spellings',
  ];

  // 4. Migrate each table
  for (const table of migrationOrder) {
    if (!tables.includes(table)) continue;

    const startTime = Date.now();
    const result = await migrateTable(sqliteDb, pgClient, table, config.batchSize);
    result.duration = Date.now() - startTime;
    results.push(result);

    console.log(`✅ ${table}: ${result.rowsMigrated} rows in ${result.duration}ms`);
  }

  // 5. Reset sequences
  await resetPostgresSequences(pgClient, migrationOrder);

  // 6. Cleanup
  sqliteDb.close();
  await pgClient.end();

  return results;
}

async function migrateTable(
  sqlite: sqlite3.Database,
  pg: Client,
  table: string,
  batchSize: number,
): Promise<MigrationResult> {
  const result: MigrationResult = {
    table,
    rowsMigrated: 0,
    duration: 0,
    errors: [],
  };

  return new Promise(resolve => {
    let offset = 0;

    const processBatch = () => {
      sqlite.all(`SELECT * FROM ${table} LIMIT ${batchSize} OFFSET ${offset}`, async (err, rows: any[]) => {
        if (err) {
          result.errors.push(err.message);
          resolve(result);
          return;
        }

        if (rows.length === 0) {
          resolve(result);
          return;
        }

        // Insert into PostgreSQL
        for (const row of rows) {
          try {
            // Entity columns are camelCase (e.g. sessionId); PostgreSQL folds unquoted
            // identifiers to lowercase, so they must be quoted or the INSERT fails.
            const columns = Object.keys(row).map(column => `"${column}"`);
            const values = Object.values(row);
            const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');

            await pg.query(
              `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})
                 ON CONFLICT DO NOTHING`,
              values,
            );
            result.rowsMigrated++;
          } catch (insertErr: any) {
            result.errors.push(`Row error: ${insertErr.message}`);
          }
        }

        offset += batchSize;
        processBatch();
      });
    };

    processBatch();
  });
}

async function resetPostgresSequences(pg: Client, tables: string[]): Promise<void> {
  for (const table of tables) {
    try {
      await pg.query(`
        SELECT setval(
          pg_get_serial_sequence('${table}', 'id'),
          COALESCE((SELECT MAX(id) FROM ${table}), 0) + 1,
          false
        )
      `);
    } catch (err) {
      // Table might not have serial id
    }
  }
}

function getSqliteTables(db: sqlite3.Database): Promise<string[]> {
  return new Promise((resolve, reject) => {
    db.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'", (err, rows: any[]) => {
      if (err) reject(err);
      else resolve(rows.map(r => r.name));
    });
  });
}

// CLI Entry point
const config: MigrationConfig = {
  sqlitePath: process.env.SQLITE_PATH || './data/openwa.sqlite',
  postgresUrl: process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/openwa',
  batchSize: parseInt(process.env.BATCH_SIZE || '1000'),
};

migrateSqliteToPostgres(config)
  .then(results => {
    console.log('\n📊 Migration Summary:');
    console.table(
      results.map(r => ({
        Table: r.table,
        Rows: r.rowsMigrated,
        'Time (ms)': r.duration,
        Errors: r.errors.length,
      })),
    );
  })
  .catch(console.error);
```

### Step-by-Step Migration

This flow runs the legacy script on the host, so the host must be able to read the SQLite file and
reach the PostgreSQL server. The shipped production compose file allows neither: its SQLite file lives
in the `openwa-data` volume, and the built-in `postgres` service publishes no host port. Use the
API-based migration above there. What follows moves `docker-compose.dev.yml` (which bind-mounts
`./data`) to a PostgreSQL server of your own: add `-f docker-compose.dev.yml` to each `docker compose`
command. On a bare-metal install, stop and start the process where it says `docker compose`.

```bash
# Step 1: Stop OpenWA
docker compose down

# Step 2: Backup current data (both databases + session auth + media)
./scripts/backup.sh

# Step 3: Point OpenWA at PostgreSQL in the project's .env. docker-compose.dev.yml forwards these
#         keys to the app, and a bare-metal start reads the file itself. DATABASE_HOST is the
#         address the APP connects to, so never localhost for a container.
#   DATABASE_TYPE=postgres
#   DATABASE_HOST=db.example.com
#   DATABASE_PORT=5432
#   DATABASE_NAME=openwa
#   DATABASE_USERNAME=openwa
#   DATABASE_PASSWORD=<strong password>
#   DATABASE_SYNCHRONIZE=false   # docker-compose.dev.yml defaults it to true

# Step 4: Start OpenWA once so its migrations create the schema the script writes into, then stop it
docker compose up -d
curl http://localhost:2785/api/health   # repeat until it answers
docker compose down

# Step 5: Copy the rows. Save the "Migration Script (Legacy)" example above as
#         migrate-sqlite-to-postgres.ts first; it is not shipped in the repo. SQLITE_PATH and
#         DATABASE_URL are inputs to the script only.
export DATABASE_URL='postgresql://openwa:<strong password>@db.example.com:5432/openwa'
SQLITE_PATH=./data/openwa.sqlite npx ts-node migrate-sqlite-to-postgres.ts

# Step 6: Verify migration
psql "$DATABASE_URL" -c "SELECT COUNT(*) FROM sessions;"
psql "$DATABASE_URL" -c "SELECT COUNT(*) FROM messages;"

# Step 7: Start with PostgreSQL
docker compose up -d

# Step 8: Verify functionality
curl http://localhost:2785/api/health
```

### Verification Queries

```sql
-- Compare row counts
-- Run on both SQLite and PostgreSQL. Data DB only: the Main DB (api_keys, audit_logs,
-- browser_sessions, plugin_registry, plugin_kv) defaults to local SQLite and is migrated
-- separately via `migrate:main-to-postgres` (`node --run migrate:main-to-postgres:prod`)
-- when moving to opt-in MAIN_DATABASE_TYPE=postgres.

-- Sessions
SELECT 'sessions' as table_name, COUNT(*) as count FROM sessions
UNION ALL
SELECT 'messages', COUNT(*) FROM messages
UNION ALL
SELECT 'message_batches', COUNT(*) FROM message_batches
UNION ALL
SELECT 'webhooks', COUNT(*) FROM webhooks;

-- Verify foreign key integrity (entity columns are camelCase — quote them)
SELECT m.id, m."sessionId"
FROM messages m
LEFT JOIN sessions s ON m."sessionId" = s.id
WHERE s.id IS NULL;

-- Check for data integrity
SELECT "sessionId", COUNT(*) as msg_count
FROM messages
GROUP BY "sessionId"
ORDER BY msg_count DESC
LIMIT 10;
```

## 14.4 Session Auth State Transfer

### Understanding Session Auth

```
whatsapp-web.js (LocalAuth) — SESSION_DATA_PATH, default ./data/sessions
./data/sessions/
├── session-{sessionId}/
│   ├── Default/
│   │   ├── IndexedDB/
│   │   ├── Local Storage/
│   │   └── Session Storage/
│   └── ... (Chrome profile data)

Baileys — BAILEYS_AUTH_DIR, default ./data/baileys
./data/baileys/
└── {sessionId}/            # multi-file auth state
```

> [!IMPORTANT]
> **Directories are keyed by the session id**, the same UUID the API addresses a session by
> (`/api/sessions/{sessionId}`): the on-disk profile is `session-<id>` (whatsapp-web.js) or `<id>`
> (Baileys). Up to 0.23.4 they were keyed by the session NAME; 0.23.5 renames them onto the id at
> first boot, so a directory copied off an older install still carries a name and has to be renamed
> to the target's session id by hand.

### Transfer Methods

#### Method 1: Direct File Copy (Server to Server)

Moves the auth profile only. The session's database record is created separately — either by
`POST /api/sessions` on the target, or with the infra export/import of Method 2. Copying rows
between SQLite files by hand is not supported: the `sessions` table carries columns the copy would
have to reproduce exactly, and a mismatch corrupts the row.

The profile directory is named after the session id, and a session created with `POST /api/sessions`
on the target gets a **new** id, so the copy below renames the directory as it lands. Method 2
carries the ids over unchanged and needs no rename.

Under the shipped compose the data directory lives in a named Docker volume
(`openwa-data:/app/data`), not a host bind mount, so the profile is copied through the container
with `docker compose cp` rather than straight off the host filesystem. `APP_DIR` is the directory
holding `docker-compose.yml` on each server; `OLD_ID` and `NEW_ID` are the session ids on the source
and the target (`GET /api/sessions` on each).

```bash
APP_DIR=/srv/openwa            # docker compose project directory on both hosts
OLD_ID=3f1c...                 # id on the source host
NEW_ID=9a2e...                 # id of the session created on the target host

# 1. Stop the app on both hosts. Use `stop`, not `down`: a running engine holds the profile open,
#    but `down` removes the container that step 2 copies through.
ssh old-server "cd $APP_DIR && docker compose stop openwa-api"
ssh new-server "cd $APP_DIR && docker compose stop openwa-api"

# 2. Copy the auth profile out of the source container, to the target host, and back in.
#    whatsapp-web.js: /app/data/sessions/session-<id>.
#    Baileys:         /app/data/baileys/<id> (no "session-" prefix).
#    rsync refuses two remote ends, so the copy goes through this workstation in two hops.
ssh old-server "cd $APP_DIR && docker compose cp \
    openwa-api:/app/data/sessions/session-$OLD_ID ./session-$OLD_ID"
rsync -avz --progress "old-server:$APP_DIR/session-$OLD_ID/" "./session-$OLD_ID/"
rsync -avz --progress "./session-$OLD_ID/" "new-server:$APP_DIR/session-$NEW_ID/"
ssh new-server "cd $APP_DIR && docker compose cp \
    ./session-$NEW_ID openwa-api:/app/data/sessions/session-$NEW_ID"

# 3. Start the target back up.
ssh new-server "cd $APP_DIR && docker compose start openwa-api"
```

Delete the staging copies (`$APP_DIR/session-$OLD_ID` and `$APP_DIR/session-$NEW_ID` on the hosts, and
`./session-$OLD_ID` on the workstation) afterwards — they hold
live WhatsApp credentials.

#### Method 2: Records via the Infra API + auth state by file copy

There is **no per-session export/import endpoint** — the session controller exposes only lifecycle and
chat operations. What ships is a whole-Data-DB export at `/api/infra/export-data` and
`/api/infra/import-data` (see [14.3](#143-database-migration-sqlite--postgresql)); it carries the session
_records_, not the on-disk authentication state. A server-to-server move is therefore two steps:

```bash
# 1. Move the Data DB records (sessions, webhooks, messages, …)
curl -fsS 'http://old-server:2785/api/infra/export-data' \
  -H 'X-API-Key: OLD_KEY' > data-backup.json

curl -X POST 'http://new-server:2785/api/infra/import-data' \
  -H 'X-API-Key: NEW_KEY' \
  -H 'Content-Type: application/json' \
  -d @data-backup.json

# 2. Move the engine auth state with both instances stopped. The import preserves session ids, so
#    the directories transfer as they are, with no rename.
#    OLD_DIR/NEW_DIR are each host's OpenWA working directory; SESSION_DATA_PATH defaults to
#    ./data/sessions and BAILEYS_AUTH_DIR to ./data/baileys, relative to it. The production
#    docker-compose.yml keeps /app/data in the named volume `openwa_openwa-data` rather than on the
#    host, so on that layout copy through the container (`docker cp`) instead of a host path.
rsync -avz "old-server:${OLD_DIR}/data/sessions/" "${NEW_DIR}/data/sessions/"
rsync -avz "old-server:${OLD_DIR}/data/baileys/" "${NEW_DIR}/data/baileys/"   # Baileys sessions only
```

Sessions whose auth directory is not copied arrive as records only and must be re-paired by scanning a
fresh QR code.

## 14.5 Version Upgrade Guide

### Upgrade Matrix

OpenWA is pre-1.0 — every release to date is on the `0.x` line. Under the project's SemVer 0.x policy a
breaking change, or anything the CHANGELOG files under **Upgrade notes (behavior changes)**, bumps the
**minor** (`0.10.x` → `0.11.0`) and everything else is a patch, so a minor bump is the
one that warrants reading the release notes closely. The rule holds from `0.24.0`: earlier patches did not
always follow it (`0.23.3` and `0.23.5` to `0.23.7` carried Upgrade notes; section 15.2 of docs/15 lists
every exception), so an upgrade across one of them needs its CHANGELOG notes read.

| From                  | To                  | Migration Type                                                   | Downtime  |
| --------------------- | ------------------- | ---------------------------------------------------------------- | --------- |
| `0.x.y`               | `0.x.z` (patch)     | Pending migrations only                                          | < 5 min   |
| `0.x.y`               | `0.(x+1).0` (minor) | Pending migrations + review the breaking notes and Upgrade notes | 5-15 min  |
| Several releases back | Current             | Same — the migration chain replays in order                      | 10-15 min |

Upgrades are cumulative: migrations apply in order from wherever the schema currently sits, so jumping
straight to the current release is supported. There is no required intermediate stop — but read every
intervening `CHANGELOG.md` entry, because behavior changes are not replayed by migrations.

Schema migrations run automatically at boot on both connections. The **data** connection always runs
them on PostgreSQL, and on SQLite unless `DATABASE_SYNCHRONIZE=true` puts the data store in synchronize
mode. The Main (auth/audit) connection runs its own `migrations-main/` chain at every boot. The chain is
idempotent, so a `main.sqlite` that an earlier release built with synchronize is adopted in place (rows
kept, missing columns added, the ledger written). `MAIN_DATABASE_SYNCHRONIZE=true` only adds a
synchronize pass after the chain. Run the main chain by hand with `npm run migration:run:main` on a
source checkout, or `docker compose run --rm openwa-api node --run migration:run:main:prod` in the image.

### Upgrade Steps

```bash
#!/bin/bash
# upgrade.sh — same shape for a patch or a minor
set -e

# Started with docker-compose.dev.yml (the README Quick Start)? Add `-f docker-compose.dev.yml` to
# every docker compose command in this script, in the migration block right after it, and in 14.6
# Rollback Procedures, and write `openwa` wherever a command names the `openwa-api` service. Do NOT
# carry the flag up to the `--profile postgres` commands in 14.3: postgres exists only in the
# production compose file.

# 1. Backup: both databases + session auth + media + plugin state. Take it in the running container,
#    where the data is mounted, and copy the archive to ./backups, as 11 - Runbook: Database Backup
#    does. A host run of ./scripts/backup.sh archives ./data in the checkout, which the production
#    compose never reads. docker exec and docker cp name the container, openwa-api under both compose
#    files, so these lines keep that name and take no -f flag. An older image may not be able to run
#    this step: see Known Upgrade Hazards below.
mkdir -p ./backups
docker exec -e BACKUP_DIR=/app/data/backups -e TMPDIR=/app/data/backups openwa-api ./scripts/backup.sh
docker cp openwa-api:/app/data/backups/. ./backups/
docker exec openwa-api sh -c 'rm -f /app/data/backups/openwa-backup-*.tar.gz'   # the copy off the volume is the backup

# 2. Stop the current version
docker compose down

# 3. Move to the new version
#    The repo's compose file BUILDS the API image from source:
git pull && docker compose up -d --build
#    Deployments pinned to a published image instead (ghcr.io/rmyndharis/openwa:<version>)
#    bump the tag and bring the compose file up to the release (git pull for the repo checkout),
#    then: docker compose pull openwa-api && docker compose up -d --no-build

# 4. Wait for health — every route lives under the /api prefix
for i in {1..30}; do
  if curl -sf http://localhost:2785/api/health > /dev/null; then
    echo "✅ Health check passed"
    break
  fi
  sleep 2
done

# 5. Confirm the running version (`version` is only included for an authenticated request)
curl -s -H "X-API-Key: $API_KEY" http://localhost:2785/api/health | jq '.version'

# 6. Verify sessions came back
curl -s -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/sessions | jq '.[] | {id, name, status}'
```

> [!NOTE]
> `GET /api/sessions` returns a bare array — responses carry no `{success, data}` envelope, so filter with
> `jq '.[]'`, never `jq '.data[]'`.

Migrations can also be run explicitly against a stopped app — useful when a long index build would
outlast an orchestrator's liveness grace:

```bash
docker compose run --rm openwa-api node --run migration:run:prod
```

> [!WARNING]
> Use `node --run migration:run:prod` inside the production image. Plain `npm run migration:run` needs `ts-node` and
> the TypeScript sources, and the released image strips global `npm` and holds the compiled `dist/` only. The same
> holds for the main chain: use `node --run migration:run:main:prod`, not `npm run migration:run:main`.

On PostgreSQL the boot migrations run in one transaction, so an index build on a large table holds back
writes to that table until the whole chain commits. On the Helm chart a boot that outlasts the startup
probe (about 295 s by default; `startupProbe.failureThreshold` in the chart's values raises it) is killed,
which rolls the build back and starts it again from nothing. Run the
command above first, in a one-off container of the new image on the same database (a Kubernetes `Job` on
Helm); the pods then find nothing to build. To avoid the write lock as well, build the index beforehand
with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` under the same name and columns, and the migration skips
it. A concurrent build that fails leaves an INVALID index under that name, which the migration also
skips: check `pg_index.indisvalid` and drop the invalid index before building it again.

> [!NOTE]
> **Enabling `match=contains`.** `SEARCH_CONTAINS_ENABLED=true` (off by default) makes `GET /api/search`
> and the `MessageSearch` MCP tool accept `match=contains`. No migration builds its index: the search
> provider does, only once the HTTP listener is up, so the build never keeps a pod from its startup probe.
> On SQLite it adds the `messages_trgm` trigram table, about three times the message text (289 MB and a
> 9.4 s backfill on a synthetic million messages), backfilled in batches that yield to the event loop.
> On PostgreSQL it creates the `pg_trgm` and `unaccent` extensions when the role may, and builds the
> `idx_messages_body_trgm` GIN index with `CREATE INDEX CONCURRENTLY`, so writes go on (76 MB on 300,000
> messages, next to 30 MB for the word index); one replica builds while the others wait. `match=contains`
> answers `501` until the index is ready. Turning the setting off later keeps the index and its upkeep;
> [26.9](./26-global-search.md#269-enabling-matchcontains) lists the statements that drop it.

### Upgrading to `0.39.0` (HA Placement & Main-DB Migration)

OpenWA `0.39.0` adds migration `1792700000000-AddSessionPairedNode` on the `data` connection, which adds nullable `pairedNodeId` (`varchar(190)`) and `pairedNodeUrl` (`varchar(2048)`) columns to `sessions` for credential-aware HA placement. Existing rows start with `NULL` and populate automatically on `READY`.

If you are moving an existing SQLite `main.sqlite` deployment onto `MAIN_DATABASE_TYPE=postgres`, run the idempotent migration helper while OpenWA is stopped (before booting with `MAIN_DATABASE_TYPE=postgres`) and keep the exact same `API_KEY_PEPPER`:

```bash
# Source install
MAIN_DATABASE_TYPE=postgres npm run migrate:main-to-postgres

# Container image / production build
docker compose run --rm --no-deps -e MAIN_DATABASE_TYPE=postgres openwa-api \
  node --run migrate:main-to-postgres:prod

# Optional source path overrides (defaults: MAIN_SQLITE_PATH or ./data/main.sqlite; PLUGIN_STATE_DIR or ./data)
node dist/database/migrate-main-sqlite-to-postgres.js \
  --sqlite /app/data/main.sqlite \
  --data-dir /app/data
```

The helper inserts `api_keys`, `audit_logs`, `plugin_registry`, and `plugin_kv` using `ON CONFLICT DO NOTHING`, so it is safe to re-run, and preserves API key hashes verbatim when `API_KEY_PEPPER` is unchanged.

### Known Upgrade Hazards

| Release  | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `next`   | Data-DB migration `AddSessionPairedCredential1792900000000` adds nullable `pairedCredential` (`varchar(64)`) and `pairedCredentialAt` (`timestamp` on PostgreSQL, `text` on SQLite) columns to `sessions`; a node whose local credentials differ from the set recorded at the session's last `READY` (or an untokened `whatsapp-web.js` profile against a current record) skips the session in boot auto-start and takeover and answers `409 Conflict` (`SESSION_CREDENTIALS_SUPERSEDED`) to `POST /api/sessions/:sessionId/start` on nodes with `NODE_URL` set that did not pair it. On a shared credential volume, a stopped session whose pairing node is down can be deleted directly with `DELETE /api/sessions/:sessionId` only after it has reached `READY` once on this release; until then `DELETE` answers `503` | Let each linked session reach `READY` on the node that last paired it before relying on failover (and before expecting local `DELETE` fallback on a shared credential volume; until then, start with `?relink=true` and then `DELETE`). An image-only rollback keeping the database is safe because an older release's `READY` writes a newer `connectedAt` while leaving `pairedCredentialAt` unchanged, turning the record into unknown so sessions are admitted as before. If reverting the schema to `0.38.0`, stop the app and run `node --run migration:revert:prod` in order, reverting `AddSessionPairedCredential1792900000000` (`17929`) before `ScopeTerminalWebhookFailureIndexByEvent1792800000000` (`17928`) and `AddSessionPairedNode1792700000000` (`17927`) |
| `0.39.0` | Data-DB migration `AddSessionPairedNode1792700000000` adds nullable `pairedNodeId` and `pairedNodeUrl` columns to `sessions`; on a node with `NODE_URL` set, `POST /api/sessions/:sessionId/start` returns `409 Conflict` (`SESSION_CREDENTIALS_ON_OTHER_NODE`) instead of silently re-pairing when local credentials are absent and this node does not own the pairing (credentials live on an unavailable peer pod, or the session was linked before `0.39.0` and has no recorded `pairedNodeId` yet, or after a database-only restore onto a routed cluster) unless `relink=true` is passed                                                                                                                                                                                                                             | Start each pre-`0.39.0` linked session on the node holding its credentials so `READY` records `pairedNodeId`, or pass `?relink=true` when intentionally re-pairing on a replacement pod (and after a database-only restore onto a routed cluster without auth volumes). Before reverting schema for a rollback to `0.38.0`, stop the app and run `node --run migration:revert:prod` in the new image until `AddSessionPairedNode1792700000000` is pending. When enabling `MAIN_DATABASE_TYPE=postgres` on an existing SQLite install, run `node --run migrate:main-to-postgres:prod` (keeping the same `API_KEY_PEPPER`) before first HA boot                                                                                                                                |
| `0.38.0` | The production image removes global `npm`, `npx`, and `corepack`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Run in-container migrations and scripts with `node --run migration:run:prod`, `node --run migration:revert:prod`, and `node --run migration:show:prod` (and the `:main:prod` equivalents for the main DB) instead of `npm run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.38.0` | First boot on `0.38.0` builds three new indexes on `messages` (`IDX_messages_createdAt_direction_sessionId`, `IDX_messages_sessionId_chatId_direction_createdAt`, `IDX_messages_mediaPath_createdAt_id`) inside migration `AddMessageBatchResultsAndMessageIndexes1792600000000` without `CONCURRENTLY`; on large PostgreSQL tables writes block during the build, and on SQLite installs with inline media on slow disks the full-table scan can delay first boot past startup probe budgets                                                                                                                                                                                                                                                                                                                              | On large PostgreSQL instances, pre-build the three indexes online before upgrading: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_messages_createdAt_direction_sessionId" ON "messages" ("createdAt", "direction", "sessionId");`, `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_messages_sessionId_chatId_direction_createdAt" ON "messages" ("sessionId", "chatId", "direction", "createdAt");`, and `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_messages_mediaPath_createdAt_id" ON "messages" ("createdAt", "id") WHERE "mediaPath" IS NOT NULL;`. On large SQLite instances with inline media on slow disks, run `node --run migration:run:prod` offline or raise `startupProbe.failureThreshold` before upgrading                                                    |
| `0.38.0` | Main-DB migration `CreatePluginRegistryAndKvTables1795000000000` adds `plugin_registry` and `plugin_kv` to the main database (SQLite and PostgreSQL); rolling back directly to `0.37.0` with `main.sqlite` kept fails boot with `MainSchemaMismatchError` because `0.37.0` does not ship this migration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | With the app stopped and its database up, run `node --run migration:revert:main:prod` in the new image before swapping back to `0.37.0` until `node --run migration:show:main:prod` lists `CreatePluginRegistryAndKvTables1795000000000` as pending, or restore `main.sqlite` from a pre-upgrade backup                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `0.38.0` | Bulk send item results move to the `message_batch_results` table (migration `AddMessageBatchResultsAndMessageIndexes1792600000000`), leaving `message_batches.results` empty for new batches; rolling back directly to `0.37.0` with the database kept hides per-item outcomes of bulk batches created after the upgrade, and `0.37.0` cannot revert the migration                                                                                                                                                                                                                                                                                                                                                                                                                                                         | With the app stopped and its database up, run `node --run migration:revert:prod` in the new image before swapping back to `0.37.0` until `node --run migration:show:prod` lists `AddMessageBatchResultsAndMessageIndexes1792600000000` as pending, which copies `message_batch_results` back into `message_batches.results` and restores the `messages(status)` index. With `DATABASE_SYNCHRONIZE=true` on SQLite no migration runs and none can be reverted: restore the pre-upgrade backup instead                                                                                                                                                                                                                                                                         |
| `0.38.0` | Concurrent `PUT /api/infra/config` writes or overlapping `GET /api/infra/storage/export` downloads return `409 Conflict` instead of racing on `.env.generated` or export staging                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Serialize config updates and storage exports, or retry on `409 Conflict` once the in-flight request completes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.38.0` | On Baileys, image, product, and image status sends reject SVG inputs and images over 50M pixels with `400` before writing to the WhatsApp socket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Rasterize SVGs (for example to PNG or JPEG) and downscale images above 50M pixels before sending                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.38.0` | Go and Java SDKs change `CreateCallLinkRequest.StartTime` / `CreateCallLinkRequest.startTime` from `float64` / `Double` to `int64` / `Long` to match the integer OpenAPI contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Pass `int64` (Go) or `Long` (Java) when calling `CreateCallLink` / `createCallLink`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.37.0` | The amd64 image moves from Chrome for Testing 158 to 159; the arm64 image runs the chromium Debian ships when it is built, whose major can differ between releases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Before a rollback to 0.36.0 or earlier, restore `sessions/` from a backup taken before the first start on this release, or the stored whatsapp-web.js logins are deleted (see [the rollback runbook](./11-operational-runbooks.md)); Baileys sessions are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.37.0` | A WebSocket `unsubscribe` that names `events` leaves only the rooms of those events, and one whose `events` is not an array or names no recognized event answers `INVALID_EVENTS`, where 0.36.0 ignored the field and left every room of the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Send no `events`, or `"*"`, to leave every room of a session; a subscription made with `"*"` stays joined after an `unsubscribe` that names other events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.37.0` | A key restricted to selected chats that subscribes with `"*"` while a blocked capability refuses some chat event joins one more room per allowed group or privacy id, for `chat.update`, so such a subscription close to the 4096-room limit can be refused with `TOO_MANY_SUBSCRIPTIONS`; an allowed phone number takes one room per event instead of two                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | On a long allowlist, name fewer events or shorten the allowlist when a subscribe is refused; the reply names the remedy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `0.37.0` | `chat_states` gains a nullable `deletionFloor` column (migration `AddChatStateDeletionFloor1792500000000`) keeping the date of a deleted Baileys chat a message re-created; rolling back to 0.36.0 with the database kept, or importing a 0.37.0 export into it, lists such a chat as empty when the gateway holds none of its messages, 0.36.0 may drop the chat-state and channel post id writes an outage left queued, and it merges a reassigned number's chat states again                                                                                                                                                                                                                                                                                                                                            | As for the 0.27.0 row: with the app stopped and its database up, run `node --run migration:revert:prod` in the new image before the swap, until `node --run migration:show:prod` lists `AddChatStateDeletionFloor1792500000000` as pending (0.36.0 cannot revert it). With `DATABASE_SYNCHRONIZE=true` on SQLite no migration runs and none can be reverted: restore the pre-upgrade backup, which avoids it on any setup. To merge data, export it from 0.36.0 on the reverted database. Let queued writes replay before the swap                                                                                                                                                                                                                                           |
| `0.37.0` | On Baileys, editing or deleting a channel message waits up to a minute for WhatsApp's acknowledgement, where 0.36.0 answered once the change was sent; deleting a post the gateway holds no server id of, such as one made before 0.37.0, answers `503` without sending anything                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Raise the client's request timeout above a minute (the five SDKs default to 30 s) to receive the gateway's own answer; do not retry the `503` of deleting a post made before 0.37.0, which cannot be deleted through the API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.36.0` | Uninstalling a plugin deletes its conversation mappings; an adapter that keeps its chat links only in `ctx.mappings` links each chat again after a reinstall                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Disable the plugin instead of uninstalling it when its chat links must survive                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.36.0` | The `message:sending`, `message:persisted` and `message:failed` hooks get a send's chat id as it is filed, and so do `message:sending` for an edit's chat and `message:sending` and `message:failed` for a forward's source chat: trimmed and in lower case, a phone, privacy, group, channel or broadcast id without anything after a `:`, a phone or privacy id also without the `.0` agent suffix, written once or more, and a hosted id as its account's `<n>@c.us` or `<n>@lid`                                                                                                                                                                                                                                                                                                                                       | Compare chat ids in hook code in that form                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.36.0` | Bulk entries whose chat ids differ only in letter case or in a suffix the send drops, and a hosted id and its account's `@c.us` or `@lid` id, collapse as exact duplicates, and the batch status reports each `messages[].chatId` in the form a send first files it under; a message to a number WhatsApp holds under other digits is filed under those digits, or on whatsapp-web.js under the contact's privacy id when WhatsApp answers only that, while its status entry keeps the requested number                                                                                                                                                                                                                                                                                                                    | Look recipients up in the batch status by the id in that form                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.36.0` | A send to an id in upper case, with a suffix after a `:`, with the `.0` agent suffix or in its hosted form is filed under the id WhatsApp writes, where an earlier version filed it under the id as written; the messages an earlier version sent stay where it filed them, and send pacing does not count those left under a `.0` id as history of the number                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Read such a chat's history by the id WhatsApp writes, and the messages sent before the upgrade where the earlier version filed them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.36.0` | On whatsapp-web.js a send to a phone, privacy, group, channel or broadcast id with a suffix after a `:` that WhatsApp Web refuses, such as `<n>:abc@c.us` or `<id>:5@g.us`, or to a hosted id without its `:99`, or to a phone or privacy id that repeats the `.0` agent suffix, such as `<n>.0.0.0@c.us`, goes to the chat the id names, where it answered `400`, and so do the actions on that chat and its messages                                                                                                                                                                                                                                                                                                                                                                                                     | Refuse such ids in the client where the `400` was relied on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `0.36.0` | A key restricted to `<n>@c.us` or `<n>@lid` reaches `<n>.0@c.us` or `<n>.0@lid`, the `.0` written once or more, where it was refused with `403`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Nothing to change: both forms name the same account                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.36.0` | A phone id with a `.` or `_` in its user part besides the `.0` agent suffix, such as `62.812.3456.7890@c.us` or `<n>.1@c.us`, names no number: the number check and a Baileys send answer `400`, the LID and phone lookups `null`, and a contact card carries an empty `waid`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Write the number in digits only, such as `6281234567890@c.us`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.36.0` | Each start and each data import hands back a loaded plugin's takeovers in a session it no longer runs on, no instance of it binds and no other node still holds on a live lease once `SESSION_LEASE_TTL_MS` has passed; a session list an earlier version wrote for a plugin that had none recorded is kept, so the first start hands back its takeovers outside that list                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Before upgrading, read `activeSessions` in `GET /api/plugins/:id`, and send `PUT /api/plugins/:id/sessions` with `{"sessions": ["*"]}` to keep such a plugin and its takeovers on every session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `0.36.0` | A chat a plugin had taken over stays with the bot when the plugin comes back to its session, as when an instance moves away and back or `PUT /api/plugins/:id/sessions` drops the session and adds it again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Take the chat over again from the adapter after such a change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.36.0` | A takeover held by a plugin not installed on the gateway running the session, as one a version before 0.25.0 left at an uninstall, no longer keeps the other plugins from its chat; one held by a plugin installed but not running still does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Install each plugin on every gateway that runs its sessions; a chat a removed plugin had taken over reaches the other plugins, and one installed can take it over again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `0.36.0` | The conversation mappings an earlier version left at an uninstall count again once that plugin is installed again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | To reinstall such a plugin with no links, install and uninstall it once, then install it again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.36.0` | A restart or a data import keeps a plugin with no recorded session activation on every session and adds its enabled instances' sessions, where it narrowed the plugin to those sessions; an import that restores no enabled all-sessions instance of such a plugin that had one leaves it only on the sessions its restored enabled instances bind                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | To run such a plugin on its instances' sessions only, list them with `PUT /api/plugins/:id/sessions`; after such an import, send `{"sessions": ["*"]}` there to keep it on every session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.36.0` | An integration instance update or delete answers `409` and changes nothing while its plugin is installed but not loaded with its sessions or config recorded, where one without config was carried out and the plugin loaded again still bound to the instance's session and config                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Retry once the plugin is loaded, or uninstall it first, after which its instances can be deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.36.0` | An integration instance create, update, secret regeneration or delete sent while a data import runs waits for the import to end and rebind its plugins, then acts on the instances it left: an update, regeneration or delete of one the restore dropped, or moved off the key's sessions, answers `404`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Give such requests a timeout longer than an import, and read that `404` as the restored data holding no such instance for the key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `0.36.0` | An integration instance create, update or delete answers `503` when the database cannot serve its plugin binding, and puts the instance back as it was or says that it could not, where it answered success with the binding applied only at the next start, and for a delete never retired                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Send the request again on that `503`. When its message says the change could not be undone, read the instance back: one that stands unbound is bound by a restart or by an update that repeats its `enabled`, and a session a move or a delete left the plugin on is taken off with `PUT /api/plugins/:id/sessions`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.36.0` | On PostgreSQL, a `PUT /api/plugins/:id/sessions` sent while a data import runs that takes a plugin off a session where it holds a taken-over chat waits for the restore to commit, at most `DATABASE_STATEMENT_TIMEOUT_MS`, before it answers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Give such requests a timeout longer than `DATABASE_STATEMENT_TIMEOUT_MS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.36.0` | A plugin config change that moves a host key while a data import runs holds the plugin's ingress routes, event dispatch and outbound requests until the restore has ended and the secrets that inherit the key are stripped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Move a plugin's host keys before or after an import, not during one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.36.0` | A key's `allowedIps` holds at most 2000 entries; a create or update with more answers `400`, and so does a create without `allowedIps` by a key with blocked capabilities whose own list holds more                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Cover the addresses with CIDR ranges; a key that already holds more keeps working, `PUT /api/auth/api-keys/:id` replaces its list only with one of 2000 entries or fewer, and one with blocked capabilities must name `allowedIps` for each key it creates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.36.0` | A key's `allowedSessions` holds at most 2000 entries; a create or update with more answers `400`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A key that already holds more keeps working, and the startup warning `api_key_list_over_limit` names it; an update that sets its `allowedSessions` must send 2000 entries or fewer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.36.0` | On PostgreSQL, `POST /api/infra/import-data` answers `409` while a session is being deleted, and a session delete answers `503` while the import replaces the database, where the two could deadlock and fail either one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Retry the refused request once the other has ended                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.36.0` | On PostgreSQL, no lapsed node's session is taken over while a data import replaces the database: a stop or delete of one answers `503`, and so does a start unless the import ends while it still waits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Retry once the import has ended; the takeover sweep retries by itself                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `0.36.0` | A data export that prepares for more than 20 s sends a space first, so a later failure cuts the connection instead of answering with a status, the 60-minute limit included: `503` `EXPORT_TIMED_OUT` is gone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Check the exit status and that the file ends with `omittedInlineMedia`, as after any failure of a started download                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.36.0` | On SQLite with the data database in WAL mode, a Baileys session start whose read of its stored chats takes more than 10 s goes on without them, as on PostgreSQL, and the chat list fills as messages arrive                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Nothing to change: the start no longer holds the gateway for that read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.35.0` | An ADMIN key with blocked capabilities (`deniedPermissions`) is refused with `403` when it revokes or deletes a key that does not carry all of its limits, clears or widens its own `allowedIps`, clears or extends its own `expiresAt`, or creates or updates a key that reaches outside either; a key it creates takes its IP list and expiry when the request names none                                                                                                                                                                                                                                                                                                                                                                                                                                                | Manage such keys with an ADMIN key that blocks no capability                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.35.0` | A phone id or number starting with 0 or 10, or with more than 20 digits, is refused with `400` wherever a request names a person (group participants and membership requests, a channel admin to demote or a new owner, `mentions`, contact block and addressbook writes, status `recipients`, where fewer than 5 digits is refused too); on Baileys a request naming one alongside valid ids went through for the valid ones and now fails as a whole                                                                                                                                                                                                                                                                                                                                                                     | Write numbers starting with their country code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.34.0` | A source install that runs the Chrome Puppeteer downloads (no `PUPPETEER_EXECUTABLE_PATH`) moves from Chrome 157 to 158 with Puppeteer 25.19.0; this update does not change the browser in either image                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Before a rollback to 0.33.0 or earlier on such an install, restore `sessions/` from a backup taken before the first start on this release, or the stored whatsapp-web.js logins are deleted (see [the rollback runbook](./11-operational-runbooks.md)); Baileys sessions are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `0.33.0` | The built-in Redis runs with `--maxmemory 256mb` (half its 512 MB limit) and refuses new jobs once full instead of being OOM-killed; a container the dashboard created before keeps its old command, since a retained container is only restarted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `docker rm -f openwa-redis` (the `openwa_redis-data` volume and its queued jobs are kept), then restart OpenWA or re-enable the built-in Redis so the container is recreated; `docker compose up -d` recreates the compose `redis` service by itself                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.33.0` | A revoke, edit, reaction, receipt or history tombstone for a message a `message:received` or `message:sent` handler filed under another chat, direction or author is judged by the chat, direction and author the engine reported, which the row keeps in `messages.engineRef`; a row such a handler moved before the upgrade has none, and no longer takes a change held for a repeated or failed delivery of its message or by an engine retiring as it commits                                                                                                                                                                                                                                                                                                                                                          | None for messages stored after the upgrade; an older moved row still takes changes naming the chat it is filed under and drops those naming the engine's chat (never stored, so no backfill), except a whatsapp-web.js row whose id and `from` or `to` name it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.33.0` | A stop (SIGTERM, a restart, a rollout) during a SQLite restore through `POST /api/infra/import-data` rolls the restore back within 500 rows and answers `503` `IMPORT_STOPPED`, instead of waiting for it to commit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Stop or roll out a SQLite gateway only once a restore has answered; after a stop, restore the same file again: the data is as it was before it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.33.0` | The first boot adds `messages.echoOf` and builds the partial index `IDX_messages_echoOf` on it without `CONCURRENTLY`, which reads the whole table; on PostgreSQL the boot migrations run in one transaction, so every read and write of `messages` and `webhook_outbox_events`, and from its last migration of `integration_delivery_failures`, waits until the chain commits, and the startup probe of the Helm chart restarts a pod whose boot outlasts about 295 s                                                                                                                                                                                                                                                                                                                                                     | On a large table run the migrations first (section 14.5), or before the upgrade add the column and build the index, which the migration then skips: `ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "echoOf" varchar`, then `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_messages_echoOf" ON "messages" ("echoOf") WHERE "echoOf" IS NOT NULL`; or raise `startupProbe.failureThreshold`                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.33.0` | A sandboxed plugin's `message:persisted` and `message:deleted` handlers are queued, at most 16 at a time and those of one message in order; their result no longer stops the hook chain or changes what later handlers see, and past 10,000 entries or 64 MiB waiting a `message:persisted` is refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.32.0` | `WWEBJS_WEB_VERSION` defaults to native WhatsApp Web (unset or `off`) instead of fetching remote WhatsApp Web HTML from GitHub; pinning a remote version requires a matching 64-character hex `WWEBJS_WEB_VERSION_SHA256` digest verified before the page loads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Leave `WWEBJS_WEB_VERSION` unset (or set `off`) to use live WhatsApp Web, or supply both `WWEBJS_WEB_VERSION` and `WWEBJS_WEB_VERSION_SHA256` when pinning a known HTML snapshot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.32.0` | `docker-proxy` in `docker-compose.yml` is now opt-in behind the `docker-proxy` Compose profile instead of starting by default alongside `openwa-api`, and `openwa-api` gets `DOCKER_HOST` only from `.env` (0.31.0 set `tcp://docker-proxy:2375`); with no `DOCKER_HOST` the app uses `/var/run/docker.sock` only when `DOCKER_ALLOW_LOCAL_SOCKET=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Start the stack with `docker compose --profile docker-proxy up -d` and set `DOCKER_HOST=tcp://docker-proxy:2375` in `.env` if you use dashboard-managed built-in Postgres/Redis/MinIO orchestration (the profile alone leaves it off); a source install that used the local Docker socket sets `DOCKER_ALLOW_LOCAL_SOCKET=true`; single-node SQLite deployments do not need either                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.32.0` | `GET /api/sessions/:sessionId/proxy` now requires an unscoped `ADMIN` API key (`@RequireRole(ADMIN)`, `@RequireUnscopedKey`), matching `PATCH`; 0.31.0 allowed any key with access to the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Use an unscoped `ADMIN` key for proxy inspection, or remove proxy reads from `OPERATOR`/`VIEWER` and session-scoped integrations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.32.0` | `GET /api/sessions/stats/overview` omits `memoryUsage` unless the caller uses an unscoped `ADMIN` API key; 0.31.0 returned process memory figures to every authenticated caller, and Go SDK `SessionStatsOverview.MemoryUsage` is now `*MemoryUsage` (`nil` when omitted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Treat `memoryUsage` as optional in monitoring clients and SDK consumers (check `MemoryUsage != nil` in Go), or query with an unscoped `ADMIN` key when host memory telemetry is needed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.32.0` | MCP `GroupGetInviteCode` moved from the `read` tier to the `write` tier and is no longer registered while `MCP_READONLY=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Set `MCP_READONLY=false` (with an `OPERATOR` or `ADMIN` key) if an MCP client needs to fetch group invite links                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `0.32.0` | `MCP_MAX_RESULT_BYTES` defaults to `100000` bytes (100 KB) instead of `0` (unlimited), truncating large MCP tool results to a single text item rather than offloading embedded base64 resources                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Set `MCP_MAX_RESULT_BYTES=0` explicitly if an MCP client expects unlimited results or embedded base64 resource offloading                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `0.32.0` | The web dashboard exchanges the API key once via `POST /api/auth/session` for an opaque `HttpOnly; SameSite=Strict` `openwa_session` cookie stored node-locally in `main.sqlite` (`browser_sessions`, TTL `DASHBOARD_SESSION_TTL_MS`, `Secure` override `DASHBOARD_SESSION_COOKIE_SECURE`) instead of keeping the API key in `sessionStorage`; non-safe cookie requests require `X-Requested-With: OpenWA-Dashboard` and same-origin checks, and cross-node forwarding answers `409` for cookie-only requests                                                                                                                                                                                                                                                                                                              | No action for standard single-node browser use (existing `sessionStorage` keys are cleared on boot and operators sign in again); set `DASHBOARD_SESSION_COOKIE_SECURE=true` behind a TLS-terminating proxy if TLS headers are not forwarded, or send `X-API-Key` for multi-node API calls; a dashboard hosted on another site than the API (another registrable domain) can no longer sign in, since the browser does not keep the `SameSite=Strict` cookie across sites: serve it from the API's site (another subdomain or port is fine) with its origin in `CORS_ORIGINS`                                                                                                                                                                                                 |
| `0.32.0` | `GET /api/infra/export-data` redacts plugin instance `secret`, `verifyToken`, and `secret: true` config fields by default (stripping `config` when a plugin manifest is unavailable); restored redacted instances are saved disabled with freshly generated secrets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Pass `?includePluginSecrets=true` (or enable the dashboard opt-in) when exporting backups intended to preserve plugin credentials, or reconfigure and re-enable restored plugin instances after import                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.32.0` | `stop_grace_period` (Docker) and `terminationGracePeriodSeconds` (Kubernetes) increased to 90 s to accommodate the 82 s forced teardown limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Raise custom Compose or Kubernetes manifest grace periods to at least `90` seconds so `SIGKILL` does not cut active session teardowns mid-flight                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.32.0` | Helm `replicaCount` values above 1 fail template rendering because a single session data volume does not support concurrent replicas                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Keep `replicaCount: 1` for single-PVC StatefulSet installations (0.32.0 enforces the documented cap at template time)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `0.32.0` | Forwarded inter-node `POST`, `PUT`, and `PATCH` requests with non-JSON or non-form content types whose bodies are rejected unread now return `400` instead of forwarding synthesized `{}` as `application/json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Send JSON or `application/x-www-form-urlencoded` bodies to forwarded session routes, or send requests with other content types directly to the owning node                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.32.0` | SQLite databases (`openwa.sqlite`, `main.sqlite`) open in WAL mode by default (`SQLITE_JOURNAL_MODE=WAL`) instead of the rollback journal, so recent commits live in the `-wal` file next to each database until a checkpoint; SQLite does not support WAL on a network filesystem                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Set `SQLITE_JOURNAL_MODE=DELETE` when `data/` is on NFS, SMB/CIFS or a `ReadWriteMany` volume; a file-level copy of `data/` must include the `-wal` and `-shm` files or be taken after a clean stop, which checkpoints the WAL into the database file (`scripts/backup.sh` needs neither)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `0.32.0` | The first boot builds ten indexes without `CONCURRENTLY`: three on `messages`, two each on `webhook_delivery_failures` and `message_batches`, three on `integration_delivery_failures` (on PostgreSQL writes to those tables wait), and the startup probe of the Helm chart restarts a pod whose boot outlasts about 295 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | On a large table run the migrations first (section 14.5), or raise `startupProbe.failureThreshold`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.32.0` | The bundled `postgres`, `redis` and `minio` services in `docker-compose.yml`, and the same containers Dashboard > Infrastructure creates, drop Linux capabilities and run under memory and PID limits (`postgres` and `minio` 1 GiB, `redis` 512 MiB, 256 PIDs each; the compose `docker-proxy` 128 MiB and 64 PIDs); 0.31.0 set none, and a container over its memory limit is OOM-killed                                                                                                                                                                                                                                                                                                                                                                                                                                 | Raise `mem_limit` in a Compose override for a large PostgreSQL or a deep Redis queue; a container Dashboard > Infrastructure created before the upgrade keeps its old settings until it is removed and created again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.32.0` | The Helm chart caps the `/tmp` `emptyDir` at `tmpVolumeSizeLimit` (`512Mi` unless set; 0.31.0 set no cap), and the kubelet evicts the pod once `/tmp` outgrows it; Chromium's cache, media conversion, storage export and import staging, and an in-pod `scripts/backup.sh` without `TMPDIR` write there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Raise `tmpVolumeSizeLimit` for large media or many whatsapp-web.js sessions, and run in-pod backups with `TMPDIR=/app/data/backups` ([Runbook: Database Backup](./11-operational-runbooks.md#runbook-database-backup))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.31.0` | `restore.sh` exits `1` before it writes anything when the archive holds the SQLite data store and `DATABASE_TYPE` is `postgres` (environment, `./.env` or the archive's `.env.generated`); 0.30.3 wrote it to a path named after the database, or to `data/openwa.sqlite` with no name set, where the app never reads it, and ended with `Restore complete`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | To move a SQLite install to PostgreSQL, restore the archive into a SQLite install, then export, switch and import as [14.3](#143-database-migration-sqlite--postgresql) shows; to run on SQLite again, change `DATABASE_TYPE` and `DATABASE_NAME` first where they are set (the environment outranks `./.env`, which outranks the dashboard's `.env.generated`). A PostgreSQL archive restores as before                                                                                                                                                                                                                                                                                                                                                                     |
| `0.31.0` | An MCP `MessageList` call that does not set `inlineMedia` returns each media message with an `{ omitted, sizeBytes }` marker in place of its payload; 0.30.3 returned the base64 inline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Pass `inlineMedia: true` to get the bytes; `GET /api/sessions/{sessionId}/messages` still inlines by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.31.0` | A source install that runs the Chrome Puppeteer downloads (no `PUPPETEER_EXECUTABLE_PATH`) moves from Chrome 156 to 157 with Puppeteer 25.17.0, and the amd64 image moves from Chrome for Testing 157 to 158; the arm64 image runs the chromium Debian ships when it is built, whose major can differ between releases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Before a rollback to 0.30.3 or earlier, restore `sessions/` from a backup taken before the first start on this release, or the stored whatsapp-web.js logins are deleted (see [the rollback runbook](./11-operational-runbooks.md)); Baileys sessions are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.31.0` | whatsapp-web.js 1.34.8 ends its wait for the page's connection to WhatsApp to open after `WWEBJS_AUTH_TIMEOUT_MS` (30000 ms unless set); 1.34.7 waited with no limit of its own                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | On a host where that connection takes longer, raise `WWEBJS_AUTH_TIMEOUT_MS` (for example `120000`) and start the session again; a session that ended `failed` is not started at boot by `AUTO_START_SESSIONS` (see [the troubleshooting entry](./12-troubleshooting-faq.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.31.0` | A whatsapp-web.js unblock now unblocks only the entry under the number's privacy id; 0.26.0 to 0.30.3 also unblocked an entry the same person held under a second id, such as a phone-keyed block from before the LID migration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | A contact that stays blocked after an unblock needs that entry unblocked on the phone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `0.31.0` | With `STORE_EPHEMERAL_MESSAGES=false`, Baileys no longer keeps a copy of a message received in a disappearing-messages chat in `baileys_stored_messages`, which stayed in the database and in backups; a reply, forward, reaction, star, pin, unpin, delete by id, button click or quote of one, a group read receipt naming one, and an encrypted edit, reaction or vote aimed at it, no longer work; an RSVP to an event posted there is not reported; the chat list has no text for one                                                                                                                                                                                                                                                                                                                                 | Keep `STORE_EPHEMERAL_MESSAGES` at `true` (the default) if consumers act on messages of disappearing chats; rows stored before the upgrade stay until `BAILEYS_MESSAGE_STORE_LIMIT` evicts them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `0.31.0` | Baileys lists `name` as `""` for a chat held under a privacy id that has no saved, verified or push name, with its `phone` when the session maps the id (`GET /api/sessions/{sessionId}/chats`, the MCP `SessionGetChats` tool and a plugin's `getChats`); 0.30.3 listed the id's own digits. Every Baileys chat `name` is also trimmed, and a blank one of any other chat lists the contact's name or the id's digits, where 0.30.3 listed it as it came                                                                                                                                                                                                                                                                                                                                                                  | Title a chat listed with an empty `name` by its `phone` when present, else by its `id`; a check for an empty `name` on a group, phone or channel chat no longer matches, since a blank name lists the digits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.30.0` | A tool call that carries an argument the tool does not declare, an unknown key inside `customLinkPreview` included, is refused over MCP with `Unrecognized key: "x"`, and the published input schemas say `additionalProperties: false`; 0.29.1 dropped the argument and ran the call without it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Remove or correct the argument (a misspelled `quotedMessageId` used to send the message unquoted); read the declared names from `tools/list`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.30.0` | MCP arguments that 0.29.1 accepted and dropped now take effect: `idempotencyKey` on the eleven send tools, `linkPreview` on `MessageSendTemplate`, the filters `after`, `direction`, `type`, `since`, `until`, `orderBy` and `messageId` on `MessageList`, and `type` on `MessageSearch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Send a fresh `idempotencyKey` for each intended send (a key reused for a different send answers `IDEMPOTENCY_KEY_REUSED`, and a retry after a failure that may have sent answers `IDEMPOTENCY_OUTCOME_UNKNOWN`); drop a filter or `linkPreview` the caller did not mean to apply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.30.0` | An MCP call whose arguments hold more than 10,000 array items and object keys, and a `from` filter of more than 255 characters on `MessageList` or `MessageSearch`, are refused; 0.29.1 had no limit on either                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | None for a documented call (the widest input is a list of a few hundred ids); split a generated call that is wider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.30.0` | The MCP `SessionGetPresence` tool answers `observedAt` as an ISO date-time, as `GET /api/sessions/{sessionId}/presence/{chatId}` does; 0.29.1 answered unix milliseconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Parse an ISO string; a client or prompt that read a number needs the new type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.30.0` | The MCP `GroupFindAll` tool answers `NotFoundException` for an unknown session, as `GET /api/sessions/{sessionId}/groups` does; 0.29.1 answered `BadRequestException` (`Session is not started`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Branch on the not-found name for a wrong session id; a session that exists and is not started still answers `Session is not started`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.30.0` | An MCP tool result of up to 32 KiB (32768 bytes) of UTF-8 arrives as one `text` block; 0.29.1 offloaded anything over 4 KiB to an embedded base64 `resource` next to a pointer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A client that read the `resource` blob for a mid-sized result reads the text block instead; a result over 32 KiB is still offloaded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.30.0` | A new `restriction.kind`, `passkey_required`, reaches `GET /api/sessions/{sessionId}`, the `session.restriction` webhook and socket event and the dashboard card when WhatsApp asks a Baileys link for a passkey; 0.29.1 reported nothing for it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A consumer with a closed list of kinds (a switch with no default, a client generated from an earlier OpenAPI snapshot) must accept the new value; the session status does not change, and a link that reaches `ready` lifts the restriction, a stop, start or logout does not (delete the session or restart the gateway to drop it)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.30.0` | The close WhatsApp asks for right after it accepts a Baileys link (code `515`) is logged as `baileys_link_restart`, no longer as `baileys_connection_dropped`; that line gains `stage` and `aliveMs`, the `reconnect_loop` warning gains `stage` and `statusCode`, and the `lastError` of a reconnect-looping session ends with a sentence on where the last connection closed                                                                                                                                                                                                                                                                                                                                                                                                                                             | A log filter or alert on `action=baileys_connection_dropped` no longer matches that restart; match the start of `lastError`, which still opens with the reconnect-loop reason, rather than all of it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.28.0` | Boot stops, naming the file, when `data/.env.generated` exists but cannot be read (a directory where a single-file bind mount found no file, or a file the app user cannot open); 0.27.1 skipped it and started on the defaults. `npm run migration:run` and `migration:run:prod` stop the same way for `.env` and `data/.env.generated`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Make the file readable by the app user (the image runs as uid 997), or replace the directory with the file, or mount the data directory; run the migration CLI as the file's owner or inside the image                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.28.0` | The first boot with `API_MASTER_KEY` set no longer prints it, and later boots print no fingerprint of it; the key list shows a key seeded from it as `(master key)` instead of its first 12 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Read the key from the environment or Secret that set it, or from the key file (`/app/data/.api-key`, or `BOOTSTRAP_KEY_FILE`); a key seeded by an earlier release keeps its stored prefix until it is replaced                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.28.0` | `POST /api/infra/import-data` (the dashboard data import) refuses an archive that holds a session id longer than 128 characters, naming it in `warnings` and importing nothing; 0.27.1 imported it, and no session route takes such an id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | None for an archive made by the API (its ids are UUIDs); an archive from another source needs session ids of letters, digits and hyphens, up to 128 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.28.0` | Webhook writes answer `400` for more than 27 events, and webhook and automation rule writes for an id filter value over 128 characters; 0.27.1 stored them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Trim the request (27 is the event vocabulary plus the wildcard); stored rows and backups past the limits are kept as they are, and an edit that resends them is refused until they fit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.28.0` | The number check (REST and MCP) answers `400` for a group, channel, privacy or two-@ id and for a value with no digits, and `GET /api/sessions/{sessionId}/status/{id}` no longer returns the statuses of the phone before the first `@` for an id with a second `@` or for a group or channel id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Send a phone number to the number check and to the status route; a client that sent a chat id to the number check now gets `400`, and one that did so to the status route gets no statuses instead of those of an unrelated phone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `0.28.0` | The group read, settings, subject, description, leave, invite code, participants and membership request routes and their MCP tools answer `400`, before the engine is asked, for an id that names no group; 0.27.1 passed it to the engine, whose refusal came back as `403` or `404`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Send the group id (`<id>@g.us`); a client that branched on the engine's `403` or `404` for a wrong id should branch on `400`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.28.0` | `POST /api/sessions` answers `400` for a `config` over 16384 bytes as JSON, and the `/api/sessions/{sessionId}` routes answer `404`, not `400`, for an unknown id of letters, digits and hyphens that is not a UUID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Keep the create `config` small (the session reads three keys); a stored session above the limit still loads and takes `PATCH /api/sessions/{sessionId}/config`; read `404` as no such session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.28.0` | A request body with an array of more than 10,000 items, an object of more than 1,000 keys, or more than 250,000 items and keys in all answers `400` before validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | None for a documented request (the largest, a bulk send of 100 messages, holds about 104,000); split a generated body that is wider; the data import and routes that read the body without a DTO are exempt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `0.28.0` | `http_requests_total` counts a request whose client left while the gateway worked on it under `499`, and a request body the in-flight body budget drops under `408` or `503`, where 0.27.1 counted the first under the status set before the handler ran (usually 200 or 201) and the second as a 200 (a 500 on a multipart route)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | A dashboard that sums 2xx loses those requests and a 5xx alert sees the `503` drops; adjust the panel or the alert if either must keep counting them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.28.0` | whatsapp-web.js system notices (a changed security code, the encryption notice, business and broadcast notices) are no longer delivered as `unknown` messages on `message.received` and `message.sent`, and their acks are no longer announced                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A consumer that counted or stored them stops seeing them; rows stored by earlier releases stay in the message list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.28.0` | `PUT /api/plugins/{id}/config` on a built-in plugin merges nested objects into the stored config instead of replacing them, and a `null` clears a key at any depth; a stored partial `puppeteer` override takes `PUPPETEER_HEADLESS` and `PUPPETEER_ARGS` from the environment for the keys it omits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | To drop a stored nested key send it as `null`; to keep a browser setting independent of the environment, store it in the override                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `0.27.0` | Rolling back to 0.26.0 with the database kept (changing only the image tag, or `helm rollback`) lists every Baileys chat deleted since the upgrade again: 0.26.0 reads the `chat_states` rows a deleted chat keeps, with `deletedAt` set, as live chats; the revert of `AddChatStateDeletedAt1791700000000` deletes them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | With the app stopped and its database up (built-in PostgreSQL: `docker compose --profile postgres up -d postgres`, or `docker start openwa-postgres`), run `node --run migration:revert:prod` in the new image before the swap, until `node --run migration:show:prod` lists that migration as pending (`docker compose run --rm --no-deps openwa-api <command>`; Helm: a helper pod on the volume, as in 11 - Runbook: Restore from Backup, with the StatefulSet's `secretRef` in its `envFrom` (`kubectl get statefulset -o yaml` names it; it holds the PostgreSQL password)). Restoring the pre-upgrade backup also avoids it                                                                                                                                            |
| `0.27.0` | Boot fails on a `DATABASE_SYNCHRONIZE` that is not blank, `true` or `false`, such as `True`, `TRUE`, `1`, `yes`, or a value padded with spaces or ending in a CR (a Windows-edited env file); 0.26.0 read every such value as `false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Set `false`, or unset it, to keep what 0.26.0 did; `true` switches a SQLite data database to synchronize instead of migrations, and is refused with `DATABASE_TYPE=postgres`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.27.0` | `restore.sh` exits `1` before it writes anything when the archive's PostgreSQL dump opens with `\restrict`, as the image's pg_dump 17 writes it, and the `psql` on `PATH` cannot read it: psql reads it from 13.22, 14.19, 15.14, 16.10 and 17.6 on, and no 12 does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Install a newer PostgreSQL client or put one first on `PATH` (the image ships 17), then run `restore.sh` again; 11 - Runbook: Restore from Backup, step 3, covers a built-in PostgreSQL container too old to load the dump                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.27.0` | With `DATABASE_TYPE=postgres` and a `POSTGRES_SCHEMA` other than `public`, `backup.sh` dumps only that schema, where 0.26.0 dumped the whole database, and exits `1` before dumping anything when its `pg_dump` is older than 14                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Run the backup in the container (the image ships pg_dump 17) or put a pg_dump 14 or newer first on `PATH`; load such an archive as the command `restore.sh` prints. Archives made earlier restore as before                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `0.26.0` | Existing and older-backup LID mappings become display data; phone/LID aliases stay disabled until an actual engine mapping report. Cache-only lookup results cannot authorize an alias. Baileys preserves LIDs in message and listing identities instead of deriving them from cached phone numbers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Upgrade every reader together: older versions do not enforce the origin flag. Exact-ID grants remain available. Back up before downgrade; reversing this migration clears unreported display phone mappings so an older reader cannot authorize them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.26.0` | The first boot rewrites every legacy `messages.type` value in one `UPDATE`, inside the transaction of the other pending migrations: on PostgreSQL about a minute per million legacy rows, with the port closed. Only a database whose conversion kept being cancelled on `0.25.0` still holds a large backlog                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Count them with `SELECT count(*) FROM messages WHERE type IN ('chat', 'buttons_response', 'list_response', 'template_button_reply', 'ptt', 'vcard', 'multi_vcard')`; above a few million, run the migrations first (section 14.5), or raise `startupProbe.failureThreshold` to cover about a minute per million legacy rows (measured with twelve indexes on the table) on top of the index builds                                                                                                                                                                                                                                                                                                                                                                           |
| `0.26.0` | A production boot refuses a `METRICS_TOKEN` that is the `.env.example` placeholder or a weak value the other secrets are checked against (`test`, `change-me`, `changeme`, `password`, `secret`, `admin`, `demo` and a few more), trimmed and case-insensitive                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Set a long random token, or unset `METRICS_TOKEN` to keep `/api/metrics` disabled (it answers `404`); there is no length floor, so a short value that is not on the list still boots                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.26.0` | Session deletion commits bounded batches (at most 2000 message rows on SQLite or 500 on PostgreSQL) before the final transaction. Current local fixtures took 23.2 s for 299,102 messages on SQLite and 11.9 s for 1,000,007 on PostgreSQL, each with about 2,000 outbox rows and 500 delivery failures. These are examples, not limits or comparisons with `0.25.0`; large outbox and failure histories can add substantially more time. Earlier batches remain committed after a later failure                                                                                                                                                                                                                                                                                                                           | Set client and proxy timeouts for the session size. Repeat DELETE to finish, or explicitly `POST /start` to keep the remaining session. Without a newer owner or explicit start, a failure after removal begins keeps the session stopped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `0.26.0` | `restore.sh` stops before it copies anything, naming the key, when a path from the archive's own `.env.generated` leads out of the data directory, or into a directory the restore refills                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Set that key in the environment or `./.env` to restore there; the default paths and a leftover `./uploads` restore as before                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.26.0` | A boot with `REDIS_TLS=true`, or a `REDIS_USERNAME` other than `default`, beside the built-in Redis (`REDIS_BUILTIN=true` with the bundled host) is refused, and so is an Infrastructure page save that would produce it; the container serves plain TCP and only its default user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Set `REDIS_TLS=false` and clear `REDIS_USERNAME` for the built-in Redis, or switch to an external Redis host with `REDIS_BUILTIN=false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `0.26.0` | `POST .../groups/:groupId/membership-requests/approve` and `/reject` answer `400` for a body that is a JSON list or is sent in a content type other than `application/json` or `application/x-www-form-urlencoded`; both used to act on every pending request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Send `{}` or no body to act on every pending request, and name requesters in a JSON or form body                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.26.0` | On whatsapp-web.js, `POST /api/sessions/:sessionId/pairing-code` answers `409` for a number that is the stored phone of another session of the gateway                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Log that session out or delete it first, or link by QR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.26.0` | On SQLite the first boot checks the full-text index against all stored message text and rebuilds it when they differ, so the boot takes longer on a large database while the port is closed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Allow for it in the startup probe; later boots skip the check unless `DATABASE_SYNCHRONIZE=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.26.0` | The idempotency key of recurring webhook events (`message.edited`, `message.reaction`, `session.*`, `group.*`, `presence.update`) ends in a random id minted per dispatch instead of an ISO timestamp                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Dedupe on the whole key; a receiver that reads its last segment as a time must stop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.26.0` | A `conversationId` JSON pointer of an ingress route is read by RFC 6901 tokens: a trailing or doubled slash names an empty key, which the old reader skipped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Remove a stray slash from such a pointer; a delivery it no longer resolves falls back to the per-instance lane                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.25.0` | Once teardown begins (SIGTERM, SIGINT, `POST /api/infra/restart`) every request except `/api/health`, `/api/health/*`, the dashboard's HTML pages and CORS preflights answers `503` with `Connection: close`, `GET /api/infra/health` included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Probe `/api/health/live` for liveness that survives teardown, and retry a `503` once the instance is up again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.25.0` | `stop_grace_period` (Docker) and `terminationGracePeriodSeconds` (Kubernetes) go from 45 to 75 s, and a stop that runs 67 s past the shutdown delay exits with status 1 instead of 137                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Raise a pinned 45 s value to at least 75 s, plus the excess of `SHUTDOWN_DELAY_MS` over 3 s and of `WEBHOOK_SHUTDOWN_DRAIN_MS` over 5 s; on Helm upgrade with `--reset-then-reuse-values` (3.14 or later) or `-f values.yaml`, since plain `--reuse-values` keeps the 0.24.0 defaults; a container that drops all capabilities and starts as root must add `KILL` to the capabilities 0.24.0 shipped, or a stop never reaches the app; update exit-code alerts                                                                                                                                                                                                                                                                                                               |
| `0.25.0` | `400` instead of `201` or `200` for a phone number WhatsApp reports as unregistered (Baileys; `503` when the lookup gets no answer) and for `vote-poll` with no matching option text (whatsapp-web.js)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Handle `400` (`POLL_OPTION_NOT_FOUND` carries `validOptions`) and `503` on these routes; an empty `options` list still clears a vote                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.25.0` | `400` for an `allowedChats` list over 2000 entries and for `GET /api/search` with `q` over 1000 characters or 32 words; on Baileys also for a sticker it converts to WebP with over 500 frames, and for an `image/svg+xml` sticker, profile picture or group picture                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Shorten the list or the query; on Baileys keep an animated sticker to 500 frames and convert SVG to PNG or WebP before sending                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.25.0` | On SQLite, `GET /api/search` leaves `score` out of the hits of a key restricted to sessions or chats, because it is computed over the whole index; the hits stay in relevance order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Read `hit.score` as optional                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.25.0` | `PUT /api/infra/config` answers `400` for a database or Redis port outside 1-65535, a negative or fractional pool size and a local storage path the app cannot create or write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Fix the value in the request; it used to be stored and the next boot refused it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `0.25.0` | Boot fails on a `PORT` with surrounding whitespace and on a `WEBHOOK_SHUTDOWN_DRAIN_MS` that is not a non-negative integer (for example `30s`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Remove the padding or the unit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.25.0` | New Baileys pairings show `Ubuntu` as the linked-device name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Set `BAILEYS_BROWSER_NAME=OpenWA` to keep the old name; linked sessions are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.25.0` | `backup.sh` and `restore.sh` exit with status 2 on an unparsable or unreadable `./.env` or `.env.generated`, read the default SQLite paths under `OPENWA_DATA_DIR`, and with `DATABASE_SSL=true` verify the PostgreSQL certificate as the app does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Fix the line or the permissions, or pass the key in the environment; trust a private CA through `NODE_EXTRA_CA_CERTS` or `PGSSLROOTCERT`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.25.0` | With `DATABASE_SSL=true` the PostgreSQL certificate is verified against `DATABASE_HOST` even when it is an IP address                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Use the certificate's DNS name as the host or add the IP to its subject alternative names; `DATABASE_SSL_REJECT_UNAUTHORIZED=false` remains the escape hatch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.25.0` | The first boot builds three indexes on `messages` without `CONCURRENTLY` (about 240 MB per million messages; on PostgreSQL writes wait), and the startup probe of the Helm chart or of the docs/13 StatefulSet restarts a pod whose boot outlasts about 295 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | On a large table run the migrations first (section 14.5), or raise `startupProbe.failureThreshold`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.25.0` | Rolling back to 0.24.0 strands webhook outbox rows in state `queued`, and the upgrade deletes duplicate terminal `webhook_delivery_failures` rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Drain or accept the queued rows before a rollback; the deleted duplicates are not restored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.25.0` | A Baileys voice note goes out with flat waveform bars when no ffmpeg binary is found, and an `FFMPEG_PATH` wrapper script sees only `PATH`, the library paths, `HOME`, the temp directories, `LANG`, `LC_ALL` and `SystemRoot` of the gateway's environment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Use the official image, which ships ffmpeg, and export what a wrapper script needs inside the script                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.24.0` | A live key refused by its `allowedIps` (including an undeterminable client IP) or its `allowedSessions` answers `403` instead of `401`; `401` now means only a missing, unknown, revoked or expired key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Handle `403` for these refusals: SDK callers catch the forbidden error (Go `ErrForbidden`) instead of the auth error                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.24.0` | Every `POST /mcp` request needs a valid API key: `initialize` and `tools/list` without one answer `401`, a tool call with a missing or invalid key gets `401` instead of an `isError` result, and a key with `allowedIps` is refused with `403` on every request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Configure the API key in every MCP client, including one that only lists tools, and use a key without `allowedIps` for MCP                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.24.0` | `GET /api/sessions/:sessionId/contacts/check/:number` and the MCP `ContactCheckNumber` tool require an OPERATOR key; a VIEWER key gets `403`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Give number-check integrations an OPERATOR key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0.24.0` | Setting or clearing a session proxy, through `PATCH /api/sessions/:sessionId/proxy` or `proxyUrl` on `POST /api/sessions`, requires an unscoped ADMIN key; any other key gets `403`, and a create carrying `proxyUrl` is refused before the session exists                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Use an ADMIN key for proxy changes; reading the proxy is unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.24.0` | `DELETE /api/sessions/:sessionId/chats/:chatId/messages` and `POST /api/sessions/:sessionId/chats/delete` also remove the gateway's stored copies of the chat's messages (rows, inline and archived media, search entries) once the engine reports success                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Export whatever must be kept from a chat's stored messages and media before clearing or deleting the chat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `0.24.0` | `main.sqlite` (API keys and audit log) runs its `migrations-main/` chain at every boot instead of defaulting to synchronize, adopting an older file in place; boot stops with a `MainSchemaMismatchError` when the ledger records a migration this release does not ship, or an entity column is still missing after the chain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Back up `main.sqlite` before upgrading. The refusal names the migration or column; [05 - Database Design, section 5.6](./05-database-design.md#56-migration-strategy) gives the recovery for each                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `0.24.0` | The built-in storage runs `pgsty/silo` in place of the withdrawn `minio/minio` image; the compose `minio` service no longer starts without `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`, and a recreated dashboard built-in `openwa-minio` publishes no host ports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Recreate the container and set the credentials as the Storage Migration part of section 14.3 describes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.24.0` | `POST /api/sessions/:sessionId/messages/send-product` passes the `message:sending` plugin gate (type `product`, input `{ chatId, productId, body }`); a rewritten `chatId` is ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Branch on `source`/`type` before reading send-DTO fields; a veto now answers `400`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `0.24.0` | Typed SDK clients: batch cancel (JavaScript `cancelBatch`, Go `CancelBatch`, Java `cancelBatch`, Python `cancel_batch`) returns `BatchCancelResponse` (`batchId`, `status`, `progress`) instead of `BatchStatusResponse`, whose `results` and timestamps the route never sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | TypeScript, Go and Java: change the declared result type to `BatchCancelResponse`. Typed Python: update annotations. Read per-recipient results from `batchStatus` / `BatchStatus` / `batch_status`. PHP needs no change; the wire response is unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.23.6` | A media URL passed to a send route or to `POST /media/convert/voice` or `.../convert/video`, and the link preview of a text send, are fetched through the egress proxy of the session named in the request instead of leaving from the gateway's own address                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Set `SESSION_PROXY_URL_FETCH=false` if a session proxy is a WhatsApp-only route that cannot reach arbitrary media hosts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `0.23.0` | Typed SDK clients: `markRead` and `subscribePresence` each take their own request type instead of the shared `MarkChatRequest`, which now serves `markUnread` alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Go and Java: swap the type at both call sites. Typed Python: only at `markRead`, its `subscribePresence` body being structurally identical. JavaScript and PHP need no change; the wire body is unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `0.22.0` | Baileys refuses a reply whose quoted id, or a forward whose `fromChatId`, does not name the addressed chat, with the `404` whatsapp-web.js already answered; leaving a group, unsubscribing from a channel and labelling a channel surface WhatsApp's refusal; membership requests for an id that is not a group are refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Handle a refusal on those six calls, which previously answered `200` whatever happened                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.22.0` | Typed SDK clients narrow their request bodies: 19 Python request types mark the fields the server requires, and Go and Java type the proxy scheme, call kind, membership method, chat state, pin window and status font as enums                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Pass the named constants instead of bare strings or numbers and supply every required field; untyped callers are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `0.22.0` | `isReadOnly` on a group answers for the calling account rather than repeating the group setting, and `isMyContact` reflects whether the contact is actually saved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Re-read either field wherever logic branched on the old value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.22.0` | Images 0.19.0 to 0.21.x ship `scripts/backup.sh` but no PostgreSQL client, so with `DATABASE_TYPE=postgres` step 1 of the upgrade script fails (`pg_dump is not installed`) before anything is stopped, and writes no archive at all                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Dump the data store while the database still runs: `docker exec openwa-postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > backups/database.sql` for the built-in service, or `pg_dump` from the host against `DATABASE_HOST` for an external server. Then stop the app and archive the volume as the `0.19.0` row below does. To roll back, extract that archive into the emptied volume and load `database.sql` as 11 - Runbook: Restore from Backup, step 3 shows                                                                                                                                                                                                                                                                                               |
| `0.21.0` | The ingress route gained a per-client-IP rate bound (`INGRESS_IP_LIMIT`, default 1200 per window) alongside its per-instance one; previously the route had no bound a caller could not walk around by varying the path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Raise `INGRESS_IP_LIMIT` if one provider IP legitimately drives more than 1200 ingress requests per window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.20.0` | With `WEBHOOK_SSRF_PROTECT=false`, deliveries no longer follow redirects, and `SSRF_ALLOWED_HOSTS` entries pin to their resolved addresses (must resolve at registration)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Set `WEBHOOK_SSRF_REDIRECTS=true` for a receiver legitimately behind a 3xx; ensure allowlisted hostnames resolve when the webhook is saved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.20.0` | Plugin installs from a URL require a `#sha256=<64 hex>` pin under `NODE_ENV=production` (the compose default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Pin catalog URLs, or set `PLUGIN_INSTALL_REQUIRE_PIN=false` to lift the requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.19.0` | Older images ship no `scripts/backup.sh`, so step 1 of the upgrade script fails on a 0.18.x or earlier container, before anything is stopped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Stop the app and archive the volume: `docker run --rm -v openwa_openwa-data:/data:ro -v "$PWD/backups:/o" alpine tar czf /o/data.tgz -C /data .`, with a `pg_dump` of a PostgreSQL data store. To roll back, extract it into the emptied volume                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `0.19.0` | Production boot refuses a set `API_MASTER_KEY` shorter than 32 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Strengthen a short key before upgrading; unset stays allowed (first boot generates one)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `0.19.0` | `POST /sessions/:id/messages/send-catalog` and `PUT /api/settings` are removed (both always answered `501`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Drop calls to either; catalog reads and `GET /api/settings` are unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `0.18.0` | `NODE_ENV` outside `production`/`development`/`test` fails boot with a named error                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Set a legal value or unset it (unset remains valid)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.18.0` | Go SDK: `UpdateWebhookRequest.Secret`/`.Headers` and `UpdateTemplateRequest.Header`/`.Footer` become pointers, plus a `ClearFilters` flag                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Take the address of a variable to send a clearing value, or leave nil to keep the stored one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.18.0` | Two enabled instances of one plugin sharing a session scope no longer collapse onto a single config                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Move shared keys onto each instance when provisioning a second one on the same session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.17.0` | `AUDIT_RETENTION_DAYS` is validated at boot as a plain integer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Replace `30d`-style values with plain integers (`0`/negatives keep their documented meaning)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `0.17.0` | Plugins must declare a `storage:use` permission to reach `ctx.storage`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Upgrade the official plugins to the floors listed in the 0.17.0 changelog BEFORE upgrading the gateway                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0.16.0` | `POST /sessions/:id/groups` answers `501` on the whatsapp-web.js engine (the page code it used no longer exists)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Create groups through the Baileys engine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.15.0` | Engine calls during a WhatsApp Web page reload answer a retryable `409` naming the reload (previously `500`, or `200 {success:false}` on six chat-write routes); typed 4xx no longer latch the send breaker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Retry the named-reload `409` every `retryAfterSeconds` of its body (5 seconds): no event marks the end of the window (see 12, the issue "A request answers `409` WhatsApp Web is reloading its page")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `0.14.6` | `POST /groups` returns the summary shape (`participantsCount`, not the detail type), and three SDK response shapes were retyped (`ParticipantsResult`, `ContactRecord.pushName`/fields, `sendProduct` → `{id}`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Adjust typed SDK reads; untyped JSON consumers are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `0.14.5` | Baileys transport failures (dead socket) propagate as 5xx instead of misclassified `403`/`400`/`404`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Treat 5xx as retryable transport failure; keep 4xx handling for genuine refusals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `0.14.0` | Eager status backfill on session ready is opt-in (`STATUS_SEED_ON_READY`, default off)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Set the flag only after validating the account; live status events are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `0.14.0` | Link previews are opt-in on the Baileys engine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Pass `linkPreview: true` or a `customLinkPreview` where a card is wanted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `0.12.0` | `PUT /api/plugins/:id/sessions` is a full replacement of the global activation set and now requires an **unrestricted ADMIN** key; a session-scoped key is rejected with `403` whatever it sends                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Switch any automation that drives global plugin activation from a scoped key to an unrestricted ADMIN key. The per-session config override route `PUT /api/plugins/:id/config/:sessionId` is unaffected and stays scoped to the addressed session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `0.8.15` | PostgreSQL schemas bootstrapped with `DATABASE_SYNCHRONIZE=true` crash-loop on boot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Self-healing guard migration; see [14.9](#149-troubleshooting-migration-issues) for the large-table window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `0.9.0`  | `GET /api/settings` no longer returns the always-zero `general.sessionTimeout`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Remove reads of that field; there is no replacement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `0.10.3` | Boolean/numeric request fields are parsed strictly (`1`, `yes`, `""` now `400`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Send canonical JSON values; JSON clients and the SDKs are unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `0.10.3` | Status posts pass the `message:sending` plugin gate, with no `chatId` in the input                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Branch on `source`/`type` before reading `input.chatId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

The authoritative list is `CHANGELOG.md`: read the **Upgrade notes (behavior changes)** section of each release between yours and the target that has one (0.24.0 to 0.26.0 also flag its items with ⚠️ **Breaking**).

## 14.6 Rollback Procedures

### Quick Rollback (< 24 hours)

```bash
#!/bin/bash
# rollback.sh
set -euo pipefail

# A DIRECTORY of restored files — not the tar.gz that scripts/backup.sh writes (see the TIP below).
BACKUP_DIR=${1:-}
TARGET_VERSION=${2:-}

if [ -z "$BACKUP_DIR" ] || [ -z "$TARGET_VERSION" ]; then
    echo "Usage: ./rollback.sh <backup-dir> <target-version>"
    echo "Example: ./rollback.sh ./backups/pre-upgrade-20260215-120000 0.2.0"
    exit 1
fi

echo "🔄 Rolling back to v${TARGET_VERSION}..."

# Started with docker-compose.dev.yml (the README Quick Start)? Add `-f docker-compose.dev.yml` to
# every docker compose command below, and write `openwa` wherever one names the `openwa-api` service.

# 1. Stop current and check out the target version. The checkout comes before step 4: a restored
#    docker-compose.yml that differs from the checked-out one makes git refuse the checkout.
docker compose down
git checkout "v${TARGET_VERSION}"

# 2. Restore the databases, both from the same backup. The main DB (API keys, browser sessions,
#    audit log) defaults to SQLite (main.sqlite), or uses PostgreSQL when MAIN_DATABASE_TYPE=postgres
#    (restored via the PostgreSQL dump below when sharing the server, or its own pg_dump when
#    separate). Stale SQLite journal files go first, as scripts/restore.sh does, so SQLite cannot
#    replay them into the restored file.
echo "📥 Restoring database..."
if [ -f "$BACKUP_DIR/database.sql" ]; then
    # PostgreSQL: load the dump into an empty database, in one transaction so a load that fails leaves
    # nothing behind (a dump with database.schema beside it holds one schema: load that one as
    # 11 - Runbook: Restore from Backup, step 3 says). Replayed over the upgraded tables, its CREATE
    # statements fail and its rows mix with theirs. This is the built-in PostgreSQL (the compose
    # `postgres` service, or the openwa-postgres container Dashboard > Infrastructure created, which
    # carries no compose labels, so step 1 left it running). docker start covers a leftover or
    # dashboard-created container; compose creates the service only when none exists and .env points
    # at it. For an external server the script stops: rename the database and load the dump as step 3
    # of 11 - Runbook: Restore from Backup shows, then run steps 2-6 below by hand without this
    # PostgreSQL block: nothing after step 1 is restored yet. The upgraded database is kept under a
    # _pre_restore_ name, and sed drops the pg_dump 17 line PostgreSQL 16 rejects. A container psql too
    # old for the dump's \restrict (older than 13.22, 14.19, 15.14, 16.10 or 17.6, or any 12) stops the
    # script at the check before the rename, with nothing after step 1 restored: recreate the container
    # from a fresh postgres:16-alpine as step 3 of 11 - Runbook: Restore from Backup says, then run this
    # script again.
    if ! docker start openwa-postgres 2>/dev/null; then
        grep -qE '^DATABASE_HOST=(postgres|openwa-postgres)$' .env || {
            echo "External PostgreSQL: rollback INCOMPLETE, nothing after step 1 has been restored."
            echo "Load $BACKUP_DIR/database.sql by hand (11 - Runbook: Restore from Backup, step 3),"
            echo "then run steps 2-6 of this script by hand without the PostgreSQL block,"
            echo "moving the recovery journal aside as step 2 ends."
            exit 1
        }
        docker compose --profile postgres up -d postgres
    fi
    docker exec openwa-postgres sh -c 'until pg_isready -q -U "$POSTGRES_USER"; do sleep 1; done'
    docker exec openwa-postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres \
      -c "\restrict openwa" -c "\unrestrict openwa"'
    docker exec openwa-postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres \
      -c "ALTER DATABASE \"$POSTGRES_DB\" RENAME TO \"${POSTGRES_DB}_pre_restore_$(date +%Y%m%d%H%M%S)\"" \
      -c "CREATE DATABASE \"$POSTGRES_DB\" OWNER \"$POSTGRES_USER\""'
    sed '/^SET transaction_timeout = 0;$/d' "$BACKUP_DIR/database.sql" |
      docker exec -i openwa-postgres sh -c 'psql --single-transaction -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
else
    # SQLite
    rm -f ./data/openwa.sqlite-{wal,shm,journal}
    cp "$BACKUP_DIR/openwa.sqlite" ./data/
fi
if [ -f "$BACKUP_DIR/main.sqlite" ]; then
    rm -f ./data/main.sqlite-{wal,shm,journal}
    cp "$BACKUP_DIR/main.sqlite" ./data/
fi
[ -f "$BACKUP_DIR/.api-key" ] && cp "$BACKUP_DIR/.api-key" ./data/
# What the stopped app kept to retry or to hand to plugins, in its recovery journal, belongs to the data
# store just replaced: move it aside, as scripts/restore.sh does, so no later start replays it into the
# restored one; read it or delete it. A RECOVERY_JOURNAL_PATH set in .env names another file: move that
# one instead.
[ -s ./data/recovery-journal.jsonl ] &&
    mv ./data/recovery-journal.jsonl "./data/recovery-journal.jsonl.pre-restore-$(date +%Y%m%d%H%M%S)"

# 3. Restore auth sessions (SESSION_DATA_PATH + BAILEYS_AUTH_DIR)
echo "📥 Restoring auth sessions..."
rm -rf ./data/sessions ./data/baileys
cp -r "$BACKUP_DIR/sessions" ./data/
[ -d "$BACKUP_DIR/baileys" ] && cp -r "$BACKUP_DIR/baileys" ./data/

# 4. Restore configuration
echo "📥 Restoring configuration..."
cp "$BACKUP_DIR/.env" .
cp "$BACKUP_DIR/docker-compose.yml" .

# 5. Start the target version. The repo compose BUILDS the image, so rebuild from the tag checked
#    out in step 1; a deployment pinned to a published image bumps the tag and runs
#    `docker compose pull openwa-api && docker compose up -d --no-build` instead.
echo "▶️ Starting v${TARGET_VERSION}..."
docker compose up -d --build

# 6. Verify
sleep 10
curl -f http://localhost:2785/api/health && echo "✅ Rollback successful"
```

The main DB and `.api-key` must come from the same backup as the data store. Restoring `main.sqlite`
returns every API key to its state at backup time: keys created since then are gone, and keys revoked
since then work again, so revoke those again after the rollback.

> [!TIP]
> For an archive produced by `scripts/backup.sh`, follow
> [11 - Runbook: Restore from Backup](./11-operational-runbooks.md#runbook-restore-from-backup)
> instead. It restores the databases, `.api-key`, the auth state, media and plugin state from the
> archive, but not the host `.env` or compose file, which step 4 above covers, and
> it runs `scripts/restore.sh` from the image against the production compose named volume
> (`openwa-data`) or the Helm PVC. A host run of `./scripts/restore.sh`, like the copies into `./data`
> above, reaches only a bare-metal install or `docker-compose.dev.yml`, which bind-mounts `./data`;
> under the production compose file it fills a directory the container never reads.

### Rollback Decision Tree

```mermaid
flowchart TD
    A[Issue Detected] --> B{Severity?}
    B -->|Critical| C[Immediate Rollback]
    B -->|High| D{Fix Available?}
    B -->|Medium| E{Can Wait?}

    D -->|Yes| F[Apply Hotfix]
    D -->|No| C

    E -->|Yes| G[Schedule Fix]
    E -->|No| D

    C --> H{Backup Age?}
    H -->|< 24h| I[Full Rollback]
    H -->|> 24h| J[Partial Rollback + Data Merge]

    F --> K[Monitor]
    I --> K
    J --> K
    G --> K
```

> [!WARNING]
> A rollback across a browser major upgrade (on amd64, 0.23.5 moved Chrome for Testing from 146 to 153,
> 0.26.0 moves it to 156, 0.29.0 moves it to 157, 0.31.0 moves it to 158 and 0.37.0 moves it to 159; arm64 runs the chromium Debian shipped when each image was
> built) must restore `sessions/` from a backup taken before the first start on the newer image, on both the
> full and the partial branch: a partial rollback that merges data but keeps the current `sessions/` loses
> every whatsapp-web.js login. An older Chrome silently deletes the IndexedDB of a profile a newer Chrome
> has opened, so each previously linked whatsapp-web.js session starts at a QR code instead of reconnecting,
> the log names no cause (0.23.3 and 0.23.4 log only a generic `relink_required` warning), and upgrading
> again does not bring the pairing back. A session first paired on the newer image is not in that backup and
> must be paired again either way.
> Baileys sessions are unaffected.

> [!WARNING]
> A rollback to a release older than 0.23.6 loses API key chat scopes. Those images do not know
> `allowedChats`, so while one runs, a chat-scoped key reaches every chat of the sessions it is
> allowed. Restoring `main.sqlite` from a backup taken before the upgrade, as the script above and
> [11 - Runbook: Version Upgrade](./11-operational-runbooks.md#runbook-version-upgrade) do, avoids the
> rest of this. Keeping the current `main.sqlite` (changing only the image tag, or `helm rollback`,
> which keeps the volume) does not: at its first boot the older image's schema sync drops the
> `allowedChats` column. Upgrading again then stops boot with a `MainSchemaMismatchError` naming
> `api_keys.allowedChats`, because the migrations ledger that 0.24.0 and later write still records the
> column's migration. To recover, restore `main.sqlite` from the backup taken before the rollback,
> which brings the chat scopes back with it, or delete that ledger row as
> [05 - Database Design, section 5.6](./05-database-design.md#56-migration-strategy) shows, after which
> the column comes back empty, which means every chat. Section 5.6 gives the source and compose forms;
> on the Helm chart, scale the StatefulSet to 0, start the helper pod on the release's data PVC as
> [11 - Runbook: Restore from Backup](./11-operational-runbooks.md#runbook-restore-from-backup) does,
> run the same `sqlite3 /app/data/main.sqlite` command there with `kubectl exec openwa-restore --`,
> then delete the pod and scale back to 1. Before such a rollback, revoke every key that has
> `allowedChats` (`POST /api/auth/api-keys/:id/revoke`) and issue new ones after upgrading again.
> Starting the older image with `MAIN_DATABASE_SYNCHRONIZE=false` keeps the column and its values for
> the next upgrade (the compose file forwards it since 0.14.5), but the older image still does not
> enforce them.

> [!WARNING]
> A rollback to a release without blocked capabilities drops every API key blocklist. Such a release
> refuses to start on a `main.sqlite` that records the `deniedPermissions` migration
> (`MainSchemaMismatchError`), so the way back is restoring `main.sqlite` from before the upgrade, in
> which no key blocks anything: a key that existed then and was restricted since reaches everything its
> role and scopes allow again. After such a rollback, revoke every key that had `deniedPermissions`
> (`POST /api/auth/api-keys/:id/revoke`) and issue new ones after upgrading again.

## 14.7 Environment Migration

### Development → Staging

```yaml
# environments/staging.yml
migration:
  source: development
  target: staging

  steps:
    - name: Export the Data DB from development
      command: |
        curl -fsS 'http://dev-host:2785/api/infra/export-data' \
          -H "X-API-Key: $DEV_API_KEY" > /tmp/dev-data.json

    - name: Start staging on an empty data store
      command: |
        # Schema migrations run at boot, so a removed store is recreated from scratch
        docker compose down
        rm -f ./data/openwa.sqlite
        docker compose up -d

    - name: Import into staging
      command: |
        curl -X POST 'http://staging-host:2785/api/infra/import-data' \
          -H "X-API-Key: $STAGING_API_KEY" \
          -H 'Content-Type: application/json' \
          -d @/tmp/dev-data.json

    - name: Configure staging webhooks
      command: |
        curl -X POST 'http://staging-host:2785/api/sessions/{sessionId}/webhooks' \
          -H "X-API-Key: $STAGING_API_KEY" \
          -H 'Content-Type: application/json' \
          -d '{"url":"https://staging-webhook.example.com/openwa","events":["message.received"]}'

    - name: Set staging rate limits
      note: |
        Rate limits are environment variables, not an API — set RATE_LIMIT_MEDIUM_TTL and
        RATE_LIMIT_MEDIUM_LIMIT (plus the SHORT/LONG pairs) in the staging .env, then restart.
```

> [!NOTE]
> The export covers the Data DB only. API keys live in the Main DB and are never transferred — staging
> issues its own keys.

### Staging → Production

```yaml
# environments/production.yml
migration:
  source: staging
  target: production

  pre_checks:
    - name: Staging tests passed
      command: npm run test:e2e
      required: true

    - name: Security scan
      command: npm audit --omit=dev
      required: true

  steps:
    - name: Blue-green deployment
      type: blue-green
      config:
        health_check: /api/health
        switch_after: 60s
        rollback_on_error: true

    - name: Gradual traffic shift
      type: canary
      config:
        initial_percentage: 10
        increment: 10
        interval: 5m
        success_threshold: 99%
```

## 14.8 Data Export/Import

### Full Export

> [!NOTE]
> This is an illustrative standalone script, not a shipped one. `/api/infra/export-data` already covers
> every Data-DB table (see [14.3](#143-database-migration-sqlite--postgresql)); hand-rolled table lists
> like the one below silently drop whatever they omit.

```typescript
// full-export.ts — illustrative, not shipped in the repo

interface ExportOptions {
  outputDir: string;
  includeMedia: boolean;
  includeLogs: boolean;
  compress: boolean;
}

async function fullExport(options: ExportOptions): Promise<void> {
  const fs = require('fs-extra');
  const archiver = require('archiver');

  const exportDir = path.join(options.outputDir, `export-${Date.now()}`);
  await fs.ensureDir(exportDir);

  // 1. Export database tables (Data DB only; the Main DB defaults to local SQLite and is
  //    migrated separately via `migrate:main-to-postgres` / `node --run migrate:main-to-postgres:prod`
  //    when moving to opt-in MAIN_DATABASE_TYPE=postgres)
  console.log('📊 Exporting database...');
  const tables = ['sessions', 'webhooks', 'messages', 'message_batches', 'templates'];

  for (const table of tables) {
    const data = await db.query(`SELECT * FROM ${table}`);
    await fs.writeJson(path.join(exportDir, `${table}.json`), data, { spaces: 2 });
  }

  // 2. Export auth sessions (SESSION_DATA_PATH + BAILEYS_AUTH_DIR)
  console.log('🔐 Exporting auth sessions...');
  await fs.copy('./data/sessions', path.join(exportDir, 'sessions'));
  if (await fs.pathExists('./data/baileys')) {
    await fs.copy('./data/baileys', path.join(exportDir, 'baileys'));
  }

  // 3. Export media (optional)
  if (options.includeMedia) {
    console.log('📁 Exporting media files...');
    await fs.copy('./data/media', path.join(exportDir, 'media'));
  }

  // 4. Export logs (optional)
  if (options.includeLogs) {
    console.log('📝 Exporting logs...');
    await fs.copy('./logs', path.join(exportDir, 'logs'));
  }

  // 5. Export configuration (sanitized)
  console.log('⚙️ Exporting configuration...');
  const config = {
    version: process.env.npm_package_version,
    exportedAt: new Date().toISOString(),
    settings: {
      DATABASE_TYPE: process.env.DATABASE_TYPE,
      STORAGE_TYPE: process.env.STORAGE_TYPE,
      ENGINE_TYPE: process.env.ENGINE_TYPE,
    },
  };
  await fs.writeJson(path.join(exportDir, 'config.json'), config, { spaces: 2 });

  // 6. Compress (optional)
  if (options.compress) {
    console.log('🗜️ Compressing export...');
    const output = fs.createWriteStream(`${exportDir}.tar.gz`);
    const archive = archiver('tar', { gzip: true });

    archive.pipe(output);
    archive.directory(exportDir, false);
    await archive.finalize();

    await fs.remove(exportDir);
    console.log(`✅ Export complete: ${exportDir}.tar.gz`);
  } else {
    console.log(`✅ Export complete: ${exportDir}`);
  }
}
```

### Full Import

> [!NOTE]
> Also illustrative, not a shipped script — `/api/infra/import-data` is the supported counterpart to
> the export above.

```typescript
// full-import.ts — illustrative, not shipped in the repo

interface ImportOptions {
  inputPath: string;
  mergeStrategy: 'replace' | 'merge' | 'skip-existing';
  dryRun: boolean;
}

async function fullImport(options: ImportOptions): Promise<void> {
  const fs = require('fs-extra');
  const tar = require('tar');

  let importDir = options.inputPath;

  // Extract if compressed
  if (options.inputPath.endsWith('.tar.gz')) {
    importDir = options.inputPath.replace('.tar.gz', '-extracted');
    await tar.extract({
      file: options.inputPath,
      cwd: importDir,
    });
  }

  // Validate export
  const configPath = path.join(importDir, 'config.json');
  if (!(await fs.pathExists(configPath))) {
    throw new Error('Invalid export: config.json not found');
  }

  const exportConfig = await fs.readJson(configPath);
  console.log(`📦 Importing from v${exportConfig.version}`);
  console.log(`📅 Exported at: ${exportConfig.exportedAt}`);

  if (options.dryRun) {
    console.log('🔍 DRY RUN - No changes will be made');
  }

  // Import order matters (foreign keys)
  const importOrder = ['sessions', 'webhooks', 'messages', 'message_batches', 'templates'];

  for (const table of importOrder) {
    const dataPath = path.join(importDir, `${table}.json`);
    if (!(await fs.pathExists(dataPath))) continue;

    const data = await fs.readJson(dataPath);
    console.log(`📥 Importing ${table}: ${data.length} records`);

    if (!options.dryRun) {
      await importTable(table, data, options.mergeStrategy);
    }
  }

  // Import auth sessions
  for (const [dir, target] of [
    ['sessions', './data/sessions'],
    ['baileys', './data/baileys'],
  ]) {
    const authPath = path.join(importDir, dir);
    if (await fs.pathExists(authPath)) {
      console.log(`🔐 Importing auth state: ${dir}...`);
      if (!options.dryRun) {
        await fs.copy(authPath, target, {
          overwrite: options.mergeStrategy === 'replace',
        });
      }
    }
  }

  console.log('✅ Import complete');
}
```

## 14.9 Troubleshooting Migration Issues

### Common Issues

| Issue                    | Cause                    | Solution                                                                                                                                                                                                |
| ------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session not reconnecting | Auth data corrupted      | Re-scan QR code                                                                                                                                                                                         |
| Foreign key errors       | Row without its parent   | The import restores in a fixed order and rolls back whole, naming the row in `warnings`: fix or remove that row in the archive and post it again                                                        |
| Duplicate key errors     | Id twice in the archive  | The import clears what it restores first, so only a repeat inside the archive collides: it rolls back whole and names the id in `warnings`; remove the repeat and post again                            |
| Permission denied        | Data directory ownership | Keep the entrypoint's root start and its `cap_add` entries, and use the named volume; a host `chown` is not a fix (see [12 - Volume Permissions](./12-troubleshooting-faq.md#issue-volume-permissions)) |
| Out of memory            | Large export             | Increase Docker memory limit                                                                                                                                                                            |

### PostgreSQL: boot crash-loop after upgrading a `DATABASE_SYNCHRONIZE=true` deployment

**Symptom:** after upgrade, the container crash-loops on boot. `docker logs` shows one of:

- `column "id" is of type uuid but default expression is of type character varying`
- `foreign key constraint ... cannot be implemented ... incompatible types: character varying and uuid`

**Cause:** a deployment previously bootstrapped with `DATABASE_SYNCHRONIZE=true` on PostgreSQL has native `uuid` `id`/FK columns (TypeORM derives them from `@PrimaryGeneratedColumn('uuid')`), while the migration chain assumes `varchar`. The two are incompatible, and migrations run unconditionally on the Postgres data connection (`migrationsRun: true`), so boot cannot complete (issue #690).

**Fix (automatic for most deployments):** OpenWA ships a guard migration (`NormalizeSynchronizeUuidColumns`, ordered before the first collision) that converts the affected `uuid` columns to `varchar` on the next boot. For small-to-medium databases this is transparent — upgrade and restart.

**Large-database maintenance window:** the conversion rewrites `messages` and `message_batches` in full under an exclusive lock. If either table is large (millions of rows) and your orchestrator's liveness/readiness grace is tight, run the migration against the stopped app during a planned window:

```bash
docker compose down
DATABASE_TYPE=postgres DATABASE_HOST=... DATABASE_USERNAME=... \
  DATABASE_PASSWORD=... DATABASE_NAME=openwa npm run migration:run
docker compose up -d
```

(The CLI runner does not impose a statement timeout; the migration lifts it via `SET LOCAL`.)

The CLI reads `.env` and `data/.env.generated` of the directory it runs in, and stops, naming the file, when one exists but cannot be read (a directory where a bind mount found no file, or a file owned by the container user with mode 0600). Run it as the user that owns them, or inside the image with `docker compose run --rm openwa-api node --run migration:run:prod`.

`DATABASE_SYNCHRONIZE=true` on PostgreSQL is unsupported for production. Leave it unset (the default `false`) and let migrations manage the schema.

### Debug Commands

```bash
# Check database integrity
sqlite3 ./data/openwa.sqlite "PRAGMA integrity_check;"

# Verify auth session files (directories are named after the session id)
ls -la ./data/sessions/session-*/
ls -la ./data/baileys/          # Baileys engine

# Check file permissions
stat ./data/openwa.sqlite
stat ./data/sessions

# Verify PostgreSQL connection
psql -h "$DATABASE_HOST" -U "$DATABASE_USERNAME" -d "$DATABASE_NAME" -c "SELECT version();"

# Check migration status (add :main for the auth/audit connection)
npm run migration:show

# There is no per-migration re-run: migration:run applies the whole pending chain, and a failed
# migration is not recorded (its run rolls back). migration:revert runs the down() of the newest
# migration that succeeded, which can delete data: it belongs to a planned downgrade (14.6).
```

---

<div align="center">

[← 13 - Horizontal Scaling Guide](./13-horizontal-scaling.md) · [Documentation Index](./README.md) · [Next: 15 - Project Roadmap →](./15-project-roadmap.md)

</div>
