import * as fs from 'fs';
import * as path from 'path';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { LoggerService } from '../../common/services/logger.service';

export type WAVersion = [number, number, number];

/**
 * Default modern fallback version when all remote endpoints and local caches are unavailable.
 * WhatsApp Web protocol versions follow semantic versioning [major, minor, client_revision].
 * Refresh during major version bumps or when WhatsApp deprecates older client revisions.
 */
export const DEFAULT_FALLBACK_WA_VERSION: WAVersion = [2, 3000, 1045340097];

/** Default timeout for remote version resolution network calls (5 seconds) */
export const VERSION_RESOLVER_TIMEOUT_MS = 5000;

/** Default TTL for sharing a resolved remote version across sessions with matching proxy isolation. */
export const VERSION_CACHE_TTL_MS = 10 * 60_000;

export interface BaileysVersionResolverOptions {
  authDir: string;
  sessionId: string;
  logger: Pick<LoggerService, 'log' | 'warn'>;
  timeoutMs?: number;
  proxyUrl?: string;
  cacheTtlMs?: number;
}

export interface ResolveOptions {
  /** Global-fetch dispatcher for the session proxy; undefined on an unproxied session (direct). */
  dispatcher?: unknown;
  /**
   * Aborted when the session is torn down. The caller discards the result then, so the lookup stops
   * without further requests or fallback warnings, and the in-flight WhatsApp Web request is cancelled.
   */
  signal?: AbortSignal;
}

interface CachedVersionEntry {
  version: WAVersion;
  fetchedAt: number;
}

interface InFlightLookup {
  promise: Promise<WAVersion | null>;
  controller: AbortController;
  waiters: number;
  proxyKey: string;
}

interface LibraryCacheBucket {
  ttlCache: Map<string, CachedVersionEntry>;
  inFlight: Map<string, InFlightLookup>;
}

const sharedBuckets = new WeakMap<object, LibraryCacheBucket>();
const dispatcherKeys = new WeakMap<object, number>();
const MAX_TTL_CACHE_ENTRIES = 256;
let nextDispatcherId = 1;

