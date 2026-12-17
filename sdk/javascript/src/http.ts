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

function findWhatwgSpecialSchemeStart(value: string, colonIdx: number, floor: number): number {
  for (const scheme of ['https', 'http', 'wss', 'ws', 'ftp']) {
    const start = colonIdx - scheme.length;
    if (start < floor) continue;
    if (start > floor && isSchemeChar(value.charCodeAt(start - 1))) continue;
    let match = true;
    for (let i = 0; i < scheme.length; i++) {
      const ch = value.charCodeAt(start + i);
      const lower = ch >= 0x41 && ch <= 0x5a ? ch + 0x20 : ch;
      if (lower !== scheme.charCodeAt(i)) {
        match = false;
        break;
      }
    }
    if (match) return start;
  }
  return -1;
}

/** Strip userinfo from leading `//`, WHATWG `scheme:/` or `scheme:\`, and every `://` in O(n) time. */
function stripAuthorityUserinfo(cleaned: string): string {
  const len = cleaned.length;
  let rawStart = -1;
  if (cleaned.startsWith('//')) {
    rawStart = 2;
  } else {
    const firstSep = cleaned.indexOf('://');
    let specialStart = -1;
    for (const scheme of ['https', 'http', 'wss', 'ws', 'ftp']) {
      if (cleaned.length > scheme.length + 1 && cleaned.slice(0, scheme.length).toLowerCase() === scheme) {
        const c1 = cleaned.charCodeAt(scheme.length);
        const c2 = cleaned.charCodeAt(scheme.length + 1);
        if (c1 === 0x3a /* : */ && (c2 === 0x2f /* / */ || c2 === 0x5c /* \ */)) {
          specialStart = scheme.length + 1;
          break;
        }
      }
    }
    if (specialStart !== -1 && (firstSep === -1 || specialStart - 1 < firstSep)) {
      rawStart = specialStart;
    } else if (firstSep !== -1) {
      rawStart = firstSep + 3;
    } else {
      return cleaned;
    }
  }
  let out = '';
  let emitted = 0;
  while (rawStart !== -1) {
    let authStart = rawStart;
    while (
      authStart < len &&
      (cleaned.charCodeAt(authStart) === 0x2f /* / */ || cleaned.charCodeAt(authStart) === 0x5c /* \ */)
    ) {
      authStart++;
    }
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
      } else if (code === 0x2f /* / */ || code === 0x5c /* \ */) {
        break;
      }
      p++;
    }
    if (lastAt >= authStart) {
      out += cleaned.slice(emitted, authStart);
      emitted = lastAt + 1;
    }
    const nextSep = cleaned.indexOf('://', p);
    rawStart = nextSep === -1 ? -1 : nextSep + 3;
  }
  return emitted === 0 ? cleaned : out + cleaned.slice(emitted);
}

/** Strip credentials, query string, and fragment from a URL before including it in errors. */
export function redactUrl(raw: string): string {
  if (!raw) return '';
  const cleaned = stripQueryAndFragment(raw);
  const schemeIdx = cleaned.indexOf('://');
  if (schemeIdx === 0 || (schemeIdx > 0 && cleaned.indexOf('://', schemeIdx + 3) !== -1)) {
    return stripAuthorityUserinfo(cleaned);
  }
  try {
    const parsed = new URL(raw);
    const scheme = parsed.protocol.endsWith(':') ? parsed.protocol.slice(0, -1) : parsed.protocol;
    const matchesSchemeSep = schemeIdx > 0 && scheme.length === schemeIdx;
    const matchesWhatwgNoSep =
      schemeIdx === -1 && cleaned.slice(0, scheme.length + 1).toLowerCase() === `${scheme.toLowerCase()}:`;
    if (
      (matchesSchemeSep || matchesWhatwgNoSep) &&
      parsed.host !== '' &&
      !parsed.host.includes('://') &&
      !parsed.pathname.includes('://')
    ) {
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
      let serialized = parsed.toString();
      let afterScheme = scheme.length + 1;
      while (
        afterScheme < cleaned.length &&
        (cleaned.charCodeAt(afterScheme) === 0x2f /* / */ || cleaned.charCodeAt(afterScheme) === 0x5c /* \ */)
      ) {
        afterScheme++;
      }
      if (
        serialized.endsWith('/') &&
        cleaned.indexOf('/', afterScheme) === -1 &&
        cleaned.indexOf('\\', afterScheme) === -1
      ) {
        serialized = serialized.slice(0, -1);
      }
      return serialized;
    }
  } catch {
    // Fall through to string-based fallback below.
  }
  return stripAuthorityUserinfo(cleaned);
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

function isHardUrlDelimiter(code: number): boolean {
  return code <= 0x20 || code === 0x22 /* " */ || code === 0x3c /* < */ || code === 0x3e /* > */;
}

function isUrlDelimiter(code: number): boolean {
  return isHardUrlDelimiter(code) || code === 0x27 /* ' */ || code === 0x28 /* ( */ || code === 0x29 /* ) */;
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

function isRawUrlSubpathStop(code: number, stopOnSingleQuote: boolean): boolean {
  return (
    code <= 0x20 ||
    code === 0x22 /* " */ ||
    code === 0x2c /* , */ ||
    code === 0x3b /* ; */ ||
    code === 0x3c /* < */ ||
    code === 0x3e /* > */ ||
    (stopOnSingleQuote && code === 0x27) /* ' */
  );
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
    let nextIdx = -1;
    let hasNextIdx = false;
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
      const stopOnSingleQuote = idx > 0 && message.charCodeAt(idx - 1) === 0x27; /* ' */
      let scanLimit = len;
      if (end < len) {
        nextIdx = message.indexOf(rawUrl, end);
        if (nextIdx !== -1) {
          scanLimit = nextIdx;
        }
        hasNextIdx = true;
      }
      let p = end;
      let qf = -1;
      while (p < scanLimit) {
        const c = message.charCodeAt(p);
        if (c === 0x3f /* ? */ || c === 0x23 /* # */) {
          qf = p;
          break;
        }
        if (
          isRawUrlSubpathStop(c, stopOnSingleQuote) ||
          (c === 0x3a /* : */ &&
            p + 2 < len &&
            message.charCodeAt(p + 1) === 0x2f /* / */ &&
            message.charCodeAt(p + 2) === 0x2f) /* / */
        ) {
          break;
        }
        p++;
      }
      if (qf !== -1) {
        let qEnd = qf;
        while (qEnd < len && !isUrlDelimiter(message.charCodeAt(qEnd))) {
          qEnd++;
        }
        out += message.slice(pos, idx) + cleanRaw + message.slice(end, qf);
        pos = qEnd;
      } else {
        out += message.slice(pos, idx) + cleanRaw;
        pos = end;
      }
    } else {
      out += message.slice(pos, idx) + cleanRaw;
      pos = end;
    }
    if (pos >= len) break;
    if (hasNextIdx) {
      if (nextIdx === -1) break;
      if (nextIdx >= pos) {
        idx = nextIdx;
        continue;
      }
    }
    idx = message.indexOf(rawUrl, pos);
  }
  return out + message.slice(pos);
}

const MAX_REDACTION_UNITS = 65536;

