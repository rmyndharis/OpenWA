/**
 * Injectable HTTP transport for the OpenWA SDK.
 *
 * The client never calls `globalThis.fetch` directly. Instead it accepts a
 * `FetchLike` implementation (defaulting to the global `fetch`). This makes the
 * SDK trivially testable — a test passes a recorder as `fetch` instead of
 * monkey-patching globals — and lets consumers intercept/observability-wrap
 * outbound calls.
 *
 * @packageDocumentation
 */

import { classifyApiError, OpenWAApiError, OpenWAError, OpenWATimeoutError } from './errors.js';

/** Subset of the WHATWG `fetch` signature the SDK relies on. */
export type FetchLike = typeof globalThis.fetch;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RequestOptions {
  method: HttpMethod;
  /** Full path beginning with `/`, e.g. `/api/sessions`; any other path is refused and nothing is sent. */
  path: string;
  /** Query parameters, serialized into the URL: a plain object, a `URLSearchParams` or a `Map`. */
  query?: object;
  /** JSON-serializable request body. */
  body?: unknown;
  /** Override the per-client timeout (ms) for this single request; `0` or `Infinity` turns it off. */
  timeoutMs?: number;
  /** Extra headers merged on top of the client defaults (auth/JSON win). */
  headers?: Record<string, string>;
}

export interface ClientConfig {
  /** Base URL of the OpenWA API, e.g. `http://localhost:2785`. */
  baseUrl: string;
  /** API key sent as `X-API-Key`. */
  apiKey: string;
  /** Per-request timeout in milliseconds (default 30000); `0` or `Infinity` turns it off. */
  timeoutMs?: number;
  /** Default headers applied to every request. */
  defaultHeaders?: Record<string, string>;
  /** Injectable transport; defaults to the global `fetch`. */
  fetch?: FetchLike;
}

/** Stands in for an empty, dot or unencodable id; encodeURIComponent output never contains it. */
const BLANK_SEGMENT = '\u0000';

/**
 * Percent-encode a single path segment (e.g. a chat/message id) so a value
 * containing `/`, `#`, `?` or whitespace can't break out of its path position.
 * WhatsApp-id characters that are already path-safe (`@`, `:`, `+`) are kept
 * readable.
 *
 * An empty, `.` or `..` segment becomes {@link BLANK_SEGMENT}, which `send()`
 * rejects: fetch resolves dot segments before sending, and an empty one means
 * a required id was blank, so either would reach the parent resource instead
 * of the intended one. So does an id holding a lone surrogate, which
 * encodeURIComponent cannot encode. Marking it here rather than throwing keeps
 * the refusal a rejection of the returned promise, since resource methods are
 * not async.
 */
export function encodeSegment(segment: string | number): string {
  const text = String(segment);
  if (text === '' || text === '.' || text === '..') return BLANK_SEGMENT;
  try {
    return encodeURIComponent(text).replace(/%40/g, '@').replace(/%3A/g, ':').replace(/%2B/g, '+');
  } catch {
    // URIError for a lone surrogate: thrown here it would escape the promise the caller holds.
    return BLANK_SEGMENT;
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* / */) end--;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Build a URL with serialized query params, omitting `undefined`/`null` values. `query` is a plain object, a
 * `URLSearchParams` or a `Map`; the last two are iterated, since `Object.entries` lists none of their entries.
 */
export function buildUrl(baseUrl: string, path: string, query?: object): string {
  const base = trimTrailingSlashes(baseUrl);
  if (!query) return `${base}${path}`;
  const params = new URLSearchParams();
  const entries = query instanceof URLSearchParams || query instanceof Map ? query : Object.entries(query);
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    params.append(key, String(value));
  }
  const qs = params.toString();
  if (!qs) return `${base}${path}`;
  // A raw path may already carry a query string; extend it rather than start a second one. The values go
  // ahead of any fragment, since fetch drops everything after a '#' and the server would never see them.
  const hash = path.indexOf('#');
  const head = hash === -1 ? path : path.slice(0, hash);
  return `${base}${head}${head.includes('?') ? '&' : '?'}${qs}${hash === -1 ? '' : path.slice(hash)}`;
}

