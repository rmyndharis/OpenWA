# OpenWA on Render Free

## Recommended setup

Deploy the bundled dashboard and API together as **one Render Free web service** using the root
`render.yaml`. It uses Baileys, one active session, verified external PostgreSQL TLS, a 256 MiB
V8 old-space limit, smaller media/body budgets, and the existing readiness endpoint. The Node heap
limit is not a total RAM cap: measure RSS on Render before increasing concurrency.

An optional `render.dual.yaml` defines **two independent web services** with independent API keys,
encryption secrets and PostgreSQL schemas. Use it instead of the default blueprint (do not deploy
both blueprints together). It is not a load balancer or high-availability pair. Do not link the same
WhatsApp number to both services as a failover tactic. Both services may run the same code, but the
secondary is for a separate workload/number on demand, not additional RAM for the primary process.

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
- **Media:** 8 MiB download/conversion cap; 12 MB requests; 4 MiB webhook inline media cap; one
  concurrent inbound download/FFmpeg conversion. Heavy media can still exceed the RSS limit.
  Increase only after observing memory in Render.
- **Uptime:** cold-start and downtime are unavoidable; health readiness reflects the DBs, not a
  guarantee that the WhatsApp session is ready. Use an official integration or email/SMS fallback
  for time-critical alerts.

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