function capRedactionInput(s: string): string {
  if (s.length <= MAX_REDACTION_UNITS) return s;
  let cut = 0;
  for (let i = MAX_REDACTION_UNITS - 1; i >= 0; i--) {
    if (isHardUrlDelimiter(s.charCodeAt(i))) {
      cut = i + 1;
      break;
    }
  }
  return `${s.slice(0, cut)} [truncated ${s.length - cut} bytes]`;
}

interface UrlSepMatch {
  sep: number;
  sepLen: number;
  isProtoRel: boolean;
}

class UrlScan {
  readonly s: string;
  private sepFrom = -1;
  private sepAt = -1;
  private colonFrom = -1;
  private colonAt = -1;
  private dblFrom = -1;
  private dblAt = -1;
  private runFrom = -1;
  private runEnd = -1;
  private atBelow: Int32Array = new Int32Array(0);
  private parenTo: Int32Array = new Int32Array(0);
  steps = 0;

  constructor(s: string) {
    this.s = s;
  }

  schemeSep(from: number): number {
    if (from >= this.s.length) return -1;
    if (this.sepFrom >= 0 && from >= this.sepFrom && (this.sepAt < 0 || from <= this.sepAt)) {
      this.steps++;
      return this.sepAt;
    }
    const idx = this.s.indexOf('://', from);
    this.sepFrom = from;
    this.sepAt = idx;
    this.steps += idx < 0 ? this.s.length - from : idx - from + 3;
    return idx;
  }

  nextColon(from: number): number {
    if (from >= this.s.length) return -1;
    if (this.colonFrom >= 0 && from >= this.colonFrom && (this.colonAt < 0 || from <= this.colonAt)) {
      this.steps++;
      return this.colonAt;
    }
    const idx = this.s.indexOf(':', from);
    this.colonFrom = from;
    this.colonAt = idx;
    this.steps += idx < 0 ? this.s.length - from : idx - from + 1;
    return idx;
  }

  nextProtoRel(searchFrom: number, limit: number): number {
    if (searchFrom >= limit) return -1;
    if (this.dblFrom >= 0 && searchFrom >= this.dblFrom && (this.dblAt < 0 || searchFrom <= this.dblAt)) {
      this.steps++;
      return this.dblAt >= 0 && this.dblAt < limit ? this.dblAt : -1;
    }
    const s = this.s;
    const len = s.length;
    let search = searchFrom;
    while (search < len) {
      this.steps++;
      const j = s.indexOf('//', search);
      if (j === -1) {
        this.steps += len - search;
        this.dblFrom = searchFrom;
        this.dblAt = -1;
        return -1;
      }
      this.steps += j - search + 2;
      const prev = j > 0 ? s.charCodeAt(j - 1) : -1;
      const validBoundary =
        j === 0 ||
        (prev !== 0x3a /* : */ && prev !== 0x2f /* / */ && (isUrlDelimiter(prev) || isAdjacentUrlBoundary(prev)));
      if (validBoundary) {
        let k = j + 2;
        while (k < len && s.charCodeAt(k) === 0x2f /* / */) {
          this.steps++;
          k++;
        }
        if (k < len && !isHardUrlDelimiter(s.charCodeAt(k))) {
          this.dblFrom = searchFrom;
          this.dblAt = j;
          return j < limit ? j : -1;
        }
      }
      search = j + 2;
    }
    this.dblFrom = searchFrom;
    this.dblAt = -1;
    return -1;
  }

  /** Assumes parenDepth === 0 at entry: redactMessageUrls calls it once per token before updating parenDepth. */
  authorityLastAt(from: number, openWrapper: number): number {
    if (from < this.runFrom || from >= this.runEnd) {
      const s = this.s;
      const len = s.length;
      const runFrom = from;
      let k = from;
      while (k < len) {
        if (
          s.charCodeAt(k) === 0x3a /* : */ &&
          k + 2 < len &&
          s.charCodeAt(k + 1) === 0x2f /* / */ &&
          s.charCodeAt(k + 2) === 0x2f /* / */
        ) {
          k += 3;
          this.steps++;
          continue;
        }
        const c = s.charCodeAt(k);
        if (
          isHardUrlDelimiter(c) ||
          c === 0x2f /* / */ ||
          c === 0x5c /* \ */ ||
          c === 0x3f /* ? */ ||
          c === 0x23 /* # */
        ) {
          break;
        }
        this.steps++;
        k++;
      }
      const runEnd = k;
      const runLen = runEnd - runFrom;
      const atBelow = new Int32Array(runLen + 1);
      const parenTo = new Int32Array(runLen + 1);
      atBelow[0] = -1;
      let lastAt = -1;
      for (let i = runFrom; i < runEnd; ) {
        this.steps++;
        if (
          s.charCodeAt(i) === 0x3a /* : */ &&
          i + 2 < len &&
          s.charCodeAt(i + 1) === 0x2f /* / */ &&
          s.charCodeAt(i + 2) === 0x2f /* / */
        ) {
          const idx = i - runFrom;
          atBelow[idx + 1] = lastAt;
          atBelow[idx + 2] = lastAt;
          atBelow[idx + 3] = lastAt;
          i += 3;
          continue;
        }
        if (s.charCodeAt(i) === 0x40 /* @ */) {
          lastAt = i;
        }
        atBelow[i - runFrom + 1] = lastAt;
        i++;
      }
      parenTo[runLen] = runEnd;
      for (let idx = runLen - 1; idx >= 0; idx--) {
        this.steps++;
        const c = s.charCodeAt(runFrom + idx);
        if (c === 0x29 /* ) */) {
          parenTo[idx] = runFrom + idx;
        } else if (c === 0x28 /* ( */) {
          const m = parenTo[idx + 1];
          parenTo[idx] = m >= runEnd ? runEnd : parenTo[m + 1 - runFrom];
        } else {
          parenTo[idx] = parenTo[idx + 1];
        }
      }
      this.runFrom = runFrom;
      this.runEnd = runEnd;
      this.atBelow = atBelow;
      this.parenTo = parenTo;
    } else {
      this.steps++;
    }

    let stop = this.runEnd;
    if (openWrapper === 0x28 /* ( */) {
      stop = this.parenTo[from - this.runFrom];
    } else if (openWrapper === 0x27 /* ' */) {
      for (let k = from; k < this.runEnd; k++) {
        this.steps++;
        if (this.s.charCodeAt(k) === 0x27 /* ' */) {
          stop = k;
          break;
        }
      }
    }
    const lastAt = this.atBelow[stop - this.runFrom];
    return lastAt < from ? -1 : lastAt;
  }
}