/**
 * Perform a single request against the OpenWA API and return the parsed JSON
 * body (or `null` for 204). Throws a typed {@link OpenWAApiError} subclass on
 * non-2xx, or {@link OpenWATimeoutError} on timeout.
 */
export async function request<T>(
  config: Required<Omit<ClientConfig, 'fetch'>> & { fetch: FetchLike },
  options: RequestOptions,
): Promise<T> {
  return send(config, options, async res => {
    if (res.status === 204) {
      return null as T;
    }
    const text = await res.text();
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  });
}

/** A binary (non-JSON) 2xx body, e.g. the stored status media bytes. */
export interface BinaryResponse {
  data: Uint8Array;
  contentType: string | null;
}

/**
 * Like {@link request}, but for endpoints that stream raw bytes instead of
 * JSON (e.g. status media). Returns the body verbatim plus the served
 * Content-Type; a 204/empty body resolves to zero-length data.
 */
export async function requestBytes(
  config: Required<Omit<ClientConfig, 'fetch'>> & { fetch: FetchLike },
  options: RequestOptions,
): Promise<BinaryResponse> {
  return send(config, options, async res => {
    if (res.status === 204) {
      return { data: new Uint8Array(0), contentType: null };
    }
    return { data: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') };
  });
}

/**
 * Whether a header value holds a character fetch cannot send: a control character other than a tab, or one
 * above U+00FF. Checked at construction so that the refusal names the header and never repeats the value,
 * which the transport's own TypeError does, and a credential would reach the application's log with it.
 */
export function hasUnsendableChar(value: string): boolean {
  return /[\u0000-\u0008\u000a-\u001f\u007f\u0100-\uffff]/.test(value);
}

/**
 * A timeout in milliseconds, coerced once: untyped JS config can pass a numeric string (process.env).
 * `0` or `Infinity` turns the timeout off, so any other value that is not a non-negative number (an
 * empty variable, `30s`) is refused rather than read as "off", which would let a request hang forever.
 */
export function toTimeoutMs(value: unknown): number {
  const ms = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
  if (Number.isNaN(ms) || ms < 0) {
    throw new TypeError(
      `OpenWA: timeoutMs must be a non-negative number of milliseconds, got ${JSON.stringify(value)}`,
    );
  }
  return ms;
}

/** Strip query string and fragment from a path before including it in errors. */
export function stripQueryAndFragment(path: string): string {
  const idx = path.search(/[?#]/);
  return idx === -1 ? path : path.slice(0, idx);
}

/** Strip userinfo after every `://` in a query/fragment-stripped URL in O(n) time. */
function stripAuthorityUserinfo(cleaned: string): string {
  let sep = cleaned.indexOf('://');
  if (sep === -1) return cleaned;
  let out = '';
  let emitted = 0;
  const len = cleaned.length;
  while (sep !== -1) {
    const authStart = sep + 3;
    let p = authStart;
    let lastAt = -1;
    while (p < len) {
      if (
        cleaned.charCodeAt(p) === 0x3a /* : */ &&
        p + 2 < len &&
        cleaned.charCodeAt(p + 1) === 0x2f /* / */ &&
        cleaned.charCodeAt(p + 2) === 0x2f /* / */
      ) {
        p += 3;
        continue;
      }
      const code = cleaned.charCodeAt(p);
      if (code === 0x40 /* @ */) {
        lastAt = p;
      } else if (code === 0x2f /* / */) {
        break;
      }
      p++;
    }
    if (lastAt >= authStart) {
      out += cleaned.slice(emitted, authStart);
      emitted = lastAt + 1;
    }
    sep = cleaned.indexOf('://', p);
  }
  return emitted === 0 ? cleaned : out + cleaned.slice(emitted);
}

/** Strip credentials, query string, and fragment from a URL before including it in errors. */
export function redactUrl(raw: string): string {
  if (!raw) return '';
  const cleaned = stripQueryAndFragment(raw);
  const schemeIdx = cleaned.indexOf('://');
  if (schemeIdx !== -1 && cleaned.indexOf('://', schemeIdx + 3) !== -1) {
    return stripAuthorityUserinfo(cleaned);
  }
  try {
    const parsed = new URL(raw);
    if (
      cleaned === raw &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      stripAuthorityUserinfo(cleaned) === cleaned
    ) {
      return raw;
    }
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return stripAuthorityUserinfo(cleaned);
  }
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isSchemeChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b /* + */ ||
    code === 0x2d /* - */ ||
    code === 0x2e /* . */
  );
}

function isUrlDelimiter(code: number): boolean {
  return (
    code <= 0x20 ||
    code === 0x22 /* " */ ||
    code === 0x27 /* ' */ ||
    code === 0x28 /* ( */ ||
    code === 0x29 /* ) */ ||
    code === 0x3c /* < */ ||
    code === 0x3e /* > */
  );
}

function isAdjacentUrlBoundary(code: number): boolean {
  return (
    code === 0x2f /* / */ ||
    code === 0x2c /* , */ ||
    code === 0x3b /* ; */ ||
    code === 0x5b /* [ */ ||
    code === 0x5d /* ] */ ||
    code === 0x7b /* { */ ||
    code === 0x7d /* } */
  );
}

function hasUrlDelimiter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (isUrlDelimiter(value.charCodeAt(i))) return true;
  }
  return false;
}

