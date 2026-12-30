# 10 - DevOps & Infrastructure

> **⚠️ Conceptual reference.** Some examples here predate the shipped runtime and may not
> match it exactly. The **authoritative** sources are the repo's `Dockerfile`, `docker-compose.yml`
> (Docker socket-proxy threat model, gosu non-root drop, loopback-bound datastores, container
> hardening), and `.env.example` (canonical env var names). Where this doc and those disagree,
> the files win. In particular: the API master key env is `API_MASTER_KEY`, datastores have no
> default credentials, and production migrations use `node --run migration:run:prod`.

## 10.1 Infrastructure Overview

OpenWA defaults to a **single-replica** deployment (`replicas: 1` on SQLite) and supports opt-in
multi-replica HA via a Kubernetes StatefulSet (one replica per PVC, backed by shared PostgreSQL for
both `data` and `main`, Redis, and `SESSION_PROXY_SECRET`; see §10.2 and
[13 - Horizontal Scaling Guide](./13-horizontal-scaling.md)). The repo has no staging/production
environments and no auto-deploy: CI builds and publishes images, and pulling one onto a server is
the operator's step.

```mermaid
flowchart TB
    subgraph Development["Development"]
        DEV[Local Docker Compose]
    end

    subgraph Registry["Container Registry"]
        GHCR["GHCR branch / SHA / release tags"]
    end

    subgraph Deployment["Deployment (single server)"]
        PROXY[Reverse Proxy]
        PROXY --> APP[OpenWA - one instance]
        APP --> DB[(PostgreSQL or SQLite)]
        APP --> REDIS[(Redis - optional)]
        APP --> VOL["Data volume (/app/data)"]
    end

    DEV --> |CI builds and pushes| GHCR
    GHCR --> |operator pulls| Deployment
```

## 10.2 Docker Configuration

### Dockerfile

The repo `Dockerfile` is the source of truth; this section quotes the directives that matter
rather than a second full copy. It is a two-stage build on a digest-pinned `node:22-slim`:

```dockerfile
# Builder stage. --include=dev is required: a platform that leaks NODE_ENV=production into the
# build (Coolify does) would otherwise skip @nestjs/cli and fail with `nest: not found`.
RUN PUPPETEER_SKIP_DOWNLOAD=true npm ci --include=dev --fetch-retries=3 --fetch-retry-mintimeout=2000
RUN npm run build && npm run dashboard:ci -- --include=dev --fetch-retries=3 --fetch-retry-mintimeout=2000 && npm run dashboard:build && rm -f dist/*.tsbuildinfo

# Production stage: runtime dependencies only, without install scripts; the dependency patchers
# run in the same RUN, and any one failing fails the build. Global npm, npx, and corepack are
# removed at the end of the layer so the runtime image carries no bundled npm dependency tree.
RUN npm ci --omit=dev --ignore-scripts --fetch-retries=3 --fetch-retry-mintimeout=2000 \
    && node scripts/patch-wwebjs-newsletter-preview.js \
    # ... one `&& node scripts/patch-*.js \` line per patcher ...
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/lib/node_modules/corepack /usr/local/bin/corepack /root/.npm

HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD curl -f "http://127.0.0.1:${PORT:-2785}/api/health/ready" || exit 1

# dumb-init is PID 1; the entrypoint runs as root, fixes /app/data ownership, then drops to the
# openwa user with gosu before it execs the command.
ENTRYPOINT ["dumb-init", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "dist/main"]
```