function setBoundedTtlEntry(
  cache: Map<string, CachedVersionEntry>,
  key: string,
  version: WAVersion,
  ttlMs: number,
): void {
  const now = Date.now();
  cache.delete(key);
  if (cache.size >= MAX_TTL_CACHE_ENTRIES) {
    for (const [candidate, entry] of cache) {
      if (now - entry.fetchedAt >= ttlMs) {
        cache.delete(candidate);
      }
    }
    while (cache.size >= MAX_TTL_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, { version, fetchedAt: now });
}

function getBucket(lib: object): LibraryCacheBucket {
  let bucket = sharedBuckets.get(lib);
  if (!bucket) {
    bucket = { ttlCache: new Map(), inFlight: new Map() };
    sharedBuckets.set(lib, bucket);
  }
  return bucket;
}

function getDispatcherId(dispatcher: unknown): number | undefined {
  if (!dispatcher || typeof dispatcher !== 'object') return undefined;
  let id = dispatcherKeys.get(dispatcher);
  if (id === undefined) {
    id = nextDispatcherId++;
    dispatcherKeys.set(dispatcher, id);
  }
  return id;
}

function getProxyCacheKey(proxyUrl: string | undefined, dispatcher: unknown): string {
  if (proxyUrl) {
    return `proxy:${proxyUrl}`;
  }
  const dispatcherId = getDispatcherId(dispatcher);
  if (dispatcherId !== undefined) {
    return `dispatcher:${dispatcherId}`;
  }
  return 'direct';
}

function getInFlightKey(proxyKey: string, dispatcher: unknown): string {
  const dispatcherId = getDispatcherId(dispatcher);
  return dispatcherId !== undefined ? `${proxyKey}|d:${dispatcherId}` : proxyKey;
}

/**
 * Resilient WhatsApp Web protocol version resolver.
 *
 * Implements multi-tier resolution:
 * 1. BAILEYS_WA_VERSION operator environment override
 * 2. Direct WhatsApp Web service worker endpoint (fetchLatestWaWebVersion -> web.whatsapp.com/sw.js)
 * 3. Upstream repository Defaults/index.ts (fetchLatestBaileysVersion -> GitHub raw)
 * 4. Local disk cache (last_known_wa_version.json in authDir)
 * 5. Safe modern fallback version (DEFAULT_FALLBACK_WA_VERSION)
 */
export class BaileysVersionResolver {
  private readonly cacheFilePath: string;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private lastLib?: object;
  private lastProxyKey?: string;

  constructor(private readonly options: BaileysVersionResolverOptions) {
    this.cacheFilePath = path.join(this.options.authDir, 'last_known_wa_version.json');
    this.timeoutMs = options.timeoutMs ?? VERSION_RESOLVER_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? VERSION_CACHE_TTL_MS;
  }

  /**
   * Invalidate any cached version for the current proxy isolation scope (e.g. after a 405
   * outdated-version disconnect) so the next resolve() queries upstream freshly.
   */
  invalidateCache(dispatcher?: unknown): void {
    if (!this.lastLib) return;
    const bucket = sharedBuckets.get(this.lastLib);
    if (!bucket) return;
    const key = dispatcher !== undefined ? getProxyCacheKey(this.options.proxyUrl, dispatcher) : this.lastProxyKey;
    if (key) {
      bucket.ttlCache.delete(key);
      for (const [inFlightKey, entry] of bucket.inFlight) {
        if (entry.proxyKey === key) {
          bucket.inFlight.delete(inFlightKey);
        }
      }
    }
  }

  async resolve(b: typeof BaileysLib, resolveOptions: ResolveOptions = {}): Promise<WAVersion> {
    const envVersion = this.resolveFromEnv();
    if (envVersion) {
      return envVersion;
    }
    if (resolveOptions.signal?.aborted) {
      return DEFAULT_FALLBACK_WA_VERSION;
    }

    const proxyKey = getProxyCacheKey(this.options.proxyUrl, resolveOptions.dispatcher);
    this.lastLib = b;
    this.lastProxyKey = proxyKey;
    const bucket = getBucket(b);

    if (this.cacheTtlMs > 0) {
      const cached = bucket.ttlCache.get(proxyKey);
      if (cached && Date.now() - cached.fetchedAt < this.cacheTtlMs) {
        return [...cached.version] as WAVersion;
      }
      if (cached) {
        bucket.ttlCache.delete(proxyKey);
      }
    }

    const remoteVersion = await this.resolveRemoteCoalesced(b, bucket, proxyKey, resolveOptions);
    if (resolveOptions.signal?.aborted) {
      return DEFAULT_FALLBACK_WA_VERSION;
    }
    if (remoteVersion) {
      const versionCopy: WAVersion = [...remoteVersion] as WAVersion;
      this.saveCachedVersion(versionCopy);
      return versionCopy;
    }

    const cachedVersion = this.resolveFromDiskCache();
    if (cachedVersion) {
      return cachedVersion;
    }

    this.options.logger.warn(
      `All remote version endpoints and disk cache unavailable; using fallback WhatsApp Web version: ${DEFAULT_FALLBACK_WA_VERSION.join('.')}`,
      { sessionId: this.options.sessionId },
    );
    return DEFAULT_FALLBACK_WA_VERSION;
  }

  private async resolveRemoteCoalesced(
    b: typeof BaileysLib,
    bucket: LibraryCacheBucket,
    proxyKey: string,
    resolveOptions: ResolveOptions,
  ): Promise<WAVersion | null> {
    // Key in-flight coalescing by dispatcher identity when a session-private dispatcher is provided
    // so tearing down one session's dispatcher never cancels another session's Tier 3 fallback.
    const inFlightKey = getInFlightKey(proxyKey, resolveOptions.dispatcher);
    let entry = bucket.inFlight.get(inFlightKey);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const created: InFlightLookup = {
        controller,
        waiters: 0,
        proxyKey,
        promise: Promise.resolve(null),
      };
      created.promise = this.fetchRemoteVersion(
        b,
        bucket,
        proxyKey,
        resolveOptions.dispatcher,
        controller.signal,
        () => created.waiters > 0 && !controller.signal.aborted,
        () => bucket.inFlight.get(inFlightKey) === created,
      ).finally(() => {
        if (bucket.inFlight.get(inFlightKey) === created) {
          bucket.inFlight.delete(inFlightKey);
        }
      });
      entry = created;
      bucket.inFlight.set(inFlightKey, created);
    }

    entry.waiters += 1;
    let released = false;
    const releaseWaiter = (): void => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        if (bucket.inFlight.get(inFlightKey) === entry) {
          bucket.inFlight.delete(inFlightKey);
        }
        entry.controller.abort();
      }
    };

    const signal = resolveOptions.signal;
    if (!signal) {
      try {
        return await entry.promise;
      } finally {
        released = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
      }
    }

    if (signal.aborted) {
      releaseWaiter();
      return null;
    }

    let onAbort: (() => void) | undefined;
    try {
      const abortedPromise = new Promise<WAVersion | null>(resolve => {
        onAbort = () => {
          releaseWaiter();
          resolve(null);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([entry.promise, abortedPromise]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (!released) {
        released = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
      }
    }
  }

  private async fetchRemoteVersion(
    b: typeof BaileysLib,
    bucket: LibraryCacheBucket,
    proxyKey: string,
    dispatcher: unknown,
    signal: AbortSignal,
    hasActiveWaiter: () => boolean,
    isCurrent: () => boolean,
  ): Promise<WAVersion | null> {
    const waWebVersion = await this.resolveFromWaWeb(b, { dispatcher, signal });
    if (waWebVersion) {
      if (!hasActiveWaiter()) {
        return null;
      }
      if (this.cacheTtlMs > 0 && isCurrent()) {
        setBoundedTtlEntry(bucket.ttlCache, proxyKey, waWebVersion, this.cacheTtlMs);
      }
      return waWebVersion;
    }
    if (signal.aborted || !hasActiveWaiter()) {
      return null;
    }

    const baileysVersion = await this.resolveFromBaileys(b, { dispatcher, signal });
    if (baileysVersion) {
      if (!hasActiveWaiter()) {
        return null;
      }
      if (this.cacheTtlMs > 0 && isCurrent()) {
        setBoundedTtlEntry(bucket.ttlCache, proxyKey, baileysVersion, this.cacheTtlMs);
      }
      return baileysVersion;
    }

    return null;
  }

  private resolveFromEnv(): WAVersion | null {
    const raw = process.env.BAILEYS_WA_VERSION?.trim();
    if (!raw) {
      return null;
    }

    const match = raw.match(/^(\d+)[.,](\d+)[.,](\d+)$/);
    if (match) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);

      if (major === 2 && Number.isSafeInteger(minor) && minor >= 2000 && Number.isSafeInteger(patch) && patch >= 0) {
        const version: WAVersion = [major, minor, patch];
        this.options.logger.log(`Using BAILEYS_WA_VERSION override: ${version.join('.')}`, {
          sessionId: this.options.sessionId,
        });
        return version;
      }
    }

    this.options.logger.warn(
      `Invalid BAILEYS_WA_VERSION "${raw}", expected format "2.3000.xxxxxxxxx" (e.g. "2.3000.1045340097")`,
      { sessionId: this.options.sessionId },
    );
    return null;
  }

  private async resolveFromWaWeb(b: typeof BaileysLib, resolveOptions: ResolveOptions): Promise<WAVersion | null> {
    if (typeof b.fetchLatestWaWebVersion !== 'function' || resolveOptions.signal?.aborted) {
      return null;
    }

    try {
      const fetchOptions = {
        ...(resolveOptions.dispatcher ? { dispatcher: resolveOptions.dispatcher } : {}),
        signal: AbortSignal.any([
          AbortSignal.timeout(this.timeoutMs),
          ...(resolveOptions.signal ? [resolveOptions.signal] : []),
        ]),
      } as unknown as RequestInit;

      const result = await b.fetchLatestWaWebVersion(fetchOptions);

      if (resolveOptions.signal?.aborted) {
        return null;
      }
      if (result?.isLatest === true && this.isValidVersion(result?.version)) {
        return result.version;
      }

      this.options.logger.warn(
        `fetchLatestWaWebVersion returned isLatest=false (${JSON.stringify(result?.version)}); advancing to next tier`,
        { sessionId: this.options.sessionId },
      );
    } catch (err) {
      if (resolveOptions.signal?.aborted) {
        return null;
      }
      this.options.logger.warn(`fetchLatestWaWebVersion failed: ${err instanceof Error ? err.message : String(err)}`, {
        sessionId: this.options.sessionId,
      });
    }

    return null;
  }

  private async resolveFromBaileys(b: typeof BaileysLib, resolveOptions: ResolveOptions): Promise<WAVersion | null> {
    if (typeof b.fetchLatestBaileysVersion !== 'function' || resolveOptions.signal?.aborted) {
      return null;
    }

    const signal = resolveOptions.signal;
    let timeoutId: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const fetchOptions = (resolveOptions.dispatcher
        ? { dispatcher: resolveOptions.dispatcher }
        : undefined) as unknown as RequestInit;

      const fetchPromise = b.fetchLatestBaileysVersion(fetchOptions);
      // Racing abandons the loser without cancelling it. Today that call cannot reject (it catches
      // everything and resolves the frozen stub), so this is defence against the library changing,
      // not a live bug: an abandoned rejection would otherwise surface as an unhandled rejection.
      fetchPromise.catch(() => undefined);

      if (signal?.aborted) {
        return null;
      }

      // Baileys' fetchLatestBaileysVersion does not forward signal, so race it with both timeout and teardown abort.
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('fetchLatestBaileysVersion timeout')), this.timeoutMs);
        // Same shape as withQueryDeadline: an un-unref'd timer would hold the loop open for the
        // rest of its window if the process tried to exit mid-resolve.
        timeoutId.unref?.();
      });
      const racers: Array<Promise<Awaited<ReturnType<typeof BaileysLib.fetchLatestBaileysVersion>>>> = [
        fetchPromise,
        timeoutPromise,
      ];
      if (signal) {
        racers.push(
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error('fetchLatestBaileysVersion aborted'));
            signal.addEventListener('abort', onAbort, { once: true });
          }),
        );
      }

      const result = await Promise.race(racers);

      if (signal?.aborted) {
        return null;
      }
      if (result?.isLatest === true && this.isValidVersion(result?.version)) {
        return result.version;
      }

      this.options.logger.warn(
        `fetchLatestBaileysVersion returned isLatest=false (${JSON.stringify(result?.version)}); advancing to next tier`,
        { sessionId: this.options.sessionId },
      );
    } catch (err) {
      if (signal?.aborted) {
        return null;
      }
      this.options.logger.warn(
        `fetchLatestBaileysVersion failed: ${err instanceof Error ? err.message : String(err)}`,
        { sessionId: this.options.sessionId },
      );
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }

    return null;
  }

  private resolveFromDiskCache(): WAVersion | null {
    try {
      if (!fs.existsSync(this.cacheFilePath)) {
        return null;
      }

      const content = fs.readFileSync(this.cacheFilePath, 'utf8');
      const parsed: unknown = JSON.parse(content);
      if (this.isValidVersion(parsed)) {
        this.options.logger.warn(`Using cached WhatsApp Web version from disk: ${parsed.join('.')}`, {
          sessionId: this.options.sessionId,
        });
        return parsed;
      }
    } catch {
      // Non-blocking disk read fallback
    }

    return null;
  }

  private saveCachedVersion(version: WAVersion): void {
    const dir = path.dirname(this.cacheFilePath);
    const tmpPath = path.join(
      dir,
      `.last_known_wa_version.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
    );
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(tmpPath, JSON.stringify(version), 'utf8');
      fs.renameSync(tmpPath, this.cacheFilePath);
    } catch {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* best-effort temp cleanup */
      }
      // Non-blocking best-effort caching
    }
  }

  private isValidVersion(v: unknown): v is WAVersion {
    return (
      Array.isArray(v) &&
      v.length === 3 &&
      v.every((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0)
    );
  }
}