function replaceRawUrl(message: string, rawUrl: string, cleanRaw: string): string {
  let idx = message.indexOf(rawUrl);
  if (idx === -1) return message;
  const rawHasQF = rawUrl.includes('?') || rawUrl.includes('#');
  const rawHasDelim = hasUrlDelimiter(rawUrl);
  const len = message.length;
  const rawLen = rawUrl.length;
  let out = '';
  let pos = 0;
  while (idx !== -1) {
    let end = idx + rawLen;
    if (rawHasQF) {
      while (end < len && !isUrlDelimiter(message.charCodeAt(end))) {
        end++;
      }
      out += message.slice(pos, idx) + cleanRaw;
      pos = end;
    } else if (end < len && (message.charCodeAt(end) === 0x3f /* ? */ || message.charCodeAt(end) === 0x23) /* # */) {
      while (end < len && !isUrlDelimiter(message.charCodeAt(end))) {
        end++;
      }
      out += message.slice(pos, idx) + cleanRaw;
      pos = end;
    } else if (rawHasDelim) {
      let p = end;
      let qf = -1;
      while (p < len && !isUrlDelimiter(message.charCodeAt(p))) {
        const c = message.charCodeAt(p);
        if (qf === -1 && (c === 0x3f /* ? */ || c === 0x23) /* # */) {
          qf = p;
        }
        p++;
      }
      if (qf !== -1) {
        out += message.slice(pos, idx) + cleanRaw + message.slice(end, qf);
        pos = p;
      } else {
        out += message.slice(pos, idx) + cleanRaw;
        pos = end;
      }
    } else {
      out += message.slice(pos, idx) + cleanRaw;
      pos = end;
    }
    idx = message.indexOf(rawUrl, pos);
  }
  return out + message.slice(pos);
}

