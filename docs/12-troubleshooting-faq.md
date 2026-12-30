# 12 - Troubleshooting & FAQ

## 12.1 Quick Diagnostics

### Health Check Commands

```bash
# Basic health check
curl http://localhost:2785/api/health

# Readiness (DB) check
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/health/ready

# Check specific session
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/sessions/{sessionId}

# Check all services
docker compose ps
docker compose logs --tail=50

# System resources
docker stats openwa-api
```

### Diagnostic Flowchart

```mermaid
flowchart TD
    START[Issue Detected] --> Q1{API responding?}
    Q1 -->|No| A1[Check container status]
    Q1 -->|Yes| Q2{Session connected?}

    A1 --> A1a{Container running?}
    A1a -->|No| FIX1[docker compose up -d]
    A1a -->|Yes| A1b[Check logs for errors]

    Q2 -->|No| A2{QR scanned?}
    Q2 -->|Yes| Q3{Messages sending?}

    A2 -->|No| FIX2[Rescan QR code]
    A2 -->|Yes| A2a[Check auth files]

    Q3 -->|No| A3{Rate limited?}
    Q3 -->|Yes| DONE[System OK]

    A3 -->|Yes| FIX3[Wait or reduce rate]
    A3 -->|No| A3a[Check message format]
```

### Issue: Source install fails with a `GLIBC_2.xx not found` error

**Symptoms:** A Linux source install exits during startup with an error such as `version GLIBC_2.29 not found` or `version GLIBC_2.33 not found (required by .../better-sqlite3/prebuilds/linux-x64.node)` or `ERR_DLOPEN_FAILED` naming that prebuild.

**Cause:** The shipped `better-sqlite3` Linux x64/arm64 glibc prebuilds require **glibc 2.34 or newer**. Both the data database and the main authentication database default to SQLite, so setting `DATABASE_TYPE=postgres` alone still loads `better-sqlite3` unless `MAIN_DATABASE_TYPE=postgres` is also enabled. Node.js can run on older glibc versions while this native driver cannot.

**Solution:** Use a host with glibc 2.34+ (Ubuntu 22.04+, Debian 12+, RHEL 9+), use the published Docker image, or configure both databases on PostgreSQL (`DATABASE_TYPE=postgres` and `MAIN_DATABASE_TYPE=postgres`). `npm rebuild better-sqlite3 --build-from-source` does not help while the shipped prebuild exists: the package skips an ordinary rebuild when it finds a prebuild, and its loader chooses that file ahead of a local build.

## 12.2 Podman Compatibility

### Issue: `FileNotFoundError` / Docker socket missing

**Symptoms:**

```text
docker.errors.DockerException: Error while fetching server API version:
  ('Connection aborted.', FileNotFoundError(2, 'No such file or directory'))
```

**Cause:** The system uses Podman (not Docker Engine). Podman's rootless socket is inactive by default.

**Fix:**

```bash
systemctl --user start podman.socket
systemctl --user enable podman.socket
export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock
```

Add the `export` to `~/.bashrc` to make it permanent.

---

### Issue: `short-name did not resolve to an alias`

**Symptoms:**

```text
Error: creating build container: short-name "nginx:alpine" did not resolve to an alias
and no unqualified-search registries are defined
```

**Cause:** Podman rootless mode does not fall back to Docker Hub for unqualified image names.

**Fix:** All `FROM` directives in the `Dockerfile` must use fully-qualified names:

```dockerfile
FROM docker.io/node:22-slim
```

---

### Issue: Healthcheck always `unhealthy` on Node 22 + Podman

**Symptoms:** Container starts successfully but stays `unhealthy`; logs show:

```text
SyntaxError: Unexpected end of input
at evalTypeScript (node:internal/process/execution:256:22)
```

**Cause:** Node 22 routes `node -e` through its TypeScript evaluator which rejects arrow-function
syntax. Podman also splits quoted shell commands on whitespace, truncating the `-e` argument.

**Fix:** Use `curl` for the healthcheck instead of `node -e`. The shipped image, `docker-compose.yml`
and `docker-compose.dev.yml` already do; this applies to a healthcheck you wrote yourself:

```dockerfile
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD curl -f http://127.0.0.1:2785/api/health/ready || exit 1
```

```yaml
# docker-compose healthcheck
healthcheck:
  test: ['CMD', 'curl', '-f', 'http://127.0.0.1:2785/api/health/ready']
```

Ensure `curl` is installed in the production stage:

```dockerfile
RUN apt-get install -y ... curl ...
```

---

## 12.3 Connection Issues

### Issue: Container Won't Start

**Symptoms:**

- `docker compose up` fails
- Container exits immediately
- "Port already in use" error

**Solutions:**

```bash
# Check what's using the port
lsof -i :2785
# or
netstat -tlnp | grep 2785

# Kill process using port
kill -9 $(lsof -t -i:2785)

# Check Docker logs (service name in the shipped production compose; it is `openwa` in
# docker-compose.dev.yml)
docker compose logs openwa-api

# Common fixes
docker system prune -f         # Clean up dangling images/containers
git pull                       # The shipped compose BUILDS openwa-api from source —
docker compose up -d --build   # `docker compose pull` never updates it
```

> Do **not** reach for `docker compose down --volumes` here. It deletes the `openwa-data` volume,
> which holds the linked WhatsApp session profiles, the auth/audit database and every API key — a
> port conflict never requires it.

### Issue: Dashboard Renders a Blank White Screen

**Symptoms:**

- The API is healthy (`curl http://<host>:2785/api/health` returns `200`) but the dashboard is blank
- The startup log says `Dashboard: serving bundled UI at …` — the UI _is_ being served
- The browser console shows script-loading errors; DevTools → Network shows the `/assets/*.js`
  requests going to `https://` even though you opened the page over `http://`
- You reach the instance directly over plain HTTP (a host:port allocation, a private network, a
  panel like Pterodactyl) rather than through a TLS-terminating reverse proxy

**Cause:** In production OpenWA sends the CSP `upgrade-insecure-requests` directive, which tells the
browser to upgrade every sub-resource fetch to HTTPS. That is correct behind a TLS proxy. Over plain
HTTP the browser upgrades the dashboard's own script requests to `https://`, the non-TLS server
cannot answer them, no JavaScript runs, and React never mounts — a blank page. The failure happens
in the browser, so the server log stays clean.

**Solution:**

```bash
# Opt out, then fully restart the container (not just reload)
CSP_UPGRADE_INSECURE_REQUESTS=false

# Confirm it actually reached the process
docker compose exec openwa-api printenv NODE_ENV CSP_UPGRADE_INSECURE_REQUESTS
```

A production boot that serves the dashboard with the opt-out unset prints a warning naming this
setting. If you are behind a TLS proxy, ignore that warning — the directive is doing its job.

> The alternative is to front OpenWA with your own TLS-terminating reverse proxy (the shipped
> `docker-compose.yml` has none; see the nginx example in 12.8), which serves the dashboard over
> HTTPS and makes the upgrade a no-op.

### Issue: Signed in to the dashboard, back at the login form

**Symptoms:**

- The key is accepted, then the login form says the browser did not keep the session cookie
- DevTools → Network shows `POST /api/auth/session` answering `200` and the requests after it answering `401`

**Cause:** The dashboard signs in by exchanging the key for the `openwa_session` cookie, which is
`HttpOnly; SameSite=Strict`. A browser does not store such a cookie from another site's response, so a
dashboard built with `VITE_API_URL` pointing at an API on another site (another registrable domain, or
`localhost` against `127.0.0.1`) never holds a usable session. The same happens whenever the browser
refuses the cookie: third-party cookies blocked, or a `Secure` cookie on a page served over plain HTTP.

**Solution:**

- Serve the dashboard from the gateway itself (the bundled UI is same-origin), or keep the dashboard
  and the API on the same site (`dashboard.example.com` and `api.example.com`) and list the
  dashboard's origin in `CORS_ORIGINS`.
- Open the dashboard under the host name its build points at: `localhost` and `127.0.0.1` are
  different sites.
- Over plain HTTP, leave `DASHBOARD_SESSION_COOKIE_SECURE` unset or `false`.

### Issue: Session Won't Connect

**Symptoms:**

- QR code generated but session stays `initializing`
- Session ends in `failed` (with a `lastError`) after scanning the QR
- Session stuck at `qr_ready` or `authenticating` and never reaches `ready`

**Diagnostic:**

```bash
# Check session status
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/sessions/{sessionId}

# Check WhatsApp engine logs
docker compose logs openwa-api 2>&1 | grep -i "whatsapp\|puppeteer\|browser"

# Check auth folder. Both engines key it on the session UUID id, but the location differs:
#   whatsapp-web.js → SESSION_DATA_PATH (default /app/data/sessions), dir `session-<id>`
#   baileys         → BAILEYS_AUTH_DIR  (default /app/data/baileys),  dir `<id>` (no prefix)
docker compose exec openwa-api ls -la /app/data/sessions/session-<id>/   # whatsapp-web.js
docker compose exec openwa-api ls -la /app/data/baileys/<id>/            # baileys
```

**Solutions:**

| Cause                 | Solution                             |
| --------------------- | ------------------------------------ |
| Expired QR            | Generate new QR (valid 60 seconds)   |
| Auth folder corrupted | Delete and rescan                    |
| Browser crash         | Restart container                    |
| Network issues        | Check firewall/proxy                 |
| WhatsApp blocked      | Set a per-session proxy (`proxyUrl`) |

```bash
# Clear auth and restart (the profile dir carries the session's UUID id, not its name).
# Remove the one that matches the session's engine — deleting the other path is a silent no-op.
docker compose exec openwa-api rm -rf /app/data/sessions/session-<id>   # whatsapp-web.js
docker compose exec openwa-api rm -rf /app/data/baileys/<id>            # baileys
docker compose restart openwa-api
```

> The service name above is the one in the shipped production `docker-compose.yml` (`openwa-api`),
> which mounts `/app/data` from a **named volume** — there is no `./data` on the host to inspect;
> reach into the container (`docker compose exec openwa-api ls /app/data/sessions`) instead. In
> `docker-compose.dev.yml` the app service is called `openwa` and `./data` is bind-mounted, so the
> same paths can be read directly from the host. Host-relative `./data/...` commands elsewhere in
> this document assume a source install (`npm run start:dev`) or that dev bind mount.

Proxy egress (if WhatsApp is blocked on your network) is configured **per session** via the
`proxyUrl` field on `POST /api/sessions` or with `PATCH /api/sessions/:sessionId/proxy`, both of
which need an ADMIN key. It is **not** an environment variable, and an unreachable proxy silently
blocks the WhatsApp WebSocket on either engine (see the _No QR code appears, or `/start` returns `504`_
entry below: on whatsapp-web.js `/start` returns `504`, on Baileys it succeeds and no QR arrives).
On whatsapp-web.js a SOCKS proxy cannot log in: Chromium cannot authenticate one, so the user name and
password of a `socks4://` or `socks5://` `proxyUrl` are not used and a SOCKS proxy that requires a login
refuses the session. Use a proxy that admits the gateway by its IP address, or an `http`/`https` proxy
with credentials. A start that such a proxy refuses ends in `auth timeout` or a browser network error
and adds this to the session's `lastError`; a proxy that never answers ends at the engine
initialization deadline, without it.

### Issue: Linking asks for a passkey and never completes (both engines)

**Symptoms:**

- The phone shows "Create a passkey to log in" or "Continue on your other device" during linking, by QR or by pairing code
- The session stays `qr_ready` on both engines; on Baileys the log shows `408` or `428` close loops, and a pairing code never appears
- On whatsapp-web.js the page shows a "Quick security check with Passkey" modal that never succeeds
- On Baileys the session says so, without a status change: `restriction` on `GET /api/sessions/{sessionId}` is `{ "kind": "passkey_required", "code": "passkey_prologue_request", ... }`, a `session.restriction` webhook announces it, the dashboard card shows "Passkey required" and the QR dialog explains it, and the log carries a warning once per connection (`action=baileys_passkey_required`). Reaching `ready` on a later link lifts it