The image deliberately has no `USER openwa` directive and no `chown -R` over `/app`: a full chown
walks every production dependency (#1045), so the entrypoint re-owns only the writable data volume
and then drops privileges. Chromium comes from Chrome for Testing on amd64 and from Debian's
`chromium` package on arm64; see the `Dockerfile` for the multi-arch build.

The healthcheck probes the `PORT` of the container environment, falling back to 2785. To run the
image on another port, pass `PORT` as an environment variable (`docker run -e PORT=8080 ...`): the
probe never reads a mounted `.env` or `data/.env.generated`, so a `PORT` set only in one of those
files moves the app but not the probe, and the container stays `unhealthy`. Boot refuses a `PORT`
with surrounding whitespace, which the probe URL would carry verbatim.

Leave `BIND_HOST` unset inside a container: with `127.0.0.1` a published port no longer reaches the
app, and with the container's own address the probe of `127.0.0.1` fails. Restrict the host side
instead (`docker run -p 127.0.0.1:2785:2785 ...`).

### Docker Compose (Development)

The repo's own `docker-compose.dev.yml` is a single-container local smoke test that runs the
**production** image against a bind-mounted `./data` — it has no source mount and no `start:dev`.
The multi-service file below is a hypothetical hot-reload variant you would write yourself under a
different name (writing it to `docker-compose.dev.yml` would overwrite the shipped file); the
`builder` target is the first stage of the repo `Dockerfile`.

```yaml
# docker-compose.hotreload.yml (write this yourself; not shipped in the repo)
version: '3.8'

services:
  app:
    build:
      context: .
      target: builder
    command: npm run start:dev
    ports:
      - '2785:2785'
    environment:
      - NODE_ENV=development
      - DATABASE_TYPE=postgres
      - DATABASE_HOST=postgres
      - DATABASE_PORT=5432
      - DATABASE_NAME=openwa
      - DATABASE_USERNAME=openwa
      - DATABASE_PASSWORD=openwa
      - REDIS_ENABLED=true
      - REDIS_HOST=redis
      - REDIS_PORT=6379
      # The env var is API_MASTER_KEY (not API_KEY_MASTER); never hardcode a key — set a
      # strong secret. Production refuses to boot with a placeholder/default.
      - API_MASTER_KEY=
      # Pins the plugin directory onto the data volume. This is also the default, so the setting is
      # belt-and-braces — it keeps working if the volume is mounted somewhere else.
      - PLUGINS_DIR=/app/data/plugins
    volumes:
      - ./:/app
      - /app/node_modules
      # Everything the app writes locally (session auth, the main (auth/audit) SQLite DB, media,
      # plugins) lives under /app/data; with DATABASE_TYPE=postgres above, the data DB does not
      - openwa-data:/app/data
    depends_on:
      - postgres
      - redis
    restart: unless-stopped

  postgres:
    image: postgres:16-alpine
    environment:
      - POSTGRES_USER=openwa
      - POSTGRES_PASSWORD=openwa
      - POSTGRES_DB=openwa
    volumes:
      - postgres-data:/var/lib/postgresql/data
    ports:
      - '127.0.0.1:5432:5432'

  redis:
    image: redis:7-alpine
    volumes:
      - redis-data:/data
    ports:
      - '127.0.0.1:6379:6379'

  # No separate dashboard service: the `app` image bundles the dashboard SPA and serves it
  # from the same port (2785) via NestJS. Open http://localhost:2785 for the UI.

volumes:
  postgres-data:
  redis-data:
  openwa-data:
```

### Docker Compose (Production)

The repo ships `docker-compose.yml` (full stack, builds the image from source) and
`docker-compose.dev.yml` (local smoke test). The file below is an image-based variant you would
write yourself for a release deployment; it mirrors the shipped compose in the part that matters —
the single `/app/data` volume that holds session auth, the main (auth/audit) SQLite DB, media and
plugins. Note the example below sets `DATABASE_TYPE=postgres`, so the **data** database lives in
PostgreSQL and needs its own backup; only with the SQLite default (what the shipped
`docker-compose.yml` leaves in place) does the data DB sit in this volume too.

```yaml
# docker-compose.release.yml (write this yourself; not shipped in the repo)
version: '3.8'

services:
  app:
    image: ghcr.io/rmyndharis/openwa:latest
    # Teardown takes up to 80 s with every datastore on; raise this by the amount SHUTDOWN_DELAY_MS or
    # WEBHOOK_SHUTDOWN_DRAIN_MS exceeds its default, or Docker's 10 s default kills the container mid-teardown.
    stop_grace_period: 90s
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: '2'
          memory: 2G
        reservations:
          cpus: '1'
          memory: 1G
    environment:
      - NODE_ENV=production
      - DATABASE_TYPE=postgres
      - DATABASE_HOST=${DATABASE_HOST}
      - DATABASE_PORT=${DATABASE_PORT}
      - DATABASE_NAME=${DATABASE_NAME}
      - DATABASE_USERNAME=${DATABASE_USERNAME}
      - DATABASE_PASSWORD=${DATABASE_PASSWORD}
      - REDIS_ENABLED=true
      - REDIS_HOST=${REDIS_HOST}
      - REDIS_PORT=${REDIS_PORT}
      - API_MASTER_KEY=${API_MASTER_KEY}
      # Pins the plugin directory onto the data volume. This is also the default, so the setting is
      # belt-and-braces — it keeps working if the volume is mounted somewhere else.
      - PLUGINS_DIR=/app/data/plugins
    volumes:
      # Session auth, the main (auth/audit) SQLite DB, media and plugins all live here — losing
      # this volume loses the linked WhatsApp sessions and the API keys.
      - openwa-data:/app/data
    healthcheck:
      test: ['CMD', 'curl', '-f', 'http://127.0.0.1:2785/api/health/ready']
      interval: 30s
      timeout: 10s
      retries: 3
    restart: always

  nginx:
    image: nginx:alpine
    ports:
      - '80:80'
      - '443:443'
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
      - ./certs:/etc/nginx/certs:ro
    depends_on:
      - app
    restart: always

volumes:
  openwa-data:
    driver: local
```

> [!IMPORTANT]
> **Keep `replicas: 1` for this single-volume Compose stack.** The example above mounts one local
> `openwa-data` volume and leaves `MAIN_DATABASE_TYPE=sqlite` (the default), so scaling this stack
> would share one local session directory across tasks and keep `main.sqlite` node-local. For
> supported multi-replica HA, deploy the Kubernetes StatefulSet Helm chart below (`replicaCount > 1`)
> with per-pod PVCs, shared PostgreSQL for both `data` and `main` (`DATABASE_TYPE=postgres`,
> `MAIN_DATABASE_TYPE=postgres`), Redis (`REDIS_ENABLED=true`), shared `SESSION_PROXY_SECRET` and
> `API_KEY_PEPPER`, stable `NODE_ID`/`NODE_URL`, and `TRUSTED_PROXIES` for forwarded calls. Live
> engine handles remain in one process's `EngineRegistry` (`src/engine/engine-registry.service.ts`),
> and PostgreSQL leases use the database clock (`clock_timestamp() AT TIME ZONE 'UTC'`), while
> ordinary NTP sync keeps `SESSION_PROXY_SECRET` 30-second hop signatures aligned. See
> [13 - Horizontal Scaling Guide](./13-horizontal-scaling.md) for full details and remaining
> pod-local limits (third-party `.zip` plugin bundles, per-process WebSocket rate-limit buckets,
> engine watchdogs, bulk-batch drivers, and MCP locality).

### Helm Chart (Kubernetes)

The maintained way to deploy on Kubernetes is the Helm chart at `charts/openwa/`:

```bash
helm install openwa ./charts/openwa \
  --set secretEnv.API_MASTER_KEY=$(openssl rand -base64 32)
```

It renders a StatefulSet defaulting to a single replica (`replicaCount: 1` on SQLite) with opt-in
multi-replica HA (`replicaCount > 1` once shared PostgreSQL for both `data` and `main` via
`env.DATABASE_TYPE=postgres` and `env.MAIN_DATABASE_TYPE=postgres`, Redis via
`env.REDIS_ENABLED=true`, and `SESSION_PROXY_SECRET` are configured; the chart then injects
Downward-API `POD_NAME`/`NODE_ID` and headless-Service `NODE_URL` automatically). Each pod gets a
PVC for `/app/data` (`persistence.size: 10Gi` by default; sized for auth, SQLite metadata, and light traffic, because `MESSAGE_RETENTION_DAYS=0` and `MESSAGE_INLINE_MEDIA=inline` can exhaust `10Gi` rapidly on media-heavy accounts unless retention, `MESSAGE_INLINE_MEDIA=archive`, `STORAGE_TYPE=s3`, or `MEDIA_DOWNLOAD_ENABLED=false` is configured), the compose hardening mirrored (read-only rootfs, dropped capabilities,
bounded writable `emptyDir` at `/tmp`), and optional Ingress / PodDisruptionBudget /
ServiceMonitor. Configuration goes through free-form `env` and `secretEnv` maps (any variable from
`.env.example` works; see `charts/openwa/README.md` and the inline comments in
`charts/openwa/values.yaml`). Note that when `existingSecret` is set for `replicaCount > 1`,
`charts/openwa/templates/statefulset.yaml` checks only that `existingSecret` is non-empty and
ignores `secretEnv`, so ensure that Secret includes `SESSION_PROXY_SECRET`, `API_KEY_PEPPER`, and
database credentials. The raw k8s manifests in
[13 - Horizontal Scaling Guide](./13-horizontal-scaling.md) are a reference for operators who do
not use Helm; the chart is the authoritative artifact.

## 10.3 CI/CD Pipeline

### GitHub Actions Workflow

`.github/workflows/ci.yml` (`name: CI`) runs on pushes and pull requests targeting `main`. It is
**integration only** — no job deploys anywhere. The final job publishes branch and SHA image
tags to GHCR; `latest` is deliberately not set there and moves only through the separate,
boot-smoke-gated release workflow.

The per-job step lists live in [docs/09 §9.6](./09-testing-strategy.md#96-ci-checks), which a spec
keeps in sync with the workflow (`src/common/docs-ci-jobs.spec.ts`). Restating them here is what let
this section rot: it described a `dashboard` job with no formatting step and a `chart` job with no
kubeconform long after both had one. What this page adds instead is the shape of the graph.

`changes` classifies the paths a pull request touches. `lint`, `audit`, `test` and `test-postgres`
start with it and wait for nothing; `dashboard`, `scripts-smoke`, `chart` and `docker` wait only for
it, and skip when it reports a documentation-only change. `build` waits on `lint`, `audit`, `test`,
`dashboard`, `scripts-smoke` and `chart` (`test-postgres` is not among them).

`docker` does not wait for those gates, so its build time overlaps them instead of following the
slowest. It builds each architecture on a runner of its own architecture, and on push events pushes
the image by digest under no tag. `publish` runs on push events only, after `build`, `test-postgres`
and both `docker` builds, and is the only job that gives an image a name: `ghcr.io/<owner>/<repo>:<sha>`
exists only for a tree that passed every gate including the real PostgreSQL run. Fork pull requests
build both architectures without publishing.

Rollout is left to the operator — the repo has no SSH deploy step, no staging/production
environments and no auto-deploy on merge.

`.github/workflows/security-scan.yml` (`name: Scheduled Security Scan`) complements the merge-time
gates with a weekly run (Wednesdays 03:00 UTC, plus `workflow_dispatch`): it re-runs the `audit`
job's checks against the current npm dependency trees (failing rather than skipping when npm's audit
endpoint cannot answer via `CHECK_AUDIT_REQUIRED=1`), audits the Python SDK (`pip-audit`) and PHP
SDK (`composer audit --locked`), runs a repository-wide Trivy filesystem scan, and runs the release
workflow's `image-scan` against the published `latest` image on both architectures. A newly published
advisory therefore turns something red within days instead of waiting for the next push or release. A third job,
`base-image-drift`, fails when the two `node:22-slim` FROM lines in the `Dockerfile` pin different
digests, or when the pin differs from what the tag serves today and either the tag has served that
image for 7 or more days, or for 3 or more days with the pin last changed 28 or more days ago; merge
the pending Dependabot digest refresh, or refresh both FROM lines by hand. A fourth job,
`chrome-drift`, compares the amd64 Chrome for Testing pin in the `Dockerfile` against the Chrome for
Testing Stable channel and fails once a newer Stable build has been live (from its `Last-Modified`
header) for 7 or more days, or for 3 or more days with the pin last changed 28 or more days ago
(falling back to a 7-day pin-age grace if the header cannot be read). `chrome-drift` also checks the
arm64 `EXPECTED_ARM64_CHROMIUM_MAJOR` pin in the `Dockerfile` against Debian
`bookworm-security/main/binary-arm64/Packages.xz`, failing when upstream moves to a new Chromium major
and warning if the Debian mirror or index cannot be read.

`.github/workflows/release.yml` supports `workflow_dispatch` with `dry_run: true` (the default;
`dry_run: false` is rejected on manual dispatch) to rehearse the full gate suite, multi-arch image build,
boot smoke, vulnerability scan, and tag resolution on a staging tag without promoting mutable tags or
publishing a GitHub Release. On real tag pushes, `promote` re-checks each live registry channel
immediately before moving `latest` or an `X.Y` minor tag so re-running a failed job after a newer release
cannot regress a channel backwards using cached `release-tags` output.

`.github/workflows/codeql.yml` runs CodeQL static analysis on pushes and pull requests to `main` (and
weekly on Thursdays at 04:00 UTC) across `javascript-typescript`, `go`, `python`, and `java-kotlin`.

## 10.4 Deployment Architecture

### Single Server Deployment

```mermaid
flowchart TB
    subgraph Server["Single Server"]
        NGINX[Nginx Reverse Proxy]
        NGINX --> APP[OpenWA App]
        APP --> PG[(PostgreSQL)]
        APP --> RD[(Redis)]
        APP --> FS[File Storage]
    end

    Internet --> NGINX
```

### Multi-Server Deployment

> **Opt-in multi-replica HA (single-replica default).** OpenWA defaults to `replicaCount: 1` on
> SQLite. Running multiple `OpenWA` replicas is supported when every replica uses its own
> persistent volume (such as a Kubernetes StatefulSet PVC), shares PostgreSQL for both `data` and
> `main` (`DATABASE_TYPE=postgres`, `MAIN_DATABASE_TYPE=postgres`), enables Redis
> (`REDIS_ENABLED=true`), and sets a shared `SESSION_PROXY_SECRET`, `API_KEY_PEPPER`, and per-node
> `NODE_ID`/`NODE_URL`. See [13 - Horizontal Scaling Guide](./13-horizontal-scaling.md) for full
> prerequisites, session leasing, inter-node forwarding, and remaining pod-local limits.

```mermaid
flowchart TB
    subgraph External["External"]
        CDN[CDN / CloudFlare]
    end

    subgraph LoadBalancer["Load Balancer"]
        LB[HAProxy / Nginx]
    end

    subgraph AppServers["Application Servers"]
        APP1[OpenWA 1]
        APP2[OpenWA 2]
        APP3[OpenWA N]
    end

    subgraph DataLayer["Data Layer"]
        PG[(PostgreSQL Primary)]
        PGR[(PostgreSQL Replica)]
        RD[(Redis Cluster)]
        S3[(S3 Storage)]
    end

    CDN --> LB
    LB --> APP1 & APP2 & APP3
    APP1 & APP2 & APP3 --> PG
    APP1 & APP2 & APP3 --> RD
    APP1 & APP2 & APP3 --> S3
    PG --> PGR
```

## 10.5 Environment Configuration

### Environment Variables

```bash
# .env — excerpt of the commonly-tuned keys. The repo's `.env.example` is the canonical,
# fully annotated list; add nothing here that does not appear there.
# Keys the dashboard manages (Dashboard > Infrastructure) are commented out with their defaults:
# an uncommented key in .env pins that value over the one the dashboard saves (see the header of
# `.env.example`). Uncomment only what you intend to manage by hand.

# ===========================================
# APPLICATION
# ===========================================
NODE_ENV=production
PORT=2785
# The global `/api` prefix is fixed in code — there is no env var for it.
LOG_LEVEL=info
LOG_FORMAT=json

# ===========================================
# DATABASE (choose one)
# ===========================================
# Option 1: SQLite (for minimal deployments)
# For SQLite, DATABASE_NAME is the database FILE PATH.
# DATABASE_TYPE=sqlite
# DATABASE_NAME=./data/openwa.sqlite

# Option 2: PostgreSQL (for production) — DATABASE_NAME is the database NAME here
# DATABASE_TYPE=postgres
# DATABASE_HOST=localhost
# DATABASE_PORT=5432
# DATABASE_NAME=openwa
# DATABASE_USERNAME=user
# DATABASE_PASSWORD=pass
# DATABASE_POOL_SIZE=10
# DATABASE_SSL=false

# ===========================================
# MEDIA STORAGE (choose one)
# ===========================================
# What the selected store holds: received status media, always, under statuses/<sessionId>/.
# Chat message media is copied there only with CHAT_MEDIA_ARCHIVE_ENABLED=true, under
# chat-media/<sessionId>/; media this account sent also needs CHAT_MEDIA_ARCHIVE_OUTBOUND=true.
# With the archive off, chat media stays inline on the message row (up to MEDIA_DOWNLOAD_MAX_BYTES,
# 50 MiB by default, encoded as base64 at ~4/3 of file size), where
# GET /api/sessions/:sessionId/messages/:chatId/:messageId/media still serves it.
# With the archive on, the row keeps its inline copy too unless MESSAGE_INLINE_MEDIA=archive, which
# makes the store the only copy of archived media: back it up alongside the database.
# Archive-mode caveats:
# - CHAT_MEDIA_ARCHIVE_ENABLED=true is required for MESSAGE_INLINE_MEDIA=archive.
# - CHAT_MEDIA_ARCHIVE_MAX_BYTES defaults to 25 MiB (vs MEDIA_DOWNLOAD_MAX_BYTES 50 MiB), so files
#   between 25 MiB and 50 MiB remain inline unless CHAT_MEDIA_ARCHIVE_MAX_BYTES is raised.
# - CHAT_MEDIA_ARCHIVE_OUTBOUND defaults to false (sent media stay inline only unless enabled).
# - MESSAGE_RETENTION_DAYS defaults to 0 (keep forever) and CHAT_MEDIA_ARCHIVE_TTL_DAYS defaults
#   to 0 (keep archive files forever); OpenWA logs a boot warning when retention is 0 and
#   MEDIA_DOWNLOAD_ENABLED is not false.
# - A SQLite file gives the space of deleted rows back to the disk while OpenWA runs. One created by
#   OpenWA 0.43.0 or older does so once it was compacted (SQLITE_COMPACT_ON_START=true, then restart).
# On S3 every key sits under the S3_KEY_PREFIX root (default media/, so media/chat-media/...).
# While S3 has not been reachable since boot, or its credentials are missing, files go to
# STORAGE_LOCAL_PATH instead.
# The other CHAT_MEDIA_* settings (size cap, TTL, orphan sweep) are in .env.example.
# STORAGE_TYPE accepts only `local` or `s3` — env validation rejects anything else and the app
# FAILS TO BOOT ("Invalid environment configuration"). There is no silent fallback to local disk.
# Option 1: Local filesystem (default)
# STORAGE_TYPE=local
# STORAGE_LOCAL_PATH=./data/media

# Option 2: S3 (AWS) — leave S3_ENDPOINT unset; the SDK derives it from the region
# STORAGE_TYPE=s3
# S3_BUCKET=openwa
# S3_REGION=ap-southeast-1
# S3_ACCESS_KEY_ID=your-access-key
# S3_SECRET_ACCESS_KEY=your-secret-key

# Option 3: MinIO / other S3-compatible store — same STORAGE_TYPE=s3 plus an endpoint.
# Setting S3_ENDPOINT is what enables path-style addressing; there is no separate flag.
# STORAGE_TYPE=s3
# S3_ENDPOINT=http://minio:9000
# S3_BUCKET=openwa
# S3_ACCESS_KEY_ID=your-access-key
# S3_SECRET_ACCESS_KEY=your-secret-key

# One deployment per bucket and key prefix. S3_KEY_PREFIX (default media/) is the key root: give a
# second deployment with its own database its own bucket or a non-overlapping prefix (neither may
# start with the other: use siblings such as prod/ and staging/, never media/ and media/staging/).
# An overlap puts the other deployment's objects in this one's storage stats and export, and each
# one's orphan sweeps delete the other's media. The same applies to a shared STORAGE_LOCAL_PATH. Changing the prefix on a
# live deployment hides existing objects: export storage, change it, then import.
# S3_KEY_PREFIX=media/

# ===========================================
# CACHE & QUEUE
# ===========================================
# Both are opt-in and both need a reachable Redis, configured with the discrete host/port pair
# (there is no REDIS_URL). Defaults: no cache at all (CacheService stores nothing and every read falls
# through to the database — there is no in-memory tier) and inline (non-queued) dispatch.
# REDIS_ENABLED=false
# REDIS_HOST=localhost
# REDIS_PORT=6379
# REDIS_TLS=false      # true for a Redis that requires TLS (not the built-in container: the boot refuses REDIS_TLS=true
#                      # and a named REDIS_USERNAME beside it, as it serves plain TCP and only the default user); every client
#                      # (cache, rate limits, queue, WebSocket fan-out) uses it. Private CA: NODE_EXTRA_CA_CERTS in the launch
#                      # environment (shell, systemd, compose environment:), not in .env
# REDIS_CACHE_DB=1     # logical database for the cache
# Redis-backed caching switches on when REDIS_ENABLED=true OR CACHE_ENABLED=true — enabling Redis
# for the queue alone therefore also enables the cache.
# CACHE_ENABLED=true
# QUEUE_ENABLED=true   # process webhooks/ingress through the BullMQ queue (managed in Dashboard >
#                      # Infrastructure; intentionally omitted from docker-compose.yml `environment:`
#                      # so data/.env.generated applies unless set directly in bare-metal .env or Helm)
# The built-in container (and the compose redis service) caps Redis at 256 MB of its 512 MB memory limit,
# leaving the rest for fragmentation and the append-only rewrite. Once full it refuses new jobs and the
# gateway dispatches webhooks and ingress deliveries directly instead of queueing them.
# Finished jobs past their retention age (an hour, failed ones a day) are also removed every five minutes,
# so a full Redis takes new jobs again once they have aged out, even when no job can finish.
# A load whose jobs younger than that need more than 256 MB is delivered directly while Redis is full: raise
# the redis service's mem_limit and --maxmemory together in a compose override (maxmemory about half).
# Deployments that use the queue on one shared Redis need a distinct QUEUE_PREFIX each (default bull; up
# to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit). A queue is named
# only by its prefix and name, so two deployments on the same prefix take each other's webhook jobs and
# complete them without delivering.
# Replicas of one deployment share a value; changing it on a live deployment leaves the jobs queued under
# the old prefix unprocessed. The prefix covers the queues only: with REDIS_ENABLED=true the rate-limit
# counters and the WebSocket fan-out channel are shared as well, and events reach the clients of every
# deployment on that Redis, so give each such deployment a Redis of its own.
# QUEUE_PREFIX=bull

# ===========================================
# WHATSAPP ENGINE
# ===========================================
# ENGINE_TYPE=baileys   # whatsapp-web.js (default) | baileys; omit to use the dashboard selection

# Session
# SESSION_DATA_PATH=./data/sessions
# Auto-start previously authenticated sessions on boot. Defaults to false in runtime, docker-compose.yml,
# and the Helm chart (docker-compose.dev.yml defaults unset to true for local development convenience).
# Set true on a single-instance production install so crash-restarts reconnect linked sessions; in HA
# multi-replica clusters, auto-start only starts sessions whose credentials live on the local pod.
# AUTO_START_SESSIONS=false

# Puppeteer (for whatsapp-web.js)
# Path to a system Chromium/Chrome binary. Leave unset to use the bundled browser; the Docker image sets its own.
# PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
# PUPPETEER_HEADLESS=true
# PUPPETEER_ARGS=--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage,--disable-gpu
# Optional per-browser-command budget, ms. Unset = Puppeteer's own budget. Raise only after a read answers
# 503 "did not answer ... in time" or fails with "Runtime.callFunctionOn timed out"; positive integer, max
# 2147483647 (cost: see docs/12).
# PUPPETEER_PROTOCOL_TIMEOUT_MS=300000

# ===========================================
# SECURITY
# ===========================================
# First-boot seed for the initial ADMIN key, ignored once any key exists. Leave it unset to
# generate a random key into data/.api-key, or set one generated with: openssl rand -base64 32
# API_MASTER_KEY=
# Optional HMAC pepper so a DB leak alone can't precompute key hashes. Generate a random value
# (openssl rand -base64 32); setting or changing it invalidates every API key issued before.
# API_KEY_PEPPER=

# ===========================================
# WEBHOOK
# ===========================================
WEBHOOK_TIMEOUT=10000
WEBHOOK_RETRY_DELAY=5000
WEBHOOK_DISPATCH_CONCURRENCY=16
WEBHOOK_DISPATCH_MAX_QUEUED=1000
# WEBHOOK_DISPATCH_CONCURRENCY caps inline POSTs in flight; a delivery waiting out a retry backoff
# holds no slot. Running, parked, and backoff-waiting inline deliveries together are capped at
# WEBHOOK_DISPATCH_CONCURRENCY + WEBHOOK_DISPATCH_MAX_QUEUED; past that bound a new delivery is
# shed and left for the outbox sweep. Once a webhook's attempt fails, this process caps that
# session's deliveries to it at WEBHOOK_DEGRADED_SESSION_CONCURRENCY at once
# (default: a quarter of WEBHOOK_DISPATCH_CONCURRENCY or WEBHOOK_WORKER_CONCURRENCY, at least 1).
# With the queue disabled, the cap applies to inline deliveries admitted after the failure; ones
# admitted before it (running, parked, or in their retries) are not counted. The direct delivery
# used when Redis rejects an enqueue is not capped. Queued, it applies to every job attempt
# that starts afterwards, including retries and jobs already waiting (the rest wait in the delayed
# set without spending an attempt, each wait doubling up to 64 times WEBHOOK_RETRY_DELAY (at
# least 1 s), plus up to as much again in jitter); only an attempt already running is not counted.
# The failing state and the cap are held per process, not per cluster.
# The first 2xx from the webhook lifts it. With the queue disabled, a session parks at most a
# quarter of WEBHOOK_DISPATCH_MAX_QUEUED behind that limit and sheds the rest, so other sessions
# keep room. Opt-in events such as message.receipt are bounded per receiving webhook instead: a
# quarter of WEBHOOK_DISPATCH_CONCURRENCY deliveries run at once, divided among the session's
# webhooks that name the event, and three quarters of
# WEBHOOK_DISPATCH_MAX_QUEUED events wait; further ones are dropped, not replayed, and counted in
# openwa_webhook_delivery_failures_total. A webhook whose receiver never answers holds only its own
# places, but the pool is shared: a session holds at most a quarter of it at once (four at the
# defaults) however many of its webhooks name the event, and another session's events wait for a slot
# once such sessions together hold all of them, which is four sessions at the defaults. There is
# no process-wide cap on the events waiting.
# Each running, parked or backoff-waiting inline delivery holds its event's inline media
# (up to 4/3 x WEBHOOK_MEDIA_INLINE_MAX_BYTES as base64), about 1.3 GiB per process at the defaults
# when every slot is taken; lower these caps or enable the queue to reduce it.
# WEBHOOK_DEGRADED_SESSION_CONCURRENCY=
# Delivery attempts (total, including the first) are set per webhook with the retryCount API field (default 3, range 0-5).

# ===========================================
# RATE LIMITING
# ===========================================
# Three windows (short/medium/long), each counted per route and client IP; defaults shown
RATE_LIMIT_MEDIUM_TTL=60000
RATE_LIMIT_MEDIUM_LIMIT=100
```

### Configuration Service

```typescript
// config/configuration.ts (shape abbreviated — see src/config/configuration.ts for the real file)
export default () => ({
  port: parseInt(process.env.PORT || '2785', 10),
  // Main DB (auth/audit/plugins): SQLite by default; opt-in PostgreSQL via MAIN_DATABASE_TYPE=postgres for multi-replica HA
  database: {
    type: process.env.MAIN_DATABASE_TYPE || 'sqlite',
    // SQLite file path when MAIN_DATABASE_TYPE=sqlite
    database: process.env.MAIN_DATABASE_NAME || './data/main.sqlite',
    // PostgreSQL settings when MAIN_DATABASE_TYPE=postgres (inherit DATABASE_* by default)
    name:
      process.env.MAIN_DATABASE_NAME ||
      (process.env.DATABASE_TYPE === 'postgres' ? process.env.DATABASE_NAME : undefined) ||
      'openwa',
    schema: process.env.MAIN_DATABASE_SCHEMA || process.env.POSTGRES_SCHEMA || 'public',
    host: process.env.MAIN_DATABASE_HOST || process.env.DATABASE_HOST || 'localhost',
    port: parseInt(process.env.MAIN_DATABASE_PORT || process.env.DATABASE_PORT || '5432', 10),
    username: process.env.MAIN_DATABASE_USERNAME || process.env.DATABASE_USERNAME,
    password: process.env.MAIN_DATABASE_PASSWORD || process.env.DATABASE_PASSWORD,
  },
  // Data DB: pluggable backend
  dataDatabase: {
    type: process.env.DATABASE_TYPE || 'sqlite',
    // SQLite file path when type is sqlite; PostgreSQL database name when type is postgres
    database: process.env.DATABASE_NAME || './data/openwa.sqlite',
    name: process.env.DATABASE_NAME || 'openwa',
    host: process.env.DATABASE_HOST || 'localhost',
    port: parseInt(process.env.DATABASE_PORT || '5432', 10),
    username: process.env.DATABASE_USERNAME,
    password: process.env.DATABASE_PASSWORD,
  },
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    username: process.env.REDIS_USERNAME,
    password: process.env.REDIS_PASSWORD,
  },
  // API_MASTER_KEY is NOT part of this factory — `security` holds only trustedProxies, and the
  // master key is read straight from process.env by the auth service.
  security: {
    trustedProxies: (process.env.TRUSTED_PROXIES || '')
      .split(',')
      .map(proxy => proxy.trim())
      .filter(Boolean),
  },
  // Session data path and Puppeteer both live under `engine`; there is no top-level `puppeteer`
  // key, and the top-level `session` (ownership leases) and `sessions` (concurrency cap) blocks do
  // not hold the data path.
  engine: {
    type: process.env.ENGINE_TYPE?.trim() || 'whatsapp-web.js',
    sessionDataPath: resolveEnvPath('SESSION_DATA_PATH', process.env.SESSION_DATA_PATH, './data/sessions'),
    puppeteer: {
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || undefined,
      headless: process.env.PUPPETEER_HEADLESS !== 'false',
      // Accept either comma-delimited (.env/compose) or space-delimited (dashboard) flags, splitting
      // on a comma only before the next flag so flag values keep their commas (--disable-features=A,B).
      // Falls back to DEFAULT_PUPPETEER_ARGS and appends --lang=en-US unless a --lang flag is present.
      args: (() => {
        const parsed = parsePuppeteerArgs(process.env.PUPPETEER_ARGS ?? '');
        return withPinnedBrowserLocale(parsed.length > 0 ? parsed : DEFAULT_PUPPETEER_ARGS);
      })(),
      protocolTimeoutMs: resolvePositiveIntEnv(process.env.PUPPETEER_PROTOCOL_TIMEOUT_MS, 0, MAX_TIMER_MS) || undefined,
    },
  },
  webhook: {
    timeout: resolvePositiveIntEnv(process.env.WEBHOOK_TIMEOUT, 10000, MAX_TIMER_MS),
    retryDelay: resolveNonNegativeIntEnv(process.env.WEBHOOK_RETRY_DELAY, 5000, Math.floor(MAX_TIMER_MS / 8)),
    dispatchConcurrency: resolvePositiveIntEnv(process.env.WEBHOOK_DISPATCH_CONCURRENCY, 16),
    dispatchMaxQueued: resolveNonNegativeIntEnv(process.env.WEBHOOK_DISPATCH_MAX_QUEUED, 1000),
  },
  // Rate limits are nested under `api` — read them as `api.rateLimit.*`
  api: {
    rateLimit: {
      shortTtl: parseInt(process.env.RATE_LIMIT_SHORT_TTL || '1000', 10),
      shortLimit: parseInt(process.env.RATE_LIMIT_SHORT_LIMIT || '10', 10),
      mediumTtl: parseInt(process.env.RATE_LIMIT_MEDIUM_TTL || '60000', 10),
      mediumLimit: parseInt(process.env.RATE_LIMIT_MEDIUM_LIMIT || '100', 10),
      longTtl: parseInt(process.env.RATE_LIMIT_LONG_TTL || '3600000', 10),
      longLimit: parseInt(process.env.RATE_LIMIT_LONG_LIMIT || '1000', 10),
    },
  },
});
```

## 10.6 Monitoring & Observability

### Monitoring Stack

```mermaid
flowchart LR
    subgraph App["Application"]
        METRICS[Metrics Endpoint]
        LOGS[Structured Logs]
        TRACES[Traces]
    end

    subgraph Collection["Collection"]
        PROM[Prometheus]
        LOKI[Loki]
        TEMPO[Tempo]
    end

    subgraph Visualization["Visualization"]
        GRAF[Grafana]
    end

    subgraph Alerting["Alerting"]
        AM[AlertManager]
        SLACK[Slack]
        EMAIL[Email]
    end

    METRICS --> PROM --> GRAF
    LOGS --> LOKI --> GRAF
    TRACES --> TEMPO --> GRAF
    PROM --> AM
    AM --> SLACK & EMAIL
```

### Docker Compose Monitoring Stack

```yaml
# docker-compose.monitoring.yml
version: '3.8'

services:
  prometheus:
    image: prom/prometheus:v2.47.0
    volumes:
      - ./monitoring/prometheus.yml:/etc/prometheus/prometheus.yml
      - ./monitoring/alerts.yml:/etc/prometheus/alerts.yml
      # Holds the METRICS_TOKEN value; see the scrape config below
      - ./monitoring/metrics_token:/etc/prometheus/metrics_token:ro
      - prometheus-data:/prometheus
    command:
      - '--config.file=/etc/prometheus/prometheus.yml'
      - '--storage.tsdb.retention.time=30d'
    ports:
      - '127.0.0.1:9090:9090'
    restart: unless-stopped

  grafana:
    image: grafana/grafana:10.1.0
    volumes:
      - ./monitoring/grafana/provisioning:/etc/grafana/provisioning
      - ./monitoring/grafana/dashboards:/var/lib/grafana/dashboards
      - grafana-data:/var/lib/grafana
    environment:
      - GF_SECURITY_ADMIN_PASSWORD=${GRAFANA_PASSWORD:?set GRAFANA_PASSWORD}
      - GF_USERS_ALLOW_SIGN_UP=false
    ports:
      - '127.0.0.1:3001:3000'
    depends_on:
      - prometheus
      - loki
    restart: unless-stopped

  loki:
    image: grafana/loki:2.9.0
    volumes:
      - ./monitoring/loki.yml:/etc/loki/local-config.yaml
      - loki-data:/loki
    command: -config.file=/etc/loki/local-config.yaml
    ports:
      - '127.0.0.1:3100:3100'
    restart: unless-stopped

  promtail:
    image: grafana/promtail:2.9.0
    volumes:
      - ./monitoring/promtail.yml:/etc/promtail/config.yml
      - /var/log:/var/log:ro
      - /var/lib/docker/containers:/var/lib/docker/containers:ro
    command: -config.file=/etc/promtail/config.yml
    depends_on:
      - loki
    restart: unless-stopped

  alertmanager:
    image: prom/alertmanager:v0.26.0
    volumes:
      - ./monitoring/alertmanager.yml:/etc/alertmanager/alertmanager.yml
      # Holds the Slack webhook URL; see the Alertmanager config below
      - ./monitoring/slack_webhook_url:/etc/alertmanager/slack_webhook_url:ro
    ports:
      - '127.0.0.1:9093:9093'
    restart: unless-stopped

  node-exporter:
    image: prom/node-exporter:v1.6.1
    volumes:
      - /proc:/host/proc:ro
      - /sys:/host/sys:ro
      - /:/rootfs:ro
    command:
      - '--path.procfs=/host/proc'
      - '--path.sysfs=/host/sys'
    ports:
      - '127.0.0.1:9100:9100'
    restart: unless-stopped

volumes:
  prometheus-data:
  grafana-data:
  loki-data:
```

### Prometheus Configuration

```yaml
# monitoring/prometheus.yml
global:
  scrape_interval: 15s
  evaluation_interval: 15s

alerting:
  alertmanagers:
    - static_configs:
        - targets: ['alertmanager:9093']

rule_files:
  - 'alerts.yml'

scrape_configs:
  - job_name: 'openwa'
    static_configs:
      - targets: ['app:2785']
    metrics_path: '/api/metrics'
    # /api/metrics is disabled (404) until METRICS_TOKEN is set, and then rejects a scrape
    # without the bearer (401) — either way `up` goes to 0 and ServiceDown fires.
    # Prometheus does not expand env vars in its config, so mount the token as a file.
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/metrics_token

  - job_name: 'node'
    static_configs:
      - targets: ['node-exporter:9100']

  - job_name: 'prometheus'
    static_configs:
      - targets: ['localhost:9090']
```

### Alert Rules

These rules use the metric names OpenWA actually exports (`openwa_*`). The memory rule below uses a
node-exporter metric — an **external** exporter, not the app — and is kept as a host-level example.

```yaml
# monitoring/alerts.yml
groups:
  - name: openwa-alerts
    rules:
      # Service Down — openwa_up disappears (or the scrape fails)
      - alert: ServiceDown
        expr: up{job="openwa"} == 0 or absent(openwa_up)
        for: 1m
        labels:
          severity: critical
        annotations:
          summary: 'OpenWA service is down'
          description: 'The OpenWA application is not responding'

      # Session(s) disconnected
      - alert: SessionDisconnected
        expr: openwa_sessions{status="disconnected"} > 0
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: 'WhatsApp session disconnected'
          description: '{{ $value }} session(s) in disconnected state'

      # Failed messages currently stored
      - alert: FailedMessagesPresent
        expr: openwa_messages_failed_total > 0
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: 'Messages are failing'
          description: '{{ $value }} message(s) are currently in FAILED state'

      # Process memory growth (app-exported RSS; ~2GB example threshold)
      - alert: HighProcessMemory
        expr: openwa_process_resident_memory_bytes > 2e9
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: 'High OpenWA process memory'
          description: 'RSS is {{ $value | humanize1024 }}B'

      # Host memory pressure — EXTERNAL (node-exporter), not exported by OpenWA
      - alert: HighHostMemoryUsage
        expr: |
          (node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes)
          / node_memory_MemTotal_bytes > 0.85
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: 'High host memory usage'
          description: 'Host memory usage is {{ $value | humanizePercentage }}'
```

### AlertManager Configuration

```yaml
# monitoring/alertmanager.yml
global:
  resolve_timeout: 5m
  # Alertmanager does not expand env vars in its config, so mount the webhook URL as a file.
  slack_api_url_file: /etc/alertmanager/slack_webhook_url

route:
  group_by: ['alertname', 'severity']
  group_wait: 10s
  group_interval: 10s
  repeat_interval: 1h
  receiver: 'slack-notifications'
  routes:
    - match:
        severity: critical
      receiver: 'slack-critical'
    - match:
        severity: warning
      receiver: 'slack-warnings'

receivers:
  - name: 'slack-notifications'
    slack_configs:
      - channel: '#openwa-alerts'
        send_resolved: true

  - name: 'slack-critical'
    slack_configs:
      - channel: '#openwa-critical'
        send_resolved: true
        title: '🚨 CRITICAL: {{ .GroupLabels.alertname }}'
        text: '{{ range .Alerts }}{{ .Annotations.description }}{{ end }}'

  - name: 'slack-warnings'
    slack_configs:
      - channel: '#openwa-alerts'
        send_resolved: true
        title: '⚠️ WARNING: {{ .GroupLabels.alertname }}'
```

### Health Check Endpoint

All health endpoints are `@Public()` (no API key) and `@SkipThrottle()`, and live under the global
`api` prefix. There is **no** `/health/detailed` endpoint.

| Endpoint                | Purpose                                                                                                                                 | Body                                                                                                                                   | Codes     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `GET /api/health`       | Basic check                                                                                                                             | `{ status, timestamp, version? }`: `version` (from `package.json`) only for a request carrying a valid API key (`X-API-Key` or Bearer) | 200       |
| `GET /api/health/live`  | Liveness (deliberately static — a transient dependency outage must not KILL the pod)                                                    | `{ status: 'ok' }`                                                                                                                     | 200       |
| `GET /api/health/ready` | Readiness — probes **both** databases (`main` + `data`, `SELECT 1`, 3s timeout each) and reports 503 while draining (graceful shutdown) | `{ status, details: { mainDatabase, dataDatabase } }`                                                                                  | 200 / 503 |

```typescript
// health/health.controller.ts
@Controller('health')
@Public() // no API key required
@SkipThrottle()
export class HealthController {
  @Get()
  async check(@Req() req: Request): Promise<{ status: string; timestamp: string; version?: string }> {
    const body: { status: string; timestamp: string; version?: string } = {
      status: 'ok',
      timestamp: new Date().toISOString(),
    };
    // The version is disclosed only to a caller presenting a valid key (X-API-Key or Bearer).
    if (await this.hasValidApiKey(req)) body.version = APP_VERSION;
    return body;
  }

  @Get('live')
  liveness(): { status: string } {
    return { status: 'ok' };
  }

  @Get('ready')
  async readiness(): Promise<HealthCheckResult> {
    // 503 while draining so the LB stops routing before teardown.
    if (this.shutdownService.isShuttingDown()) {
      throw new ServiceUnavailableException({ status: 'error', details: { shutdown: { status: 'draining' } } });
    }
    // Both SELECT 1 probes run in parallel; requests that arrive together share them and the verdict answers the next second.
    const { main, data } = await this.probeDatabases();
    const details = { mainDatabase: { status: main }, dataDatabase: { status: data } };
    if (main === 'down' || data === 'down') {
      throw new ServiceUnavailableException({ status: 'error', details });
    }
    return { status: 'ok', details };
  }
}
```

The readiness route is public and exempt from the throttler, so a flood of callers must not become a flood of queries: requests that arrive while the two probes run share them, and their verdict answers the next second. The draining check is made on every request and is never served from a verdict.

### Prometheus Metrics Implementation

The metrics surface is small, so OpenWA emits Prometheus text exposition format (v0.0.4) **by hand** —
there is **no `prom-client` dependency** and **no `collectDefaultMetrics`**. `MetricsService` reads an
aggregate overview from `StatsService` plus `process.memoryUsage()`, memoizes the rendered text for a
short TTL (~5s, so back-to-back scrapes don't repeat the DB scan), and exposes it at
`GET /api/metrics`.

A scrape waits at most 2 seconds for that overview. When the read fails, the database-derived series are
left out and `openwa_stats_available` reads 0, and the result the last good read kept is discarded. When it is
still pending after that, the scrape serves the last result it kept, up to 5 minutes after that read started, and
`openwa_stats_available` stays 1; the late result fills the memo and is kept for the next scrape. With no result
that recent, such as the first scrape after start, or a read that has hung for more than 5 minutes after the last
good one, the series are left out and the gauge reads 0. A read still pending after 5 minutes is given up on and the
next scrape starts a new one. The process, HTTP, webhook and queue series are served as usual. While a read is
still within its 5 minutes it is shared by the scrapes that arrive meanwhile, so they answer without waiting again
and add no query of their own. With `STATS_CACHE_TTL_MS=0` each give-up starts a new overview query while the
abandoned one stays pending in the database; at the default the replacement joins the overview flight already
running. The 2 seconds bound the wait, not the query: nothing cancels it in the database.

Access is **disabled by default**: the endpoint returns **404** unless `METRICS_TOKEN` is set. When
set, scrapers must send `Authorization: Bearer <token>` (compared with `timingSafeEqual`); a missing or
wrong token returns 401. After 10 failed attempts from one client IP within a minute, that client is
answered 429 (even with the correct token) until the window slides; a successful scrape does not count
against the limit. The token is **separate** from the API key — the route is `@Public()` (skips
the API-key guard) and `@SkipThrottle()`. A production boot refuses a `METRICS_TOKEN` that is the
`.env.example` placeholder or a known weak value such as `test` or `change-me`, because the route is
public; there is no length floor, so choose a long random value or leave it unset.

```typescript
// metrics/metrics.service.ts (dependency-free; emits text v0.0.4 by hand)
@Injectable()
export class MetricsService {
  constructor(
    private readonly config: ConfigService,
    private readonly statsService: StatsService,
  ) {}

  async render(): Promise<string> {
    // Guarded: an unreachable data database must cost the DB-derived series, not the whole scrape.
    // `overview` is null on failure or after the 2-second wait, which is what openwa_stats_available reports.
    const overview = await this.readOverviewOrNull();
    const mem = process.memoryUsage();
    const lines: string[] = [];
    // ... gauge() helper pushes `# HELP` / `# TYPE` / value lines ...
    gauge('openwa_up', '...', 1);
    gauge('openwa_process_uptime_seconds', '...', Math.round(process.uptime()));
    gauge('openwa_process_resident_memory_bytes', '...', mem.rss);
    gauge('openwa_process_heap_used_bytes', '...', mem.heapUsed);
    gauge('openwa_stats_available', '...', overview ? 1 : 0);
    if (overview) {
      gauge('openwa_sessions_total', '...', overview.sessions.total);
      gauge('openwa_sessions_active', '...', overview.sessions.active);
      // openwa_sessions{status="..."} — one line per status
      // openwa_messages_total{direction="outgoing"|"incoming"}
      // openwa_messages_failed_total
    }
    // ... then the process-start counters (webhook delivery failures, session reconnect attempts
    // and loop alerts), openwa_sessions_restricted, and the pacing refusals — see the table below
    // for the full list. The real method also memoizes this string for METRICS_RENDER_TTL_MS.
    return lines.join('\n') + '\n';
  }
}
```

**Exported metric names** (the complete set — nothing else is emitted):

| Metric                                       | Type      | Labels                              | Meaning                                                                                                                                                                                            |
| -------------------------------------------- | --------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openwa_up`                                  | gauge     | —                                   | Always `1` when scraped                                                                                                                                                                            |
| `openwa_process_uptime_seconds`              | gauge     | —                                   | Process uptime                                                                                                                                                                                     |
| `openwa_process_resident_memory_bytes`       | gauge     | —                                   | RSS                                                                                                                                                                                                |
| `openwa_process_heap_used_bytes`             | gauge     | —                                   | V8 heap used                                                                                                                                                                                       |
| `openwa_event_loop_delay_p99_seconds`        | gauge     | none                                | p99 event-loop delay since the previous uncached scrape                                                                                                                                            |
| `openwa_event_loop_delay_max_seconds`        | gauge     | none                                | Maximum event-loop delay since the previous uncached scrape                                                                                                                                        |
| `openwa_unhandled_rejections_total`          | counter   | `kind`                              | Unhandled promise rejections since process start (`other` or `page_context_lost`)                                                                                                                  |
| `openwa_queue_jobs`                          | gauge     | `queue`, `state`                    | BullMQ jobs per queue in `wait`/`active`/`delayed`/`failed` (cluster-wide, from Redis)                                                                                                             |
| `openwa_stats_available`                     | gauge     | —                                   | 1 when the last overview read of the database-derived series below succeeded or a kept result under 5 minutes old stands in, else 0                                                                |
| `openwa_sessions_total`                      | gauge     | —                                   | Configured sessions                                                                                                                                                                                |
| `openwa_sessions_active`                     | gauge     | —                                   | READY (active) sessions                                                                                                                                                                            |
| `openwa_sessions`                            | gauge     | `status`                            | Session count per status                                                                                                                                                                           |
| `openwa_messages_total`                      | gauge     | `direction` (`incoming`/`outgoing`) | Current stored messages by direction                                                                                                                                                               |
| `openwa_messages_failed_total`               | gauge     | —                                   | Current messages in FAILED state                                                                                                                                                                   |
| `openwa_webhook_delivery_failures_total`     | counter   | —                                   | Webhook delivery failures since process start: retries exhausted, never sent, or stopped by shutdown between direct retries                                                                        |
| `openwa_ingress_dedup_body_mismatches_total` | counter   | none                                | Ingress requests with different body bytes under an existing delivery id since process start                                                                                                       |
| `openwa_session_reconnect_attempts_total`    | counter   | —                                   | Reconnect attempts scheduled across all sessions since process start                                                                                                                               |
| `openwa_session_reconnect_loop_alerts_total` | counter   | —                                   | Reconnect-loop alerts emitted since process start                                                                                                                                                  |
| `openwa_sessions_restricted`                 | gauge     | —                                   | Sessions whose account WhatsApp is currently restricting; a passkey request counts until `ready`, a delete or a restart                                                                            |
| `openwa_inbound_media_downloads_total`       | counter   | `outcome`                           | Inbound media download outcomes since process start (`ok`, `omitted_cap`, `omitted_error`, `omitted_timeout`), whatsapp-web.js only; always 0 on Baileys                                           |
| `openwa_send_pacing_refusals_total`          | counter   | `reason`                            | Sends refused by the pacing governor since process start                                                                                                                                           |
| `http_requests_total`                        | counter   | `method`, `route`, `status`         | API (`/api`) requests by method, route and status, refusals and preflights included (`(unmatched)`); `499` if the client left during handling, `408`/`503` for a dropped body; Bull Board excluded |
| `http_request_duration_seconds`              | histogram | `method`, `route`                   | HTTP request duration (`_bucket` / `_sum` / `_count`)                                                                                                                                              |