/** Redact any embedded URLs (including non-HTTP proxy schemes) in an error message in O(n) time. */
export function redactMessageUrls(message: string, rawUrl?: string): string {
  let out = message;
  if (rawUrl) {
    const cleanRaw = redactUrl(rawUrl);
    if (cleanRaw !== rawUrl) {
      out = replaceRawUrl(out, rawUrl, cleanRaw);
    }
  }
  let sep = out.indexOf('://');
  if (sep === -1) return out;
  let result = '';
  let emitted = 0;
  const len = out.length;
  while (sep !== -1) {
    let schemeStart = sep;
    while (schemeStart > emitted && isSchemeChar(out.charCodeAt(schemeStart - 1))) {
      schemeStart--;
    }
    while (schemeStart < sep && !isAsciiAlpha(out.charCodeAt(schemeStart))) {
      schemeStart++;
    }
    let curNextSep = out.indexOf('://', sep + 3);
    if (schemeStart < sep) {
      let urlEnd = sep + 3;
      let hasQueryOrFragment = false;
      let hasSlash = false;
      let hasAt = false;
      let inBrackets = false;
      let colonIdx = -1;
      let firstNonDigitAfterColon = -1;
      while (urlEnd < len && !isUrlDelimiter(out.charCodeAt(urlEnd))) {
        const code = out.charCodeAt(urlEnd);
        if (code === 0x3f /* ? */ || code === 0x23 /* # */) {
          hasQueryOrFragment = true;
        }
        if (!hasQueryOrFragment && curNextSep !== -1 && urlEnd === curNextSep) {
          let nextSchemeStart = curNextSep;
          while (nextSchemeStart > sep + 3 && isSchemeChar(out.charCodeAt(nextSchemeStart - 1))) {
            nextSchemeStart--;
          }
          while (nextSchemeStart < curNextSep && !isAsciiAlpha(out.charCodeAt(nextSchemeStart))) {
            nextSchemeStart++;
          }
          let canSplit = false;
          if (nextSchemeStart < curNextSep) {
            if (nextSchemeStart === sep + 3) {
              canSplit = true;
            } else {
              const boundaryIdx = nextSchemeStart - 1;
              const boundaryCode = out.charCodeAt(boundaryIdx);
              if (isAdjacentUrlBoundary(boundaryCode)) {
                if (hasSlash || boundaryCode === 0x2f /* / */ || hasAt || colonIdx === -1) {
                  canSplit = true;
                } else if (
                  boundaryIdx > colonIdx + 1 &&
                  (firstNonDigitAfterColon === -1 || firstNonDigitAfterColon >= boundaryIdx)
                ) {
                  canSplit = true;
                }
              }
            }
          }
          if (canSplit) {
            urlEnd = nextSchemeStart;
            break;
          }
          if (!hasSlash && !hasAt && colonIdx !== -1 && firstNonDigitAfterColon === -1) {
            firstNonDigitAfterColon = urlEnd;
          }
          curNextSep = out.indexOf('://', curNextSep + 3);
          urlEnd += 3;
          continue;
        }
        if (!hasSlash) {
          if (code === 0x2f /* / */) {
            hasSlash = true;
          } else if (code === 0x40 /* @ */) {
            hasAt = true;
          } else if (code === 0x5b /* [ */ && !hasAt && colonIdx === -1) {
            inBrackets = true;
          } else if (code === 0x5d /* ] */ && inBrackets) {
            inBrackets = false;
          } else if (code === 0x3a /* : */ && !hasAt && !inBrackets && colonIdx === -1) {
            colonIdx = urlEnd;
          } else if (colonIdx !== -1 && !hasAt && firstNonDigitAfterColon === -1 && (code < 0x30 || code > 0x39)) {
            firstNonDigitAfterColon = urlEnd;
          }
        }
        urlEnd++;
      }
      if (urlEnd > sep + 3) {
        result += out.slice(emitted, schemeStart) + redactUrl(out.slice(schemeStart, urlEnd));
        emitted = urlEnd;
        sep = curNextSep !== -1 && curNextSep >= urlEnd ? curNextSep : out.indexOf('://', urlEnd);
        continue;
      }
    }
    sep = curNextSep;
  }
  return emitted === 0 ? out : result + out.slice(emitted);
}

function startsWithUrlScheme(value: string): boolean {
  const sep = value.indexOf('://');
  if (sep <= 0 || !isAsciiAlpha(value.charCodeAt(0))) return false;
  for (let i = 1; i < sep; i++) {
    if (!isSchemeChar(value.charCodeAt(i))) return false;
  }
  return true;
}

function isUrlLike(value: unknown): value is URL {
  return value instanceof URL || Object.prototype.toString.call(value) === '[object URL]';
}

function isNativeOrCrossRealmError(value: unknown): value is Error {
  if (value instanceof Error) return true;
  if (typeof value !== 'object' || value === null) return false;
  const tag = Object.prototype.toString.call(value);
  return tag === '[object Error]' || tag === '[object DOMException]';
}

function isErrorLike(value: unknown): value is Error {
  if (value instanceof Error) return true;
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as { name?: unknown; message?: unknown };
  return typeof rec.name === 'string' && typeof rec.message === 'string';
}

