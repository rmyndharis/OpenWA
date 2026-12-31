# OpenWA on Render Free

## Recommended setup

Deploy the bundled dashboard and API together as **one Render Free web service** using the root
`render.yaml`. It uses Baileys, one active session, verified external PostgreSQL TLS, a 256 MiB
V8 old-space limit, 1,000-entry Baileys cache limits, smaller media/body budgets, and the existing readiness endpoint. It sets port 2785 to match the existing container healthcheck. The Node heap
limit is not a total RAM cap: measure RSS on Render before increasing concurrency.

An optional `render.dual.yaml` defines **two independent web services** with independent API keys,
encryption secrets and PostgreSQL schemas. Use it instead of the default blueprint (do not deploy
both blueprints together). It is not a load balancer or high-availability pair. Do not link the same
WhatsApp number to both services as a failover tactic. Both services may run the same code, but the
secondary is for a separate workload/number on demand, not additional RAM for the primary process. Do not automatically ping deployments to prevent sleep.

### Why this is not always-on

Render's [free-tier documentation](https://render.com/docs/free) sets 512 MB RAM per free web
service, 15 minutes of inbound inactivity before sleep, approximately one minute to wake, and 750
instance hours per workspace per month. Two continuously running services need 1,488 hours in a
31-day month; the workspace would use its 750 hours in 15 days and 15 hours. Free services can
restart and lose their local files. WhatsApp's outbound connection cannot be relied on to wake a
sleeping Render web service. No artificial keep-alive loop or paid service is provisioned.

For reliable inbound automation around the clock, use an always-on host and persistent state
with the same app, or the official WhatsApp Cloud API for workloads that suit it.

## Setup (fresh deployment)

1. Create an external PostgreSQL database with a provider and plan you have checked is free for
   your intended workload. Do not use a Render Free PostgreSQL database as permanent storage; it
   expires. Use an endpoint that supports direct/session-mode PostgreSQL connections and trusted TLS,
   with quota and permissions suitable for OpenWA migrations. The DB user needs access to create
   and alter tables, indexes and functions in its schema. Do not disable certificate validation.
2. In its SQL console, create a dedicated schema (as the role the gateway will use, or grant the
   needed schema permissions). For the default blueprint:
   ```sql
   CREATE SCHEMA IF NOT EXISTS openwa_primary;
   ```
   If intentionally deploying two services, also create `openwa_secondary`. Prefer different DB
   roles restricted to their respective schemas where available. Schema separation using the same
   privileged role separates data logically, not as a security boundary.
3. In Render, select New > Blueprint, connect this fork and select the deployment branch. Use
   `render.yaml` (one service) or set the alternate Blueprint path to `render.dual.yaml` (two).
   Confirm each service is Free. The region is Singapore by default; choose the region closest to
   your database before creation. Auto deploy is off so routine commits do not disconnect a session.
4. For each service fill `DATABASE_HOST`, `DATABASE_NAME`, `DATABASE_USERNAME` and
   `DATABASE_PASSWORD` with its own database connection details. Adjust `DATABASE_PORT` if the
   provider uses a different port. The blueprint generates distinct `API_MASTER_KEY`,
   `API_KEY_PEPPER` and `BAILEYS_AUTH_ENCRYPTION_KEY` values. Store a private backup of them; never
   put any keys in GitHub. **Do not regenerate the auth encryption key after pairing.**
5. Deploy. Open the assigned HTTPS URL. Check `/api/health/ready` for HTTP 200 and log in to the
   dashboard with the value of `API_MASTER_KEY` from Render Environment. Create and link one session
   using a dedicated test number. This is an unofficial WhatsApp integration; the upstream README
   describes the restriction risk. Do not use unsolicited messaging or mission-critical OTPs.
6. Verify a message send and inbound event with a consenting test contact, a webhook to your own
   HTTPS receiver, and a deliberate restart. Check the session resumes after the lease expires.
   If QR reappears, stop and investigate the DB and encryption setup rather than repeatedly linking.

## Durable Baileys authentication