function findNextUrlSep(sc: UrlScan, from: number, floor: number): UrlSepMatch | null {
  const s = sc.s;
  const len = s.length;
  if (from >= len) return null;
  const schemeSep = sc.schemeSep(from);
  let best: UrlSepMatch | null = schemeSep !== -1 ? { sep: schemeSep, sepLen: 3, isProtoRel: false } : null;
  let limit = best ? best.sep : len;

  // Check standalone protocol-relative "//" before limit.
  let foundProtoRel = false;
  if (from < limit && from + 1 < len && s.charCodeAt(from) === 0x2f /* / */ && s.charCodeAt(from + 1) === 0x2f) {
    const prev = from > 0 ? s.charCodeAt(from - 1) : -1;
    const validBoundary =
      from === 0 ||
      (prev !== 0x3a /* : */ &&
        prev !== 0x2f /* / */ &&
        (from === floor || isUrlDelimiter(prev) || isAdjacentUrlBoundary(prev)));
    if (validBoundary) {
      let k = from + 2;
      while (k < len && s.charCodeAt(k) === 0x2f /* / */) {
        sc.steps++;
        k++;
      }
      if (k < len && !isHardUrlDelimiter(s.charCodeAt(k))) {
        best = { sep: from, sepLen: 2, isProtoRel: true };
        limit = from;
        foundProtoRel = true;
      }
    }
  }
  if (!foundProtoRel) {
    const j = sc.nextProtoRel(from + 1, limit);
    if (j !== -1) {
      best = { sep: j, sepLen: 2, isProtoRel: true };
      limit = j;
    }
  }

  // Check WHATWG special schemes followed by ":/" or ":\" before limit.
  let search = from;
  while (search < limit) {
    sc.steps++;
    const c = sc.nextColon(search);
    if (c === -1 || c >= limit) break;
    if (c + 1 < len) {
      const next = s.charCodeAt(c + 1);
      if (
        (next === 0x2f /* / */ || next === 0x5c /* \ */) &&
        !(next === 0x2f && c + 2 < len && s.charCodeAt(c + 2) === 0x2f)
      ) {
        const specialStart = findWhatwgSpecialSchemeStart(s, c, floor);
        if (specialStart !== -1) {
          let k = c + 1;
          while (k < len && (s.charCodeAt(k) === 0x2f /* / */ || s.charCodeAt(k) === 0x5c /* \ */)) {
            sc.steps++;
            k++;
          }
          if (k < len && !isHardUrlDelimiter(s.charCodeAt(k))) {
            return { sep: c, sepLen: 2, isProtoRel: false };
          }
        }
      }
    }
    search = c + 1;
  }
  return best;
}

/** Redact any embedded URLs (including non-HTTP proxy schemes) in an error message in O(n) time. */
export function redactMessageUrls(message: string, rawUrl?: string): string {
  return redactMessageUrlsCounted(message, rawUrl).text;
}