function redactUrlOrValue(value: unknown, rawUrl: string): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const clean = startsWithUrlScheme(value)
      ? redactMessageUrls(redactUrl(value), rawUrl)
      : redactMessageUrls(value, rawUrl);
    return { value: clean, changed: clean !== value };
  }
  if (isUrlLike(value)) {
    const raw = String(value);
    const clean = redactUrl(raw);
    if (clean === raw) return { value, changed: false };
    try {
      return { value: new URL(clean), changed: true };
    } catch {
      return { value: clean, changed: true };
    }
  }
  return { value, changed: false };
}

const MAX_SANITIZE_DEPTH = 16;

interface SanitizedResult {
  value: unknown;
  changed: boolean;
  cyclic?: boolean;
}

function sanitizeUnknownCause(
  cause: unknown,
  rawUrl: string,
  inProgress: Set<object>,
  memo: Map<object, SanitizedResult>,
  depth = 0,
): SanitizedResult {
  if (typeof cause === 'string') {
    const clean = redactMessageUrls(cause, rawUrl);
    return { value: clean, changed: clean !== cause };
  }
  if (isUrlLike(cause)) {
    return redactUrlOrValue(cause, rawUrl);
  }
  if (isNativeOrCrossRealmError(cause)) {
    if (inProgress.has(cause)) return { value: undefined, changed: true, cyclic: true };
    const cached = memo.get(cause);
    if (cached) return cached;
    if (depth >= MAX_SANITIZE_DEPTH) return { value: '[redacted]', changed: true };
    const clean = sanitizeErrorWithSeen(cause, rawUrl, inProgress, memo, depth + 1);
    const res: SanitizedResult = { value: clean, changed: clean !== cause };
    memo.set(cause, res);
    return res;
  }
  if (Array.isArray(cause)) {
    if (inProgress.has(cause)) return { value: undefined, changed: true, cyclic: true };
    const cached = memo.get(cause);
    if (cached) return cached;
    if (depth >= MAX_SANITIZE_DEPTH) return { value: '[redacted]', changed: true };
    inProgress.add(cause);
    try {
      const next: unknown[] = [];
      let changed = false;
      for (const item of cause) {
        const sub = sanitizeUnknownCause(item, rawUrl, inProgress, memo, depth + 1);
        if (sub.changed) changed = true;
        if (!sub.cyclic) next.push(sub.value);
      }
      const res: SanitizedResult = changed ? { value: next, changed: true } : { value: cause, changed: false };
      memo.set(cause, res);
      return res;
    } finally {
      inProgress.delete(cause);
    }
  }
  if (typeof cause === 'object' && cause !== null) {
    if (inProgress.has(cause)) return { value: undefined, changed: true, cyclic: true };
    const cached = memo.get(cause);
    if (cached) return cached;
    if (depth >= MAX_SANITIZE_DEPTH) return { value: '[redacted]', changed: true };
    inProgress.add(cause);
    try {
      const rec = cause as Record<string, unknown>;
      let changed = false;
      const updates: Record<string, unknown> = {};
      const droppedKeys = new Set<string>();
      const keys = new Set<string>(Object.keys(rec));
      for (const special of ['input', 'url', 'message', 'cause', 'errors'] as const) {
        if (Object.prototype.hasOwnProperty.call(rec, special)) {
          keys.add(special);
        }
      }
      for (const key of keys) {
        const val = rec[key];
        if ((key === 'input' || key === 'url') && (typeof val === 'string' || isUrlLike(val))) {
          const res = redactUrlOrValue(val, rawUrl);
          if (res.changed) {
            changed = true;
            updates[key] = res.value;
          }
          continue;
        }
        const sub = sanitizeUnknownCause(val, rawUrl, inProgress, memo, depth + 1);
        if (sub.changed) {
          changed = true;
          if (sub.cyclic) {
            droppedKeys.add(key);
          } else {
            updates[key] = sub.value;
          }
        }
      }
      if (!changed) {
        const res: SanitizedResult = { value: cause, changed: false };
        memo.set(cause, res);
        return res;
      }
      const next: Record<string, unknown> = { ...rec, ...updates };
      for (const key of droppedKeys) {
        delete next[key];
      }
      const res: SanitizedResult = { value: next, changed: true };
      memo.set(cause, res);
      return res;
    } finally {
      inProgress.delete(cause);
    }
  }
  return { value: cause, changed: false };
}