`BAILEYS_AUTH_STORE=postgres` is opt-in. The default local mode and the Chromium engine are
unchanged for existing installations. The Postgres mode stores credentials and Signal keys in the
`openwa_baileys_auth` table in the configured data schema, encrypting each value with AES-256-GCM
and binding it to the session/category/key. It batches writes inside transactions, and checks the
existing session owner/lease under a row lock so a stale Render process cannot overwrite a new
owner's state. Session deletion cascades to stored keys; logout explicitly clears them. Wrong
encryption credentials, database errors, and tampered ciphertext fail rather than silently making a
new identity. This does not transfer an existing local auth directory: use a **fresh pairing**.
The DB table contains sensitive encrypted state; protect database access and back up the database
and encryption key separately. The normal OpenWA dashboard data export intentionally excludes this
table; an operator-level PostgreSQL backup includes it.

The auth pool uses one connection, separate from the two-connection data pool. Do not share one
schema between unrelated gateways. On reconnection, previously linked sessions can auto-start from
the DB when eligible; intentionally stopped sessions stay stopped. The service may still need to
re-link if WhatsApp itself revokes the companion device.

## Feature availability and constraints

- **Dashboard, REST, sessions, messages, groups, contacts, webhooks, templates, automation and
  database-backed history:** upstream modules remain installed; Baileys capability boundaries
  still apply (see [engine matrix](29-engine-capability-matrix.md)).
- **Chromium-only features:** not available in this low-memory Baileys configuration; the original
  Docker image still supports Chromium on a suitably sized host. Two 512 MB services cannot pool
  their RAM into a 1 GB Chromium process.
- **Main auth/audit database:** upstream stores this in local `main.sqlite` even with PostgreSQL
  data enabled. The Render env-generated bootstrap admin secret can seed a new installation, but
  additional API keys, their role/scope changes/revocations, and audit logs are not durable across
  a Render filesystem reset. **Do not use this profile as a production multi-user gateway.** If the
  bootstrap key must be revoked, rotate/remove it in the Render environment as well as changing it
  in OpenWA. A durable main DB is a separate migration requiring auth concurrency/security tests.
- **Plugin files and local media:** ephemeral. S3 storage and external Redis remain available through
  upstream configuration, but the default profile does not provision them. Redis/queue/MCP
  are off to limit memory and overhead. Dashboard-saved infra settings may disappear; use Render
  Environment for stable settings. Docker-managed service creation cannot run on Render.
- **Media:** 8 MiB download/conversion cap; 12 MB requests; 512 KiB webhook inline media cap and 1 MiB serialized webhook cap; one
  concurrent inbound download/FFmpeg conversion. Heavy media can still exceed the RSS limit.
  Increase only after observing memory in Render.
- **Uptime:** cold-start and downtime are unavoidable; health readiness reflects the DBs, not a
  guarantee that the WhatsApp session is ready. Use an official integration or email/SMS fallback
  for time-critical alerts.

## Complete zero-cost workflow

### 1. Recommended external state: Supabase Free (optional provider)