The last two are deliberately **unprefixed** so a generic RED dashboard or alert rule matches them
without knowing anything about OpenWA. They come from `src/common/metrics/request-metrics.ts`, which
`render()` splices into the same output.

A ready-made Grafana dashboard for these series is in [`examples/grafana/`](./examples/grafana/README.md).

The `status` label is the status the gateway sent. A request that ends without one is counted under the status
below, so a dropped upload is not mistaken for a success: `499` when the client closed the connection while the
gateway was still working on the request and had sent nothing (this replaces the status that was set on the response
before the handler ran, usually `200` or `201`), `408` when the gateway dropped a body that stalled or fell behind the
pace `REQUEST_TIMEOUT_MS` allows, and `503` when it dropped a chunked body that outgrew its share of the in-flight body
budget, the budget itself or the unkeyed pool. A drop is counted under its own status, not under the error the cut
upload then raised (a multipart upload answers `500` on the dead connection). A drop cuts the connection, so the client
sees it close, not these codes; the gateway also logs one warning naming the reason, the client address, the sizes and
the path (at most ten a minute). A client that abandons a JSON or form body while it is still arriving is counted `400`,
the answer the body parser writes for an aborted request; the same client leaving a multipart upload that a route is
reading is counted `499`. A request that Node cuts at `REQUEST_TIMEOUT_MS` while its body is arriving is counted like a
client that left, `400` or `499` by the same rule (the `408` Node writes goes straight to the socket, past these
series). A request cut off before routing is counted under `(unmatched)`. A response that had already started when the
request was cut keeps the status it sent.