function cloneSanitizedError(
  err: Error,
  cleanMessage: string,
  hasCause: boolean,
  cleanCause: unknown,
  cleanErrors?: unknown[],
): Error {
  const opts = hasCause ? { cause: cleanCause } : undefined;
  const errName = err.name;
  const isAggregate =
    err instanceof AggregateError ||
    (errName === 'AggregateError' && Array.isArray((err as unknown as { errors?: unknown }).errors));
  if (isAggregate) {
    return new AggregateError(cleanErrors ?? [], cleanMessage, opts);
  }
  if (err instanceof Error) {
    if (err.constructor === TypeError) return new TypeError(cleanMessage, opts);
    if (err.constructor === RangeError) return new RangeError(cleanMessage, opts);
    if (err.constructor === URIError) return new URIError(cleanMessage, opts);
    if (err.constructor === SyntaxError) return new SyntaxError(cleanMessage, opts);
    if (err.constructor === ReferenceError) return new ReferenceError(cleanMessage, opts);
    if (err.constructor === EvalError) return new EvalError(cleanMessage, opts);
    if (err.constructor === Error) return new Error(cleanMessage, opts);
  } else if (Object.prototype.toString.call(err) === '[object Error]') {
    if (errName === 'TypeError') return new TypeError(cleanMessage, opts);
    if (errName === 'RangeError') return new RangeError(cleanMessage, opts);
    if (errName === 'URIError') return new URIError(cleanMessage, opts);
    if (errName === 'SyntaxError') return new SyntaxError(cleanMessage, opts);
    if (errName === 'ReferenceError') return new ReferenceError(cleanMessage, opts);
    if (errName === 'EvalError') return new EvalError(cleanMessage, opts);
    if (errName === 'Error') return new Error(cleanMessage, opts);
  }
  const fallback = new Error(cleanMessage, opts);
  fallback.name = errName;
  return fallback;
}

function sanitizeErrorWithSeen(
  err: Error,
  rawUrl: string,
  inProgress: Set<object>,
  memo: Map<object, SanitizedResult>,
  depth = 0,
): Error {
  inProgress.add(err);
  try {
    const cleanMessage = redactMessageUrls(err.message, rawUrl);
    let changed = cleanMessage !== err.message;

    const rawStack = typeof err.stack === 'string' ? err.stack : undefined;
    const cleanStack = rawStack !== undefined ? redactMessageUrls(rawStack, rawUrl) : undefined;
    if (cleanStack !== rawStack) {
      changed = true;
    }

    const rec = err as unknown as Record<string, unknown>;
    const isAggregate = err instanceof AggregateError || (err.name === 'AggregateError' && Array.isArray(rec.errors));
    const hasErrors = isAggregate || Array.isArray(rec.errors);

    const extraUpdates: Record<string, unknown> = {};
    const droppedKeys = new Set<string>();
    const ownKeys = new Set<string>(Object.keys(rec));
    for (const special of ['input', 'url'] as const) {
      if (Object.prototype.hasOwnProperty.call(rec, special)) {
        ownKeys.add(special);
      }
    }
    for (const key of ownKeys) {
      if (
        key === 'message' ||
        key === 'name' ||
        key === 'stack' ||
        key === 'cause' ||
        (hasErrors && key === 'errors')
      ) {
        continue;
      }
      const val = rec[key];
      if ((key === 'input' || key === 'url') && (typeof val === 'string' || isUrlLike(val))) {
        const res = redactUrlOrValue(val, rawUrl);
        if (res.changed) {
          changed = true;
          extraUpdates[key] = res.value;
        }
        continue;
      }
      const sub = sanitizeUnknownCause(val, rawUrl, inProgress, memo, depth + 1);
      if (sub.changed) {
        changed = true;
        if (sub.cyclic) {
          droppedKeys.add(key);
        } else {
          extraUpdates[key] = sub.value;
        }
      }
    }

    const origHasCause = 'cause' in err && err.cause !== undefined;
    let hasCause = origHasCause;
    let cleanCause: unknown = undefined;
    if (origHasCause) {
      const sub = sanitizeUnknownCause(err.cause, rawUrl, inProgress, memo, depth + 1);
      if (sub.changed) changed = true;
      if (sub.cyclic) {
        hasCause = false;
        cleanCause = undefined;
      } else {
        cleanCause = sub.value;
      }
    }

    let cleanErrors: unknown[] | undefined = undefined;
    if (hasErrors) {
      const rawErrors = Array.isArray(rec.errors) ? rec.errors : [];
      const nextErrors: unknown[] = [];
      let errorsChanged = false;
      for (const item of rawErrors) {
        const sub = sanitizeUnknownCause(item, rawUrl, inProgress, memo, depth + 1);
        if (sub.changed) errorsChanged = true;
        if (!sub.cyclic) nextErrors.push(sub.value);
      }
      if (errorsChanged) changed = true;
      cleanErrors = nextErrors;
      if (!isAggregate && errorsChanged) {
        extraUpdates.errors = cleanErrors;
      }
    }

    if (!changed) return err;

    const cleanErr = cloneSanitizedError(err, cleanMessage, hasCause, cleanCause, cleanErrors);
    if (err.name && cleanErr.name !== err.name) {
      cleanErr.name = err.name;
    }
    if (cleanStack !== undefined) {
      cleanErr.stack = cleanStack;
    }
    const cleanRec = cleanErr as unknown as Record<string, unknown>;
    for (const key of ownKeys) {
      if (
        key === 'message' ||
        key === 'name' ||
        key === 'stack' ||
        key === 'cause' ||
        (isAggregate && key === 'errors') ||
        droppedKeys.has(key)
      ) {
        continue;
      }
      cleanRec[key] = key in extraUpdates ? extraUpdates[key] : rec[key];
    }
    if (!isAggregate && 'errors' in extraUpdates) {
      cleanRec.errors = extraUpdates.errors;
    }
    return cleanErr;
  } finally {
    inProgress.delete(err);
  }
}

