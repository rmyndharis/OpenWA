import { types } from 'node:util';
import { withSafeFetch } from '../../common/security/ssrf-guard';

/** Default + hard-cap timeout for a plugin's outbound request. */
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 30000;
/** Cap the buffered response body so a hostile endpoint can't exhaust host memory through a plugin. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
/**
 * Global cap on concurrent plugin fetches. Each buffers up to MAX_BODY_BYTES host-side (outside the
 * worker heap cap), so without a ceiling many concurrent fetches across plugins/workers could OOM the
 * host. This bounds total plugin-fetch buffering to MAX_INFLIGHT_FETCHES × MAX_BODY_BYTES regardless of
 * plugin or worker count. Reject-when-full (mirrors the sandbox in-flight-cap pattern) instead of an
 * unbounded queue, so abuse fails fast rather than deferring the memory blow-up.
 */
const MAX_INFLIGHT_FETCHES = 16;
/** Per-plugin fair-share cap so one slow upstream cannot starve other plugins of the global pool. */
const MAX_INFLIGHT_FETCHES_PER_PLUGIN = 8;
let inFlightFetches = 0;
const inFlightFetchesByPlugin = new Map<string, number>();

/** Request a sandboxed plugin may make through ctx.net.fetch. Body may be a string (text/JSON) or raw
 * bytes (binary uploads, e.g. multipart) — a Uint8Array survives the worker structuredClone bridge. */
export interface PluginNetRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
  /**
   * Concrete session id for background tasks (such as retry timers) running outside an active
   * hook or webhook dispatch. Ignored inside an active dispatch, where the host-recorded session
   * and instance always take precedence.
   */
  sessionId?: string;
}

/**
 * Serializable response handed back to the plugin. No streaming / no methods — it must cross the
 * worker boundary via structuredClone, so the body is read host-side and returned as a string.
 */
export interface PluginNetResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * The effective outbound-host allowlist for a plugin: its static manifest `net.allow` plus the https
 * origin of every `net.allowConfigHosts` config key that resolves to an https URL. Lets a marketplace
 * adapter reach an operator-configured host (e.g. a Chatwoot base URL) without `net.allow:['*']`. The
 * origin is pinned as `https://host:port`, so the grant covers that scheme and port only, never plain
 * http or another port of the host. Credentialed or non-https values are ignored; the SSRF guard still
 * blocks private IPs at connect regardless.
 */