**Cause:** WhatsApp added a passkey (WebAuthn) step to its companion linking handshake for some
accounts. That step is enforced server-side inside the linking frames, which live in the engine
libraries; neither whatsapp-web.js 1.34.8 nor Baileys 7.3.1 implements it, and OpenWA passes the
QR string and the pairing-code request straight through to those libraries. There is no OpenWA-side
fix, and nothing on the client side changes the outcome: switching engine, using a pairing code instead
of a QR, or presenting a different client identity (`BAILEYS_BROWSER_NAME` or otherwise) all end at the
same gate. Re-registering the number as a different account type has also been tried by the community
and did not hold; the block returned on its own within days. Background in
[#560](https://github.com/rmyndharis/OpenWA/issues/560), upstream work in
[WhiskeySockets/Baileys#2672](https://github.com/WhiskeySockets/Baileys/issues/2672); the only durable
change will come from the engine libraries implementing the step.

The request arrives before the link completes, so a session that hits it is never linked. A link
that is accepted and then never becomes `ready` is a different failure: see _Linking succeeds but the
session never becomes `ready`_ below.

### Issue: Phone-number pairing fails with "Couldn't link device" (Baileys)

**Symptoms:**

- `POST /api/sessions/:sessionId/pairing-code` returns a code, but the phone answers "Couldn't link device" after it is entered
- The engine log then shows a `401` close with `Session disconnected: logged out`, the auth directory is cleared, and the session comes back at `qr_ready` with no phone
- Linking the same account by QR works

**Cause:** the pairing request carries the linked-device identity, and some accounts reject a
non-standard one. The default device name is `Ubuntu`; if `BAILEYS_BROWSER_NAME` is set to a custom
brand, set it back to `Ubuntu` (or another standard OS name like `macOS` or `Windows`),
restart OpenWA itself (the name is read at boot, so stopping and starting the session is not enough),
and request a fresh code. The name applies to new pairings only; a session that is already linked
keeps the name it was paired with until it is re-linked. See the phone-number pairing example in
`docs/examples/session-phone-number-pairing.md`.

### Issue: Linking succeeds but the session never becomes `ready` (Baileys)

**Symptoms:**

- The scan or pairing code is accepted: the log shows `Baileys link accepted; restarting the connection as WhatsApp asked`
- `Session ready` never follows. `Baileys connection dropped; reconnecting` repeats with `stage=login_unconfirmed` or `stage=login_confirmed`, and `aliveMs` says how long each attempt lasted; `stage=connecting` is a different problem, the connection never reached WhatsApp, so look at the network, DNS and any proxy
- From the fifth attempt, `lastError` on `GET /api/sessions/{sessionId}` names the same stage

**What a first login does:** once the link is accepted the device logs in on a new connection.
WhatsApp confirms the login, and the engine then generates its pre-keys (812 with Baileys 7.3.1),
writes each one to the session's auth directory with a flush to disk, uploads them in one request of
about 40 KB and activates the connection. Only then is the session `ready`. On a healthy host all of
that takes a few seconds; Baileys gives the pre-key step 30. The `stage` on the drop line says how far
an attempt got.

**`login_confirmed`:** WhatsApp accepted the login and the step after it did not finish. Each attempt
that gets this far leaves another 812 `pre-key-*` files behind, so the auth directory of a session
stuck here grows into the thousands, where a linked session holds about 800 or fewer:

```bash
docker compose exec openwa-api sh -c 'ls /app/data/baileys/<session id> | grep -c "^pre-key-"'
```

That step needs two things from the host, and both can be measured from inside the container:

```bash
# 812 small files, each flushed to disk, in the data volume
docker compose exec openwa-api node -e "const fs=require('fs'),d='/app/data/.flush-probe';fs.mkdirSync(d,{recursive:true});const t=Date.now();Promise.all(Array.from({length:812},async(_,i)=>{const h=await fs.promises.open(d+'/'+i,'w');await h.writeFile('x'.repeat(150));await h.sync();await h.close()})).then(()=>{console.log('812 flushed files in',Date.now()-t,'ms');fs.rmSync(d,{recursive:true})})"

# one request of 100 KB to the host the engine talks to; any HTTP status means it got through
docker compose exec openwa-api node -e "fetch('https://web.whatsapp.com/',{method:'POST',body:Buffer.alloc(100000),signal:AbortSignal.timeout(20000)}).then(r=>console.log('answered with HTTP',r.status),e=>console.log('no answer:',e.name))"
```

A write that takes tens of seconds points at the storage behind the volume (network storage, an SD
card, a throttled cloud disk). A request that gets no answer while the gateway otherwise reaches
WhatsApp points at a path that drops large outbound packets, typically an MTU below the Docker
network's 1500 on a VPN, a tunnel or a cloud network. The second probe leaves the container directly,
so it says nothing about a session that uses a proxy.

**`login_unconfirmed`:** WhatsApp did not confirm the login. Nothing on the gateway's side is known to
cause this. Whether a different number links on the same host, and whether this number links from a
different network, separates the account from the host.

For the frames themselves, set `BAILEYS_LOG_LEVEL=trace`, recreate the container and read the
`baileys-wire` lines between `logging in...` and the drop. They contain the phone number.

### Issue: No QR code appears, or `POST /api/sessions/:sessionId/start` returns `504`

**Symptoms:**

- On whatsapp-web.js, `POST /api/sessions/:sessionId/start` returns `504 Gateway Timeout`
  (`WhatsApp Web authentication timed out...`)
- On Baileys, `POST /api/sessions/:sessionId/start` succeeds and the session keeps retrying the connection
- No QR code is ever produced — `GET /api/sessions/:sessionId/qr` never has one
- On whatsapp-web.js, the engine log shows `Session engine failed: auth timeout` after ~30s

**Cause:** The session was created with a `proxyUrl` that doesn't resolve to a real, reachable proxy
(e.g. the `http://proxy.example.com:8080` placeholder copied from an example). The engine sends its
WhatsApp WebSocket through that proxy, so it can never connect and no QR is produced. On
whatsapp-web.js, which launches Chromium pinned to the proxy, the auth poll then times out; Baileys
keeps retrying the connection instead.

**Fix:** Don't set a proxy unless your network actually requires one. Clear `proxyUrl` in place, or
set it to a real, reachable proxy server the same way, with an ADMIN key. The change applies on the
next start, so stop and start the session afterwards:

```bash
# No proxy needed (the common case):
curl -X PATCH "$BASE/api/sessions/{sessionId}/proxy" -H "X-API-Key: $ADMIN_API_KEY" \
  -H "Content-Type: application/json" -d '{ "proxyUrl": null }'
curl -X POST "$BASE/api/sessions/{sessionId}/stop" -H "X-API-Key: $API_KEY"
curl -X POST "$BASE/api/sessions/{sessionId}/start" -H "X-API-Key: $API_KEY"
```

> ℹ️ Proxy egress, on either engine, is configured **per session** via the
> `proxyUrl` field on `POST /api/sessions` or `PATCH /api/sessions/:sessionId/proxy` (ADMIN key for
> both), not via environment variables. When using an `http://` or `https://` proxy with the default
> `SESSION_PROXY_URL_FETCH=true`, the proxy resolves caller-supplied media and link-preview hostnames
> itself, so DNS rebinding or split-horizon internal DNS can bypass OpenWA's DNS pinning. Configure
> proxy-side egress ACLs blocking loopback (`127.0.0.0/8`, `::1`), RFC 1918 (`10.0.0.0/8`,
> `172.16.0.0/12`, `192.168.0.0/16`), link-local and cloud metadata (`169.254.169.254`, `fe80::/10`),
> and IPv6 unique-local (`fc00::/7`), or use a SOCKS proxy or `SESSION_PROXY_URL_FETCH=false`.

> ℹ️ A `504` whose body starts with `Engine initialization timed out after ...` is a **different**
> failure with a different fix: initialization never finished at all. That happens when WhatsApp Web,
> the network or the session proxy is unreachable in a way that hangs the connection instead of
> failing it, and when the browser stalls during startup (typically a container memory or resource
> limit). Check egress to `web.whatsapp.com`, the session's `proxyUrl` and the container's memory
> limit. The auth poll that produces the message above only starts once the page has loaded, so it
> never fires for a connection that hangs before that.

### Issue: Session stuck at `authenticating`, never reaches `ready`

> **Engine:** This stall applies to the `whatsapp-web.js` engine only. Baileys also reports `authenticating`, but only for the seconds between WhatsApp accepting the link and the restart it requests; it cannot park there, so if you are using `ENGINE_TYPE=baileys`, skip this section.

**Symptoms:** After scanning the QR the phone links the device, but the session stays at
`authenticating` indefinitely and never becomes `ready`. `GET /sessions/:sessionId/qr` returns 400 while
stuck. Often seen on ARM64 (e.g. Raspberry Pi) after upgrading to v0.2.x.

**Cause:** whatsapp-web.js auto-selects a WhatsApp Web client version, and an incompatible version
stalls the post-link sync. (If you also see `chrome_crashpad_handler: --database is required` _and the
session never starts at all_, that is a different problem — see "Session fails to launch …" below.)

**Fix:** OpenWA reconciles a missed `ready` event when WhatsApp Web is connected, the injected
runtime is available, and whatsapp-web.js has populated the linked account identity. By default
(`WWEBJS_WEB_VERSION` unset or `off`), OpenWA disables remote HTML pinning and loads the first-party
build served by WhatsApp with zero third-party fetches. If your environment still hits a WA-Web
compatibility hang, pin a known-good WA-Web build together with its SHA-256 digest:

```bash
# Optional verified workaround: substitute a build the registry serves and its SHA-256 hex digest:
WWEBJS_WEB_VERSION=<a build from that registry's html/ folder>
WWEBJS_WEB_VERSION_SHA256=<64-char hex sha256 of the downloaded HTML>
```

Restart the container after changing it. Pick the build from
[wppconnect-team/wa-version](https://github.com/wppconnect-team/wa-version) (the `html/` folder) or
an operator-controlled mirror (`WWEBJS_WEB_VERSION_REMOTE_PATH`), compute the SHA-256 digest of that
HTML file, and set `WWEBJS_WEB_VERSION_SHA256`. OpenWA verifies the digest over the raw fetched bytes
before writing `<SESSION_DATA_PATH>/.wa-web-cache/<version>.html` and re-verifies the digest on every
subsequent cache hit. If the cached file was modified, OpenWA deletes it and re-fetches; if fetched
bytes fail verification, OpenWA refuses the pin with warning `web_version_html_hash_mismatch` and
starts on the live first-party build. A build the registry no longer serves cannot be fetched, and
the session starts on the live build rather than the pin you asked for, with a warning at start
(action `web_version_html_unavailable`, naming the build, the URL and the reason).

To opt into unverified remote HTML (either `WWEBJS_WEB_VERSION=auto` / `latest` or an exact build
without `WWEBJS_WEB_VERSION_SHA256`), you must also set `WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED=true`;
boot validation refuses unverified remote pins without that explicit opt-in because pinned HTML
executes inside the authenticated `web.whatsapp.com` origin. An unpinned session (default unset/`off`,
or an opted-in auto-resolve that could not reach the registry) caches nothing to disk, so it works on
the image's read-only root filesystem. A pinned build's HTML is downloaded at start, with a 10 s
bound, into `<SESSION_DATA_PATH>/.wa-web-cache/` on the writable data volume and served from there; a
build no session has started on for a week is removed. A registry build whose page is WhatsApp's
logged-out landing page, not the app (its root element is `<html id="whatsapp-web-logged-out">`, the
value quoted or not), is refused: an opted-in auto-resolved pin moves to the next older settled build
from the same registry read (up to three are tried, with the warning `web_version_html_rejected`), so
the fallback needs no second registry read. An exact build you set is not swapped, so that session
starts on the live build with the `web_version_html_unavailable` warning above.

A pin is not guaranteed to hold. whatsapp-web.js applies it by answering the page's document request
with the pinned HTML, and that can miss in two ways: a pin whose HTML could not be fetched is dropped
at start (the `web_version_html_unavailable` warning above) and the live build loads, and WhatsApp
Web's service worker can serve its own cached build without the request reaching whatsapp-web.js. In
the second case the page runs a different build than the one requested, while the startup line
`Pinning WhatsApp Web version …` still names the requested build.
When a session reaches `ready`, OpenWA reads the build the page reports and logs it (action
`web_version_running`); when a pin was requested and the page runs a different build, it logs a
warning naming both (action `web_version_pin_not_applied`). The comparison ignores the registry's
suffix such as `-alpha`, so a pin and the same bare build count as a match.

The warning changes nothing about the session. It reached `ready` on the build the warning names, so
the pin did not cover that page load, and a session that works on that build needs no action.
Whether the service worker answers can differ from one page load to the next, so a later restart may
load the pin. When you report a problem with the session, include both builds.

If the session is still `authenticating` 90 s after the link, OpenWA stops waiting. If WhatsApp Web
reports the session connected but its event bridge never attached, the session is marked `failed` with
the credentials kept (action `ready_reconcile_bridge_dead`), whether it was linked in that start or
restored: restart it to relaunch the browser. Otherwise, a session linked by a QR or pairing code in
that start has its saved credentials cleared once and comes back with a fresh QR. A session restored
from saved credentials is marked `failed` with the credentials kept (action
`ready_reconcile_timeout_restored`): restart it; to pair again, delete it (which clears the saved
credentials) and create it anew; or pin `WWEBJS_WEB_VERSION`.

### Issue: QR generation times out on slow first boot (WSL2 / low-resource)

> **Engine:** This issue applies to the `whatsapp-web.js` engine only. If you are using `ENGINE_TYPE=baileys`, skip this section.

**Symptoms:** On the first launch the session never produces a QR code and fails after ~30 seconds,
often inside WSL2 or a resource-constrained container while WhatsApp Web is still loading.

**Cause:** whatsapp-web.js waits a fixed 30000ms for WhatsApp Web to finish its initial load before
generating the QR, and then up to the same time again for the page's connection to WhatsApp to open. On a
slow first boot either window can expire before the page is ready. The start then answers `504` and the
session is marked `failed` with the reason `auth timeout`. Both waits and the browser launch have to fit in
the start deadline, which is 30 seconds more than `WWEBJS_AUTH_TIMEOUT_MS` (at least 60 seconds). A start
that is still progressing when that deadline passes also answers `504`, but the engine is stopped and the
session is `disconnected`, not `failed`.

**Fix:** raise the boot/inject wait (milliseconds) with `WWEBJS_AUTH_TIMEOUT_MS`:

```bash
# Allow up to 2 minutes for the first-boot init wait:
WWEBJS_AUTH_TIMEOUT_MS=120000
```

Restart the container after setting it; the start deadline grows with it. Leave it unset to keep the default
(30000ms).

### Issue: Session fails to launch with `chrome_crashpad_handler: --database is required`

> **Engine:** This issue applies to the `whatsapp-web.js` engine only (Chromium/Puppeteer-based). It does not affect `ENGINE_TYPE=baileys`.

**Symptoms:** The session never starts; the engine log shows `Failed to launch the browser process` with
`chrome_crashpad_handler: --database is required`, and the host kernel log shows a Chromium
`trap int3` / `Trace/breakpoint trap (core dumped)`. Seen on hardened, `read_only` containers.

**Cause:** Chromium resolves its home directory from the passwd entry (glibc `getpwuid()`) and **ignores
`$HOME`**. The non-root `openwa` user has no home dir, so Chromium tries to use `/home/openwa`, which does
not exist on the read-only rootfs — and aborts at launch. (Setting `HOME=` does **not** help, and
`--crash-dumps-dir` is a no-op for the crashpad database on Debian/Ubuntu system Chromium.)

**Fix:** Give Chromium writable, pre-created config/cache dirs via `XDG_CONFIG_HOME` / `XDG_CACHE_HOME`.
The bundled image and `docker-compose.yml` already do this (the entrypoint creates them on the tmpfs `/tmp`,
owned by `openwa`). If you run a custom container, ensure both are set to a writable, existing path:

```bash
XDG_CONFIG_HOME=/tmp/.config
XDG_CACHE_HOME=/tmp/.cache
# and create them owned by the runtime user before launch:
#   mkdir -p /tmp/.config /tmp/.cache && chown <user> /tmp/.config /tmp/.cache
```

On a `read_only` rootfs you **must** also mount a writable tmpfs/emptyDir at `/tmp` (compose:
`tmpfs: [/tmp]`; k8s: an `emptyDir` at `/tmp`) — otherwise the entrypoint cannot create these dirs and
will exit at startup with a clear `FATAL:` message rather than crash-looping later.

Do **not** work around this by dropping `--no-sandbox` security hardening or using `seccomp:unconfined`
(confirmed not to help, and it widens the attack surface).

### Issue: Session fails to launch with `Failed to launch the browser process: Code: null`

> **Engine:** This issue applies to the `whatsapp-web.js` engine only (Chromium/Puppeteer-based). It does not affect `ENGINE_TYPE=baileys`.

**Symptoms:** The session fails within a few seconds of clicking **Start**; no QR code is ever produced. The
session's `lastError` and the container log both show:

```text
Failed to launch the browser process:  Code: null
```

often accompanied by a wall of `ERROR:dbus/bus.cc` / `crashpad ... /sys/devices/system/cpu/...` lines.
**Those dbus/crashpad lines are non-fatal noise** that headless Chromium always prints inside a container —
ignore them. The actual signal is `Code: null`, which means the browser process was killed during startup
before it could report an exit code. The cause is _not_ in the log — it's a host/container resource limit,
and there are three distinct ones. Diagnose which one before changing anything:

**Cause A — per-container PID limit hit (most common under multi-session).**
whatsapp-web.js runs a full Chromium instance per session, and Chromium is multi-process (browser + renderer

- GPU + zygote + utilities); WhatsApp Web is itself process-heavy (service workers, iframes). A handful of
  concurrent sessions can approach the container's `pids_limit`, and the next session's Chromium gets killed
  mid-spawn when a `fork()` returns `EAGAIN`. This is silent in the log.

_Diagnose:_ watch the PIDS column while you click **Start**:

```bash
docker stats openwa-api   # watch the PIDS column — does it climb toward the limit right before the failure?
```

_Fix:_ raise the ceiling. The bundled `docker-compose.yml` exposes it as `OPENWA_PIDS_LIMIT` (default `2048`,
which fits ~8-10 sessions with startup-spike headroom):

```bash
OPENWA_PIDS_LIMIT=4096   # in your .env, then docker compose up -d
```

Do **not** set `-1` (unlimited) — the PID ceiling is a fork-bomb guard and should stay finite. Baileys
(no Chromium) uses only a handful of PIDs regardless, so raising this is a no-op there.

**Cause B — out-of-memory kill.**
The container's `mem_limit` (or the host VM, e.g. Docker Desktop on macOS/Windows) ran out of RAM while
Chromium was starting. The OOM killer sends `SIGKILL`, which Puppeteer reports as `Code: null`.

_Diagnose:_ check the host kernel log for an OOM kill:

```bash
dmesg -T | grep -i "killed process"          # Linux host
# Docker Desktop: check the VM via the app, or nudge OPENWA_MEM_LIMIT up and retry
```

_Fix:_ raise the ceiling (`OPENWA_MEM_LIMIT=4g` in your `.env`, or Docker Desktop → Settings → Resources →
Memory for the VM).

**Cause C — the XDG/crashpad home-dir crash.**
If `Code: null` is accompanied by `chrome_crashpad_handler: --database is required`, that is a different,
specific failure (Chromium can't resolve its home directory on a read-only rootfs) — see the entry
immediately above this one for the fix. The bundled image already handles this; it only resurfaces on a
custom container that drops the `XDG_CONFIG_HOME` / `XDG_CACHE_HOME` setup or the writable `/tmp` tmpfs.

**Cause D — Debian 12 OS Chromium SIGTRAP in non-root Pods.**
If `Code: null` happens on Kubernetes, and the host kernel logs or `dmesg` shows `Trace/breakpoint trap (core dumped)` with exit code 133, the underlying Debian 12 OS `chromium` package has crashed due to strict non-root or seccomp constraints (even with `--no-zygote` or `Unconfined` seccomp).
_Fix:_ On amd64, do not use the `chromium` package from Debian's `apt` — it SIGTRAPs under strict non-root/seccomp. Instead, download Chrome for Testing during the Docker build (`https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/linux64/chrome-linux64.zip`), check it against the sha256 the official `Dockerfile` pins, unzip it, and point `PUPPETEER_EXECUTABLE_PATH` to its `chrome-linux64/chrome`. (arm64 keeps Debian's `chromium`, which ships a native arm64 binary, by choice: Chrome for Testing publishes linux-arm64 builds only from 153, and the image has not moved arm64 to one.) The official `Dockerfile` implements this mixed approach.

**Quick triage:** run `docker stats openwa-api`, click **Start**, and watch which resource spikes toward its
limit the instant before the failure — that tells you A vs B. If neither moves and you see the crashpad
`--database` line, it's C. If running in K8s as non-root with the Debian `chromium` package, it is likely D.

### Issue: `Execution context was destroyed` on the first start after an upgrade

> **Engine:** This issue applies to the `whatsapp-web.js` engine only (Chromium/Puppeteer-based). It does not affect `ENGINE_TYPE=baileys`.

**Symptoms:** A `whatsapp-web.js` session that was already authenticated fails within seconds of
**Start** after upgrading OpenWA — no QR is produced — and the session's `lastError` / container log
show:

```text
Protocol error (Runtime.callFunctionOn): Execution context was destroyed.
```

**Cause:** The session's persistent browser profile (`<SESSION_DATA_PATH>/session-<id>`, created by
whatsapp-web.js's `LocalAuth`) was built with a different Chromium/Chrome binary than the one the new
image runs. A browser profile carries binary-bound state (page caches, GPU shader caches, IndexedDB /
Local Storage version markers) that is not safely portable across Chromium major versions or binary
flavours; loading the stale profile destroys the page context during `Client.inject()`. The dominant
trigger today is the **v0.8.12** amd64 switch from Debian's `chromium` package to Chrome for Testing
(#663), but the same symptom can follow any future change to the bundled browser binary. The error
reads like a Puppeteer bug and gives no hint that the profile is the cause — the adapter now logs an
advisory when it detects this error, and the session's `lastError` (the message the dashboard shows on
the session card) carries a short form of it, so the pointer survives without reading the container log.

**Rolling back to an older browser** does not raise this error. An older Chrome silently deletes the IndexedDB
of a profile a newer Chrome has opened, and that is where whatsapp-web.js keeps the WhatsApp login: every
previously linked session starts at a QR code instead of reconnecting, the log names no cause (0.23.3 and
0.23.4 log only a generic `relink_required` warning), and upgrading again does not bring the pairing back. On
amd64 this follows a rollback from 0.37.0 or later (Chrome for Testing 159) to 0.36.0 or earlier, from 0.31.0 or later (158) to 0.30.3 or earlier,
from 0.29.0 or later (157) to 0.28.0 or earlier, from 0.26.0 or later (156) to 0.25.0 or earlier, and from 0.23.5 or later to 0.23.4 or earlier (146); on arm64, a rollback to an image built with an older Debian
chromium major; on a source install without `PUPPETEER_EXECUTABLE_PATH`, a rollback across the Puppeteer
25.17.0 update, which moved the Chrome it downloads from 156 to 157, or across the 25.19.0 update, which
moved it from 157 to 158. Restoring `sessions/` from a backup taken before the first start on the newer image keeps the
pairing (see the upgrade runbook's rollback in docs/11); without one, scan a new QR.

**Fix:** delete the affected session's profile dir and start the session again to scan a new QR. The
profile cannot be salvaged — clearing only the cache subdirs (`Cache`, `GPUCache`, `Code Cache`, …) is
**not** enough, the taint is deeper than the caches — so a one-time re-authentication is required.

The profile dir is named after the session **id** (the UUID the REST API addresses it by), so
`GET /api/sessions` gives you the value for both commands below:

```bash
docker exec openwa-api rm -rf /app/data/sessions/session-<id>
# then POST /sessions/<id>/force-kill and POST /sessions/<id>/start, and scan the new QR
```

Re-creating the session (`DELETE /sessions/<id>`) also purges its profile dir; create it again and
scan. Messages are unaffected — they live in the database, not the browser profile — so nothing is lost
except the WhatsApp pairing, which must be re-scanned.

`force-kill` requires a started session — it returns `400` when no live engine is registered (there
is nothing to SIGKILL). A browser left wedged by an earlier teardown is reaped automatically by the
next `start()` (an orphan sweep keyed on the session's browser marker runs at every engine launch),
so the stop → start sequence alone is sufficient once the engine is gone.

### Issue: Freshly paired session logs out at the first five-minute reload

> **Engine:** This issue applies to the `whatsapp-web.js` engine only.

**Symptoms:** The session reaches `ready` normally, then at almost exactly five minutes WhatsApp Web
reloads, briefly returns to `CONNECTED`/`hasSynced`, and navigates to
`?post_logout=1&logout_reason=0`. The phone silently removes the companion from Linked devices and
OpenWA returns to a fresh QR because `whatsapp-web.js` deletes LocalAuth credentials on `LOGOUT`.

**Cause:** OpenWA used to backfill active WhatsApp Status posts immediately in its `ready` callback by
fetching `status@broadcast`. Some accounts tolerate that request, but affected accounts have the new
companion revoked at WhatsApp Web's first scheduled reload. A minimal `whatsapp-web.js` client using
the same container, browser, account and Web build remains linked when it does not perform this eager
fetch.

**Fix:** Status backfill-on-ready is disabled by default. Keep `STATUS_SEED_ON_READY=false` for
affected accounts. Live status events still work; only the one-time history backfill of statuses that
predate the connection is skipped. Operators who have tested their accounts and need the backfill can
opt in with `STATUS_SEED_ON_READY=true`.

### Issue: Session stuck at `action_required` ("What's new" onboarding modal)

> **Engine:** This issue applies to the `whatsapp-web.js` engine only (Chromium/Puppeteer-based). It does not affect `ENGINE_TYPE=baileys`.

**Symptoms:** A freshly linked session leaves `ready` for `action_required` within its first minutes,
every send returns `409` ("session not connected"), and the session's `lastError` says WhatsApp keeps
showing its onboarding modal after repeated attempts to dismiss it.

**Cause:** New WhatsApp accounts are shown a "What's new" modal after linking that must be
acknowledged before the companion device is allowed to stay linked. The adapter auto-dismisses it
and only gives up after five clicks that fail to land — at that point a human must click through it
once, so the session stops instead of being silently unlinked by WhatsApp about five minutes later.

> **If the modal is not in English:** by default the detector matches only the English button label
> (`Continue`) under the English heading ("What's new"). OpenWA appends `--lang=en-US` to the browser
> flags unless `PUPPETEER_ARGS` already carries a `--lang`, but that sets the browser's language, and
> WhatsApp Web may still render in the account's own language. For another language, add the modal's
> confirm-button label to `WWEBJS_ONBOARDING_CONTINUE_LABELS` (for example `Continuar`) and restart
> OpenWA itself: the value is read at boot, so stopping and starting the session is not enough. A
> configured label is clicked
> without the English heading check, but only on a button inside a visible dialog. If your deployment gets a
> localised modal without a matching label, it is **not** auto-dismissed and the session never reaches
> `action_required`; instead it links normally, then drops to `disconnected` with reason `LOGOUT` a few
> minutes later and the device disappears from the phone's Linked devices list. That miss is not
> silent: when the watcher finds a visible dialog it cannot match, it logs a warning
> (`action: onboarding_dialog_unrecognized`) carrying the dialog's heading and button labels, including
> the label to add, minutes before the unlink would happen. An icon with no text prints under its icon
> name, so the lists can read `ic-close` beside `Continuar`: the label to add is the word, not the icon.
> Copy that label as printed: a multi-word label works, and whitespace runs compare as one space. Because that path wipes the stored
> credentials, the automatic reconnect comes back with a fresh QR on its own, so the session is
> usually already sitting at `qr_ready` rather than needing a manual start. Acknowledge the modal once
> in a browser signed in as that account, then scan the QR. It does not recur — the modal is shown
> once per account.

> **While a session sits in `action_required`** the liveness watchdog keeps probing it, but only to
> report: a failed probe is logged (`action: watchdog_probe_failed_observe_only`, once per
> unresponsive stretch) and never reconnects the session or changes its status. So a page that died
> while waiting for you is visible in the logs, and the status still means what it says. If you see
> that warning, the page is gone and the stop → start below is required rather than optional.

**Fix:** acknowledge the modal once (open WhatsApp Web in the account holder's own browser and click
through the "What's new" screen), **then restart the session** (`POST /sessions/:sessionId/stop` →
`POST /sessions/:sessionId/start`). Acknowledging alone does not return the session to `ready` — the status
is deliberately sticky — but the restart re-drives the engine from the stored credentials, so no new
QR scan is needed. If the modal never actually appeared (a false trip is possible but rare), the
same stop → start clears it.

### Issue: Frequent Disconnections

**Symptoms:**

- Session disconnects every few hours
- `disconnected` status in logs
- Need to rescan QR frequently

**Causes & Solutions:**

```mermaid
flowchart LR
    A[Frequent Disconnects] --> B{Cause}
    B --> C[WhatsApp logout]
    B --> D[Memory issues]
    B --> E[Network unstable]
    B --> F[IP blocked]

    C --> C1[Check phone]
    D --> D1[Increase RAM]
    E --> E1[Check connectivity]
    F --> F1[Use residential proxy]
```

**Configuration fixes:**

The reconnect backoff is configured **per session**, not by environment variables — pass it in the
`config` object on `POST /api/sessions`:

```json
{
  "name": "my-bot",
  "config": {
    "reconnectBaseDelay": 5000,
    "maxReconnectAttempts": 10
  }
}
```

`reconnectBaseDelay` is the exponential-backoff base in milliseconds (1000–300000, default 5000).
`maxReconnectAttempts` accepts 0–20 (a value outside the range is refused with a 400) — `0` disables
auto-reconnect entirely, and leaving it unset means unlimited retries with the delay parking at a
5-minute cap. Both keys bound the gateway's own reconnect, whose attempt count restarts only once
the session has stayed READY for 5 minutes, so a session that keeps dropping sooner than that spends
a finite cap and ends FAILED. On Baileys that is only the reconnect after a logged-out close: every
other drop is retried inside the engine, with a fixed 1s to 60s backoff and no attempt cap, so a
session behind an unreachable network keeps retrying there whatever these keys say. A boot auto-start
(`AUTO_START_SESSIONS=true`) whose launch fails is retried under both keys on either engine, and the
session reads `initializing` with the reason in `lastError` until a launch works. Subscribe to the
`session.reconnect_loop` webhook to be alerted on every 5th consecutive attempt.

On Baileys, each of those drops writes one log line, `Baileys connection dropped; reconnecting`
(`action=baileys_connection_dropped`), and the close code on it does not say what failed: `428` ends a
wait for a QR scan, a login WhatsApp never answered and a session that had been open for a day alike.
The line therefore also carries `stage`, how far that connection had got, and `aliveMs`, how long it
had existed:

| `stage`             | The connection closed                                                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connecting`        | before the connection to WhatsApp opened (no network, a failing DNS or proxy, a refused upgrade, the connecting deadline); the login was never sent               |
| `registration`      | while the session waited for a QR scan or a pairing code                                                                                                          |
| `linked`            | right after the link was accepted                                                                                                                                 |
| `login_unconfirmed` | before WhatsApp confirmed a linked device's login                                                                                                                 |
| `login_confirmed`   | after WhatsApp confirmed the login and before the session opened; in between the engine stores and uploads its pre-keys (812 on a first login with Baileys 7.3.1) |
| `open`              | after the session had opened                                                                                                                                      |

The restart WhatsApp asks for once it has accepted a link (close `515`) is expected, and is logged on
its own as `Baileys link accepted; restarting the connection as WhatsApp asked`
(`action=baileys_link_restart`). From the fifth consecutive attempt, `lastError` on
`GET /api/sessions/{sessionId}` ends with a sentence naming the same stage.

On a slow host, raise the first-boot init wait with `WWEBJS_AUTH_TIMEOUT_MS` (see _QR generation
times out on slow first boot_ above).

## 12.4 Messaging Issues

### Issue: Messages Not Sending

**Symptoms:**

- API returns `201` but the message is not delivered (`201` means accepted, not delivered; see "Send response" in the API reference)
- A send fails inside the engine: the gateway logs `Send failed in the engine (<type>)` for an unclassified fault, a WhatsApp rate limit or a WhatsApp refusal (a validation refusal, a not-ready `409`, a `501`, a `503` other than a WhatsApp rate limit, and any failure raised before the message was handed to WhatsApp, such as a Baileys media upload the media host refused, log nothing)
- A bulk batch stays in `processing`

**Diagnostic:**

```bash
# Read what the gateway stored for the chat (works on both engines)
curl -H "X-API-Key: $API_KEY" \
  "http://localhost:2785/api/sessions/{sessionId}/messages?chatId={chatId}"

# Read a bulk batch: its status and the counters of its last checkpoint
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/sessions/{sessionId}/messages/batch/{batchId}

# Rate limiting is env-configured, per route and client IP; there is no per-session rate-limit endpoint
```

**Common Causes:**

| Cause                            | Symptom                                                  | Solution                                                                          |
| -------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Invalid phone number             | 400 error                                                | Format: `628123456789@c.us`                                                       |
| Rate limited                     | 429 error                                                | Reduce sending rate                                                               |
| Session not started or not ready | 400 (`is not active`) or 409                             | Start or reconnect the session                                                    |
| Media too large                  | 413 error                                                | Compress or reduce size                                                           |
| Number not on WhatsApp           | 400 when the recipient lookup reports it as unregistered | Verify the number first (`GET /api/sessions/{sessionId}/contacts/check/{number}`) |

**Phone Number Validation:**

```typescript
// Correct format
const validFormats = [
  '628123456789@c.us', // Indonesian
  '14155552671@c.us', // US
  '120363401234567890@g.us', // Group ID
];
```

```bash
# Check whether a number is on WhatsApp (needs an OPERATOR key; {sessionId} is the id from GET /api/sessions)
curl -H "X-API-Key: $API_KEY" \
  "http://localhost:2785/api/sessions/{sessionId}/contacts/check/628123456789"
```

### Issue: A request answers `409` "WhatsApp Web is reloading its page"

> **Engine:** This issue applies to the `whatsapp-web.js` engine only.

**Symptoms:** A send, or any other call that reaches the engine, answers `409` with
`WhatsApp Web is reloading its page and the session is re-injecting`, while the session still reads
`ready`. Often it is the first request of a script that starts right after the gateway, and later
requests pass. The log shows `Page navigated; whatsapp-web.js is re-injecting` shortly before it, and
with typing simulation on, a `simulateTyping skipped` line with the same text.

**Cause:** WhatsApp Web reloads its own page now and then (a first reload a few minutes after
pairing, a service worker update). Until `whatsapp-web.js` is injected into the new page again, the
gateway answers this `409` instead of letting a call fail inside the page. A call that arrives in the
window is refused before it reaches the page, and a read or a repeatable write that was under way when
the page navigated is answered the same way. The session status does not change and no event marks
the end of the window. It lasts seconds on most reloads. It is bounded at 60 seconds after the last
navigation and 180 seconds per reload, and a page that is still without `whatsapp-web.js` after that
keeps answering it until the liveness watchdog treats the session as disconnected and reconnects it,
about two more minutes.

**Fix:** Retry on this `409`. Its body carries `code` `ENGINE_PAGE_RELOADING`, which tells it from
every other conflict, and `retryAfterSeconds`, the interval to ask again at (5 seconds); keep asking
for up to 5 minutes. A send it refuses was not handed to WhatsApp Web, so nothing was sent and its
`Idempotency-Key` is freed. The one exception is a send whose first attempt was running, or had run,
when the reload began: it answers a plain `409` that says the message may or may not have been sent,
with no `code`, and keeps its key, so a retry with that key answers `409`
`IDEMPOTENCY_OUTCOME_UNKNOWN`. A status post that the reload cut short answers the same kind of
`409`, saying the post may or may not have been published: check your status before posting it
again. A window that does not end, or that opens again and again, shows in the log as
`could not re-inject` or as repeated `Page navigated` lines: see "Startup logs say install-time
patches are missing" below and "Frequent Disconnections" above. A warning `onboarding_dialog_unrecognized`
next to the `Page navigated` line means WhatsApp's "What's new" screen is open in a language the gateway does
not recognise: see "Session stuck at `action_required`" above.

### Issue: Startup logs say install-time patches are missing

**Symptoms:**

- Startup logs contain `The installed whatsapp-web.js is missing N of OpenWA's install-time patches: …`,
  or the same line naming `@whiskeysockets/baileys`
- One capability fails while everything around it works: an unnamed `500` from a single route,
  or a status media send that never arrives
- On Baileys, the log can repeat `Baileys connection dropped; reconnecting` with `statusCode=500` and
  `reason=Stream Errored (ack)` about every 50 minutes, and the account may stop receiving until the
  session is restarted (the status-ack patch is missing)
- On whatsapp-web.js, a session that is not linked yet never shows a QR code, and the start fails with
  `auth timeout` (the login-route patch is missing)

**Cause:** OpenWA applies seventeen exact source transforms to its engine libraries at install time
(docs/29 §29.3). The Docker image runs them without `--best-effort`, so a source shape a patcher
cannot recognise fails the image build. Source installs run the Puppeteer compatibility transform
without best-effort too, because browser teardown depends on it. The other transforms use
`--best-effort`, where a refusal prints one line into the install transcript and installation continues.
The usual causes are `npm install --ignore-scripts` and an upstream release whose shape a patcher no longer recognises. Each engine now checks its own
patches as it starts and names the ones that did not land, so the report arrives on the machine that
is actually affected rather than in an install log nobody kept.

**Solution:**

```bash
# Which patches are missing? Works on every platform, including Windows without grep.
node -e "const fs=require('fs'),p=require('path');for(const f of fs.readdirSync('scripts').filter(n=>n.startsWith('patch-')&&n.endsWith('.js')&&!n.endsWith('.spec.js')).sort()){const m=require('./scripts/'+f);if(typeof m.isApplied!=='function')continue;const k=f.startsWith('patch-wwebjs-')?'whatsapp-web.js':'@whiskeysockets/baileys';try{console.log((m.isApplied(p.dirname(require.resolve(k+'/package.json')))?'APPLIED    ':'NOT APPLIED')+' '+f)}catch{}}"

# Apply each one it named, then restart
node scripts/patch-wwebjs-media-id.js
```

If a patcher answers with an unsupported-shape error instead of applying, the installed library has
moved and the transform needs re-evaluating against it. Reinstalling will not help; open an issue
quoting the message it printed. The exceptions are `patch-baileys-sync-actions.js` saying the patch
was cut short, and `patch-baileys-pairing.js` or `patch-baileys-status-ack.js` saying
the tree carries the patch in another shape than the one it writes: an interrupted install or an earlier
version of the patch left it that way, and reinstalling `@whiskeysockets/baileys`
(`rm -rf node_modules/@whiskeysockets/baileys && npm ci`) is the fix.

> A patch that never applied is not fatal on its own, with one exception: without
> `patch-baileys-status-ack.js`, an account that WhatsApp sends contact statuses to as `<status>`
> stanzas can drop its connection about every 50 minutes. Every other patch
> affects only the capability it repairs and the rest of the gateway runs normally, which is why this
> is easy to misread as a bug in one route.

### Issue: Reads on a large account fail with `did not answer ... in time` or `Runtime.callFunctionOn timed out`

> **Engine:** This issue applies to the `whatsapp-web.js` engine only (Chromium/Puppeteer-based). It does not affect `ENGINE_TYPE=baileys`.

**Symptoms:**

- `GET /api/sessions/{id}/chats`, `GET /api/sessions/{id}/groups` (or another read that walks the
  whole store) fails on an account with thousands of chats, while smaller accounts on the same deployment are fine
- The chat, group and contact lists answer `503` with `WhatsApp Web did not answer the chat list read in time`
  (or `the contact list read`); another read may answer `500` with the raw error, which names a CDP
  method and the setting: `Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.`
- The session stays `ready` and the next request works, so the page did not die

**Cause:** Puppeteer gives every browser command a time budget, 180 000 ms by default, and one
read of the whole chat list over a very large store can run past it. The renderer is still working; only the
command is dropped. That is also why this is **not** treated as a dead page — a transport death
takes the session down with it, while this is just a slow command on a live page. The chat, group and
contact lists answer it with a `503` as well, but the session stays `ready`.

**Solution:** raise the budget for that deployment.

```bash
# 5 minutes, in .env or the environment. Unset means Puppeteer's own 180000.
PUPPETEER_PROTOCOL_TIMEOUT_MS=300000
```

Raise it by as little as the account needs. The budget bounds a command that is slow but still
running; it is not what protects you from a **wedged** browser. A page that stops answering is
caught by the liveness watchdog, which probes every 60 s with a 15 s timeout and treats two
consecutive failures as a disconnect, so a wedge is picked up in roughly 75 to 135 s whatever this
value is. There is no measurement in this repo saying how large an account has to be before 180000
is too small, so treat any value above it as an escape hatch you reached for after seeing the error
above, not as a default worth pre-emptively setting.

> Do not set it to `0`, and do not reach for a row of nines. The gateway refuses to boot on either.
> Puppeteer only arms its timer for a truthy value, so `0` drops the bound altogether and a wedged
> renderer will hold the command, and the request waiting on it, forever — a hung request is worse
> than a failed one. Above `2147483647` Node's timer overflows, warns `TimeoutOverflowWarning`, and
> fires after 1 ms instead, so every command in the launch handshake fails with this same error and
> the browser never starts.

A probe that answers alive but takes 5 s or more is logged (`action: watchdog_probe_slow`, with
`durationMs`), one line per slow probe. The time is measured in the gateway, so a busy page and a
busy gateway process both show in it. A probe that fails while the gateway itself was held up for
5 s or more in total (a long synchronous database read, a suspended host) is not counted against the
session; it is logged as `action: watchdog_probe_inconclusive`, with `heldMs`.

The probe cannot see a session that answers but receives its inbound messages late. That shows when the
messages arrive: the first that reaches the gateway more than 60 s after it was sent is logged at once
(`action: inbound_message_late`, with `lagSeconds`), and any others of the following 60 s as one line when
that minute ends (`action: inbound_messages_late`, with `count` and `maxLagSeconds`), so a long burst costs
two lines a minute. Messages sent before the page was last ready, the backlog of every start and reload,
are not counted, nor is one that arrived unreadable and was delivered once decrypted. The lag compares
WhatsApp's timestamp with the host clock, so a host clock more than a minute fast reports every message.

From the moment the session is ready, WhatsApp Web's own connection state is logged on every change
(`action: wa_state_changed`, with `state`); the states while the page loads or waits for a QR scan or a
pairing code are not.
A reconnect logs `OPENING`, a brief `PAIRING`, then `CONNECTED`; `PAIRING` there is a step of the reconnect
and does not ask for the device to be linked again. The state can change while the session status stays
`ready`. Late messages next to such lines mean the connection dropped and came back. Late messages with no
state line in the gap mean the page held them while connected, or the gateway took them late: the lag is
taken when the gateway handles a message, so a stalled gateway process shows the same way.

One cause of a page holding messages is the browser's storage. Chrome for Testing keeps the IndexedDB of a
new profile in SQLite, where one write transaction blocks every other write of the same database, so one
long write inside WhatsApp Web holds inbound messages back for every chat. OpenWA starts a new browser
profile on LevelDB instead, by appending `--enable-features=IdbSqliteOnDiskRollout:stage/UseLevelDbForNewStores`
to the browser flags unless `PUPPETEER_ARGS` names an `IdbSqlite` feature itself or the profile already
holds a SQLite store (`Default/IndexedDB/https_web.whatsapp.com_0/` in its profile, where LevelDB uses
`https_web.whatsapp.com_0.indexeddb.leveldb/`). Such a profile, a session linked before this, keeps its
store until it is logged out and linked again, which starts a new profile. It gets no flag because Chrome
for Testing 156 deletes an existing SQLite store when given that stage, which logs the session out. For the
same reason, do not turn the feature off with `--disable-features=IdbSqliteOnDiskRollout`: the browser then
deletes the existing store on start.

### Issue: Media Upload Fails

**Symptoms:**

- "File too large" error
- "Unsupported media type" error
- Upload timeout
- A send with a `url` answers `400` `Destination address is not allowed` for an address that is public

**A `url` that redirects:** OpenWA follows a redirect (`3xx`, such as http to https, a CDN or an attachment store) up to
five hops and checks every hop as it checks the first URL, so a redirect that leads to a public address works. A hop to a
blocked address answers `400` `Destination address is not allowed`; a host named in `SSRF_ALLOWED_HOSTS` is exempt from
that check at any hop. A chain of more than five hops, a hop from `https` to `http` (unless
`PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true`) and a redirect to a URL with credentials answer `400` `Media URL
redirect refused`. These rules apply to sends, status posts, pictures, group pictures, conversions and bulk items. The
server log line `Outbound media fetch blocked by SSRF guard` names a blocked address, and `Media redirect refused` names
the other cases.

**Solutions:**

```bash
# Media size cap — covers remote-URL sends, inbound media, and outbound base64 sends.
# Default 50 MiB; oversized base64 is rejected with 413 (Payload Too Large).
MEDIA_DOWNLOAD_MAX_BYTES=52428800

# Max request body — base64 media rides inside the JSON body, so raise this too.
# Default 25mb.
BODY_SIZE_LIMIT=25mb

# Behind nginx, raise client_max_body_size to match: its default is 1m, so a base64 media send
# is refused with nginx's own HTML 413 before OpenWA sees it. Behind ingress-nginx, set the
# nginx.ingress.kubernetes.io/proxy-body-size annotation (default 1m).

# Note: send the body uncompressed. A request carrying Content-Encoding: gzip (or deflate/br)
# is refused with 415 — the aggregate in-flight cap counts bytes on the wire, so a compressed
# body would be admitted small and then inflated past the memory that cap exists to bound.

# Note: one active API key may hold at most half the aggregate in-flight budget, wherever its
# requests come from, and is refused with 503 + Retry-After past that even while the gateway as a
# whole has room. A single declared body larger than that share gets 413 instead, since a retry
# cannot help. Requests without a recognised key (ingress deliveries included) share a pool of a
# quarter of the budget or twice BODY_SIZE_LIMIT, whichever is larger, and each client IP gets at
# most half of that pool (never less than one full-size body). Behind a reverse proxy, set
# TRUSTED_PROXIES: without it every unkeyed caller resolves to the proxy's own address and shares
# a single IP's share of that pool.

# Supported formats
# Images: jpg, jpeg, png, gif, webp
# Videos: mp4, 3gp
# Audio: mp3, ogg, wav, opus
# Documents: pdf, doc, docx, xls, xlsx, ppt, pptx
```

**Media Compression:**

```bash
# Send an image (by URL or base64)
curl -X POST http://localhost:2785/api/sessions/{id}/messages/send-image \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "chatId": "628123456789@c.us",
    "url": "https://example.com/image.jpg"
  }'
```

### Issue: A message shows "Media unavailable"

**Symptoms:**

- The dashboard shows "Media unavailable" in place of a photo, a video, a voice note or a document
- `GET /api/sessions/{sessionId}/messages/{chatId}/{messageId}/media` answers `404` `No media stored for this message`

The gateway serves the files it has stored, and it has none for this message: the message is older than the gateway's
link and came with the chat history, it arrived while `MEDIA_DOWNLOAD_ENABLED` was `false`, its file was over
`MEDIA_DOWNLOAD_MAX_BYTES`, the download failed or passed `MEDIA_DOWNLOAD_TIMEOUT_MS`, or `CHAT_MEDIA_ARCHIVE_TTL_DAYS`
has removed the only copy.

**Solution:** have the gateway fetch the file, with an OPERATOR key. In the dashboard a press on `Media`, or on the card
of a document, does that and says why when it cannot; a read-only key still gets "Media unavailable". Over the API it is
the `POST` below, and `GET` on the same path serves the file from then on.

```bash
curl -X POST -H "X-API-Key: $API_KEY" \
  "http://localhost:2785/api/sessions/{sessionId}/messages/{chatId}/{messageId}/media"
```

| Answer                         | What it means                                                                                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`                          | The file is stored. `fetched: false`: it was stored already                                                                                                                 |
| `400` with `code` `NO_MEDIA`   | The message has no file, so asking again does not help                                                                                                                      |
| another `400`                  | The session is not started: start it and ask again. The file of a status is served by the status media route                                                                |
| `404` with `code` `MEDIA_GONE` | WhatsApp has deleted the file from its servers and the phone has no copy to upload again                                                                                    |
| another `404`                  | The session does not know the message. Baileys knows the messages it received or sent itself, and none of the chat history                                                  |
| `413`                          | The file is over `MEDIA_DOWNLOAD_MAX_BYTES`: raise it and ask again                                                                                                         |
| `422`                          | The setting named in `setting` refuses the file: downloads are off, or the message is past `MESSAGE_RETENTION_DAYS` or `CHAT_MEDIA_ARCHIVE_TTL_DAYS`, or a disappearing one |
| `409` or `503`                 | The session is not ready, the download failed, or the phone has not uploaded an expired file again yet: keep the phone online and ask again                                 |

While the phone is offline, Baileys sends it two requests for an expired file at most, also when both are for the same
file. The `503` of the next request says that the phone has not answered earlier ones: bring it online, then ask again.

With `MESSAGE_INLINE_MEDIA=archive`, a file that `CHAT_MEDIA_ARCHIVE_TTL_DAYS` removed is not fetched again, as the next
cleanup would delete it once more. The answer is `422` until that setting is raised above the age of the message, or set
to `0`.

**The files of a whole chat:** list its messages, then ask for one after the other with a pause between them. The pause
keeps the loop under the default limit of 1000 requests an hour per IP address.

```bash
MESSAGES="http://localhost:2785/api/sessions/{sessionId}/messages"; CHAT="628123456789@c.us"
curl -s -H "X-API-Key: $API_KEY" "$MESSAGES/$CHAT/history?deep=true&limit=2000" |
  jq -r '.[] | select(.type | IN("image", "video", "audio", "voice", "document", "sticker")) | .id' |
  while read -r ID; do
    curl -s -o /dev/null -w "%{http_code} $ID\n" -X POST -H "X-API-Key: $API_KEY" "$MESSAGES/$CHAT/$ID/media"
    sleep 5
  done
```

Baileys has no chat history to list (`501`). There, take the `waMessageId` of the stored messages instead, page by page:
`GET /api/sessions/{sessionId}/messages?chatId={chatId}&inlineMedia=false&limit=100`.

Before you delete a file on the phone, check that `GET` serves it: only that copy is stored in the gateway.

### Issue: `send-video` fails after about 20 seconds with `ENGINE_PAGE_ERROR` `TimeoutError: TimeoutError` (whatsapp-web.js)

**Symptoms:**

- `send-video`, or a video status post, answers `500` with `"code": "ENGINE_PAGE_ERROR"` and
  `"message": "WhatsApp Web rejected the operation: TimeoutError: TimeoutError (build ...)"` about 20
  seconds after the request
- Text sends keep working

**Cause:** Before it uploads a video, WhatsApp Web loads the file into a `<video>` element in the page
to read its size and duration and to draw the thumbnail. When that element neither loads nor reports
an error within 20 seconds, WhatsApp Web throws its own `TimeoutError` without a message, which is the
text above. The 20 seconds belong to WhatsApp Web, not to a gateway setting, and the file is already
inside the page at that point, so neither the upload nor `MEDIA_DOWNLOAD_MAX_BYTES` is involved.

A file the browser cannot decode does not produce this error. In tests, an MP4 whose video track the
browser had no decoder for failed in under a second with `MediaUnsupportedError`, and a container the
browser could not open, or random bytes, failed in under a second with
`InvalidMediaCheckRepairFailedType`. Both reach the caller as `ENGINE_PAGE_ERROR` with that name
instead of `TimeoutError`.

One trigger was reproduced in a test: with another tab in front, so that the WhatsApp Web page was
hidden, a valid H.264/AAC MP4 failed after 20 seconds with exactly this error, while the same page
prepared the same file as a document, and an image, in milliseconds. It has not been seen in OpenWA,
which runs a single headless page in front.

**Diagnosis:**

1. Read the warning logged right after the failure, `WhatsApp Web timed out loading a video.` with
   `action: video_load_timeout`:
   - `pageVisibility` is the page's `document.visibilityState`; `hidden` matches the reproduced trigger.
   - `h264Aac` is the browser's answer to `canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"')`.
     The published images answer `probably`; an empty answer means the browser does not claim to play
     H.264/AAC MP4.
   - `browser` is the version of the browser the session runs.
2. Read the `Send failed in the engine (video)` warning, or for a status post
   `WhatsApp Web threw during postMediaStatus`. Its `cause` holds what the page threw, including the
   WhatsApp Web stack, which names the code that timed out.
3. Compare the `build` in the error with the startup lines `Pinning WhatsApp Web version ...` and
   `WhatsApp Web build ... is running on this session's page`.
4. Send the same file with `send-document`. If that succeeds while `send-video` times out, the file and
   the upload are fine and the video load in the page is what stalls.

Include all four in a bug report.

### Issue: Webhook Not Receiving Messages

**Symptoms:**

- Messages received but webhook not triggered
- Webhook URL returns errors
- Duplicate webhook calls

**Diagnostic:**

```bash
# Check webhook configuration — `active` must be true, `events` must list the event (or "*"),
# and `filters` must not exclude it. `lastTriggeredAt` stays null until a real 2xx delivery:
# the Test button never sets it, so a green Test proves nothing about real events.
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/sessions/{sessionId}/webhooks

# Abandoned deliveries, most recent first: those that exhausted every retry, plus those recorded
# with `attempts: 0`: never attempted, or (queue disabled) stopped by shutdown during a retry
# backoff after earlier attempts. Requires an ADMIN key — an OPERATOR key gets
# a 403, which reads like the endpoint does not exist. Rows older than
# WEBHOOK_FAILURE_RETENTION_DAYS (default 90) are pruned.
curl -H "X-API-Key: $ADMIN_API_KEY" \
  "http://localhost:2785/api/webhooks/delivery-failures?sessionId={sessionId}&limit=20"

# Attempts still in flight (not yet exhausted) appear only in the server logs:
docker compose logs openwa-api 2>&1 | grep -i webhook

# Test webhook endpoint
curl -X POST http://your-webhook-url \
  -H "Content-Type: application/json" \
  -d '{"test": true}'
```

**Solutions:**

Read the two lists together before changing anything. A delivery-failure row carrying an HTTP
`lastStatusCode` means the gateway delivered and your receiver rejected it — fix the receiver. An
empty list with `lastTriggeredAt` still null means nothing has ever been delivered and nothing has
permanently failed: the event either never matched this webhook (`active`, `events`, `filters`) or
was never emitted for the session at all.

Webhooks are rows created through the API — there is no webhook config file:

```bash
curl -X POST http://localhost:2785/api/sessions/{sessionId}/webhooks \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://your-server.com/webhook",
    "events": ["message.received", "message.ack", "session.status"],
    "secret": "your-signing-secret",
    "headers": { "Authorization": "Bearer your-token" },
    "retryCount": 3
  }'
```

`retryCount` (0–5, default 3) is per webhook and counts total delivery attempts, including the first, so `1`
retries nothing. The delivery timings are process-wide environment variables:

```bash
WEBHOOK_TIMEOUT=10000      # per-attempt HTTP timeout in ms (default 10000)
WEBHOOK_RETRY_DELAY=5000   # base retry backoff in ms (default 5000)
```

### Issue: A first outbound message appears under an unnamed id

**Symptoms:** A first 1:1 message sent to an unsaved contact by phone number can appear under an unnamed id on the linked account's own phone, even after a successful number check.

**Cause:** Both engines prefer the contact's `@lid` when it is known or returned by a lookup. This includes cold contacts: Baileys can query WhatsApp through `getLIDForPN`, and whatsapp-web.js resolves the send destination through `getNumberId`. The phone id returned by a number check does not override that send-time resolution. WhatsApp can reject phone-addressed sends to LID-migrated contacts with ack `463` (missing privacy token), so preferring the LID avoids that refusal. If the lookup resolves no LID, the engine retains its phone-addressed fallback.

The unnamed chat display alone does not establish whether the message was delivered. Check `message.ack` for acknowledgement state. See [engine addressing caveats](./29-engine-capability-matrix.md#297-caveats-on-supported-rows).

### Issue: An inbound sender arrives as an `@lid` id instead of a phone number

**Symptoms:**

- `message.received` carries `from` (or `author`, in a group) as `162878178984075@lid` rather than `628123456789@c.us`
- The number cannot be matched against your own contact records, and replies have to be addressed by the `@lid` id
- `contact.number` on the payload repeats the lid digits, so it is not the phone number either

**Cause:** WhatsApp identifies some accounts by a privacy id (`@lid`) instead of their phone number,
and the message itself carries no phone number to read. Mapping one back costs a lookup against the
engine, so the gateway does not do it on every message unless you ask for it.

**Solution:**

```bash
# Resolve a single id on demand — works whether or not the flag below is set
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/sessions/{sessionId}/contacts/{contactId}/phone

# Or have every inbound message carry it: adds `senderPhone` to the message.received webhook
# and the websocket event. Set it in the `.env` next to docker-compose.yml (both compose files
# already forward the variable), then restart the process — an env change is not picked up by a
# session reload.
RESOLVE_LID_TO_PHONE=true
```

`senderPhone` is `null` when the engine cannot map the id — an `@lid` the account has never seen has
no mapping to return. Both engines support the lookup.

## 12.5 Performance Issues

### Issue: High Memory Usage

**Symptoms:**

- Container using unexpected RAM (e.g., > 1 GB RSS per busy `whatsapp-web.js` Chromium session, or > 3 GiB on active accounts)
- OOM (Out of Memory) kills (for example hitting the default `2g` Compose `OPENWA_MEM_LIMIT` or `2Gi` Helm limit)
- Slow response times

**Diagnostic:**

```bash
# Check memory usage
docker stats openwa-api --no-stream

# Check process memory (Prometheus text; read openwa_process_resident_memory_bytes)
curl -H "Authorization: Bearer $METRICS_TOKEN" \
  http://localhost:2785/api/metrics

# Measured baselines vary sharply by engine and activity:
# - Base process (no active sessions): ~143-188 MiB RSS
# - One light Baileys session: ~239 MiB RSS steady (browser-free, scales lightly)
# - whatsapp-web.js (Chromium): ~300-500 MB when idle/light, higher during QR/init,
#   and busy linked accounts can exceed 3 GiB RSS (beyond the default 2g Compose limit)
```

**Solutions:**

```yaml
# docker-compose.yml - Set memory limits
services:
  openwa-api:
    # The shipped compose already exposes this as mem_limit: ${OPENWA_MEM_LIMIT:-2g}
    mem_limit: 2g
    # Chromium already starts with --disable-dev-shm-usage and --disable-gpu by default, and
    # PUPPETEER_ARGS replaces that list rather than adding to it.
```

**Memory Optimization Tips:**

| Optimization              | Impact   | Trade-off               |
| ------------------------- | -------- | ----------------------- |
| Reduce message history    | -20% RAM | Less searchable history |
| Limit concurrent sessions | Linear   | Fewer sessions          |

### Issue: Slow API Response

**Symptoms:**

- API takes > 1 second to respond
- Timeout errors
- High latency for simple operations

**Diagnostic:**

```bash
# Measure API response time
time curl http://localhost:2785/api/health

# Check database readiness (no dedicated DB metric)
curl http://localhost:2785/api/health/ready

# Check queue / infra status (ADMIN)
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/infra/status
```

**Solutions:**

```sql
-- Indexes ship with the schema (migrations) — there is nothing to add by hand. `messages`
-- carries ("sessionId", "createdAt"), ("sessionId", "chatId", "createdAt"), ("chatId"),
-- ("status"), ("createdAt"), the message-time indexes ("sessionId", "timestamp", "id"),
-- ("sessionId", "chatId", "timestamp", "id") and ("sessionId", "direction", "timestamp", "id"),
-- a partial ("mediaPath") where it is not null, a unique ("sessionId", "waMessageId"), and on
-- PostgreSQL a GIN index on the full-text "body_ts" column.

-- PostgreSQL: refresh planner statistics on the hot tables
ANALYZE sessions;
ANALYZE messages;
```

Pool size and Redis are set in Dashboard > Infrastructure, which saves them to `data/.env.generated`; an uncommented value in `.env` or the process environment pins them over the dashboard. The timeouts below are environment-only:

```bash
# Connection pool + timeouts (applied to the PostgreSQL data connection)
# DATABASE_POOL_SIZE=10               # max pooled connections (default 10)
DATABASE_IDLE_TIMEOUT_MS=30000        # idle client eviction (default 30000)
DATABASE_CONNECTION_TIMEOUT_MS=10000  # wait for a free connection (default 10000)
DATABASE_STATEMENT_TIMEOUT_MS=30000   # server-side per-query cap (default 30000)

# Redis (the cache connection only answers the infra status probe — there is no cache TTL env var)
# REDIS_ENABLED=true
# REDIS_HOST=localhost
# REDIS_PORT=6379
```

## 12.6 Database Issues

### Issue: Database Locked (SQLite)

**Symptoms:**

- "SQLITE_BUSY" errors
- "database is locked" messages
- Write operations failing

**Solutions:**

```bash
# SQLite has no list of running queries. Name the process that holds the file instead (default SQLite file; override
# with DATABASE_NAME). On a host:
lsof ./data/openwa.sqlite
# In the container, which has ps but neither lsof nor fuser: look for a second sqlite3 session or a running
# scripts/backup.sh
docker exec <container> ps aux

# Check the journal mode
sqlite3 ./data/openwa.sqlite "PRAGMA journal_mode;"
# Default is: wal. OpenWA sets it on every open, so readers do not wait on a writer; it answers delete
# only with SQLITE_JOURNAL_MODE=DELETE (the opt-out for network filesystems), or when the filesystem
# cannot hold WAL (the boot log then warns with the mode in effect)
```

There is no `DATABASE_SQLITE_BUSY_TIMEOUT`-style env knob — both SQLite connections wait a
fixed 30 s on a lock (`SQLITE_BUSY_TIMEOUT_MS`, matching `scripts/backup.sh`'s `.timeout 30000`)
before failing with `SQLITE_BUSY`, and `better-sqlite3` waits synchronously, so the whole gateway
stalls for as long as a write waits. If locks persist under concurrent sessions, migrate to
PostgreSQL.

**When to Migrate to PostgreSQL:**

```mermaid
flowchart TD
    A[SQLite Issues] --> B{Concurrent sessions?}
    B -->|> 5| C[Migrate to PostgreSQL]
    B -->|≤ 5| D{Write-heavy?}
    D -->|Yes| C
    D -->|No| E[Optimize SQLite]

    E --> E1[Keep the default WAL mode]
```

### Issue: Database Migration Failed

**Symptoms:**

- "Migration failed" errors
- Schema mismatch
- Missing tables

**Solutions:**

```bash
# From a source checkout: show migration status (executed + pending)
npm run migration:show

# Run all pending migrations
npm run migration:run

# Inside the released image, which has no ts-node or global npm, use `node --run` with the :prod variants against dist/
docker compose run --rm openwa-api node --run migration:show:prod
docker compose run --rm openwa-api node --run migration:run:prod

# Schema is managed by migrations (there is no schema:sync)
# The auth/audit DB has parallel :main variants, e.g.:
npm run migration:run:main
node --run migration:run:main:prod   # inside the released image
```

A failed migration is not recorded: the run executes in one transaction, so the failure rolls back that migration and the rest of the same run, and `migration:show` still lists them as pending. Fix what made it fail and run the migrations again; do not run `migration:revert` for it, which runs the `down()` of the newest migration that succeeded, a downgrade step ([14.6](./14-migration-guide.md#146-rollback-procedures)) that can delete data.

**PostgreSQL crash-loop on boot after upgrade** — if logs show `column "id" is of type uuid but default expression is of type character varying` or `foreign key constraint ... cannot be implemented ... incompatible types: character varying and uuid`, the deployment was previously bootstrapped with `DATABASE_SYNCHRONIZE=true` (native `uuid` columns vs the migrations' `varchar`). A guard migration converts the columns automatically on the next boot; for large `messages` tables, run the migration against the stopped app (`npm run migration:run` from a source checkout, `node --run migration:run:prod` in the image) during a maintenance window. See [14.5 / 14.9 — PostgreSQL crash-loop after upgrading a `DATABASE_SYNCHRONIZE=true` deployment](./14-migration-guide.md). `DATABASE_SYNCHRONIZE=true` is unsupported on PostgreSQL for production.

## 12.7 Docker Issues

### Issue: Volume Permissions

**Symptoms:**

- "Permission denied" errors
- Can't write to data directory
- Auth files not persisting

**Solutions:**

By default the entrypoint starts as root, re-owns `/app/data` to the `openwa` user (uid/gid 997) on
every start, and then drops privileges with `gosu`. Keep that path intact:

- Keep the `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `KILL`, `SETGID` and `SETUID` entries under `cap_add` in
  `docker-compose.yml`; the entrypoint needs ownership and privilege-drop permissions, and
  `dumb-init` needs `KILL` to forward shutdown signals to the process after its UID changes.
- Setting `user:` on `openwa-api` (or `--user` on `docker run`) starts the entrypoint as that uid
  instead. It then skips the `chown` and the drop, so `/app/data` must already be writable by that
  uid: `user: "997:997"` works on a volume a root start has already re-owned, and the `cap_add` list
  can then be removed. Any other uid needs the volume chowned to it first. When the volume is not
  writable the container stops with `FATAL: /app/data is not writable by uid ...`.
- On the default root start, a `chown` of the host directory is not a fix: the entrypoint re-owns
  `/app/data` at the next start. A non-root start (above) is the case that needs one.
- If the error persists on a bind mount, the host filesystem is refusing the `chown` (NFS with
  `root_squash`, some rootless or SMB setups) or SELinux is denying access (add `:z` to the mount).
  Use the named volume from the shipped `docker-compose.yml` instead.

```bash
# Look for the failing chown in the startup output
docker compose logs openwa-api | head -20
```

### Issue: Container Networking

**Symptoms:**

- Can't connect to database container
- Webhook calls fail from container
- "Connection refused" errors

**Solutions:**

```yaml
# docker-compose.yml - Ensure proper networking
services:
  openwa-api:
    networks:
      - openwa-network
    extra_hosts:
      - 'host.docker.internal:host-gateway' # Access host from container

  postgres:
    networks:
      - openwa-network

networks:
  openwa-network:
    driver: bridge
```

```bash
# Test connectivity from container
docker exec openwa-api getent hosts postgres            # DNS: does the name resolve?
docker exec openwa-api pg_isready -h postgres -p 5432    # TCP + PostgreSQL accepting connections
docker exec openwa-api curl http://host.docker.internal:8080
```

### Issue: WhatsApp unreachable from the container on an IPv6-only network

**Symptoms:**

- Every session keeps reconnecting, while the host itself can open `https://web.whatsapp.com`
- On Baileys the log repeats `statusCode=408 reason=WebSocket Error (Opening handshake has timed out) stage=connecting`
- The host is on a network that carries only IPv6, such as some phone hotspots

**Cause:** the shipped compose files create `openwa-network` without IPv6, so the container can only use IPv4 even when
the host has working IPv6.

**Diagnostic** (on the host):

```bash
curl -4 -m 10 -sS -o /dev/null -w '%{http_code}\n' https://web.whatsapp.com   # times out
curl -6 -m 10 -sS -o /dev/null -w '%{http_code}\n' https://web.whatsapp.com   # answers
docker network inspect openwa-network --format '{{.EnableIPv6}}'              # false
```

**Solution:** turn IPv6 on for the network in a `docker-compose.override.yml` next to `docker-compose.yml`:

```yaml
networks:
  openwa-network: # `default` with docker-compose.dev.yml
    enable_ipv6: true
```

```bash
docker compose up -d
# with the dev compose file, name both files:
docker compose -f docker-compose.dev.yml -f docker-compose.override.yml up -d
```

Docker Engine 27 or newer picks an IPv6 subnet by itself; an older one needs a subnet under `ipam.config` as well.
Compose recreates the network for this, which stops the gateway for a moment and is refused while a container Compose
does not manage is attached. Stop or disconnect those first, the built-in PostgreSQL, Redis and MinIO containers
included. Linked sessions stay linked.

## 12.8 Frequently Asked Questions

### General Questions

**Q: Is OpenWA safe to use?**

> A: OpenWA uses unofficial WhatsApp Web API. While we implement best practices to avoid detection, there's inherent risk of account restrictions. We recommend:
>
> - Use dedicated phone number (not personal)
> - Don't send spam or bulk unsolicited messages
> - Follow WhatsApp's Terms of Service
> - Implement rate limiting

**Q: How many sessions can I run?**

> A: Depends on your server resources, engine, and account activity. Measured baselines show a no-session process takes `~143-188 MiB` RSS and one light Baileys session sits around `~239 MiB` steady. With the default `whatsapp-web.js` engine (Chromium-based), idle or light sessions use ~300-500 MB RAM, whereas busy linked accounts can exceed `3 GiB` RSS on a single session (surpassing the default `2g` Compose `OPENWA_MEM_LIMIT` and `2Gi` Helm memory limit). As rough starting points for light `whatsapp-web.js` sessions:
>
> - 2GB RAM: 1-3 light sessions (raise `OPENWA_MEM_LIMIT` / `resources.limits.memory` above `2g`/`2Gi` for busy linked accounts)
> - 4GB RAM: 4-8 light sessions
> - 8GB RAM: 10-16 light sessions
>
> With `ENGINE_TYPE=baileys` (browser-free), RAM per session is much lower and avoids Chromium process overhead. Exact figures depend on chat history size, message volume, media bursts, and group membership.
>
> A media burst adds roughly `INBOUND_MEDIA_CONCURRENCY` x `MEDIA_DOWNLOAD_MAX_BYTES` per session on top of that (4 x 50 MiB by default; about a third more on whatsapp-web.js, which holds each payload as base64). On whatsapp-web.js Chromium also holds each file being downloaded, encrypted and decrypted, and a download starts whenever the size the sender declares is within `MEDIA_DOWNLOAD_MAX_BYTES`, so a sender that understates it can make one download exceed that cap. Set `INBOUND_MEDIA_GLOBAL_CONCURRENCY` to cap concurrent inbound media downloads across all sessions. A file asked for with `POST .../messages/{chatId}/{messageId}/media` is downloaded beside both numbers, so that no arriving message waits for it: one at a time per session, and one at a time in the process while the global cap is set. On whatsapp-web.js a download that times out keeps its slot until Puppeteer fails the call (`PUPPETEER_PROTOCOL_TIMEOUT_MS`, 180 s by default), since it cannot be aborted. A file asked for then keeps only the slot of its session, so its late answer can be in memory beside a file of another session.
>
> On PostgreSQL media messages can also wait in memory after the download: received media, and the echo of media this account sends, which is downloaded the same way (every media send on whatsapp-web.js; on Baileys, media sent from a linked phone). Each payload is held as base64, about 4/3 of the file size (roughly 67 MiB for a 50 MiB file), until its message row is stored. A session downloads media only into one of `INBOUND_MEDIA_CONCURRENCY` slots, and a slot stays taken until the row is stored and the engine has let go of the payload, so one session holds at most `INBOUND_MEDIA_CONCURRENCY` x 4 x ceil(`MEDIA_DOWNLOAD_MAX_BYTES` / 3) bytes of payload: 279,620,272 bytes (about 267 MiB) at the defaults, 69,905,068 with `INBOUND_MEDIA_CONCURRENCY=1`. That holds however slow the inserts are, including one that never finishes, and across a reconnect of the session; size a process for sessions x that bound. It does not count a Baileys download in progress (the decoded file, up to `MEDIA_DOWNLOAD_MAX_BYTES`, while it is encoded), a file asked for with `POST .../messages/{chatId}/{messageId}/media` until it is stored, the copies the PostgreSQL driver makes while it writes a row, or anything that keeps a message after its row is stored (webhook deliveries, archiving, plugins). Each payload takes a whole slot whatever its size, and a chat's messages are stored in arrival order, so a text waits for media that arrived before it in its chat while other chats keep flowing. When no slot is freed for 2 x `MEDIA_DOWNLOAD_TIMEOUT_MS` (60 s by default), media still waiting for one arrives with the omitted marker, so a stalled database costs media rather than memory. A chat message the sender deletes for everyone before its row is stored is stored cleared on both engines, and media it had not downloaded yet is not downloaded. A delete, edit or reaction from another chat, an edit from someone other than the sender, and a delete from the other side of a one-to-one chat are ignored, as they are for a stored message (a reaction to a message the account sent to a broadcast list or posted as a status is excepted, since its recipients react from their own chats); a delete inside a group counts for someone else's message only from a group admin (on Baileys, as the group roster shows it: a roster that cannot be read in time lets the delete through; a message still being stored is judged by the cached roster alone, so a delete of it is let through when none is cached; a lid with no number beside it that no reported pairing ties to a number cannot be compared with a phone number, whichever of the sender and the author it names, and such a delete is let through, while two lids are always compared as they are; a number other than the one a message was stored under, whether a reported pairing names it or it is sent beside the lid, as for an author whose number has changed, makes that author's own delete read as another member's; and a delete synced from history is applied as before, since today's roster does not say who was an admin when it was made). On SQLite this now also holds while the message is still being downloaded, where Baileys used to pass such a change on. On Baileys, a status post deleted meanwhile, or a message a history sync reports deleted, is dropped instead, as before. On whatsapp-web.js a held message also looks up its sender's contact and its quoted message before it is emitted, and its chat's later messages wait for it: each lookup waits at most `MEDIA_DOWNLOAD_TIMEOUT_MS`, and the message goes out without what did not arrive. On a local PostgreSQL 16 where a 50 MiB row took about 0.4 s to insert, 24 files of 50 MiB arriving at 8 per second held at most 4 payloads (267 MiB; without the slots 17 waited, 1.1 GiB), and a table lock that stalled every insert for 30 s held 4 for the whole stall (without the slots all 24, 1.6 GiB) and shed none, since the 60 s wait had not run out. On SQLite rows are written as messages arrive and none wait, except behind a slow `message:received` or `message:sent` plugin hook, or with `RESOLVE_LID_TO_PHONE=true` a slow phone lookup for a privacy-id sender: there those hold payloads for as long as they run, with no limit on how many, and the chat's later messages wait behind them. On PostgreSQL they run inside the slots: a slot is held until its message's commit settles, which covers the hook chain, the phone lookup, the insert and, on whatsapp-web.js, a timed-out page download (until `PUPPETEER_PROTOCOL_TIMEOUT_MS` fails it). A plugin loaded from the plugins directory delays a slot by at most 5 s per hook (`SANDBOX_HOOK_TIMEOUT_MS`, fixed, not a setting), but a hook registered in-process has no time limit: one that never settles keeps its chat's later messages from being stored, and holds every slot they or its own message took, until the process restarts, since a reconnect does not free them. Once `INBOUND_MEDIA_CONCURRENCY` slots are stuck that way, every media message of the session arrives with the omitted marker. The [high memory runbook](./11-operational-runbooks.md#runbook-high-memory-usage) shows how to find the holder.
>
> - `MEDIA_DOWNLOAD_MAX_BYTES` caps each waiting payload (larger media arrive as the omitted marker), and with it the bound. It also caps outbound media sends.
> - `MEDIA_DOWNLOAD_ENABLED=false` holds no payload at all; every media message arrives as the omitted marker.
> - Lowering `INBOUND_MEDIA_CONCURRENCY` lowers the bound on PostgreSQL, at the cost of fewer media downloaded and stored at once. On SQLite it only limits downloads in progress.
> - Archiving (`CHAT_MEDIA_ARCHIVE_ENABLED=true`) adds to it on either database, in both `MESSAGE_INLINE_MEDIA` modes. Each message is archived after its row is written, with no limit on how many archive at once, and each one holds its base64 payload and the decoded bytes until the upload finishes. `MESSAGE_INLINE_MEDIA=archive` also holds the read-back file, the re-read metadata and its snapshot, and saves no memory, since the row is still written with the inline copy first. Only media up to `CHAT_MEDIA_ARCHIVE_MAX_BYTES` (25 MiB by default) are archived; larger media add nothing, so lowering it bounds the cost per message, not how many archive at once. How many overlap grows with storage latency (such as S3) and with how fast downloads complete. On SQLite, 40 files of 20 MiB at 10 per second peaked at about 0.55 GiB RSS without archiving, and at 1.4 GiB with archiving in the default inline mode when each upload took 2 s (17 at once). In a burst of 24 files of 50 MiB at 8 per second, with `CHAT_MEDIA_ARCHIVE_MAX_BYTES` raised so the 50 MiB files were archived to local disk storage, peak RSS on SQLite rose from about 1 GiB to 2.1 to 3 GiB in inline mode and to 4.2 to 5.1 GiB in archive mode (up to 20 archives at once).
>
> A media message sent by `url` is downloaded by the gateway before WhatsApp is asked to send it. Each download is capped by `MEDIA_DOWNLOAD_MAX_BYTES` and `MEDIA_DOWNLOAD_TIMEOUT_MS`, holds up to twice its size while the body is joined, and the bytes stay in memory until the send finishes (about a third more on whatsapp-web.js, which hands the file to the page as base64, and more while that page call is in flight). Nothing limits how many such sends run at once, and the in-flight request body budget does not count them, since the request carries only the URL. What bounds the rate at which they start is the request rate limit (`RATE_LIMIT_*`, per client address), so where several clients hold `OPERATOR` keys, size the process for the URL sends they can have open at once, or lower `MEDIA_DOWNLOAD_MAX_BYTES`.
>
> With the queue off (`QUEUE_ENABLED=false`), every webhook delivery that is running, parked or waiting out a retry backoff also holds its event's payload, including inline media up to `WEBHOOK_MEDIA_INLINE_MAX_BYTES` (1 MiB by default) as base64. Up to `WEBHOOK_DISPATCH_CONCURRENCY` + `WEBHOOK_DISPATCH_MAX_QUEUED` deliveries (1016 by default) wait this way, so receivers that stop answering during a media burst can hold about 1.3 GiB per process at the defaults. Lower either dispatch setting or `WEBHOOK_MEDIA_INLINE_MAX_BYTES`, or enable the queue, which keeps those payloads in Redis instead.

**Q: Can I run 10+ sessions in one container? Will they get banned for sharing one IP?**

> A: Yes: there is no session limit by default (`MAX_CONCURRENT_SESSIONS` sets one); the practical ceiling is RAM/CPU (see the table above). Sharing one IP across sessions is not itself a ban trigger: carrier NAT already puts hundreds of ordinary users on a single IP, so WhatsApp cannot treat a shared IP as a violation. Ten sessions on one residential IP behave like ten phones on one home WiFi. What actually matters:
>
> - **IP reputation** — cheap datacenter IPs are flagged more aggressively than residential ones. A residential proxy (per-session, via the proxy settings) can help; it is not a license to spam.
> - **Sending behavior** — bans follow message patterns (volume, identical templates, cold reachouts), not session count. See "How to avoid getting banned?" below.

**Q: Can I use WhatsApp Business account?**

> A: Yes, OpenWA works with both personal and WhatsApp Business accounts. Note that WhatsApp Business API (official Meta API) is different and not supported.

**Q: How to avoid getting banned?**

> Best practices:
>
> - Don't send > 200 messages/day for new numbers
> - Gradually increase volume
> - Avoid identical messages to multiple recipients
> - Use random delays between messages
> - Don't send to numbers that haven't messaged you first

### Technical Questions

**Q: How to send messages to groups?**

```bash
# Get group list
curl -H "X-API-Key: $API_KEY" \
  http://localhost:2785/api/sessions/{sessionId}/groups

# Send to group
curl -X POST http://localhost:2785/api/sessions/{id}/messages/send-text \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "chatId": "120363123456789@g.us",
    "text": "Hello group!"
  }'
```

**Q: How to handle message replies?**

```bash
# Reply to specific message
curl -X POST http://localhost:2785/api/sessions/{id}/messages/reply \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "chatId": "628123456789@c.us",
    "quotedMessageId": "ABC123_DEF456",
    "text": "This is a reply"
  }'
```

**Q: How to use with n8n?**

> See [n8n Integration Guide](./22-n8n-integration.md). Quick setup:
>
> 1. Add HTTP Request node
> 2. Set URL: `http://openwa:2785/api/sessions/{id}/messages/send-text`
> 3. Add header: `X-API-Key: your-key`
> 4. Configure webhook trigger for incoming messages

**Q: How to run behind reverse proxy (nginx)?**

```nginx
# nginx.conf
server {
    listen 443 ssl;
    server_name api.example.com;

    # nginx refuses a request body over 1m by default, below the 25mb OpenWA itself accepts
    # (BODY_SIZE_LIMIT), so base64 media sends would answer 413 before reaching OpenWA.
    # Keep this at or above BODY_SIZE_LIMIT.
    client_max_body_size 25m;

    location / {
        proxy_pass http://localhost:2785;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;

        # Timeouts for long-polling
        proxy_read_timeout 300;
        proxy_connect_timeout 300;
        proxy_send_timeout 300;
    }
}
```

An import whose restore runs longer than `proxy_read_timeout` is answered `504` by nginx while the restore keeps running on the gateway, so raise `proxy_read_timeout` (for example to `3600`) for a large restore.

**Then set `TRUSTED_PROXIES` in your `.env`.** With it empty, OpenWA correctly refuses to trust the
spoofable `X-Forwarded-For` header, which has a side effect worth knowing: every client appears as
the proxy's address, so ALL traffic shares one rate-limit bucket (a single abuser rate-limits
everyone) and per-key IP allowlists (`allowedIps`) evaluate the proxy for every caller. Name the
proxy to key limits per client. For the bundled compose (whose published port traverses Docker's
NAT, so the container sees the bridge gateway, not 127.0.0.1) use the compose network subnet, e.g.
`TRUSTED_PROXIES=172.18.0.0/16`; a bare-metal nginx talking to the process directly can name
`127.0.0.1`. OpenWA logs a one-time warning at the first proxied request when the header is present
but the list is empty.

**Q: How to run behind Traefik / Coolify?**

Traefik forwards WebSocket upgrades automatically, so OpenWA's single-port Socket.IO channel works with a normal HTTP router. Two things keep a public deployment stable:

**1. Let Traefik reach the container over the Docker network — don't _also_ publish the host port.** This is the most common cause of intermittent `504`s on Coolify/Traefik. If OpenWA publishes its port to the host (`ports: ["2785:2785"]`) **and** Traefik also routes to it, every request additionally traverses Docker's userland `docker-proxy`. OpenWA holds a long-lived Socket.IO connection per client (HTTP long-poll → WebSocket upgrade), so those held-open connections accumulate across both hops and gradually exhaust the connection pool to the single upstream — the Dashboard, API, and real-time channel then `504` together "after some time", while `curl http://localhost:2785/api/health/ready` keeps returning `200`. Front it with Traefik on a shared network and **expose** the port internally instead of **publishing** it:

```yaml
services:
  openwa:
    image: ghcr.io/rmyndharis/openwa:latest
    expose:
      - '2785' # internal only — drop any public `ports:` mapping when Traefik is on this network
    networks: [proxy]
    labels:
      - traefik.enable=true
      - traefik.http.routers.openwa.rule=Host(`api.example.com`)
      - traefik.http.routers.openwa.entrypoints=websecure
      - traefik.http.routers.openwa.tls.certresolver=le
      - traefik.http.services.openwa.loadbalancer.server.port=2785
networks:
  proxy:
    external: true # the network your Traefik already runs on
```

On **Coolify**, this means not mapping the port to the host and letting Coolify's built-in Traefik route to the service over its proxy network. (The bundled `docker-compose.yml` binds to `127.0.0.1:2785` for _local_ access only — fine for a single box, but for a Traefik-fronted public deployment use the network path above.)

**2. Generous idle timeouts**, so Traefik doesn't cut the persistent Socket.IO connection — raise the entrypoint's responding/idle timeouts:

```yaml
# traefik static config
entryPoints:
  websecure:
    address: ':443'
    transport:
      respondingTimeouts:
        readTimeout: 600s
        idleTimeout: 600s
```

Remember OpenWA is **single-port**: the Dashboard, REST API, and Socket.IO all share `:2785` behind one router, so a choked upstream takes all three down at once. A Dashboard stuck on "Connecting…" while `localhost` is healthy is the proxy hop, not the app.

**Q: How to backup sessions automatically?**

```bash
# Production compose, whose data is the openwa-data volume: back up inside the container, then copy
# the archive off the volume. In crontab, for example every six hours:
# 0 */6 * * * docker exec -e BACKUP_DIR=/app/data/backups -e TMPDIR=/app/data/backups openwa-api ./scripts/backup.sh && docker cp openwa-api:/app/data/backups/. /backups/openwa/ && docker exec openwa-api sh -c 'rm -f /app/data/backups/openwa-backup-*.tar.gz'
docker exec -e BACKUP_DIR=/app/data/backups -e TMPDIR=/app/data/backups openwa-api ./scripts/backup.sh
docker cp openwa-api:/app/data/backups/. /backups/openwa/ \
  && docker exec openwa-api sh -c 'rm -f /app/data/backups/openwa-backup-*.tar.gz'

# Bare metal or docker-compose.dev.yml, whose data is ./data in the checkout:
# 0 */6 * * * cd /path/to/openwa && BACKUP_DIR=/backups/openwa ./scripts/backup.sh
```

Once an archive is copied off, the last command removes it from `/app/data/backups`, so archives do not pile up on the volume.

The shipped script also covers `main.sqlite`, the selected data store, whatsapp-web.js state,
`BAILEYS_AUTH_DIR` (default `./data/baileys`), media, plugin packages/state, and generated secrets. Apply
retention/encryption to completed archives externally; see the [backup and restore runbooks](./11-operational-runbooks.md#runbook-database-backup).

**Q: Why is disk usage growing rapidly, and why didn't SQLite shrink after enabling retention?**

> A: By default `MESSAGE_RETENTION_DAYS=0` (keep forever) and `MESSAGE_INLINE_MEDIA=inline` (downloaded media stored inline as base64 at ~4/3 of file size, up to `MEDIA_DOWNLOAD_MAX_BYTES` = 50 MiB, or ~67 MiB per max-size file). On media-heavy accounts this can fill the default Helm `10Gi` PVC (`persistence.size: 10Gi`) or Compose volume rapidly (OpenWA logs an advisory warning at boot when retention is `0` while downloads are enabled).
>
> - Set `MESSAGE_RETENTION_DAYS` (e.g. `30` or `90`), or disable downloads with `MEDIA_DOWNLOAD_ENABLED=false` for text-only storage (~1 KB/message).
> - To offload media to `STORAGE_TYPE` (`local` or `s3`), set both `CHAT_MEDIA_ARCHIVE_ENABLED=true` and `MESSAGE_INLINE_MEDIA=archive` (plus `CHAT_MEDIA_ARCHIVE_TTL_DAYS` to expire archive files). Note the archive-mode caveats: `CHAT_MEDIA_ARCHIVE_MAX_BYTES` defaults to `25 MiB` vs `MEDIA_DOWNLOAD_MAX_BYTES` `50 MiB` (25-50 MiB files stay inline unless raised), and `CHAT_MEDIA_ARCHIVE_OUTBOUND` defaults to `false`.
> - **SQLite file size:** a file created by OpenWA 0.43.0 or older keeps the space of deleted rows for new ones. Set `SQLITE_COMPACT_ON_START=true` and restart to compact it once; from then on it gives free space back by itself, as a file created since does: OpenWA looks every 15 minutes, and acts once more than 64 MiB is free (see [Disk Space Low](./11-operational-runbooks.md#runbook-disk-space-low)).
> - Dashboard > Infrastructure shows the size of the database, how much of it is free space of that kind, and the size of the locally stored media.

**Q: Why did my linked sessions stay `disconnected` after restarting OpenWA?**

> A: `AUTO_START_SESSIONS` defaults to `false` in the gateway runtime, production `docker-compose.yml`, and the Helm chart (only `docker-compose.dev.yml` defaults an unset value to `true` for local development). On a single-instance deployment, set `AUTO_START_SESSIONS=true` so previously linked sessions reconnect automatically on boot, or start each session explicitly via `POST /api/sessions/{sessionId}/start`. Sessions stopped with `POST /stop` or `POST /force-kill`, or logged out, stay disconnected until started explicitly. In multi-replica HA, auto-start only boots sessions whose WhatsApp credentials live on the local pod's volume.

**Q: I lost the admin API key. How do I get back in?**

> A: Keys are stored hashed, so the database cannot give it back. Try the key in `data/.api-key` (or `BOOTSTRAP_KEY_FILE`), or the `API_MASTER_KEY` value set when the key table was last seeded, which still works while that key is an active, unscoped ADMIN key. Failing that, use another unscoped ADMIN key that blocks no capability to mint a replacement. With neither, stop the instance and write a new key's hash into the lost key's row in the main database, which keeps every other key working. The steps are in [Recovering a lost admin key](./04-security-design.md#recovering-a-lost-admin-key).

**Q: The key from `data/.api-key` is refused with `Invalid API key`. What is wrong?**

> A: A `401 Invalid API key` means the key's hash is not in the key table this instance reads. The usual
> causes, in order: the pasted string is not the stored key (the file has no trailing newline, so a shell
> prompt follows the key on the same line; copy only the key); another instance or database answers
> than the one that generated it; or `API_KEY_PEPPER` was set or changed after the key was created, which
> invalidates every key (see [Security](./04-security-design.md)).

### Webhook Questions

**Q: What events can I subscribe to?**

```yaml
available_events:
  # Messages
  - message.received # New incoming message
  - message.sent # Message sent
  - message.ack # Message status update (sent, delivered, read)
  - message.receipt # One recipient received/read/played a group or status message you sent (Baileys only; not included in "*", must be listed explicitly)
  - message.failed # Receipt resolved to failed
  - message.revoked # Message deleted
  - message.reaction # Reaction added, changed, or removed
  - message.edited # Message body or media caption edited

  # Status
  - status.received # A contact posted a status/story (opt-in: must be listed explicitly or via "*")

  # Session
  - session.status # Session status change
  - session.qr # New QR code generated
  - session.authenticated # Session authenticated
  - session.disconnected # Session disconnected
  - session.reconnect_loop # Every 5th consecutive reconnect attempt (payload: sessionId, attempts, nextDelayMs)
  - session.restriction # WhatsApp restricted the account, or lifted it (payload: sessionId, active, kind, code, expiresAt)
  - presence.update # A subscribed chat's presence changed (Baileys only; the subscribe route answers 501 on whatsapp-web.js; payload: sessionId, chatId, participants, groupOnlineCount)
  - event.response # A guest answered a WhatsApp event invitation (Baileys only; payload: sessionId, eventMessageId, chatId, responderId, response, responseMessageId, timestamp)
  - poll.vote # A voter selected or cleared options on a poll (Baileys requires the poll creation message in the session store; payload: sessionId, pollMessageId, chatId, voterId, selectedOptions, pollName, timestamp, timestampMs)
  - chat.update # A chat was muted, unmuted, archived or unarchived (payload: sessionId, chatId, muted, muteExpiration, archived, changedAt)
  - call.accepted # A ringing call was answered (Baileys only; payload: sessionId, callId, from, outcome, isVideo, isGroup, timestamp)
  - call.rejected # A ringing call was declined (Baileys only)
  - call.missed # A ringing call was never picked up (Baileys only)

  # Groups
  - group.join # Participant(s) added/joined
  - group.leave # Participant(s) left/removed
  - group.update # Group subject/description/announce/locked changed
  - group.join_request # Someone asked to join a group this session administers

  # Calls
  - call.received # Incoming call ringing (not reliable on whatsapp-web.js; payload: callId, from, isVideo, isGroup, timestamp)
```

**Q: Webhook payload format?**

```json
{
  "event": "message.received",
  "timestamp": "2026-02-02T10:30:00Z",
  "sessionId": "3f2a9c1e-7b4d-4e8a-9c2f-1d5e6a7b8c9d",
  "idempotencyKey": "msg_3f2a9c1e-7b4d-4e8a-9c2f-1d5e6a7b8c9d_ABC123_DEF456_f1e2d3c4-b5a6-7890-1234-567890abcdef",
  "deliveryId": "dlv_550e8400-e29b-41d4-a716-446655440000",
  "data": {
    "id": "ABC123_DEF456",
    "from": "628123456789@c.us",
    "to": "628987654321@c.us",
    "chatId": "628123456789@c.us",
    "body": "Hello!",
    "type": "text",
    "timestamp": 1706868600,
    "fromMe": false,
    "isGroup": false,
    "kind": "individual"
  }
}
```

A media message also carries `media: { mimetype, filename?, data?, omitted?, sizeBytes? }`, and a group message carries `author` (the sender, since `from` is the group); neither is present on a 1:1 text message like this one. There is no `hasMedia` field: test for `media`.

## 12.9 Error Code Reference

### HTTP Error Codes

| Code | Meaning             | Common Cause                                                                                                                                                                                                                        | Solution                                                                                                                                |
| ---- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 400  | Bad Request         | Invalid parameters, or the session is not started                                                                                                                                                                                   | Check request body/params; start the session                                                                                            |
| 401  | Unauthorized        | Missing/invalid API key                                                                                                                                                                                                             | Add X-API-Key header                                                                                                                    |
| 403  | Forbidden           | Insufficient permissions                                                                                                                                                                                                            | Check API key permissions                                                                                                               |
| 404  | Not Found           | Invalid session/endpoint                                                                                                                                                                                                            | Verify session exists                                                                                                                   |
| 409  | Conflict            | Session name already exists, the session is not ready (retryable), or an idempotent send is in progress or of unknown outcome                                                                                                       | Use a different session name, wait for `ready`, or follow the `code` (docs/06, idempotent sends)                                        |
| 422  | Unprocessable       | An `Idempotency-Key` reused with another route or body, or the file of a message that a setting refuses                                                                                                                             | Use a new key for a different send, or change the setting named in `setting`                                                            |
| 413  | Payload Too Large   | File too large                                                                                                                                                                                                                      | Reduce file size                                                                                                                        |
| 429  | Too Many Requests   | Rate limited                                                                                                                                                                                                                        | Reduce request rate                                                                                                                     |
| 500  | Internal Error      | Server error                                                                                                                                                                                                                        | Check logs                                                                                                                              |
| 501  | Not Implemented     | The active engine cannot do it (docs/29), or search has no active provider, or no ready index for the requested `match`                                                                                                             | Use the engine that supports it (docs/29); for search, see docs/26                                                                      |
| 502  | Bad Gateway         | A stop, logout or force-kill stopped the session locally but did not complete, a search plugin returned invalid results, or (multi-node) a request forwarded to its session's node failed; that one may have been carried out there | Follow the `code` (docs/06): retry the stop or logout; for search, check the plugin; for a forwarded request, check before repeating it |
| 503  | Service Unavailable | WhatsApp did not answer or rate-limited it, the engine connection died, a proxied fetch failed, or S3 is unreachable or busy                                                                                                        | Retry after a pause (`Retry-After` when sent); a write may have applied, so check first                                                 |
| 504  | Gateway Timeout     | `POST .../start`: the engine did not finish starting within its timeout; or (multi-node) a request forwarded to its session's node got no answer in time and may have been carried out there                                        | Check network access to WhatsApp and the host's resources, then start again; for a forwarded request, check before repeating it         |

### Error Body Shape

There are no machine-readable WhatsApp error codes. Errors use the NestJS default shape (the readiness probe,
the plugin ingress and the `/mcp` endpoint answer in their own, described with the route in docs/06), so match on
`statusCode` (above) and read `message` for the human-readable cause. A few refusals also carry a stable
`code` (see the error response section of docs/06):

```json
{
  "statusCode": 404,
  "message": "Session with id 'a1b2c3d4-...' not found",
  "error": "Not Found"
}
```

## 12.10 Getting Help

### Before Asking for Help

1. **Check this FAQ** - Most common issues are covered
2. **Check logs** - `docker compose logs openwa-api --tail=100`
3. **Try basic troubleshooting** - Restart, clear cache, etc.
4. **Search GitHub issues** - Your issue might be already reported

### Reporting Issues

When creating GitHub issue, include:

````markdown
## Environment

- OpenWA version: x.x.x
- Docker version: x.x.x
- OS: Ubuntu 22.04 / macOS / Windows
- Database: SQLite / PostgreSQL
- Sessions count: X

## Issue Description

[Clear description of the problem]

## Steps to Reproduce

1. Step one
2. Step two
3. ...

## Expected Behavior

[What should happen]

## Actual Behavior

[What actually happens]

## Logs

```
[Paste relevant logs here]
```

## Configuration

```yaml
# Sanitized docker-compose.yml or .env
```
````

### Community Resources

- **GitHub Issues**: [github.com/rmyndharis/OpenWA/issues](https://github.com/rmyndharis/OpenWA/issues)
- **Discussions**: [github.com/rmyndharis/OpenWA/discussions](https://github.com/rmyndharis/OpenWA/discussions)

---

<div align="center">

[← 11 - Operational Runbooks](./11-operational-runbooks.md) · [Documentation Index](./README.md) · [Next: 13 - Horizontal Scaling Guide →](./13-horizontal-scaling.md)

</div>