export function redactMessageUrlsCounted(message: string, rawUrl?: string): { text: string; steps: number } {
  if (!message) return { text: message, steps: 0 };
  let out = capRedactionInput(message);
  if (rawUrl) {
    const cleanRaw = redactUrl(rawUrl);
    if (cleanRaw !== rawUrl || hasUrlDelimiter(rawUrl)) {
      out = replaceRawUrl(out, rawUrl, cleanRaw);
    }
  }
  const sc = new UrlScan(out);
  let match: UrlSepMatch | null = findNextUrlSep(sc, 0, 0);
  if (!match) return { text: out, steps: sc.steps };
  let result = '';
  let emitted = 0;
  let floor = 0;
  const len = out.length;
  while (match !== null) {
    sc.steps++;
    const current: UrlSepMatch = match;
    const sep: number = current.sep;
    const sepLen: number = current.sepLen;
    const isProtoRel: boolean = current.isProtoRel;
    let rawSchemeStart = sep;
    let schemeStart = sep;
    if (!isProtoRel) {
      while (rawSchemeStart > floor && isSchemeChar(out.charCodeAt(rawSchemeStart - 1))) {
        sc.steps++;
        rawSchemeStart--;
      }
      schemeStart = rawSchemeStart;
      while (schemeStart < sep && !isAsciiAlpha(out.charCodeAt(schemeStart))) {
        sc.steps++;
        schemeStart++;
      }
    }
    const prevWrapper = rawSchemeStart > 0 ? out.charCodeAt(rawSchemeStart - 1) : 0;
    const openWrapper = prevWrapper === 0x28 /* ( */ || prevWrapper === 0x27 /* ' */ ? prevWrapper : 0;
    let authStart = sep + sepLen;
    while (
      authStart < len &&
      (out.charCodeAt(authStart) === 0x2f /* / */ || out.charCodeAt(authStart) === 0x5c /* \ */)
    ) {
      sc.steps++;
      authStart++;
    }
    let curNext: UrlSepMatch | null = findNextUrlSep(sc, authStart, authStart);
    let urlEnd = authStart;
    let hasQueryOrFragment = false;
    let hasSlash = false;
    let hasAt = false;
    let inBrackets = false;
    let colonIdx = -1;
    let firstNonDigitAfterColon = -1;
    let parenDepth = 0;
    let authorityLastAt = -2;
    while (urlEnd < len) {
      sc.steps++;
      const code = out.charCodeAt(urlEnd);
      if (isUrlDelimiter(code)) {
        if (isHardUrlDelimiter(code) || hasSlash || hasQueryOrFragment) {
          break;
        }
        if (code === 0x27 /* ' */ && openWrapper === 0x27) {
          break;
        }
        if (code === 0x29 /* ) */ && openWrapper === 0x28 && parenDepth === 0) {
          break;
        }
        if (authorityLastAt === -2) {
          authorityLastAt = sc.authorityLastAt(urlEnd, openWrapper);
        }
        if (urlEnd >= authorityLastAt) {
          break;
        }
        if (code === 0x28 /* ( */) {
          parenDepth++;
        } else if (code === 0x29 /* ) */ && parenDepth > 0) {
          parenDepth--;
        }
        urlEnd++;
        continue;
      }
      if (code === 0x3f /* ? */ || code === 0x23 /* # */) {
        hasQueryOrFragment = true;
      }
      if (!hasQueryOrFragment && curNext !== null && urlEnd === curNext.sep) {
        let nextSchemeStart = curNext.sep;
        if (!curNext.isProtoRel) {
          while (nextSchemeStart > authStart && isSchemeChar(out.charCodeAt(nextSchemeStart - 1))) {
            sc.steps++;
            nextSchemeStart--;
          }
          while (nextSchemeStart < curNext.sep && !isAsciiAlpha(out.charCodeAt(nextSchemeStart))) {
            sc.steps++;
            nextSchemeStart++;
          }
        }
        let canSplit = false;
        let splitEnd = nextSchemeStart;
        if (curNext.isProtoRel || nextSchemeStart < curNext.sep) {
          if (nextSchemeStart === authStart) {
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
              if (canSplit && boundaryCode !== 0x2f /* / */ && boundaryIdx > authStart) {
                splitEnd = boundaryIdx;
              }
            }
          }
        }
        if (canSplit) {
          urlEnd = splitEnd;
          break;
        }
        if (!hasSlash && !hasAt && colonIdx !== -1 && firstNonDigitAfterColon === -1) {
          firstNonDigitAfterColon = urlEnd;
        }
        urlEnd += curNext.sepLen;
        curNext = findNextUrlSep(sc, curNext.sep + curNext.sepLen, authStart);
        continue;
      }
      if (!hasSlash) {
        if (code === 0x2f /* / */ || code === 0x5c /* \ */) {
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
    if (urlEnd > authStart) {
      const rawSeg = out.slice(schemeStart, urlEnd);
      const cleanSeg = redactUrl(rawSeg);
      if (cleanSeg !== rawSeg) {
        result += out.slice(emitted, schemeStart) + cleanSeg;
        emitted = urlEnd;
      }
      floor = urlEnd;
      match = curNext !== null && curNext.sep >= urlEnd ? curNext : findNextUrlSep(sc, urlEnd, floor);
      continue;
    }
    match = curNext;
  }
  return { text: emitted === 0 ? out : result + out.slice(emitted), steps: sc.steps };
}

interface SafeReadResult {
  ok: boolean;
  value: unknown;
}

function safeReadProp(obj: object, key: PropertyKey): SafeReadResult {
  try {
    return { ok: true, value: (obj as Record<PropertyKey, unknown>)[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeHasProp(obj: object, key: PropertyKey): boolean {
  try {
    return key in obj;
  } catch {
    return false;
  }
}

function safeObjectTag(value: object): string {
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '';
  }
}

function safeOwnKeys(obj: object): PropertyKey[] | null {
  try {
    return [...Object.getOwnPropertyNames(obj), ...Object.getOwnPropertySymbols(obj)];
  } catch {
    return null;
  }
}

function safeOwnStringNames(obj: object): string[] | null {
  try {
    return Object.getOwnPropertyNames(obj);
  } catch {
    return null;
  }
}

function safeIsEnumerable(obj: object, key: PropertyKey): boolean {
  try {
    return Object.prototype.propertyIsEnumerable.call(obj, key);
  } catch {
    return true;
  }
}

function isUrlLike(value: unknown): value is URL {
  if (value instanceof URL) return true;
  if (typeof value !== 'object' || value === null) return false;
  return safeObjectTag(value) === '[object URL]';
}

function isBoxedString(value: unknown): value is object {
  if (value instanceof String) return true;
  if (typeof value !== 'object' || value === null) return false;
  return safeObjectTag(value) === '[object String]';
}

function unboxString(value: object): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: String.prototype.valueOf.call(value) };
  } catch {
    return { ok: false };
  }
}

function isNativeOrCrossRealmError(value: unknown): value is Error {
  if (value instanceof Error) return true;
  if (typeof value !== 'object' || value === null) return false;
  const tag = safeObjectTag(value);
  return tag === '[object Error]' || tag === '[object DOMException]';
}

function isErrorLike(value: unknown): value is Error {
  if (isNativeOrCrossRealmError(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const nameRead = safeReadProp(value, 'name');
  const msgRead = safeReadProp(value, 'message');
  return nameRead.ok && typeof nameRead.value === 'string' && msgRead.ok && typeof msgRead.value === 'string';
}

function redactUrlOrValue(value: unknown, rawUrl: string): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const clean = redactMessageUrls(redactUrl(value), rawUrl);
    return { value: clean, changed: clean !== value };
  }
  if (isUrlLike(value)) {
    let raw: string;
    try {
      raw = String(value);
    } catch {
      return { value: '[redacted]', changed: true };
    }
    const clean = redactMessageUrls(redactUrl(raw), rawUrl);
    if (clean === raw) return { value, changed: false };
    try {
      return { value: new URL(clean), changed: true };
    } catch {
      return { value: clean, changed: true };
    }
  }
  return { value, changed: false };
}

let cachedBuiltInHeadersSymbols: Set<symbol> | null = null;
let cachedBuiltInRequestSymbols: Set<symbol> | null = null;
let cachedBuiltInResponseSymbols: Set<symbol> | null = null;

function getBuiltInWebSymbols(kind: 'headers' | 'request' | 'response'): Set<symbol> {
  if (kind === 'headers') {
    if (cachedBuiltInHeadersSymbols === null) {
      cachedBuiltInHeadersSymbols = new Set<symbol>();
      try {
        if (typeof Headers !== 'undefined') {
          for (const sym of Object.getOwnPropertySymbols(new Headers())) {
            cachedBuiltInHeadersSymbols.add(sym);
          }
        }
      } catch {
        // Ignore runtimes without constructible Headers.
      }
    }
    return cachedBuiltInHeadersSymbols;
  }
  if (kind === 'request') {
    if (cachedBuiltInRequestSymbols === null) {
      cachedBuiltInRequestSymbols = new Set<symbol>();
      try {
        if (typeof Request !== 'undefined') {
          for (const sym of Object.getOwnPropertySymbols(new Request('https://example.invalid/'))) {
            cachedBuiltInRequestSymbols.add(sym);
          }
        }
      } catch {
        // Ignore runtimes without constructible Request.
      }
    }
    return cachedBuiltInRequestSymbols;
  }
  if (cachedBuiltInResponseSymbols === null) {
    cachedBuiltInResponseSymbols = new Set<symbol>();
    try {
      if (typeof Response !== 'undefined') {
        for (const sym of Object.getOwnPropertySymbols(new Response(null))) {
          cachedBuiltInResponseSymbols.add(sym);
        }
      }
    } catch {
      // Ignore runtimes without constructible Response.
    }
  }
  return cachedBuiltInResponseSymbols;
}

const MAX_SANITIZE_DEPTH = 16;

interface SanitizedResult {
  value: unknown;
  changed: boolean;
  cyclic?: boolean;
}

interface ExtraPropEntry {
  value: unknown;
  enumerable: boolean;
}

function applyExtraProps(target: Record<PropertyKey, unknown>, entries: Map<PropertyKey, ExtraPropEntry>): void {
  for (const [key, entry] of entries) {
    try {
      if (entry.enumerable) {
        target[key] = entry.value;
      } else {
        Object.defineProperty(target, key, {
          value: entry.value,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
    } catch {
      // Ignore read-only or non-configurable built-in slots on rebuilt objects.
    }
  }
}

function sanitizeOwnExtraProps(
  obj: object,
  skipKeys: Set<PropertyKey>,
  includeSymbols: boolean,
  rawUrl: string,
  inProgress: Set<object>,
  memo: Map<object, SanitizedResult>,
  depth: number,
  skipPredicate?: (key: PropertyKey) => boolean,
): { changed: boolean; values: Map<PropertyKey, ExtraPropEntry> } {
  const keys = includeSymbols ? safeOwnKeys(obj) : safeOwnStringNames(obj);
  const values = new Map<PropertyKey, ExtraPropEntry>();
  if (keys === null) {
    return { changed: true, values };
  }
  let changed = false;
  for (const key of keys) {
    if (skipKeys.has(key) || (skipPredicate && skipPredicate(key))) continue;
    const read = safeReadProp(obj, key);
    if (!read.ok) {
      changed = true;
      continue;
    }
    const val = read.value;
    const enumerable = safeIsEnumerable(obj, key);
    if ((key === 'input' || key === 'url') && (typeof val === 'string' || isUrlLike(val) || isBoxedString(val))) {
      const res = sanitizeUrlFieldValue(val, rawUrl, inProgress, memo, depth + 1);
      if (res.changed) changed = true;
      if (!res.cyclic) values.set(key, { value: res.value, enumerable });
      continue;
    }
    const sub = sanitizeUnknownCause(val, rawUrl, inProgress, memo, depth + 1);
    if (sub.changed) {
      changed = true;
      if (sub.cyclic) continue;
      values.set(key, { value: sub.value, enumerable });
    } else {
      values.set(key, { value: val, enumerable });
    }
  }
  return { changed, values };
}

function sanitizeBoxedString(
  obj: object,
  raw: string,
  asUrl: boolean,
  rawUrl: string,
  inProgress: Set<object>,
  memo: Map<object, SanitizedResult>,
  depth: number,
): SanitizedResult {
  if (inProgress.has(obj)) return { value: undefined, changed: true, cyclic: true };
  if (!asUrl) {
    const cached = memo.get(obj);
    if (cached) return cached;
  }
  if (depth >= MAX_SANITIZE_DEPTH) return { value: '[redacted]', changed: true };
  inProgress.add(obj);
  try {
    const clean = asUrl ? redactMessageUrls(redactUrl(raw), rawUrl) : redactMessageUrls(raw, rawUrl);
    const extra = sanitizeOwnExtraProps(
      obj,
      new Set<PropertyKey>(['length']),
      true,
      rawUrl,
      inProgress,
      memo,
      depth,
      (key) => isArrayIndexKey(key, raw.length),
    );
    const changed = clean !== raw || extra.changed;
    if (!changed) {
      const res: SanitizedResult = { value: obj, changed: false };
      if (!asUrl) memo.set(obj, res);
      return res;
    }
    const next = new String(clean);
    applyExtraProps(next as unknown as Record<PropertyKey, unknown>, extra.values);
    const res: SanitizedResult = { value: next, changed: true };
    if (!asUrl) memo.set(obj, res);
    return res;
  } finally {
    inProgress.delete(obj);
  }
}

function sanitizeUrlFieldValue(
  val: unknown,
  rawUrl: string,
  inProgress: Set<object>,
  memo: Map<object, SanitizedResult>,
  depth: number,
): SanitizedResult {
  if (typeof val === 'string' || isUrlLike(val)) {
    return redactUrlOrValue(val, rawUrl);
  }
  if (isBoxedString(val)) {
    const unboxed = unboxString(val);
    if (unboxed.ok) {
      return sanitizeBoxedString(val, unboxed.value, true, rawUrl, inProgress, memo, depth);
    }
  }
  return sanitizeUnknownCause(val, rawUrl, inProgress, memo, depth);
}

function isArrayIndexKey(key: PropertyKey, len: number): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < len && String(n) === key;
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
      const len = cause.length;
      for (let i = 0; i < len; i++) {
        const read = safeReadProp(cause, i);
        if (!read.ok) {
          changed = true;
          continue;
        }
        const sub = sanitizeUnknownCause(read.value, rawUrl, inProgress, memo, depth + 1);
        if (sub.changed) changed = true;
        if (!sub.cyclic) next.push(sub.value);
      }
      const own = safeOwnKeys(cause);
      const extraValues = new Map<PropertyKey, ExtraPropEntry>();
      if (own === null) {
        changed = true;
      } else {
        for (const key of own) {
          if (key === 'length' || isArrayIndexKey(key, len)) continue;
          const read = safeReadProp(cause, key);
          if (!read.ok) {
            changed = true;
            continue;
          }
          const sub = sanitizeUnknownCause(read.value, rawUrl, inProgress, memo, depth + 1);
          if (sub.changed) {
            changed = true;
            if (!sub.cyclic) extraValues.set(key, { value: sub.value, enumerable: safeIsEnumerable(cause, key) });
          } else {
            extraValues.set(key, { value: read.value, enumerable: safeIsEnumerable(cause, key) });
          }
        }
      }
      if (!changed) {
        const res: SanitizedResult = { value: cause, changed: false };
        memo.set(cause, res);
        return res;
      }
      applyExtraProps(next as unknown as Record<PropertyKey, unknown>, extraValues);
      const res: SanitizedResult = { value: next, changed: true };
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
    const tag = safeObjectTag(cause);

    if (isBoxedString(cause)) {
      const unboxed = unboxString(cause);
      if (unboxed.ok) {
        return sanitizeBoxedString(cause, unboxed.value, false, rawUrl, inProgress, memo, depth);
      }
    }

    if ((typeof URLSearchParams !== 'undefined' && cause instanceof URLSearchParams) || tag === '[object URLSearchParams]') {
      inProgress.add(cause);
      try {
        let changed = false;
        const entries: Array<[string, string]> = [];
        try {
          for (const [k, v] of (cause as URLSearchParams).entries()) {
            const cleanK = redactMessageUrls(k, rawUrl);
            const cleanV = redactMessageUrls(v, rawUrl);
            if (cleanK !== k || cleanV !== v) changed = true;
            entries.push([cleanK, cleanV]);
          }
        } catch {
          changed = true;
        }
        const extra = sanitizeOwnExtraProps(cause, new Set<PropertyKey>(), true, rawUrl, inProgress, memo, depth);
        if (extra.changed) changed = true;
        if (!changed) {
          const res: SanitizedResult = { value: cause, changed: false };
          memo.set(cause, res);
          return res;
        }
        let next: unknown;
        try {
          const nextParams = new URLSearchParams(entries);
          applyExtraProps(nextParams as unknown as Record<PropertyKey, unknown>, extra.values);
          next = nextParams;
        } catch {
          const plain: Record<PropertyKey, unknown> = {};
          for (const [k, v] of entries) {
            plain[k] = v;
          }
          applyExtraProps(plain, extra.values);
          next = plain;
        }
        const res: SanitizedResult = { value: next, changed: true };
        memo.set(cause, res);
        return res;
      } finally {
        inProgress.delete(cause);
      }
    }

    if (cause instanceof Map || tag === '[object Map]') {
      inProgress.add(cause);
      try {
        let changed = false;
        const nextMap = new Map<unknown, unknown>();
        try {
          for (const [k, v] of (cause as Map<unknown, unknown>).entries()) {
            const subK = sanitizeUnknownCause(k, rawUrl, inProgress, memo, depth + 1);
            const subV =
              (k === 'input' || k === 'url') && (typeof v === 'string' || isUrlLike(v) || isBoxedString(v))
                ? sanitizeUrlFieldValue(v, rawUrl, inProgress, memo, depth + 1)
                : sanitizeUnknownCause(v, rawUrl, inProgress, memo, depth + 1);
            if (subK.changed || subV.changed) changed = true;
            if (subK.cyclic || (subV as SanitizedResult).cyclic) {
              changed = true;
              continue;
            }
            nextMap.set(subK.value, subV.value);
          }
        } catch {
          changed = true;
        }
        const extra = sanitizeOwnExtraProps(cause, new Set<PropertyKey>(), true, rawUrl, inProgress, memo, depth);
        if (extra.changed) changed = true;
        if (!changed) {
          const res: SanitizedResult = { value: cause, changed: false };
          memo.set(cause, res);
          return res;
        }
        applyExtraProps(nextMap as unknown as Record<PropertyKey, unknown>, extra.values);
        const res: SanitizedResult = { value: nextMap, changed: true };
        memo.set(cause, res);
        return res;
      } finally {
        inProgress.delete(cause);
      }
    }

    if (cause instanceof Set || tag === '[object Set]') {
      inProgress.add(cause);
      try {
        let changed = false;
        const nextSet = new Set<unknown>();
        try {
          for (const item of (cause as Set<unknown>).values()) {
            const sub = sanitizeUnknownCause(item, rawUrl, inProgress, memo, depth + 1);
            if (sub.changed) changed = true;
            if (!sub.cyclic) nextSet.add(sub.value);
          }
        } catch {
          changed = true;
        }
        const extra = sanitizeOwnExtraProps(cause, new Set<PropertyKey>(), true, rawUrl, inProgress, memo, depth);
        if (extra.changed) changed = true;
        if (!changed) {
          const res: SanitizedResult = { value: cause, changed: false };
          memo.set(cause, res);
          return res;
        }
        applyExtraProps(nextSet as unknown as Record<PropertyKey, unknown>, extra.values);
        const res: SanitizedResult = { value: nextSet, changed: true };
        memo.set(cause, res);
        return res;
      } finally {
        inProgress.delete(cause);
      }
    }

    if ((typeof Headers !== 'undefined' && cause instanceof Headers) || tag === '[object Headers]') {
      inProgress.add(cause);
      try {
        let changed = false;
        const entries: Array<[string, string]> = [];
        try {
          for (const [k, v] of (cause as Headers).entries()) {
            const cleanK = redactMessageUrls(k, rawUrl);
            const cleanV = redactMessageUrls(v, rawUrl);
            if (cleanK !== k || cleanV !== v) changed = true;
            entries.push([cleanK, cleanV]);
          }
        } catch {
          changed = true;
        }
        const extra = sanitizeOwnExtraProps(
          cause,
          new Set<PropertyKey>(getBuiltInWebSymbols('headers')),
          true,
          rawUrl,
          inProgress,
          memo,
          depth,
        );
        if (extra.changed) changed = true;
        if (!changed) {
          const res: SanitizedResult = { value: cause, changed: false };
          memo.set(cause, res);
          return res;
        }
        let next: unknown;
        try {
          const nextHeaders = new Headers();
          for (const [k, v] of entries) {
            nextHeaders.append(k, v);
          }
          applyExtraProps(nextHeaders as unknown as Record<PropertyKey, unknown>, extra.values);
          next = nextHeaders;
        } catch {
          const plain: Record<PropertyKey, unknown> = {};
          for (const [k, v] of entries) {
            plain[k] = v;
          }
          applyExtraProps(plain, extra.values);
          next = plain;
        }
        const res: SanitizedResult = { value: next, changed: true };
        memo.set(cause, res);
        return res;
      } finally {
        inProgress.delete(cause);
      }
    }

    if ((typeof Request !== 'undefined' && cause instanceof Request) || tag === '[object Request]') {
      inProgress.add(cause);
      try {
        let changed = false;
        const urlRead = safeReadProp(cause, 'url');
        let cleanUrl = '';
        if (!urlRead.ok) {
          changed = true;
        } else if (typeof urlRead.value === 'string') {
          const r = redactUrlOrValue(urlRead.value, rawUrl);
          cleanUrl = String(r.value);
          if (r.changed) changed = true;
        } else if (urlRead.value !== undefined) {
          changed = true;
        }
        const methodRead = safeReadProp(cause, 'method');
        const method = methodRead.ok && typeof methodRead.value === 'string' ? methodRead.value : 'GET';
        if (!methodRead.ok) changed = true;
        const headersRead = safeReadProp(cause, 'headers');
        let cleanHeaders: unknown = undefined;
        if (!headersRead.ok) {
          changed = true;
        } else if (headersRead.value !== undefined) {
          const sub = sanitizeUnknownCause(headersRead.value, rawUrl, inProgress, memo, depth + 1);
          if (sub.changed) changed = true;
          cleanHeaders = sub.cyclic ? undefined : sub.value;
        }
        const referrerRead = safeReadProp(cause, 'referrer');
        let cleanReferrer: string | undefined = undefined;
        if (!referrerRead.ok) {
          changed = true;
        } else if (typeof referrerRead.value === 'string' && referrerRead.value !== '' && referrerRead.value !== 'about:client') {
          const refRes = redactUrlOrValue(referrerRead.value, rawUrl);
          cleanReferrer = String(refRes.value);
          if (refRes.changed) changed = true;
        }
        const extra = sanitizeOwnExtraProps(
          cause,
          new Set<PropertyKey>(['url', 'method', 'headers', 'referrer', ...getBuiltInWebSymbols('request')]),
          true,
          rawUrl,
          inProgress,
          memo,
          depth,
        );
        if (extra.changed) changed = true;
        if (!changed) {
          const res: SanitizedResult = { value: cause, changed: false };
          memo.set(cause, res);
          return res;
        }
        let next: unknown;
        try {
          const init: RequestInit = { method };
          if (typeof Headers !== 'undefined' && cleanHeaders instanceof Headers) {
            init.headers = cleanHeaders;
          }
          if (cleanReferrer !== undefined) {
            init.referrer = cleanReferrer;
          }
          const nextReq = new Request(cleanUrl, init);
          applyExtraProps(nextReq as unknown as Record<PropertyKey, unknown>, extra.values);
          next = nextReq;
        } catch {
          const plain: Record<PropertyKey, unknown> = { url: cleanUrl, method };
          if (cleanHeaders !== undefined) plain.headers = cleanHeaders;
          if (cleanReferrer !== undefined) plain.referrer = cleanReferrer;
          applyExtraProps(plain, extra.values);
          next = plain;
        }
        const res: SanitizedResult = { value: next, changed: true };
        memo.set(cause, res);
        return res;
      } finally {
        inProgress.delete(cause);
      }
    }

    if ((typeof Response !== 'undefined' && cause instanceof Response) || tag === '[object Response]') {
      inProgress.add(cause);
      try {
        let changed = false;
        const urlRead = safeReadProp(cause, 'url');
        let cleanUrl = '';
        if (!urlRead.ok) {
          changed = true;
        } else if (typeof urlRead.value === 'string') {
          const r = redactUrlOrValue(urlRead.value, rawUrl);
          cleanUrl = String(r.value);
          if (r.changed) changed = true;
        } else if (urlRead.value !== undefined) {
          changed = true;
        }
        const statusRead = safeReadProp(cause, 'status');
        const status = statusRead.ok && typeof statusRead.value === 'number' ? statusRead.value : 200;
        if (!statusRead.ok) changed = true;
        const statusTextRead = safeReadProp(cause, 'statusText');
        let cleanStatusText = '';
        if (!statusTextRead.ok) {
          changed = true;
        } else if (typeof statusTextRead.value === 'string') {
          cleanStatusText = redactMessageUrls(statusTextRead.value, rawUrl);
          if (cleanStatusText !== statusTextRead.value) changed = true;
        } else if (statusTextRead.value !== undefined) {
          changed = true;
        }
        const headersRead = safeReadProp(cause, 'headers');
        let cleanHeaders: unknown = undefined;
        if (!headersRead.ok) {
          changed = true;
        } else if (headersRead.value !== undefined) {
          const sub = sanitizeUnknownCause(headersRead.value, rawUrl, inProgress, memo, depth + 1);
          if (sub.changed) changed = true;
          cleanHeaders = sub.cyclic ? undefined : sub.value;
        }
        const extra = sanitizeOwnExtraProps(
          cause,
          new Set<PropertyKey>(['url', 'status', 'statusText', 'headers', ...getBuiltInWebSymbols('response')]),
          true,
          rawUrl,
          inProgress,
          memo,
          depth,
        );
        if (extra.changed) changed = true;
        if (!changed) {
          const res: SanitizedResult = { value: cause, changed: false };
          memo.set(cause, res);
          return res;
        }
        let next: unknown;
        try {
          const init: ResponseInit = { status, statusText: cleanStatusText };
          if (typeof Headers !== 'undefined' && cleanHeaders instanceof Headers) {
            init.headers = cleanHeaders;
          }
          const nextRes = new Response(null, init);
          if (cleanUrl !== '') {
            Object.defineProperty(nextRes, 'url', { value: cleanUrl, enumerable: true, configurable: true });
          }
          applyExtraProps(nextRes as unknown as Record<PropertyKey, unknown>, extra.values);
          next = nextRes;
        } catch {
          const plain: Record<PropertyKey, unknown> = { url: cleanUrl, status, statusText: cleanStatusText };
          if (cleanHeaders !== undefined) plain.headers = cleanHeaders;
          applyExtraProps(plain, extra.values);
          next = plain;
        }
        const res: SanitizedResult = { value: next, changed: true };
        memo.set(cause, res);
        return res;
      } finally {
        inProgress.delete(cause);
      }
    }

    inProgress.add(cause);
    try {
      let changed = false;
      const safeValues = new Map<PropertyKey, ExtraPropEntry>();
      const keys = new Set<PropertyKey>();
      const own = safeOwnKeys(cause);
      if (own === null) {
        changed = true;
      } else {
        for (const k of own) {
          keys.add(k);
        }
      }
      for (const special of [
        'input',
        'url',
        'message',
        'stack',
        'cause',
        'errors',
        'request',
        'response',
        'headers',
      ] as const) {
        if (safeHasProp(cause, special)) {
          keys.add(special);
        }
      }
      for (const key of keys) {
        const read = safeReadProp(cause, key);
        if (!read.ok) {
          changed = true;
          continue;
        }
        const val = read.value;
        const isOwn = own !== null && own.includes(key);
        const enumerable = isOwn ? safeIsEnumerable(cause, key) : true;
        if ((key === 'input' || key === 'url') && (typeof val === 'string' || isUrlLike(val) || isBoxedString(val))) {
          const res = sanitizeUrlFieldValue(val, rawUrl, inProgress, memo, depth + 1);
          if (res.changed) changed = true;
          if (!res.cyclic) safeValues.set(key, { value: res.value, enumerable });
          continue;
        }
        const sub = sanitizeUnknownCause(val, rawUrl, inProgress, memo, depth + 1);
        if (sub.changed) {
          changed = true;
          if (!sub.cyclic) {
            safeValues.set(key, { value: sub.value, enumerable });
          }
        } else {
          safeValues.set(key, { value: val, enumerable });
        }
      }
      if (!changed) {
        const res: SanitizedResult = { value: cause, changed: false };
        memo.set(cause, res);
        return res;
      }
      const next: Record<PropertyKey, unknown> = {};
      applyExtraProps(next, safeValues);
      const res: SanitizedResult = { value: next, changed: true };
      memo.set(cause, res);
      return res;
    } finally {
      inProgress.delete(cause);
    }
  }
  return { value: cause, changed: false };
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 /* 0 */ && code <= 0x39 /* 9 */;
}

/** Match V8 (`<ws>at ...`) or SpiderMonkey/JavaScriptCore (`fn@url`) stack frame lines. */
function isStackFrameLine(line: string): boolean {
  const len = line.length;
  if (len === 0) return false;
  let i = 0;
  while (i < len && (line.charCodeAt(i) === 0x20 /* space */ || line.charCodeAt(i) === 0x09 /* \t */)) {
    i++;
  }
  if (i > 0) {
    return line.startsWith('at ', i);
  }
  for (let j = 0; j < len; j++) {
    const code = line.charCodeAt(j);
    if (code === 0x40 /* @ */) {
      return true;
    }
    if (code <= 0x20 || isHardUrlDelimiter(code)) {
      return false;
    }
  }
  return false;
}

/** Redact a single stack line; frame lines keep their trailing `:<line>:<column>[)]` suffix. */
function redactFrameLine(line: string, rawUrl: string): string {
  const hasCr = line.endsWith('\r');
  const body = hasCr ? line.slice(0, -1) : line;
  if (!isStackFrameLine(body)) {
    return redactMessageUrls(line, rawUrl);
  }
  let idx = body.length;
  if (idx > 0 && body.charCodeAt(idx - 1) === 0x29 /* ) */) {
    idx--;
  }
  const colEnd = idx;
  while (idx > 0 && isAsciiDigit(body.charCodeAt(idx - 1))) {
    idx--;
  }
  if (idx === colEnd || idx === 0 || body.charCodeAt(idx - 1) !== 0x3a /* : */) {
    return redactMessageUrls(line, rawUrl);
  }
  idx--;
  const lineEnd = idx;
  while (idx > 0 && isAsciiDigit(body.charCodeAt(idx - 1))) {
    idx--;
  }
  if (idx === lineEnd || idx === 0 || body.charCodeAt(idx - 1) !== 0x3a /* : */) {
    return redactMessageUrls(line, rawUrl);
  }
  idx--;
  return redactMessageUrls(body.slice(0, idx), rawUrl) + body.slice(idx) + (hasCr ? '\r' : '');
}

/** Redact a stack trace line by line so frame positions survive query stripping. */
function redactStack(stack: string, rawUrl: string): string {
  const capped = capRedactionInput(stack);
  const lines = capped.split('\n');
  let changed = capped !== stack;
  for (let i = 0; i < lines.length; i++) {
    const clean = redactFrameLine(lines[i], rawUrl);
    if (clean !== lines[i]) {
      lines[i] = clean;
      changed = true;
    }
  }
  return changed ? lines.join('\n') : stack;
}

function hasAccessorsBelowError(proto: object): boolean {
  try {
    let cur: object | null = proto;
    while (cur !== null) {
      if (cur === Error.prototype) {
        return false;
      }
      for (const key of Reflect.ownKeys(cur)) {
        const desc = Object.getOwnPropertyDescriptor(cur, key);
        if (desc && (typeof desc.get === 'function' || typeof desc.set === 'function')) {
          return true;
        }
      }
      cur = Object.getPrototypeOf(cur);
    }
    return true;
  } catch {
    return true;
  }
}

function cloneSanitizedError(
  err: Error,
  errName: string,
  isAggregate: boolean,
  cleanMessage: string,
  hasCause: boolean,
  cleanCause: unknown,
  cleanErrors?: unknown[],
): Error {
  const opts = hasCause ? { cause: cleanCause } : undefined;
  if (isAggregate) {
    const agg = new AggregateError(cleanErrors ?? [], cleanMessage, opts);
    if (cleanErrors) {
      const own = safeOwnKeys(cleanErrors);
      if (own !== null) {
        const extraArrayProps = new Map<PropertyKey, ExtraPropEntry>();
        for (const key of own) {
          if (key === 'length' || isArrayIndexKey(key, cleanErrors.length)) continue;
          const read = safeReadProp(cleanErrors, key);
          if (read.ok) {
            extraArrayProps.set(key, { value: read.value, enumerable: safeIsEnumerable(cleanErrors, key) });
          }
        }
        if (extraArrayProps.size > 0) {
          applyExtraProps(agg.errors as unknown as Record<PropertyKey, unknown>, extraArrayProps);
        }
      }
    }
    return agg;
  }
  if (
    typeof DOMException !== 'undefined' &&
    (err instanceof DOMException || safeObjectTag(err) === '[object DOMException]')
  ) {
    const domErr = new DOMException(cleanMessage, errName);
    if (hasCause) {
      Object.defineProperty(domErr, 'cause', {
        value: cleanCause,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return domErr;
  }
  const ctorRead = safeReadProp(err, 'constructor');
  const ctor = ctorRead.ok ? ctorRead.value : undefined;
  if (err instanceof Error) {
    if (ctor === TypeError) return new TypeError(cleanMessage, opts);
    if (ctor === RangeError) return new RangeError(cleanMessage, opts);
    if (ctor === URIError) return new URIError(cleanMessage, opts);
    if (ctor === SyntaxError) return new SyntaxError(cleanMessage, opts);
    if (ctor === ReferenceError) return new ReferenceError(cleanMessage, opts);
    if (ctor === EvalError) return new EvalError(cleanMessage, opts);
    if (ctor === Error) return new Error(cleanMessage, opts);
  } else if (safeObjectTag(err) === '[object Error]') {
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
  try {
    const proto = Object.getPrototypeOf(err);
    if (proto !== null && proto !== Error.prototype && !hasAccessorsBelowError(proto)) {
      Object.setPrototypeOf(fallback, proto);
    }
  } catch {
    // Keep plain Error if prototype inspection or assignment fails.
  }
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
    const nameRead = safeReadProp(err, 'name');
    let cleanName = 'Error';
    let changed = false;
    if (!nameRead.ok) {
      changed = true;
    } else if (typeof nameRead.value === 'string') {
      cleanName = redactMessageUrls(nameRead.value, rawUrl);
      if (cleanName !== nameRead.value) {
        changed = true;
      }
    } else {
      changed = true;
      if (nameRead.value !== undefined) {
        try {
          cleanName = redactMessageUrls(String(nameRead.value), rawUrl);
        } catch {
          cleanName = 'Error';
        }
      }
    }

    const msgRead = safeReadProp(err, 'message');
    let cleanMessage = '';
    if (!msgRead.ok) {
      changed = true;
    } else if (typeof msgRead.value === 'string') {
      cleanMessage = redactMessageUrls(msgRead.value, rawUrl);
      if (cleanMessage !== msgRead.value) {
        changed = true;
      }
    } else if (msgRead.value !== undefined) {
      const sub = sanitizeUnknownCause(msgRead.value, rawUrl, inProgress, memo, depth + 1);
      if (sub.changed) {
        changed = true;
        cleanMessage = typeof sub.value === 'string' ? sub.value : '';
      } else {
        try {
          const coerced = String(msgRead.value);
          cleanMessage = redactMessageUrls(coerced, rawUrl);
          if (cleanMessage !== coerced) {
            changed = true;
          }
        } catch {
          changed = true;
          cleanMessage = '';
        }
      }
    }

    const stackRead = safeReadProp(err, 'stack');
    let cleanStack: string | undefined = undefined;
    if (!stackRead.ok) {
      changed = true;
    } else if (typeof stackRead.value === 'string') {
      cleanStack = redactStack(stackRead.value, rawUrl);
      if (cleanStack !== stackRead.value) {
        changed = true;
      }
    } else if (stackRead.value !== undefined) {
      changed = true;
      try {
        cleanStack = redactMessageUrls(String(stackRead.value), rawUrl);
      } catch {
        cleanStack = '';
      }
    }

    const errorsRead = safeReadProp(err, 'errors');
    if (!errorsRead.ok) {
      changed = true;
    }
    const rawErrors = errorsRead.ok && Array.isArray(errorsRead.value) ? errorsRead.value : undefined;
    const isAggregate = err instanceof AggregateError || (cleanName === 'AggregateError' && rawErrors !== undefined);
    const hasErrors = isAggregate || rawErrors !== undefined;

    const extraValues = new Map<PropertyKey, ExtraPropEntry>();
    const own = safeOwnKeys(err);
    const allKeys = new Set<PropertyKey>();
    if (own === null) {
      changed = true;
    } else {
      for (const k of own) {
        allKeys.add(k);
      }
    }
    for (const special of ['input', 'url', 'request', 'response', 'headers'] as const) {
      if (safeHasProp(err, special)) {
        allKeys.add(special);
      }
    }
    for (const key of allKeys) {
      if (
        key === 'message' ||
        key === 'name' ||
        key === 'stack' ||
        key === 'cause' ||
        (hasErrors && key === 'errors')
      ) {
        continue;
      }
      const read = safeReadProp(err, key);
      if (!read.ok) {
        changed = true;
        continue;
      }
      const val = read.value;
      const isOwn = own !== null && own.includes(key);
      const enumerable = isOwn ? safeIsEnumerable(err, key) : true;
      if ((key === 'input' || key === 'url') && (typeof val === 'string' || isUrlLike(val) || isBoxedString(val))) {
        const res = sanitizeUrlFieldValue(val, rawUrl, inProgress, memo, depth + 1);
        if (res.changed) changed = true;
        if (!res.cyclic) extraValues.set(key, { value: res.value, enumerable });
        continue;
      }
      const sub = sanitizeUnknownCause(val, rawUrl, inProgress, memo, depth + 1);
      if (sub.changed) {
        changed = true;
        if (!sub.cyclic) {
          extraValues.set(key, { value: sub.value, enumerable });
        }
      } else {
        extraValues.set(key, { value: val, enumerable });
      }
    }

    const origHasCause = safeHasProp(err, 'cause');
    let hasCause = false;
    let cleanCause: unknown = undefined;
    if (origHasCause) {
      const causeRead = safeReadProp(err, 'cause');
      if (!causeRead.ok) {
        changed = true;
      } else if (causeRead.value !== undefined) {
        hasCause = true;
        const sub = sanitizeUnknownCause(causeRead.value, rawUrl, inProgress, memo, depth + 1);
        if (sub.changed) changed = true;
        if (sub.cyclic) {
          hasCause = false;
          cleanCause = undefined;
        } else {
          cleanCause = sub.value;
        }
      }
    }

    let cleanErrors: unknown[] | undefined = undefined;
    if (hasErrors) {
      if (rawErrors === undefined) {
        if (errorsRead.ok && errorsRead.value !== undefined) {
          changed = true;
        }
        cleanErrors = [];
      } else {
        const sub = sanitizeUnknownCause(rawErrors, rawUrl, inProgress, memo, depth + 1);
        if (sub.changed) changed = true;
        cleanErrors = Array.isArray(sub.value) ? sub.value : [];
      }
      if (!isAggregate) {
        extraValues.set('errors', { value: cleanErrors, enumerable: safeIsEnumerable(err, 'errors') });
      }
    }

    if (!changed) return err;

    const cleanErr = cloneSanitizedError(err, cleanName, isAggregate, cleanMessage, hasCause, cleanCause, cleanErrors);
    if (cleanName && cleanErr.name !== cleanName) {
      cleanErr.name = cleanName;
    }
    if (cleanStack !== undefined) {
      cleanErr.stack = cleanStack;
    }
    applyExtraProps(cleanErr as unknown as Record<PropertyKey, unknown>, extraValues);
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
    const safePath = redactUrl(options.path);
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
    if (isErrorLike(err)) {
      const nameRead = safeReadProp(err, 'name');
      if (nameRead.ok && nameRead.value === 'AbortError') {
        throw new OpenWATimeoutError(timeoutMs);
      }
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