Not every row appears on every scrape, and the difference matters when you write alerts. The
database-derived series (`openwa_sessions*`, `openwa_messages*`) are **omitted entirely** when the
overview read failed, or is late with no result from the last 5 minutes — `openwa_stats_available` is what tells the two cases apart, so alert on it
rather than reading a missing series as zero. `openwa_send_pacing_refusals_total` appears only once
the governor has refused something. `openwa_queue_jobs` appears only with `QUEUE_ENABLED=true`, and a
queue whose counts cannot be read within 2 s is left out of that scrape. For these, `absent()` is the
correct alerting primitive.

Several rows need care when aggregating across replicas. `openwa_queue_jobs` is read from shared Redis,
and the database-derived stats gauges (`openwa_sessions_total`, `openwa_sessions_active`,
`openwa_sessions`, `openwa_messages_total`, `openwa_messages_failed_total`) are read from the shared data
database, so every replica reports the same cluster-wide values: aggregate them with `max`, not `sum`. The event-loop delay window
runs from the previous uncached render (renders are cached for 5 s), so with several scrapers it is
shared between them, and scrapes that arrive while a render is running share that render. `openwa_unhandled_rejections_total{kind="page_context_lost"}` counts the expected
Puppeteer rejections a page navigation or an engine teardown leaves without an owner; alert on
`kind="other"`. A whatsapp-web.js session reports a failed re-inject into its reloaded page itself, as a
`page_reinject_failed` warning naming the session, so that one is not counted here; a session that is not
linked yet (`qr_ready` or `initializing`) then disconnects and reconnects. A re-inject that
loads its helpers but then fails to attach the event listeners raises neither signal and emits no
`ready`. The patched client resets its `eventsAttached` marker whenever a page without the helpers
starts attaching, so the liveness probe does not take the helpers alone as a recovered reload: the
session stays `READY` with sends working until the 3-minute recovery bound after the reload has
passed, and the watchdog then restarts it after two failed probes in a row (a minute apart). An
install whose ready-sync patch is missing or still the earlier version (the startup log names it)
cannot tell a page that lost its listeners from a healthy one and keeps the older behavior: inbound
messages can stop arriving until the session is restarted or WhatsApp Web reloads its page again (the
new page runs the whole inject again, listeners included).