function sanitizeTransportError(err: Error, rawUrl: string): Error {
  return sanitizeErrorWithSeen(err, rawUrl, new Set<object>(), new Map<object, SanitizedResult>(), 0);
}

/**
 * Shared transport for {@link request} and {@link requestBytes}: builds the
 * URL/headers, performs the fetch under the per-request timeout, translates a
 * non-2xx into a typed error, then hands the response to `consume` — still
 * inside the timeout window, so a stalled body read aborts too.
 */
async function send<T>(
  config: Required<Omit<ClientConfig, 'fetch'>> & { fetch: FetchLike },
  options: RequestOptions,
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  // The path is appended to the base URL, so one without a leading `/` could move the host
  // (`.example.net/x`, `@example.net/x`) and send the API key there.
  if (!options.path.startsWith('/')) {
    const safePath = options.path.includes('://') ? redactUrl(options.path) : stripQueryAndFragment(options.path);
    throw new TypeError(`OpenWA: path must begin with "/": ${JSON.stringify(safePath)}`);
  }
  const safePath = stripQueryAndFragment(options.path);
  if (options.path.includes(BLANK_SEGMENT)) {
    throw new TypeError(`OpenWA: empty or dot path segment in ${JSON.stringify(safePath)}`);
  }
  const url = buildUrl(config.baseUrl, options.path, options.query);
  // fetch resolves `.` and `..` segments before sending, so such a segment would reach the parent
  // resource instead of the intended one. Mirror the URL parser: it drops tab and newline, reads `\`
  // as `/`, treats %2e as a dot, and trims trailing C0 controls and spaces, which end the path only
  // when no query or fragment follows it. Empty segments, such as a trailing slash, are sent as
  // written; a blank id is refused above.
  const tail = url.slice(trimTrailingSlashes(config.baseUrl).length);
  const rawPath = tail.split(/[?#]/, 1)[0];
  let pathOnly = rawPath.replace(/[\t\n\r]/g, '');
  if (rawPath.length === tail.length) {
    let end = pathOnly.length;
    while (end > 0 && pathOnly.charCodeAt(end - 1) <= 0x20) end--;
    if (end !== pathOnly.length) pathOnly = pathOnly.slice(0, end);
  }
  // %2F and %5C split too: a proxy that decodes them before it resolves dot segments reads an id sent as
  // `..%2Fx` as `../x` and sends the call to another route.
  for (const segment of pathOnly.split(/[/\\]|%2f|%5c/i).slice(1)) {
    const dots = segment.replace(/%2e/gi, '.');
    if (dots === '.' || dots === '..') {
      throw new TypeError(`OpenWA: dot path segment in ${JSON.stringify(safePath)}`);
    }
  }
  // fetch upper-cases GET, POST, PUT and DELETE itself but sends PATCH and any other verb as written, and the
  // gateway answers 400 to a lowercase method; a caller without the HttpMethod type can pass one. A missing
  // method stays undefined, which fetch sends as GET. Read before the timer is armed: a value that is not a
  // string throws here, and nothing would clear the timer.
  const method = options.method?.toUpperCase();
  const timeoutMs = toTimeoutMs(options.timeoutMs ?? config.timeoutMs);

  const controller = new AbortController();
  // 0 or Infinity means no client timeout. setTimeout fires after 1 ms for a delay that is not
  // finite or exceeds 2^31-1, so cap it rather than abort every request.
  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => controller.abort(), Math.min(timeoutMs, 2_147_483_647))
      : undefined;

  // Auth and JSON content-type WIN over caller-supplied defaults/per-request headers — the SDK only
  // ever sends a JSON body, and this matches the Python and PHP SDKs (which force JSON) and the
  // documented "JSON headers win" contract. Header names are case-insensitive and fetch joins duplicates,
  // so merge by lowercased name (a per-request header replaces a default in any case) and drop a
  // caller's copy of ours before adding them; putting ours last is not enough.
  const merged = new Map<string, [string, string]>();
  for (const [name, value] of [...Object.entries(config.defaultHeaders), ...Object.entries(options.headers ?? {})]) {
    const lower = name.toLowerCase();
    if (lower !== 'content-type' && lower !== 'x-api-key') merged.set(lower, [name, value]);
  }
  const headers: Record<string, string> = Object.fromEntries(merged.values());
  headers['Content-Type'] = 'application/json';
  headers['X-API-Key'] = config.apiKey;

  // Called without a receiver: a platform fetch passed in as `fetch: globalThis.fetch` throws
  // "Illegal invocation" in browsers and Workers when invoked as a method of `config`.
  const doFetch = config.fetch;
  try {
    const res = await doFetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      // Never auto-follow redirects: doing so would re-send the X-API-Key header
      // to the redirect target (potentially a different origin). A 3xx surfaces
      // as a non-2xx error instead.
      redirect: 'manual',
    });

    if (!res.ok) {
      const context = `${method ?? 'GET'} ${safePath}`;
      const apiError = await OpenWAApiError.fromResponse(res, context);
      throw classifyApiError(apiError.status, apiError.message, apiError.body, apiError.errorKind, apiError.headers);
    }

    return await consume(res);
  } catch (err) {
    if (err instanceof OpenWAError) {
      throw err;
    }
    if (isErrorLike(err) && err.name === 'AbortError') {
      throw new OpenWATimeoutError(timeoutMs);
    }
    if (isErrorLike(err)) {
      throw sanitizeTransportError(err, url);
    }
    throw sanitizeUnknownCause(err, url, new Set<object>(), new Map<object, SanitizedResult>(), 0).value;
  } finally {
    clearTimeout(timer);
  }
}

const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Warn (NOT throw) when a URL is `http://` and the host is not localhost. The API key is sent as
 * an `X-API-Key` header on every request — over plaintext http to a non-local host that's cleartext
 * on the wire. Warning (not refusing) keeps local dev and TLS-terminating-proxy topologies working.
 */
export function warnIfInsecureHttpUrl(url: string, label = 'baseUrl'): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' && !LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase())) {
      console.warn(
        `[OpenWA SDK] ${label} uses an insecure http:// URL (host: ${parsed.hostname}). ` +
          'The API key will be sent in cleartext. Use https:// in production.',
      );
    }
  } catch {
    // Unparseable — the request will fail downstream with a clear error.
  }
}