Use a **dedicated** Free project, not a production/customer database. Confirm that you have a free
project slot and that the provider dashboard shows the Free plan. Supabase Free currently includes
500 MB database storage and 1 GB object storage; its projects can pause after inactivity and its
free plan does not include automatic backups. See [pricing](https://supabase.com/pricing) and
[project pausing](https://supabase.com/docs/guides/platform/free-project-pausing). Verify the current
quotas in the provider dashboard instead of assuming they will never change.

From the provider's Connect dialog, use a trusted-TLS **direct/session-mode** connection (the
IPv4-compatible session pooler if the direct endpoint is unreachable). Copy the host, port,
database, username and password exactly. Do not use a transaction-mode pooler: OpenWA boot
migrations rely on a session advisory lock and session-level settings. If certificate validation
fails with `self-signed certificate in certificate chain`, download the database root CA from
Supabase **Database Settings > SSL configuration**. In Render **Environment > Secret Files**, add
`supabase-ca.pem` with the trusted PEM certificate
content, then set `NODE_EXTRA_CA_CERTS=/etc/secrets/supabase-ca.pem` and redeploy. Alternatively,
remove the stale `NODE_EXTRA_CA_CERTS` variable and create `OPENWA_DATABASE_CA_PEM` in Render
Environment Variables; paste the entire multiline PEM certificate as its value. The Docker
entrypoint validates the certificate format, puts it in a temporary readable file and sets the
Node trust path automatically before boot. Do not paste a private key or database password here.
The certificate
must come from your authenticated provider dashboard, not an unverified network peer. Keep
`DATABASE_SSL=true` and `DATABASE_SSL_REJECT_UNAUTHORIZED=true`; never disable TLS checking.
Node loads the extra CA when it starts, and both the data connection and the Baileys auth pool use
its trust store. The `.dockerignore` excludes this runtime file from the build context.
Run the schema creation SQL from the setup section.

### 2. Optional durable media in a private bucket

For text-only workflows retain the base profile, optionally set MEDIA_DOWNLOAD_ENABLED=false.
For media that must survive restarts, provision a private bucket in the same dedicated Supabase
project, enable S3, and copy the server-side credentials from the provider's
[S3 authentication guide](https://supabase.com/docs/guides/storage/s3/authentication).
Add these environment settings **only in Render** (and change the Blueprint's explicit
STORAGE_TYPE value to s3 in your deployment branch if managing it by Blueprint):

| Setting              | Value                                                      |
| -------------------- | ---------------------------------------------------------- |
| STORAGE_TYPE         | s3                                                         |
| STORAGE_REQUIRE_S3   | true                                                       |
| S3_ENDPOINT          | S3 endpoint copied from the provider, HTTPS                |
| S3_REGION            | Provider's S3 region                                       |
| S3_BUCKET            | Name of your private bucket                                |
| S3_KEY_PREFIX        | openwa-primary/media/ (separate prefix for second gateway) |
| S3_ACCESS_KEY_ID     | Provider-generated server credential                       |
| S3_SECRET_ACCESS_KEY | Provider-generated secret                                  |

Never reuse project-wide S3 credentials from a project containing unrelated files: Supabase S3
keys bypass RLS and have broad project access. The strict option blocks media operations when S3
is not available rather than writing to Render's disposable filesystem. Existing installs retain
their original fallback behavior unless the option is explicitly enabled. Text and session
operations can still be available while storage is down; verify storage via the dashboard logs and
a small test upload/download, then restart and read the same object. A successful health probe is
not a storage or WhatsApp availability guarantee. S3 usage consumes the storage and egress quotas.

### 3. On-demand setup and quota guard

Use the following from a cloned repository with Node.js 22.19+; no npm install is required for
the calculator or checker.

```powershell
# 31-day month, one service up 24h/day, no other workspace services
node scripts/render-free-doctor.mjs budget 31 24
# Primary 12h/day + secondary 5h/day + 50h elsewhere in the workspace
node scripts/render-free-doctor.mjs budget 30 12 5 50
```

These estimates are deliberately offline, not measured billing data. A single continuously running
service would use 744 hours in a 31-day month; only 6 of the 750 hours remain for other services.
Two 24-hour services cannot fit. Compare actual instance hours in Render's dashboard; do not
create a second instance unless the combined workspace budget permits it.

After deploying, set OPENWA_URL to the assigned HTTPS origin. Enter OPENWA_API_KEY privately
from Render Environment (don't paste it into screenshots, Git or n8n node labels). The doctor
makes bounded GET requests, first waits for both databases, then checks authentication and counts
session states without printing identifiers, names or numbers.

```powershell
$env:OPENWA_URL = 'https://YOUR-SERVICE.onrender.com'
$secret = Read-Host 'OpenWA API key' -AsSecureString
$env:OPENWA_API_KEY = [System.Net.NetworkCredential]::new('', $secret).Password
node scripts/render-free-doctor.mjs check
Remove-Item Env:OPENWA_API_KEY
```

Exit 0 requires a ready session in addition to readiness/authentication. Exit 2 reports an
incomplete gateway or an over-budget estimate; it is not a successful send. Run on demand before
an actual workload, never as a scheduled wake-up or keep-alive.

### 4. n8n / Excel report delivery

Keep the operator's Excel processing or n8n workflow on an existing computer or host. Store
OPENWA_URL and the appropriate API key in n8n's credentials, not a workflow exported to Git.
For an operator-triggered report, first GET /api/health/ready and /api/sessions; if the selected
session is not ready, stop and tell the operator. A bounded retry for cold-start GETs is safe.
Only then send the authorized message to the selected opted-in contact through the upstream API.
Record a local report ID, timestamp and confirmed response; do not blindly retry a timed-out
message POST, because it may have been accepted. Reconcile its outcome first.

Use email or the official WhatsApp Cloud API where suitable as the fallback when Render is asleep,
the session is disconnected, or the database/storage provider is unavailable. Render Free cannot
guarantee inbound delivery or real-time unattended operation. The n8n instance is not provisioned
by this Blueprint; no external n8n charge or unlimited cloud execution is assumed.

### 5. Backups, database size and recovery

Run the read-only queries in scripts/render-free-db-usage.sql in the provider's SQL console to
see estimated table usage. Check the provider's actual database, storage and egress counters
separately. When nearing limits, stop increasing workloads and archive data off-cloud deliberately.
No automatic deletion policy for message history was added; choose retention only after confirming
business requirements and taking a backup.

Before updating the gateway, take an operator-controlled PostgreSQL dump of the OpenWA schema
using pg_dump (custom format), and verify it with pg_restore --list. Back up the generated
Baileys encryption key separately in your password manager. A fresh pairing is required if the
key is lost; do not publish backups, private keys or message data. For media, export/download the
private bucket separately. The OpenWA dashboard's export does **not** include the live encrypted
Baileys auth table. If using an old deployment, do not wipe the current database or switch schemas
until a tested backup exists.

The main auth/audit store is still local SQLite. Restrict this evaluation profile to one
trusted operator, avoid treating locally generated scoped keys/revocations as durable, and keep
the bootstrap key secret. This release intentionally does not migrate main.sqlite to PostgreSQL:
the upstream last-admin guard relies on SQLite's serialized writes and date/boolean semantics.
A separate migration with concurrency, revocation and restore tests is needed for multi-user
production use. Do not snapshot or restore an old live auth DB automatically: it could re-enable
revoked keys. Main data and audit durability require an always-on/durable host or a separately
validated migration.

### 6. Verification before merging or deploying

The Render Free verification workflow attempts a full backend/dashboard build, targeted Jest
tests, and an isolated real PostgreSQL-over-TLS credential-store test. It does not send messages,
deploy, use cloud credentials, or provision paid infrastructure. If Actions are disabled on the
fork, enable them in GitHub and inspect the results. The local read-only doctor tests can be run
with node --test scripts/render-free-doctor.spec.mjs.

The PostgreSQL test can also be run separately using a disposable TLS database:
set OPENWA_RENDER_PG_TEST=1, DATABASE_HOST, DATABASE_PORT, DATABASE_NAME, DATABASE_USERNAME,
DATABASE_PASSWORD, DATABASE_SSL=true and DATABASE_SSL_REJECT_UNAUTHORIZED=true, then run
node --experimental-strip-types scripts/render-free-auth-pg-test.mjs. This test creates and drops
only a randomized, temporary schema. Never point it at your real deployment database.

## Acceptance checklist

- [ ] Render shows Free, no disk/paid database/add-on, and no unexpected billing.
- [ ] Build succeeds and `/api/health/ready` returns 200.
- [ ] Dashboard loads and admin authentication works.
- [ ] Create a test session, scan QR, and receive READY.
- [ ] Send and receive one opted-in message, webhook, and representative small media.
- [ ] Restart the service; existing message history stays and the linked session reconnects without QR.
- [ ] Confirm logout requires a new pairing; deleting a session cascades auth rows.
- [ ] Measure peak memory during pairing/media and verify it stays below 512 MB.
- [ ] Verify workspace instance hours, then let the optional secondary sleep when not needed.

Do not interpret a ready HTTP probe as proof every WhatsApp capability or restart path works.