`src/common/docs-metrics-list.spec.ts` compares this table against the metric names declared in
`metrics.service.ts` and `request-metrics.ts`, and checks that every helper `render()` splices in is
one of the files it reads. A series added to either file without a row here fails CI; one emitted
from a module that is neither — and not spliced through `lines.push(...renderX())` — would not be
seen, so keep new renderers on that composition.

> **The database-derived series can be absent.** `openwa_sessions_*`, `openwa_messages_*` and the per-status
> breakdown come from `StatsService.getOverview()`, which is memoized for `STATS_CACHE_TTL_MS` (default 30 s,
> shared with `GET /api/stats/overview`) behind the 5 s render cache. If that read fails, or takes over 2 s with no result from the last 5 minutes to serve — an
> outage, a statement timeout, pool exhaustion, a `SQLITE_BUSY` under load — they are OMITTED rather than reported
> as zero, and `openwa_stats_available` goes to 0. The process, HTTP and webhook series keep being served, so `up` stays 1
> and still means "the process is alive". Alert on `openwa_stats_available == 0` for the degradation itself;
> an alert written as `openwa_sessions_active == 0` would never fire for it, and one written with `absent()`
> would. Because of the two caches, `openwa_stats_available` can keep reporting 1, and the series their last
> values, for up to `STATS_CACHE_TTL_MS` + 5 s after the data database fails. When the database stops answering
> instead of failing, the last kept result stands in for the late read, so it can keep reporting 1 for up to 5
> minutes after the last good read started. Expect an alert on it to fire up to that much later; a `for:` adds to
> that delay rather than offsetting it. `STATS_CACHE_TTL_MS=0` makes
> the signal live at the cost of a full overview query per render.