export function effectiveNetAllow(
  allow: string[] | undefined,
  allowConfigHosts: string[] | undefined,
  config: Record<string, unknown>,
): string[] {
  const out = [...(allow ?? [])];
  for (const key of allowConfigHosts ?? []) {
    const raw = config[key];
    if (typeof raw !== 'string') continue;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:' || u.username || u.password) continue;
      if (u.hostname.includes('*')) continue; // never let a config value inject the '*' wildcard sentinel
      out.push(`https://${u.hostname}:${u.port || '443'}`);
    } catch {
      // Not a URL — skip.
    }
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate untrusted `ctx.net.fetch` init options before they reach host fetch plumbing so
 * non-string objects or nested arrays cannot trigger implicit `ToString` coercion.
 */
export function validatePluginNetInit(init: unknown): void {
  if (init === undefined || init === null) return;
  if (!isPlainRecord(init)) {
    throw new Error('plugin net.fetch init must be a plain object');
  }
  if (init.method !== undefined && typeof init.method !== 'string') {
    throw new Error('plugin net.fetch init.method must be a string');
  }
  if (init.headers !== undefined) {
    if (!isPlainRecord(init.headers)) {
      throw new Error('plugin net.fetch init.headers must be a plain string record');
    }
    for (const [key, value] of Object.entries(init.headers)) {
      if (typeof value !== 'string') {
        throw new Error(`plugin net.fetch header '${key}' must be a string`);
      }
    }
  }
  if (init.body !== undefined && typeof init.body !== 'string' && !types.isUint8Array(init.body)) {
    throw new Error('plugin net.fetch init.body must be a string or Uint8Array');
  }
  if (init.sessionId !== undefined && typeof init.sessionId !== 'string') {
    throw new Error('plugin net.fetch init.sessionId must be a string');
  }
}

/**
 * Is `url` allowed by a plugin's effective allowlist? Deny-by-default. `'*'` allows any host (the SSRF
 * guard still blocks internal IPs at connect time); an entry may be `scheme://host:port` (exact origin,
 * as {@link effectiveNetAllow} emits for config hosts), `host:port` (exact) or a bare `host` (any port).
 * Only http(s) is ever allowed.
 */
export function isNetHostAllowed(allow: string[] | undefined, url: string): boolean {
  if (typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const list = (allow ?? []).map(entry => entry.toLowerCase());
  if (list.includes('*')) return true;

  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return (
    list.includes(`${parsed.protocol}//${parsed.hostname}:${port}`) ||
    list.includes(`${parsed.hostname}:${port}`) ||
    list.includes(parsed.hostname)
  );
}

/**
 * Perform a plugin's outbound request through the SSRF guard (resolve-once-pin, redirect-refused),
 * bounded by a timeout and a response-size cap, and serialize the response for the capability bridge.
 * `deps.fetch` is injectable for tests; production uses {@link withSafeFetch}.
 */
export async function performPluginFetch(
  url: string,
  init: PluginNetRequestInit | null = {},
  deps: { fetch?: typeof withSafeFetch; signal?: AbortSignal; pluginId?: string } = {},
): Promise<PluginNetResponse> {
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('plugin net.fetch url must be a non-empty string');
  }
  validatePluginNetInit(init);
  const safeFetch = deps.fetch ?? withSafeFetch;
  // A worker can send `null` (the default only covers undefined). Everything that reads the options
  // runs before the slot is reserved: a throw between the increment and the try would leak the slot.
  const opts = init ?? {};
  // Coerce a non-finite timeoutMs (a string/object/NaN from the untrusted worker) to the default
  // instead of letting it flow through as NaN — `Math.max('abc', 1)` is NaN, and AbortSignal.timeout(NaN)
  // throws a RangeError, silently defeating the documented default + hard-cap clamp.
  const requested =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  // AbortSignal.timeout only takes an integer, so a fractional value is cut to one before the clamp.
  const timeoutMs = Math.min(Math.max(Math.trunc(requested), 1), MAX_TIMEOUT_MS);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = deps.signal ? AbortSignal.any([timeoutSignal, deps.signal]) : timeoutSignal;
  // Reject-when-full BEFORE reserving a slot, so total concurrent host-side buffering stays bounded to
  // MAX_INFLIGHT_FETCHES x MAX_BODY_BYTES and no single plugin can occupy every slot. Check + increment
  // are synchronous (single event-loop turn), so no interleaving can overshoot either cap; slots are
  // released in the finally below.
  const pluginId = deps.pluginId;
  if (pluginId) {
    const pluginInFlight = inFlightFetchesByPlugin.get(pluginId) ?? 0;
    if (pluginInFlight >= MAX_INFLIGHT_FETCHES_PER_PLUGIN) {
      throw new Error(
        `too many concurrent net.fetch calls for plugin ${pluginId} (max ${MAX_INFLIGHT_FETCHES_PER_PLUGIN}); retry shortly`,
      );
    }
  }
  if (inFlightFetches >= MAX_INFLIGHT_FETCHES) {
    throw new Error(`too many concurrent plugin net.fetch calls (max ${MAX_INFLIGHT_FETCHES}); retry shortly`);
  }
  inFlightFetches++;
  if (pluginId) {
    inFlightFetchesByPlugin.set(pluginId, (inFlightFetchesByPlugin.get(pluginId) ?? 0) + 1);
  }
  try {
    return await safeFetch<PluginNetResponse>(
      url,
      {
        method: opts.method ?? 'GET',
        headers: opts.headers,
        body: opts.body,
        signal,
      },
      async response => {
        const declared = Number(response.headers.get('content-length') ?? '');
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          throw new Error(`plugin net.fetch response exceeds the ${MAX_BODY_BYTES}-byte cap`);
        }
        // Stream with a running cap so a chunked response without an honest content-length can't blow
        // past the limit (arrayBuffer() would buffer the whole body first). Mirrors plugin-download.
        const reader = response.body?.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        if (reader) {
          for (;;) {
            const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array };
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > MAX_BODY_BYTES) {
              await reader.cancel().catch(() => undefined);
              throw new Error(`plugin net.fetch response exceeds the ${MAX_BODY_BYTES}-byte cap`);
            }
            chunks.push(Buffer.from(value));
          }
        }
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });
        return {
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          headers,
          body: Buffer.concat(chunks).toString('utf-8'),
        };
      },
    );
  } finally {
    inFlightFetches--;
    if (pluginId) {
      const remaining = (inFlightFetchesByPlugin.get(pluginId) ?? 1) - 1;
      if (remaining <= 0) {
        inFlightFetchesByPlugin.delete(pluginId);
      } else {
        inFlightFetchesByPlugin.set(pluginId, remaining);
      }
    }
  }
}
