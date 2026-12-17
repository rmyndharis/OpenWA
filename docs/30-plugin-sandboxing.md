# 30 — Plugin Sandboxing

OpenWA runs **user-installed plugins** (anything loaded from the plugins directory) in an isolated
worker thread, separate from the first-party built-ins (the two engine adapters) which run in-process.
The worker is fault containment for a buggy or runaway plugin, not a security boundary against a
malicious one: installing a plugin is full host trust (see
[SECURITY.md](../SECURITY.md#plugins-are-full-host-trust--by-design)). This
page describes the security model honestly — what the sandbox guarantees and, just as important, what
it does not — and what changes for plugin authors.

## Trust tiers

| Tier                            | Examples                                           | Runs                 | Capabilities                       |
| ------------------------------- | -------------------------------------------------- | -------------------- | ---------------------------------- |
| **Built-in (trusted)**          | the two engine adapters (whatsapp-web.js, baileys) | in-process           | direct, full speed                 |
| **User-installed (full trust)** | anything in the plugins directory                  | in a `worker_thread` | only via the host-validated bridge |

The loader routes by tier automatically: a plugin registered programmatically is built-in; one loaded
from disk is user-installed and sandboxed.

## What the sandbox guarantees

- **No host-object access.** The worker runs in its own V8 context. It receives no reference to the
  loader, the engine, the database, `MessageService`, or any host singleton. Its only channel _to the
  host_ is a `MessagePort` — not its only channel out, see the limits below.
- **Capability mediation.** A plugin's only _sanctioned_ path to WhatsApp / the database / the network
  is the bridged `ctx.*` surface — `ctx.messages.*`, `ctx.engine.*`, `ctx.storage.*`, `ctx.net.fetch`, and
  `ctx.conversations` / `ctx.handover` / `ctx.mappings` — which round-trip to the host. The host runs
  each call through the same permission + session-scope checks an in-process plugin gets
  (`assertPermission` / declared `sessions`), so a sandboxed plugin can never exceed its declared
  manifest permissions on those verbs (the permission model gates the `ctx.*` verbs, not raw Node
  access — see the limits below). Verbs are allowlisted — a worker cannot invoke an arbitrary host
  method — and the router validates the string and mapping-key args before they reach a host service
  (other positional args are passed through as declared types, not re-checked). `ctx.net.fetch` is
  additionally bounded by the host SSRF guard, the effective host allowlist (`net.allow` plus the
  `https` origins of `net.allowConfigHosts` config keys across base config, active session
  overrides, and enabled integration instances), and concurrency caps (at most **8** concurrent
  fetches per plugin within a global cap of **16** across all plugins, each response body capped at
  10 MiB), so outbound HTTP through `ctx.net.fetch` is neither ambient nor unrestricted; a direct
  Node socket opened by the worker is not covered (see the limits below). `ctx.storage.set`
  serializes plain JSON-serializable values host-side as compact JSON, rejecting binary payloads
  (`TypedArray`, `Buffer`, `ArrayBuffer`, `SharedArrayBuffer`, `DataView`) and enforcing the
  per-plugin byte quota (`PLUGIN_STORAGE_MAX_BYTES`, default 50 MiB) before `JSON.stringify` runs.
- **Capability argument limits.** Before routing any `ctx.*` call, the host checks its arguments against
  expanded value, nesting-depth, and expanded-byte budgets (`capability arguments rejected: ...` on
  refusal; results returned to the worker are not checked): every capability call except `ctx.storage.set`
  is capped at **50,000** expanded values (every visit to a shared reference counts; property keys do not),
  depth **32**, and **4 MiB** (**128 MiB** for `ctx.net.fetch` and `ctx.conversations.send`).
  `ctx.storage.set` admits up to **100,000** expanded values and depth **32**, with bytes bounded by
  `PLUGIN_STORAGE_MAX_BYTES` instead of the IPC byte cap. The value budget bounds how wide a stored value
  can be; how long one write can hold the gateway is bounded by the storage size estimate against
  `PLUGIN_STORAGE_MAX_BYTES` (the estimate can undercount strings that grow when escaped or UTF-8 encoded),
  since one long string is a single value.
- **Host-initiated dispatches are mediated too.** Besides hooks, the host drives two other bridges into
  the worker over the same request/reply channel: inbound webhooks
  (`ctx.registerWebhook`, gated by the `webhook:ingress` permission and dropped for any route the
  manifest does not declare — see [25 — Integration Fabric](./25-integration-fabric.md)) and search
  queries (`ctx.registerSearchProvider` — see
  [27 — Plugin Search Providers](./27-plugin-search-providers.md)). The bridged `ctx.*` surface hands
  the plugin no listening socket and no route of its own — there is no `ctx.api` or `ctx.router`; the
  host terminates, authenticates and enqueues the delivery first.
- **Hook safety.** Hook handlers run in the worker and are dispatched with a **time budget**
  (`SANDBOX_HOOK_TIMEOUT_MS`, a hardcoded 5s). By default, a slow, throwing, or wedged handler is
  skipped (`continue: true`, fail-open) once the budget runs out, so each sandboxed subscriber can
  delay the hook chain by at most 5 s per event, never indefinitely, but for a chat clear's deletions
  (below). Set `HOOK_PRE_EGRESS_FAIL_CLOSED=true` to fail closed on pre-egress hooks
  (`message:sending` and `webhook:before`): when enabled, a hook throw, timeout, or worker crash
  aborts the outbound send (`400`) or cancels that webhook delivery instead of letting unscreened
  traffic proceed. `message:persisted` and
  `message:deleted`, which the gateway fires for every message it stores or removes, never hold it for their
  handlers: the worker receives at most `SANDBOX_PACED_HOOK_LANES` (16) of them at a time, those of one
  message in the order they were fired, each with its own budget, and their result neither stops nor changes
  the chain. A turn ends when its handler returns, even after its budget ran out, or four times
  `PLUGIN_CAP_TIMEOUT_MS` (120 s by default) after it was dispatched if it never does, so a slow handler delays
  the ones after it rather than losing them. Up to `SANDBOX_MAX_QUEUED_HOOKS` (10,000) of each event wait per
  plugin, the two counted apart, holding up to
  `SANDBOX_MAX_QUEUED_HOOK_BYTES` (64 MiB) of serialized rows each, inline media included; one past either bound
  is refused and recorded as a hook error, though a single larger row still goes when none of its kind is
  waiting. A chat clear or delete hands its rows' `message:deleted` over one at a time, counted apart from the
  other deletions under the same two bounds so it never takes their room, and waits for room past them instead,
  holding the chain while the plugin's handlers keep returning, so a cleared chat's deletions reach every sandboxed
  subscriber at the pace of the slowest one that keeps up. A deletion of a clear that has to wait for room is refused
  once 5 s have passed since the latest of the first deletion of that clear to reach the plugin (for a plugin
  enabled, restarted or activated for the session during the clear, the first one after that), the plugin's last
  returned `message:persisted` or `message:deleted` handler, and the plugin taking up such work with none of it
  running or waiting (a clear resuming after a pause), recorded the same way, and so is each later deletion of
  that clear at once until a handler returns; a clear in another session never extends that time. So a plugin that
  returns nothing within 5 s of the first deletion of a clear to reach it is skipped for the rest of that clear, or
  until a handler returns: one whose every handler runs past the budget is skipped unless results of work it began
  before the clear are still coming back, in which case it sets the pace.
  A plain text send may wait up to `SIMULATE_TYPING_MAX_MS` (5 s by default) for typing simulation before the engine send. Do not await sends inside hooks or webhook handlers; start the promise with a `.catch` handler and return promptly. Webhook dispatch remains bounded at 5 s inline, which is every dispatch without the queue, replays included; queued dispatch gets the typing cap plus 5 s, capped at 25 s (10 s by default).
- **Resource & runaway containment.** Each worker has a heap cap (`maxOldGenerationSizeMb`, a hardcoded
  256 MB). An OOM terminates the worker, not the host. A wedged **lifecycle** call (load/unload) times out
  and tears the worker down, and a crash rejects its in-flight calls — the host survives either way. A
  runaway **hook** handler (e.g. an infinite synchronous loop) is skipped on the hook timeout. After any
  hook, webhook or search dispatch times out, the host sends the worker a liveness ping that the worker
  answers before running plugin code. A slow async handler answers at once and keeps running. A worker
  still working through a backlog of dispatches reads the ping late, but every result it returns counts
  as an answer. A worker whose event loop is blocked answers nothing for 5 s, so the host terminates it
  and sets the plugin to `ERROR` (no automatic restart, the same as a crash); the operator re-enables it
  once fixed. At graceful shutdown every plugin's `onDisable` shares one 10 s cap, and a worker still
  running at the cap dies with the process.
- **Bounded worker output.** A loop that never yields posts messages faster than the host's one thread can
  read them, and the backlog would stall every session and request and grow in native memory, outside the heap
  cap. The worker therefore limits the log lines and capability calls it posts. `ctx.logger.*` lines are
  limited to 198 per 10 s: the rest are dropped inside the worker, with one note at the first drop and a count
  with the first line after the window ends. The two notes bring a window to the 200 messages per 10 s that the
  host's log relay admits as a backstop. The relay keeps windows of its own, opened when the plugin is enabled
  and not when the worker's opens, so a burst that straddles a boundary of the relay's window can still lose
  lines, or a note, there; the relay then logs how many it dropped. At most 64 capability calls are unanswered at
  once, twice the 32 concurrent calls the host runs. A call made while 64 are waiting is held in the worker and
  posted, in the order it was made, as each reply frees a slot, so a `Promise.all` over a long list of calls is
  answered in full. It is refused with a thrown `Error` only when 10,000 calls are already held, which only a
  loop that never yields reaches. The host's own bound of 32 calls in flight is unchanged: a slow verb past it is
  refused there. A held call made in a hook handler keeps the hook chain of its dispatch only while the handler runs, so
  a held send (`ctx.messages.sendText`, `ctx.messages.reply`, `ctx.conversations.send`) still waiting after its handler
  has returned is refused with the thrown `Error`, as a call past the bound was before calls were held: posted then, it
  would fire the hooks of the send outside the re-entrancy guard and dispatch the handler again (a loop of more than 64
  sends nobody awaits). Any other held call is posted as usual, and a handler that awaits its calls is still running
  when they are posted, so it loses none. A plugin that logs at an ordinary rate never reaches the log limit, and one
  that awaits its calls one after another never has a call held. Registration is deduplicated but not counted:
  `ctx.registerWebhook` tells the host about a route once, `ctx.registerSearchProvider` once, and `ctx.registerHook`
  about an event once, then again only for a handler whose priority is lower than every earlier one for that event,
  since the host runs the plugin's handlers for an event from one entry, at the lowest priority asked for. A loop that
  registers new route names or ever lower priorities posts on every pass, and the worker leaves that to the plugin's own
  code. Output these limits do not cover, such as a message posted to the port directly, is outside the boundary like
  the other direct access described below. A loop that only spins on its own thread is ended by the liveness check once
  a dispatch to the plugin times out.
- **Memory-kind boundary.** The heap cap bounds the V8 heap only. `Buffer`/`ArrayBuffer` allocations
  are native memory outside `maxOldGenerationSizeMb`, and worker threads share the host's address
  space, so a plugin that accumulates Buffers grows host RSS until the container's memory limit
  (the bundled compose `mem_limit`, default 2g) kills the whole container, not just the worker.
  Buffer-heavy plugin workloads need that outer limit sized deliberately.

## What the sandbox does NOT guarantee

> A `worker_thread` is a separate V8 context **in the same OS process, under the same user**. It is
> not an OS-level sandbox.

A worker still has access to Node built-ins — `require('fs')`, `process`, network sockets — and runs
as the same uid as OpenWA. The sandbox therefore does **not**, by itself, stop a malicious plugin
from reading files the OpenWA process can read or making outbound network connections. What it does
provide is narrower: the worker holds no references to host objects, its faults stay contained, and its
`ctx.*` calls are mediated. Against a plugin that abuses Node built-ins deliberately, it protects neither
the integrity nor the confidentiality of the host; see the reach list below.

The bundled compose stack adds **OS-level containment** as defence in depth. It limits what the OpenWA
process can do to the host; it does not confine a plugin away from anything that process can reach:

- **Run OpenWA in a container.** The image's entrypoint already drops to the non-root `openwa` user
  (via `gosu`, after fixing volume ownership), or can be started as that user (uid/gid 997) from the
  first instruction, with no capabilities added (the chart's `podSecurityContext`). The rest of the
  confinement comes from the bundled `docker-compose.yml`, not from the image: `read_only: true`
  rootfs with a tmpfs `/tmp`, `no-new-privileges`, and `cap_drop: ALL` with a minimal re-add
  (`CHOWN`/`DAC_OVERRIDE`/`FOWNER`/`KILL`/`SETGID`/`SETUID`) that only the root entrypoint and init use —
  once `gosu` setuids, the Node process keeps no effective capabilities. A plain `docker run` of the image gets
  none of the compose-level settings, so replicate them yourself if you deploy that way.
- **What a loaded plugin can still reach.** Everything the OpenWA process can, including:
  - the process environment through `/proc/self/environ` on Linux, with every secret the deployment
    passes in (`API_MASTER_KEY`, `API_KEY_PEPPER`, `DATABASE_PASSWORD`, `REDIS_PASSWORD`). The worker's
    allowlisted `process.env` keeps those secrets out of the object the plugin is handed, not out of
    reach;
  - the data volume: the SQLite database, session auth state and `data/.env.generated`;
  - in the bundled compose stack, the `docker-proxy` sidecar at `tcp://docker-proxy:2375`, which can
    create a container with a host bind-mount (see
    [SECURITY.md](../SECURITY.md#docker-socket-proxy---scope-and-residual-risk)). If you do not use the
    built-in datastore orchestration, disable the proxy with the `docker-compose.override.yml` recipe
    in the `docker-proxy` comments of `docker-compose.yml`. The Helm chart ships no proxy.
- **Plugins you do not fully trust** do not belong in the OpenWA process: run them in a separate
  container or VM and reach OpenWA over its API like any other client.
- Until a marketplace exists, the standing guidance remains: **install only plugins you trust.**

A stronger isolation variant (child process with Node's permission model, or an `isolated-vm`) is a
possible future enhancement for maximum-hostility deployments; the transport is already abstracted
behind a channel interface so it can slot in without touching plugin code.

## What changes for plugin authors

Sandboxed plugins keep the same `IPlugin` shape (`onLoad`/`onEnable`/`onDisable`/`onUnload`,
`ctx.messages`, `ctx.engine`, `ctx.storage`, `ctx.net`, `ctx.conversations`, `ctx.handover`,
`ctx.mappings`, `ctx.registerHook`). Two entries are sandbox-only in practice:
`ctx.registerWebhook` is declared on the shared context but is functional only in a worker — an
in-process plugin that calls it fails loud rather than silently never firing — and
`ctx.registerSearchProvider` exists only in the worker context. The rules:

1. **Capability calls are remote.** They were already `async`; they now genuinely cross a thread
   boundary. Nothing to change in usage.
2. **Only serializable data crosses.** Hook payloads and capability args/results must be
   structured-clone-safe (plain objects, arrays, primitives, `Date`, typed arrays for `ctx.net.fetch`
   request bodies). **No functions, no class instances with methods, no live references.** For
   `ctx.storage.set`, values must be plain JSON-serializable data (stored host-side as compact JSON):
   binary payloads (`TypedArray`, `Buffer`, `ArrayBuffer`, `SharedArrayBuffer`, `DataView`) are
   rejected before `JSON.stringify`, and the per-plugin storage byte cap is checked prior to
   stringification.
3. **No ambient host access.** `require('fs')`/`process` etc. still exist in the worker but must not
   be relied on as a capability: anything the plugin legitimately needs should be a declared
   capability.
4. **Declare your permissions.** A capability call is denied unless the manifest declares it:
   `messages:send` for `ctx.messages`, `engine:read` for `ctx.engine`, `net:fetch` for `ctx.net.fetch`
   (plus `net.allow` and/or `net.allowConfigHosts`, subject to a fair-share cap of 8 concurrent
   fetches per plugin within the global cap of 16), `conversation:send` for `ctx.conversations` /
   `ctx.handover` /
   `ctx.mappings`, `webhook:ingress` for `ctx.registerWebhook` (enforced at load and again at route
   subscription), `search:provide` for `ctx.registerSearchProvider` (enforced when the declaration
   reaches the host), and `storage:use` for `ctx.storage`. Storage was already confined to a
   per-plugin directory with a byte quota, so its permission is what makes the persistence visible in
   the manifest rather than what confines it. See
   [19 — Plugin Architecture](./19-plugin-architecture.md).

Sandboxing was a **breaking change for third-party plugin authoring** when it shipped in v0.6.0.
Built-in plugins were unaffected and still run in-process.

## Configuration

| Constant                                                   | Value           | Purpose                                                                                                                                    |
| ---------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `SANDBOX_MAX_OLD_GEN_MB` (worker `maxOldGenerationSizeMb`) | 256             | per-plugin V8-heap cap; a heap OOM kills the worker, not the host (native/Buffer memory is outside it, see the memory-kind boundary above) |
| `SANDBOX_HOOK_TIMEOUT_MS`                                  | 5000 ms         | budget before a sandboxed hook handler is skipped                                                                                          |
| `SANDBOX_PACED_HOOK_LANES`                                 | 16              | `message:persisted` and `message:deleted` dispatches one plugin runs at once, half of `SANDBOX_MAX_INFLIGHT_CAPS`; per message in order    |
| `SANDBOX_MAX_QUEUED_HOOKS`                                 | 10000           | waiting `message:persisted`, `message:deleted` or a purge's deletions per plugin, counted apart; past it one is refused (a purge waits)    |
| `SANDBOX_MAX_QUEUED_HOOK_BYTES`                            | 64 MiB          | serialized bytes of each count's waiting dispatches (inline media included); one past it is refused unless none of its count waits         |
| `MAX_INFLIGHT_FETCHES` / `MAX_INFLIGHT_FETCHES_PER_PLUGIN` | 16 / 8          | global and per-plugin fair-share concurrency caps on `ctx.net.fetch` (10 MiB max buffered response body per request)                       |
| `MAX_CAP_ARGS_NODES` / `MAX_STORAGE_SET_ARGS_NODES`        | 50000 / 100000  | expanded value-count caps for worker capability arguments (`100000` for `ctx.storage.set`, `50000` for all other verbs)                    |
| `MAX_CAP_ARGS_DEPTH`                                       | 32              | maximum nesting depth for worker capability arguments                                                                                      |
| `MAX_CAP_ARGS_BYTES` / `MAX_CAP_MEDIA_ARGS_BYTES`          | 4 MiB / 128 MiB | expanded IPC byte ceilings for capability arguments (`128 MiB` for `ctx.net.fetch` and `ctx.conversations.send`)                           |

All of the constants above are hardcoded (`SANDBOX_MAX_OLD_GEN_MB` in `plugin-loader.service.ts`,
`SANDBOX_HOOK_TIMEOUT_MS` in `plugin-sandbox-bridge.ts`, `SANDBOX_PACED_HOOK_LANES`,
`SANDBOX_MAX_QUEUED_HOOKS`, `SANDBOX_MAX_QUEUED_HOOK_BYTES`, `MAX_CAP_ARGS_NODES`,
`MAX_STORAGE_SET_ARGS_NODES`, `MAX_CAP_ARGS_DEPTH`, `MAX_CAP_ARGS_BYTES`, and
`MAX_CAP_MEDIA_ARGS_BYTES` in `sandbox/plugin-worker-host.ts`, and the `ctx.net.fetch` concurrency caps
in `plugin-net.ts`). Operator-configurable environment
variables for plugin execution include `HOOK_PRE_EGRESS_FAIL_CLOSED` (default `false`; set `true` to
block `message:sending` and `webhook:before` when a hook fails, times out, or crashes),
`PLUGIN_STORAGE_MAX_BYTES` (default 50 MiB), and `PLUGIN_CAP_TIMEOUT_MS`.