### Grafana Dashboard Definition

The dashboard is [`examples/grafana/openwa-overview.json`](./examples/grafana/openwa-overview.json). Its [README](./examples/grafana/README.md) covers the import and the dashboards provider the Compose stack above does not define.

### Structured Logging

Logging is dependency-free: there is no winston (or any logging library) in `package.json`. The
logger is a small custom `LoggerService` in `src/common/services/logger.service.ts` that writes to
the console — `error` and `warn` go to **stderr**, every other level to **stdout**, so a shipper
configured for stdout alone drops exactly the lines you most want. `LOG_LEVEL`
(`error|warn|info|debug|verbose`) sets verbosity and `LOG_FORMAT` (`json|pretty`) the rendering,
defaulting to `json` under `NODE_ENV=production` and `pretty` elsewhere. Metadata whose **key name**
looks like a secret (password, token, api-key, authorization, …) keeps the key and has its **value**
replaced with `[REDACTED]` before the line is written, at any depth. A log call never throws on its
metadata: an object that contains itself is written with `[Circular]` in its place, and below the fifth
level at most 1000 more objects and arrays are copied, the rest written as `[Truncated]`. So is an array,
Map, Set or object with more entries than that allowance has left (a list of 1000 numbers at the sixth
level), and, at any level, an array, Map or Set of more than a million entries. A Map is counted as the arrays
it is written as: its list of pairs, and each pair an array of two, which below the fifth level is one more of
those 1000. At every level one call copies at most two million entries in all (the keys of its objects plus the
lengths of its arrays, so three to a Map's pair: one of more than 666,666 pairs loses its last pairs) and writes at
most 2^26 (about 67 million) characters of string values, key names and BigInt text (sixteen to the digit, as
a long BigInt's text costs that much more to build, so one of more than 2^22 digits is `[Truncated]` even alone); a
value referenced again is counted again at each use, and what no longer fits is written as `[Truncated]`.
A value that keeps its data outside its own properties is written readably, at any depth: an Error as its
`name`, `message` and `stack` before its own properties, a Date as its ISO text (`Invalid Date` when it holds
none), a boxed string, number or boolean as its value, a Buffer or typed array as its `type` and `length`, never
its bytes, a Map as an array of `[key, value]` pairs (the value of a secret-named string key redacted) and a Set
as an array of its values.

The same logger is installed as Nest's framework logger, so framework lines (route mapping, unhandled
exception stacks from the exception handler) follow `LOG_LEVEL` and `LOG_FORMAT` and carry the
request id like every other line; they are tagged `[OpenWA]` in pretty output, not `[Nest]`.

There is no in-app Loki transport: in the stack above, logs reach Loki because **promtail** scrapes
the container's stdout and stderr from `/var/lib/docker/containers`.

```typescript
// common/services/logger.service.ts — usage
import { createLogger } from '../common/services/logger.service';

@Injectable()
export class MessageService {
  private readonly logger = createLogger('MessageService');

  async send(): Promise<void> {
    // log/warn/debug/verbose take (message, context?) where context is a string or metadata object;
    // error() is (message, trace?, context?) — the stack trace comes second
    this.logger.log('Message sent', {
      sessionId: 'sess_123',
      chatId: '628xxx@c.us',
      messageType: 'text',
    });
  }
}
```

### Key Metrics to Monitor

These are the metrics OpenWA actually exports at `GET /api/metrics`:

| Category     | Metric                                        | Description                                             | Alert Idea                       |
| ------------ | --------------------------------------------- | ------------------------------------------------------- | -------------------------------- |
| **Liveness** | `openwa_up`                                   | Always `1` when scraped (absence/scrape-failure = down) | Target down                      |
| **Sessions** | `openwa_sessions_total`                       | Configured sessions                                     | Near your expected session count |
| **Sessions** | `openwa_sessions_active`                      | READY (active) sessions                                 | Drops below expected             |
| **Sessions** | `openwa_sessions{status="..."}`               | Per-status counts (e.g. `disconnected`, `failed`)       | `disconnected`/`failed` > 0      |
| **Messages** | `openwa_messages_total{direction="outgoing"}` | Current stored outgoing messages                        | Unexpected change                |
| **Messages** | `openwa_messages_total{direction="incoming"}` | Current stored incoming messages                        | Unexpected change                |
| **Messages** | `openwa_messages_failed_total`                | Current messages in FAILED state                        | Above acceptable threshold       |
| **System**   | `openwa_process_resident_memory_bytes`        | RSS                                                     | Growth / near limit              |
| **System**   | `openwa_process_heap_used_bytes`              | V8 heap used                                            | Growth                           |
| **System**   | `openwa_process_uptime_seconds`               | Process uptime                                          | Frequent restarts (resets)       |

> This table is a starting subset. The HTTP (`http_requests_total`, `http_request_duration_seconds`),
> webhook (`openwa_webhook_delivery_failures_total`), queue (`openwa_queue_jobs`) and event-loop
> (`openwa_event_loop_delay_*`) series are in the complete list under **Exported metric names** above.
> OpenWA does **not** expose Node default (`nodejs_*`) metrics or host/container CPU and memory
> signals; scrape cAdvisor (`container_*`) or node-exporter (`node_*`) for those. `up` is recorded by
> Prometheus itself for every scrape target.

## 10.7 Backup & Recovery

### Backup Strategy

`scripts/backup.sh` writes one local, unencrypted archive per run, created under `umask 077`. It does
not schedule itself, encrypt, copy off-host or prune: a schedule, encryption at rest, an off-site copy
and retention are the operator's to set up around the archive (see the
[backup runbook](./11-operational-runbooks.md#runbook-database-backup)).

```mermaid
flowchart TB
    subgraph Script["scripts/backup.sh (one run)"]
        MAIN[(main.sqlite)] -. MAIN_DATABASE_TYPE=sqlite .-> SNAP[sqlite3 .backup]
        DATA[(data store)] --> SNAP
        DATA -. DATABASE_TYPE=postgres .-> DUMP[pg_dump]
        STATE["sessions/, baileys/, media/,<br/>plugin-packages/, plugin-state/,<br/>.env.generated, .api-key"] --> COPY[copy]
        SNAP --> STAGE[staging dir]
        DUMP --> STAGE
        COPY --> STAGE
        STAGE --> TAR[tar -czf + min-content check]
        TAR --> ARCHIVE["BACKUP_DIR/openwa-backup-TIMESTAMP.tar.gz"]
    end

    subgraph Operator["Operator-managed (not in the script)"]
        CRON[schedule, e.g. cron]
        ENC[encryption at rest]
        OFF[off-host copy]
        PRUNE[retention]
    end

    ARCHIVE --> Operator
```

A retention step matching the script's default location and name, for example 30 days:

```bash
find ./backups -name 'openwa-backup-*.tar.gz' -mtime +30 -delete
```

### Backup Script

Use the shipped [`scripts/backup.sh`](../scripts/backup.sh); do not maintain a second inline copy.
It captures `main.sqlite` via `sqlite3 .backup` when `MAIN_DATABASE_TYPE=sqlite` (omitted when
`MAIN_DATABASE_TYPE=postgres`, where it is included in `pg_dump` when sharing PostgreSQL with
`DATABASE_TYPE=postgres` or must be dumped separately when using a separate PostgreSQL
host/database/schema or `DATABASE_TYPE=sqlite`), the configured data database, whatsapp-web.js
session state (`SESSION_DATA_PATH`), Baileys auth state (`BAILEYS_AUTH_DIR`, default
`./data/baileys`), local media, installed plugin packages, plugin registry/state, and generated
secret/config files. The shared helper `scripts/lib-env.sh` reads the settings as the application
does and trims surrounding whitespace where it does, paths included.
See the authoritative [backup runbook](./11-operational-runbooks.md#runbook-database-backup).

### Recovery Procedure

Use the matching [`scripts/restore.sh`](../scripts/restore.sh) and follow the
[restore runbook](./11-operational-runbooks.md#runbook-restore-from-backup). Stop the application
before restoring; PostgreSQL dumps still require the explicit `psql` step described there.

## 10.8 Scaling Guidelines

### Vertical Scaling

OpenWA scales **vertically** — add CPU/RAM to a single instance. The table below is **unbenchmarked
starting guidance**, not measured figures; actual usage depends heavily on engine choice
(whatsapp-web.js spawns a Chromium per session; Baileys is far lighter), message volume, and media.
Size up from your own monitoring.

| Sessions | RAM   | CPU       | Storage |
| -------- | ----- | --------- | ------- |
| 1-5      | 2GB   | 2 cores   | 20GB    |
| 5-10     | 4GB   | 4 cores   | 50GB    |
| 10-20    | 8GB   | 8 cores   | 100GB   |
| 20+      | 16GB+ | 16+ cores | 200GB+  |

### Horizontal Scaling

**Opt-in multi-replica HA (single-replica default).** OpenWA defaults to `replicaCount: 1` on
SQLite. Multi-replica horizontal scaling is supported on a Kubernetes StatefulSet where each pod
mounts its own PVC for `/app/data` (never mount a shared LocalAuth/Baileys volume across replicas)
and every replica shares PostgreSQL for both `data` and `main` (`DATABASE_TYPE=postgres`,
`MAIN_DATABASE_TYPE=postgres`), Redis (`REDIS_ENABLED=true`), `SESSION_PROXY_SECRET`, and
`API_KEY_PEPPER`, with per-replica `NODE_ID` and `NODE_URL` (injected automatically by the Helm
chart when `replicaCount > 1`). Live WhatsApp engines stay pinned to the owning replica via
PostgreSQL session leases, while non-owner replicas forward session-scoped requests to the owner
and fan out WebSocket events over Redis. See
[13 - Horizontal Scaling Guide](./13-horizontal-scaling.md) for deployment manifests, prerequisites,
and remaining pod-local limits.

---

<div align="center">

[← 09 - Testing Strategy](./09-testing-strategy.md) · [Documentation Index](./README.md) · [Next: 11 - Operational Runbooks →](./11-operational-runbooks.md)

</div>
