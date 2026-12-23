import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual, types } from 'util';
import { DataSource } from 'typeorm';
import { CacheService } from '../../common/cache/cache.service';
import { DEFAULT_DATA_DIR } from '../../config/configuration';
import { createLogger } from '../../common/services/logger.service';
import { isPathWithin, isSafeStorageKey } from '../../common/utils/path-safety';
import { containsNul } from '../../common/validation/no-nul-character';
import { qualifyPgTable } from '../../database/pg-schema-ddl';
import { PluginManifest, PluginStatus, PluginStorage, PluginRegistryEntry } from './plugin.interfaces';

/** Redis pub/sub channel used to broadcast plugin_registry changes across replicas. */
export const PLUGIN_REGISTRY_INVALIDATION_CHANNEL = 'openwa:plugin-registry:changed';

/** Namespace key for per-plugin Postgres transaction advisory locks during quota-checked KV writes. */
const POSTGRES_PLUGIN_KV_LOCK_NAMESPACE = 0x4f574b; // 'OWK'

/** Fallback polling cadence for PostgreSQL plugin_registry resync when a Redis publish drops. */
const DEFAULT_POSTGRES_REGISTRY_RESYNC_INTERVAL_MS = 15_000;

/** Unique-per-write counter so concurrent writes to the same key don't collide on the temp file. */
let tmpWriteSeq = 0;

/**
 * Write to a sibling temp file then atomically rename it into place. POSIX rename is atomic on the
 * same filesystem, so a crash (SIGKILL/OOM) mid-write can never leave a truncated/corrupt target —
 * a reader sees either the old complete file or the new complete file, never a partial one.
 */
function atomicWriteFileSync(filePath: string, data: string, options?: { mode?: number; durable?: boolean }): void {
  // Named by a hash of the target, not the target plus a suffix: that ran past the 255-byte name limit for a long
  // storage key, which then failed once the write counter grew a digit. Still one temp name space per target.
  const target = createHash('sha256').update(path.basename(filePath)).digest('hex').slice(0, 16);
  const tmp = path.join(path.dirname(filePath), `.${target}.${process.pid}.${tmpWriteSeq++}.tmp`);
  try {
    if (options?.durable) {
      const fd = fs.openSync(tmp, 'w', options.mode);
      try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      fs.writeFileSync(tmp, data, options);
    }
    fs.renameSync(tmp, filePath);
    if (options?.durable && process.platform !== 'win32') {
      try {
        const dir = fs.openSync(path.dirname(filePath), 'r');
        try {
          fs.fsyncSync(dir);
        } finally {
          fs.closeSync(dir);
        }
      } catch {
        // Directory sync is best-effort: the target has already been replaced.
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
    throw err;
  }
}

/**
 * Async counterpart to {@link atomicWriteFileSync}: write to an exclusively created sibling temp
 * file, tighten its permissions, optionally fsync, then atomically rename into place.
 */
async function atomicWriteFile(
  targetPath: string,
  data: string,
  options?: { mode?: number; durable?: boolean },
): Promise<void> {
  // Named by a hash of the target rather than target + suffix so keys at the 255-byte filename
  // limit stay well within NAME_MAX.
  const target = createHash('sha256').update(path.basename(targetPath)).digest('hex').slice(0, 16);
  const tmpPath = path.join(
    path.dirname(targetPath),
    `.${target}.${process.pid}.${Date.now()}.${tmpWriteSeq++}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  let created = false;
  try {
    const handle = await fs.promises.open(tmpPath, 'wx', options?.mode);
    created = true;
    try {
      await handle.writeFile(data, 'utf-8');
      if (options?.durable) {
        await handle.sync();
      }
    } finally {
      await handle.close();
    }
    if (options?.mode !== undefined) {
      await fs.promises.chmod(tmpPath, options.mode);
    }
    await fs.promises.rename(tmpPath, targetPath);
    if (options?.durable && process.platform !== 'win32') {
      try {
        const dirHandle = await fs.promises.open(path.dirname(targetPath), 'r');
        try {
          await dirHandle.sync();
        } finally {
          await dirHandle.close();
        }
      } catch {
        // Directory sync is best-effort: the target has already been replaced.
      }
    }
  } catch (err) {
    if (created) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        /* best-effort temp cleanup */
      }
    }
    throw err;
  }
}

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENAMETOOLONG' || code === 'ENOTDIR';
}

const ENCODED_KEY_PREFIX = 'key-';

/** The package files of a plugin that keep its state apart from its code when both share a directory. */
const PACKAGE_FILES = ['manifest.json', 'package.json'];

/**
 * Whether two paths name one file: the same device and file id. False when either does not exist, or when the
 * filesystem gives no file id (zero), which would make every pair look alike.
 */
async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([fs.promises.stat(a, { bigint: true }), fs.promises.stat(b, { bigint: true })]);
    return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/**
 * A lone UTF-16 surrogate (text cut by `slice` inside an emoji) has no UTF-8 form: encodeStorageKey writes U+FFFD for
 * it, so two keys that differ only there would share one file. A key that holds one is refused like any unsafe key.
 */
const LONE_SURROGATE = /\p{Cs}/u;
const isStorableKey = (key: string): boolean => isSafeStorageKey(key) && !LONE_SURROGATE.test(key);

/** Thrown when a registry write to PostgreSQL contains U+0000 (which PostgreSQL text/jsonb rejects). */
class PluginRegistryNulError extends Error {
  constructor(label: string) {
    super(`${label} must not contain NUL characters`);
    this.name = 'PluginRegistryNulError';
  }
}

/** Reject U+0000 before writing JSON to PostgreSQL text columns that are later cast to jsonb (SQLSTATE 22P05). */
function assertNoNulForPostgres(value: unknown, label = 'Plugin registry entry'): void {
  if (containsNul(value)) {
    throw new PluginRegistryNulError(label);
  }
}

/**
 * Normalize a value through JSON serialization so explicit `undefined`-valued object properties
 * and non-JSON representations compare identically to the JSONB row returned by PostgreSQL.
 */
export function normalizeForJsonComparison(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? null : JSON.parse(serialized);
  } catch {
    return value;
  }
}

/**
 * Thrown by a registry write that had to reach the disk and could not. The change is not applied: the
 * in-memory entry is put back, so a restart cannot undo what the caller was told had been stored.
 */
export class PluginRegistryWriteError extends Error {
  constructor(cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    super(`The plugin registry could not be written${code ? ` (${code})` : ''}; the change was not applied`);
    this.name = 'PluginRegistryWriteError';
  }
}

/** Internal sentinel distinguishing caller-callback exceptions from PostgreSQL persistence failures. */
class CallbackRejectedError extends Error {
  constructor(readonly original: unknown) {
    super('Registry patch callback rejected');
    this.name = 'CallbackRejectedError';
  }
}

/**
 * Whether a registry write must reach the disk. An operator's change through the plugin API must: one that
 * cannot be stored is refused. Every other write is best-effort (the entry changes, a disk fault is logged),
 * because its caller keeps a runtime state that must apply now: the load path, runtime status, and the
 * integration instance projection, which boot reconciliation rebuilds from the database anyway.
 */
export interface RegistryWriteOptions {
  mustPersist?: boolean;
}

/**
 * Atomic per-session delta against `activeSessions` so concurrent replicas adding or removing
 * distinct concrete sessions never clobber one another while preserving `undefined` = wildcard semantics.
 */
export interface PluginSessionsDelta {
  /** Session IDs to add (deduplicated). */
  add?: string[];
  /** Session IDs to remove. */
  remove?: string[];
  /**
   * When true, remove `'*'` if present in the live `activeSessions` (treating an absent array
   * as `['*']`), and only when `'*'` was retired, append `addWhenWildcardRetired` before applying
   * `add` and `remove`.
   */
  retireWildcard?: boolean;
  /** Session IDs appended only when `retireWildcard` actually retired `'*'`. */
  addWhenWildcardRetired?: string[];
}

/**
 * Apply a {@link PluginSessionsDelta} to a live `activeSessions` list (treating `undefined` as `['*']`),
 * preserving first-seen order and deduplicating entries.
 */
export function applyPluginSessionsDelta(current: string[] | undefined, delta: PluginSessionsDelta): string[] {
  const base = Array.isArray(current) ? current : ['*'];
  const hadWildcard = base.includes('*');
  const removeSet = new Set(delta.remove ?? []);
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (sessionId: string): void => {
    if (removeSet.has(sessionId) || seen.has(sessionId)) return;
    seen.add(sessionId);
    result.push(sessionId);
  };
  for (const sessionId of base) {
    if (delta.retireWildcard && sessionId === '*') continue;
    push(sessionId);
  }
  if (delta.retireWildcard && hadWildcard) {
    for (const sessionId of delta.addWhenWildcardRetired ?? []) push(sessionId);
  }
  for (const sessionId of delta.add ?? []) push(sessionId);
  return result;
}

/**
 * Default per-plugin bound on ctx.storage writes (plugins.storageMaxBytes / PLUGIN_STORAGE_MAX_BYTES
 * overrides). The worker is not a security boundary, but an unbounded storage.set loop would still
 * fill the host disk — this is a robustness quota, not isolation.
 */
const DEFAULT_MAX_PLUGIN_STORAGE_BYTES = 50 * 1024 * 1024;

function encodeStorageKey(key: string): string {
  return (
    ENCODED_KEY_PREFIX +
    Buffer.from(key, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  );
}

function decodeStorageFileName(stem: string): string | null {
  if (!stem.startsWith(ENCODED_KEY_PREFIX)) return null;
  const encoded = stem.slice(ENCODED_KEY_PREFIX.length);
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    // Only accept it as one of our base64url-encoded names if it round-trips exactly. A literal legacy
    // filename that merely starts with `key-` would otherwise be mis-decoded into a garbage key.
    return encodeStorageKey(decoded) === stem ? decoded : null;
  } catch {
    return null;
  }
}

@Injectable()
export class PluginStorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('PluginStorageService');
  private readonly dataDir: string;
  private readonly registryPath: string;
  private readonly maxPluginStorageBytes: number;
  private readonly registryResyncIntervalMs: number;
  private readonly instanceId = randomUUID();
  /** Bytes in each plugin's encoded key files, once a write or delete has seeded it. See assertStorageQuota. */
  private readonly storageUsage = new Map<string, number>();
  /** Per-plugin serialization tail for mutating KV operations (set, delete, deletePluginData). */
  private readonly storageQueues = new Map<string, Promise<void>>();
  /** Serializes Postgres registry persistence and remote invalidation reloads. */
  private registryWriteQueue: Promise<void> = Promise.resolve();
  /** Tracks the latest ensurePluginEntry persistence promise/result per pluginId for durable awaiters. */
  private readonly pendingEnsureOps = new Map<
    string,
    { done: Promise<Error | null>; previous: PluginRegistryEntry | undefined }
  >();
  private readonly remoteRegistryListeners = new Set<(pluginId?: string) => void>();
  private unsubscribeRedis: (() => void) | null = null;
  private resyncTimer: ReturnType<typeof setInterval> | null = null;
  private periodicResyncInFlight = false;
  private hydrationPromise: Promise<void> | null = null;
  private hydrated = false;
  private destroyed = false;
  private registry: Map<string, PluginRegistryEntry> = new Map();

  constructor(
    private readonly configService: ConfigService,
    @Optional() @InjectDataSource('main') private readonly mainDataSource?: DataSource,
    @Optional() private readonly cacheService?: CacheService,
  ) {
    // Same constant the `dataDir` key is built from, so this fallback (hit only by a ConfigService
    // that carries no app config, e.g. in unit tests) can never drift from the configured value.
    this.dataDir = this.configService.get<string>('dataDir') ?? DEFAULT_DATA_DIR;
    this.registryPath = path.join(this.dataDir, 'plugins', 'registry.json');
    this.maxPluginStorageBytes =
      this.configService.get<number>('plugins.storageMaxBytes') ?? DEFAULT_MAX_PLUGIN_STORAGE_BYTES;
    const configuredResyncMs = this.configService.get<number>('plugins.registryResyncIntervalMs');
    this.registryResyncIntervalMs =
      typeof configuredResyncMs === 'number' && Number.isFinite(configuredResyncMs) && configuredResyncMs > 0
        ? configuredResyncMs
        : DEFAULT_POSTGRES_REGISTRY_RESYNC_INTERVAL_MS;
    if (!this.isPostgresBacked()) {
      this.loadRegistry();
      this.hydrated = true;
    }
  }

  /** Whether plugin registry and KV state are persisted in PostgreSQL (`MAIN_DATABASE_TYPE=postgres`). */
  isPostgresBacked(): boolean {
    return this.mainDataSource?.options?.type === 'postgres';
  }

  /** Whether the initial registry hydration has completed (always true on SQLite). */
  isHydrated(): boolean {
    return this.hydrated;
  }

  /**
   * Ensure PostgreSQL `plugin_registry` hydration and Redis invalidation subscription have run.
   * Memoized and idempotent so any module's `onModuleInit` can await hydration regardless of
   * NestJS module initialization order. Resolves immediately when not PostgreSQL-backed.
   */
  whenHydrated(): Promise<void> {
    if (!this.isPostgresBacked()) return Promise.resolve();
    if (!this.hydrationPromise) {
      this.hydrationPromise = this.enqueueRegistryOp(async () => {
        if (this.destroyed) return;
        if (this.cacheService?.isEnabled()) {
          this.unsubscribeRedis = this.cacheService.subscribe(
            PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
            raw => this.handleRemoteRegistryMessage(raw),
            () => {
              if (this.destroyed) return;
              void this.enqueueRegistryOp(async () => {
                if (this.destroyed) return;
                await this.fetchRegistryFromDb();
                if (this.destroyed) return;
                this.notifyRemoteListeners();
              }).catch(error => {
                this.logger.warn(
                  `Failed to resync plugin registry after Redis reconnect: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                  { action: 'registry_reconnect_resync_failed' },
                );
              });
            },
          );
          await this.cacheService.awaitSubscribed?.(PLUGIN_REGISTRY_INVALIDATION_CHANNEL);
        }
        if (this.destroyed) return;
        await this.hydrateRegistryFromPostgres();
        if (this.destroyed) return;
        this.hydrated = true;
        this.startPeriodicResyncTimer();
      });
    }
    return this.hydrationPromise;
  }

  async onModuleInit(): Promise<void> {
    await this.whenHydrated();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.resyncTimer) {
      clearInterval(this.resyncTimer);
      this.resyncTimer = null;
    }
    this.unsubscribeRedis?.();
    this.unsubscribeRedis = null;
  }

  private startPeriodicResyncTimer(): void {
    if (this.destroyed || !this.isPostgresBacked() || this.resyncTimer) return;
    this.resyncTimer = setInterval(() => this.triggerPeriodicResync(), this.registryResyncIntervalMs);
    this.resyncTimer.unref?.();
  }

  private triggerPeriodicResync(): void {
    if (this.destroyed || !this.isPostgresBacked() || this.periodicResyncInFlight) return;
    this.periodicResyncInFlight = true;
    void this.reloadRegistryFromDb(undefined, { notifyChanged: true })
      .catch(error => {
        this.logger.warn(
          `Periodic plugin registry resync failed: ${error instanceof Error ? error.message : String(error)}`,
          { action: 'registry_periodic_resync_failed' },
        );
      })
      .finally(() => {
        this.periodicResyncInFlight = false;
      });
  }

  /** Register a listener invoked when a remote replica invalidates one or all plugin registry entries. */
  onRemoteRegistryChange(listener: (pluginId?: string) => void): () => void {
    this.remoteRegistryListeners.add(listener);
    return () => {
      this.remoteRegistryListeners.delete(listener);
    };
  }

  private notifyRemoteListeners(pluginId?: string): void {
    for (const listener of this.remoteRegistryListeners) {
      try {
        listener(pluginId);
      } catch (error) {
        this.logger.warn(
          `Remote plugin registry listener failed: ${error instanceof Error ? error.message : String(error)}`,
          { pluginId, action: 'registry_remote_listener_failed' },
        );
      }
    }
  }

  private deserializeRegistryEntry(entryJson: string, fallbackUpdatedAt?: Date | string): PluginRegistryEntry {
    const parsed = JSON.parse(entryJson) as PluginRegistryEntry;
    if (typeof parsed.installedAt === 'string') parsed.installedAt = new Date(parsed.installedAt);
    const parsedUpdatedAt = parsed.updatedAt ? new Date(parsed.updatedAt) : null;
    if (parsedUpdatedAt && !Number.isNaN(parsedUpdatedAt.getTime())) {
      parsed.updatedAt = parsedUpdatedAt;
    } else if (fallbackUpdatedAt) {
      parsed.updatedAt = new Date(fallbackUpdatedAt);
    }
    return parsed;
  }

  private pgTable(table: 'plugin_registry' | 'plugin_kv'): string {
    return qualifyPgTable(this.mainDataSource?.options, table, true);
  }

  private pgKvLockKey(pluginId: string): string {
    const opts = this.mainDataSource?.options as { type?: string; schema?: string } | undefined;
    const schema =
      opts?.type === 'postgres' && typeof opts.schema === 'string' && opts.schema.length > 0 ? opts.schema : undefined;
    return schema ? `${schema}:${pluginId}` : pluginId;
  }

  private async hydrateRegistryFromPostgres(): Promise<void> {
    if (!this.mainDataSource) return;
    const registryTable = this.pgTable('plugin_registry');
    type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
    let rows = await this.mainDataSource.query<RegistryRow[]>(
      `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable}`,
    );

    if (rows.length === 0 && fs.existsSync(this.registryPath)) {
      try {
        const content = fs.readFileSync(this.registryPath, 'utf-8');
        const entries: unknown = JSON.parse(content);
        if (!Array.isArray(entries)) throw new Error('registry is not a JSON array');
        let imported = 0;
        for (const rawEntry of entries as PluginRegistryEntry[]) {
          if (!rawEntry || typeof rawEntry.id !== 'string' || rawEntry.id.length === 0) continue;
          if (containsNul(rawEntry)) {
            const safeId = rawEntry.id.split('\u0000').join('\\u0000');
            this.logger.warn(
              `Skipped legacy plugin registry entry ${safeId} containing NUL characters during PostgreSQL import`,
              { pluginId: safeId, action: 'registry_postgres_import_skipped_nul' },
            );
            continue;
          }
          const parsedDate = rawEntry.updatedAt ? new Date(rawEntry.updatedAt) : null;
          const updatedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date();
          await this.mainDataSource.query(
            `INSERT INTO ${registryTable} ("pluginId", "entryJson", "updatedAt")
             VALUES ($1, $2, $3)
             ON CONFLICT ("pluginId") DO NOTHING`,
            [rawEntry.id, JSON.stringify(rawEntry), updatedAt],
          );
          imported++;
        }
        if (imported > 0) {
          this.logger.log(`Imported ${imported} plugin registry entries from ${this.registryPath} into PostgreSQL`, {
            action: 'registry_migrated_to_postgres',
            count: imported,
          });
        }
        rows = await this.mainDataSource.query<RegistryRow[]>(
          `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable}`,
        );
      } catch (error) {
        this.logger.error('Failed to import local plugin registry into PostgreSQL', String(error), {
          action: 'registry_postgres_import_failed',
        });
      }
    }

    const next = new Map<string, PluginRegistryEntry>();
    for (const row of rows) {
      try {
        next.set(row.pluginId, this.deserializeRegistryEntry(row.entryJson, row.updatedAt));
      } catch (error) {
        this.logger.error(`Failed to parse plugin_registry row for ${row.pluginId}`, String(error), {
          pluginId: row.pluginId,
          action: 'registry_row_parse_failed',
        });
      }
    }
    this.registry = next;
    this.logger.debug(`Loaded ${this.registry.size} plugins from PostgreSQL registry`, {
      action: 'registry_loaded',
    });
  }

  /**
   * Reload one or all plugin registry entries from PostgreSQL into the local cache (serialized with writes).
   * When `notifyChanged` is true, diffs the fetched snapshot against the previous cache inside the
   * serialized queue and notifies remote listeners only for entries that were added, removed, or
   * changed in runtime state, config, or version.
   */
  async reloadRegistryFromDb(pluginId?: string, opts?: { notifyChanged?: boolean }): Promise<void> {
    if (!this.isPostgresBacked() || !this.mainDataSource) return;
    await this.enqueueRegistryOp(async () => {
      if (this.destroyed) return;
      const previous = opts?.notifyChanged ? new Map(this.registry) : undefined;
      await this.fetchRegistryFromDb(pluginId);
      if (this.destroyed || !previous) return;
      const ids = pluginId ? [pluginId] : Array.from(new Set([...previous.keys(), ...this.registry.keys()]));
      for (const id of ids) {
        if (this.hasPeriodicSyncDelta(previous.get(id), this.registry.get(id))) {
          this.notifyRemoteListeners(id);
        }
      }
    });
  }

  private hasPeriodicSyncDelta(
    before: PluginRegistryEntry | undefined,
    after: PluginRegistryEntry | undefined,
  ): boolean {
    if (!before && !after) return false;
    if (!before || !after) return true;
    return before.version !== after.version || this.hasRuntimeRegistryDelta(before, after);
  }

  private async fetchRegistryFromDb(pluginId?: string): Promise<void> {
    if (!this.isPostgresBacked() || !this.mainDataSource) return;
    const registryTable = this.pgTable('plugin_registry');
    type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
    if (pluginId) {
      const rows = await this.mainDataSource.query<RegistryRow[]>(
        `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable} WHERE "pluginId" = $1`,
        [pluginId],
      );
      if (rows.length === 0) {
        this.registry.delete(pluginId);
      } else {
        this.registry.set(pluginId, this.deserializeRegistryEntry(rows[0].entryJson, rows[0].updatedAt));
      }
      return;
    }

    const rows = await this.mainDataSource.query<RegistryRow[]>(
      `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable}`,
    );
    const next = new Map<string, PluginRegistryEntry>();
    for (const row of rows) {
      try {
        next.set(row.pluginId, this.deserializeRegistryEntry(row.entryJson, row.updatedAt));
      } catch (error) {
        this.logger.error(`Failed to parse plugin_registry row for ${row.pluginId}`, String(error), {
          pluginId: row.pluginId,
          action: 'registry_row_parse_failed',
        });
      }
    }
    this.registry = next;
  }

  private handleRemoteRegistryMessage(raw: string): void {
    if (this.destroyed || !this.isPostgresBacked()) return;
    let payload: { origin?: unknown; pluginId?: unknown };
    try {
      payload = JSON.parse(raw) as { origin?: unknown; pluginId?: unknown };
    } catch {
      return;
    }
    if (payload.origin === this.instanceId) return;
    const pluginId = typeof payload.pluginId === 'string' && payload.pluginId.length > 0 ? payload.pluginId : undefined;
    void this.enqueueRegistryOp(async () => {
      if (this.destroyed) return;
      await this.fetchRegistryFromDb(pluginId);
      if (this.destroyed) return;
      this.notifyRemoteListeners(pluginId);
    }).catch(error => {
      this.logger.warn(
        `Failed to refresh plugin registry after remote invalidation: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { pluginId, action: 'registry_remote_refresh_failed' },
      );
    });
  }

  private publishRegistryInvalidation(pluginId?: string): void {
    if (!this.isPostgresBacked() || !this.cacheService?.isEnabled()) return;
    const payload = JSON.stringify({ origin: this.instanceId, pluginId });
    const warnFailure = (reason?: unknown): void => {
      let detail = '';
      if (reason instanceof Error) {
        detail = `: ${reason.message}`;
      } else if (typeof reason === 'string' && reason.length > 0) {
        detail = `: ${reason}`;
      } else if (reason !== undefined) {
        try {
          detail = `: ${JSON.stringify(reason)}`;
        } catch {
          detail = ': unknown error';
        }
      }
      this.logger.warn(
        `Failed to publish plugin registry invalidation to Redis${detail}; peer replicas will converge on periodic refresh`,
        { pluginId, action: 'registry_invalidation_publish_failed' },
      );
    };
    try {
      void Promise.resolve(this.cacheService.publish(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, payload)).then(
        published => {
          if (published === false) warnFailure();
        },
        error => warnFailure(error),
      );
    } catch (error) {
      warnFailure(error);
    }
  }

  private enqueueRegistryOp<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.registryWriteQueue;
    const run = previous.then(fn, fn);
    this.registryWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Wait for all queued Postgres registry writes and remote refreshes to settle. */
  async flushRegistryWrites(): Promise<void> {
    await this.registryWriteQueue;
  }

  private async upsertRegistryRow(pluginId: string, serialized: string, updatedAt: Date): Promise<void> {
    if (!this.mainDataSource) return;
    await this.mainDataSource.query(
      `INSERT INTO ${this.pgTable('plugin_registry')} ("pluginId", "entryJson", "updatedAt")
       VALUES ($1, $2, $3)
       ON CONFLICT ("pluginId") DO UPDATE
       SET "entryJson" = EXCLUDED."entryJson",
           "updatedAt" = EXCLUDED."updatedAt"`,
      [pluginId, serialized, updatedAt],
    );
  }

  private async deleteRegistryRow(pluginId: string): Promise<void> {
    if (!this.mainDataSource) return;
    await this.mainDataSource.query(`DELETE FROM ${this.pgTable('plugin_registry')} WHERE "pluginId" = $1`, [pluginId]);
  }

  private unwrapReturningRows<T>(rawResult: T[] | [T[], number]): T[] {
    if (Array.isArray(rawResult) && Array.isArray(rawResult[0])) {
      return rawResult[0];
    }
    return Array.isArray(rawResult) ? (rawResult as T[]) : [];
  }

  /**
   * Atomically patch selected top-level fields of an existing PostgreSQL `plugin_registry` row
   * using jsonb key removal + merge so concurrent updates to disjoint fields (e.g. config on one
   * replica and activeSessions or status on another) never clobber one another, and a stale patch
   * never resurrects a remotely deleted row. When `configDefaults` is provided, defaults are merged
   * underneath the live `entryJson->'config'` object in SQL (`$5::jsonb || existing_config`) so
   * concurrent peer writes to any config key are preserved atomically.
   */
  private async patchRegistryRow(
    pluginId: string,
    change: Partial<PluginRegistryEntry>,
    updatedAt: Date,
    configDefaults?: Record<string, unknown>,
  ): Promise<PluginRegistryEntry | null> {
    if (!this.mainDataSource) return null;
    const removedKeys: string[] = [];
    const patch: Record<string, unknown> = { updatedAt };
    for (const [key, value] of Object.entries(change)) {
      if (value === undefined) {
        removedKeys.push(key);
      } else {
        patch[key] = value;
      }
    }
    assertNoNulForPostgres(pluginId, 'Plugin id');
    assertNoNulForPostgres(patch);
    assertNoNulForPostgres(removedKeys);
    if (configDefaults !== undefined) {
      assertNoNulForPostgres(configDefaults);
    }
    const baseExpr = '(("entryJson"::jsonb - $4::text[]) || $2::jsonb)';
    const hasDefaults = configDefaults !== undefined;
    const entryExpr = hasDefaults
      ? `jsonb_set(
           ${baseExpr},
           '{config}',
           CASE
             WHEN jsonb_typeof(${baseExpr}->'config') = 'object'
               THEN $5::jsonb || (${baseExpr}->'config')
             ELSE $5::jsonb
           END,
           true
         )::text`
      : `${baseExpr}::text`;
    const params: unknown[] = hasDefaults
      ? [pluginId, JSON.stringify(patch), updatedAt, removedKeys, JSON.stringify(configDefaults)]
      : [pluginId, JSON.stringify(patch), updatedAt, removedKeys];
    type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
    // TypeORM's PostgresQueryRunner returns [rows, affected] for UPDATE ... RETURNING, whereas unit-test
    // fakes return rows directly. Unwrap both shapes cleanly.
    const rawResult = await this.mainDataSource.query<RegistryRow[] | [RegistryRow[], number]>(
      `UPDATE ${this.pgTable('plugin_registry')}
       SET "entryJson" = ${entryExpr},
           "updatedAt" = $3
       WHERE "pluginId" = $1
       RETURNING "pluginId", "entryJson", "updatedAt"`,
      params,
    );
    const rows = this.unwrapReturningRows(rawResult);
    if (rows.length === 0) return null;
    return this.deserializeRegistryEntry(rows[0].entryJson, rows[0].updatedAt);
  }

  private async execPatchSessionConfigEntryQuery(
    query: <T = unknown>(sql: string, params?: unknown[]) => Promise<T>,
    pluginId: string,
    sessionId: string,
    sessionConfig: Record<string, unknown> | undefined,
    updatedAt: Date,
  ): Promise<PluginRegistryEntry | null> {
    type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
    assertNoNulForPostgres(pluginId, 'Plugin id');
    assertNoNulForPostgres(sessionId, 'Session id');
    if (sessionConfig !== undefined) {
      assertNoNulForPostgres(sessionConfig);
    }
    const registryTable = this.pgTable('plugin_registry');
    const updatedAtPatch = JSON.stringify({ updatedAt });
    const rawResult =
      sessionConfig !== undefined
        ? await query<RegistryRow[] | [RegistryRow[], number]>(
            `UPDATE ${registryTable}
             SET "entryJson" = (
               jsonb_set(
                 CASE
                   WHEN jsonb_typeof("entryJson"::jsonb->'sessionConfig') = 'object'
                     THEN "entryJson"::jsonb
                   ELSE jsonb_set("entryJson"::jsonb, '{sessionConfig}', '{}'::jsonb, true)
                 END,
                 ARRAY['sessionConfig', $2::text],
                 $3::jsonb,
                 true
               ) || $5::jsonb
             )::text,
                 "updatedAt" = $4
             WHERE "pluginId" = $1
             RETURNING "pluginId", "entryJson", "updatedAt"`,
            [pluginId, sessionId, JSON.stringify(sessionConfig), updatedAt, updatedAtPatch],
          )
        : await query<RegistryRow[] | [RegistryRow[], number]>(
            `UPDATE ${registryTable}
             SET "entryJson" = (
               CASE
                 WHEN jsonb_typeof("entryJson"::jsonb->'sessionConfig') = 'object' THEN
                   CASE
                     WHEN (("entryJson"::jsonb->'sessionConfig') - $2::text) = '{}'::jsonb
                       THEN "entryJson"::jsonb - 'sessionConfig'
                     ELSE ("entryJson"::jsonb #- ARRAY['sessionConfig', $2::text])
                   END
                 ELSE "entryJson"::jsonb - 'sessionConfig'
               END
               || $4::jsonb
             )::text,
                 "updatedAt" = $3
             WHERE "pluginId" = $1
             RETURNING "pluginId", "entryJson", "updatedAt"`,
            [pluginId, sessionId, updatedAt, updatedAtPatch],
          );
    const rows = this.unwrapReturningRows(rawResult);
    if (rows.length === 0) return null;
    return this.deserializeRegistryEntry(rows[0].entryJson, rows[0].updatedAt);
  }

  /**
   * Atomically set or remove a single session entry inside `entryJson->'sessionConfig'` in PostgreSQL
   * so concurrent cross-replica updates to distinct sessions both survive. Removing the last session
   * entry drops the `"sessionConfig"` key cleanly.
   */
  private async patchSessionConfigEntryRow(
    pluginId: string,
    sessionId: string,
    sessionConfig: Record<string, unknown> | undefined,
    updatedAt: Date,
  ): Promise<PluginRegistryEntry | null> {
    if (!this.mainDataSource) return null;
    return this.execPatchSessionConfigEntryQuery(
      (sql, params) => this.mainDataSource!.query(sql, params),
      pluginId,
      sessionId,
      sessionConfig,
      updatedAt,
    );
  }

  /**
   * Atomically read-modify-write a single session entry inside `entryJson->'sessionConfig'` inside a
   * PostgreSQL `SELECT ... FOR UPDATE` transaction so callers computing the next slice (for example
   * secret restoration) evaluate against the latest locked base config and sessionConfig.
   */
  private async patchSessionConfigEntryLockedRow(
    pluginId: string,
    sessionId: string,
    computeEntry: (current: PluginRegistryEntry) => Record<string, unknown> | undefined,
    updatedAt: Date,
  ): Promise<{ kind: 'missing' } | { kind: 'updated'; entry: PluginRegistryEntry }> {
    if (!this.mainDataSource) return { kind: 'missing' };
    assertNoNulForPostgres(pluginId, 'Plugin id');
    assertNoNulForPostgres(sessionId, 'Session id');
    type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
    const runWithQuery = async (
      query: <T = unknown>(sql: string, params?: unknown[]) => Promise<T>,
    ): Promise<{ kind: 'missing' } | { kind: 'updated'; entry: PluginRegistryEntry }> => {
      const currentRows = await query<RegistryRow[]>(
        `SELECT "pluginId", "entryJson", "updatedAt" FROM ${this.pgTable('plugin_registry')} WHERE "pluginId" = $1 FOR UPDATE`,
        [pluginId],
      );
      if (currentRows.length === 0) return { kind: 'missing' };
      const currentEntry = this.deserializeRegistryEntry(currentRows[0].entryJson, currentRows[0].updatedAt);
      const rawNext = computeEntry(currentEntry);
      const normalized = rawNext && Object.keys(rawNext).length > 0 ? rawNext : undefined;
      const updated = await this.execPatchSessionConfigEntryQuery(query, pluginId, sessionId, normalized, updatedAt);
      if (!updated) return { kind: 'missing' };
      return { kind: 'updated', entry: updated };
    };
    if (typeof this.mainDataSource.transaction === 'function') {
      return this.mainDataSource.transaction(manager => runWithQuery((sql, params) => manager.query(sql, params)));
    }
    return runWithQuery((sql, params) => this.mainDataSource!.query(sql, params));
  }

  /**
   * Atomically apply a {@link PluginSessionsDelta} to `entryJson->'activeSessions'` in PostgreSQL
   * inside a row-locked `SELECT ... FOR UPDATE` transaction so concurrent replicas adding or
   * removing distinct concrete sessions serialize cleanly without losing updates, while preserving
   * `undefined` = `['*']` wildcard semantics via {@link applyPluginSessionsDelta}.
   */
  private async patchSessionsDeltaRow(
    pluginId: string,
    delta: PluginSessionsDelta,
    updatedAt: Date,
  ): Promise<PluginRegistryEntry | null> {
    if (!this.mainDataSource) return null;
    assertNoNulForPostgres(pluginId, 'Plugin id');
    type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
    const runWithQuery = async (
      query: <T = unknown>(sql: string, params?: unknown[]) => Promise<T>,
    ): Promise<PluginRegistryEntry | null> => {
      const registryTable = this.pgTable('plugin_registry');
      const currentRows = await query<RegistryRow[]>(
        `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable} WHERE "pluginId" = $1 FOR UPDATE`,
        [pluginId],
      );
      if (currentRows.length === 0) return null;
      const currentEntry = this.deserializeRegistryEntry(currentRows[0].entryJson, currentRows[0].updatedAt);
      const nextSessions = applyPluginSessionsDelta(currentEntry.activeSessions, delta);
      assertNoNulForPostgres(nextSessions);
      const patch = JSON.stringify({ activeSessions: nextSessions, updatedAt });
      const rawResult = await query<RegistryRow[] | [RegistryRow[], number]>(
        `UPDATE ${registryTable}
         SET "entryJson" = ("entryJson"::jsonb || $2::jsonb)::text,
             "updatedAt" = $3
         WHERE "pluginId" = $1
         RETURNING "pluginId", "entryJson", "updatedAt"`,
        [pluginId, patch, updatedAt],
      );
      const rows = this.unwrapReturningRows(rawResult);
      if (rows.length === 0) return null;
      return this.deserializeRegistryEntry(rows[0].entryJson, rows[0].updatedAt);
    };
    if (typeof this.mainDataSource.transaction === 'function') {
      return this.mainDataSource.transaction(manager => runWithQuery((sql, params) => manager.query(sql, params)));
    }
    return runWithQuery((sql, params) => this.mainDataSource!.query(sql, params));
  }

  /**
   * Atomically read-modify-write `entryJson->'config'` (and optionally `sessionConfig`) inside a
   * PostgreSQL `SELECT ... FOR UPDATE` transaction so concurrent replicas projecting wildcard
   * configs or updating operator config serialize cleanly against the latest persisted row.
   * Returning `null` from `computeChange` aborts the update cleanly without modifying the row.
   */
  private async patchConfigLockedRow(
    pluginId: string,
    computeChange: (current: PluginRegistryEntry) => {
      config: Record<string, unknown>;
      sessionConfig?: Record<string, Record<string, unknown>>;
    } | null,
    updatedAt: Date,
  ): Promise<{ kind: 'aborted' } | { kind: 'missing' } | { kind: 'updated'; entry: PluginRegistryEntry }> {
    if (!this.mainDataSource) return { kind: 'missing' };
    assertNoNulForPostgres(pluginId, 'Plugin id');
    type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
    const runWithQuery = async (
      query: <T = unknown>(sql: string, params?: unknown[]) => Promise<T>,
    ): Promise<{ kind: 'aborted' } | { kind: 'missing' } | { kind: 'updated'; entry: PluginRegistryEntry }> => {
      const registryTable = this.pgTable('plugin_registry');
      const currentRows = await query<RegistryRow[]>(
        `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable} WHERE "pluginId" = $1 FOR UPDATE`,
        [pluginId],
      );
      if (currentRows.length === 0) return { kind: 'missing' };
      const currentEntry = this.deserializeRegistryEntry(currentRows[0].entryJson, currentRows[0].updatedAt);
      const change = computeChange(currentEntry);
      if (change === null) return { kind: 'aborted' };
      assertNoNulForPostgres(change);
      const patch = JSON.stringify({
        config: change.config,
        ...(change.sessionConfig !== undefined ? { sessionConfig: change.sessionConfig } : {}),
        updatedAt,
      });
      const rawResult = await query<RegistryRow[] | [RegistryRow[], number]>(
        `UPDATE ${registryTable}
         SET "entryJson" = ("entryJson"::jsonb || $2::jsonb)::text,
             "updatedAt" = $3
         WHERE "pluginId" = $1
         RETURNING "pluginId", "entryJson", "updatedAt"`,
        [pluginId, patch, updatedAt],
      );
      const rows = this.unwrapReturningRows(rawResult);
      if (rows.length === 0) return { kind: 'missing' };
      return { kind: 'updated', entry: this.deserializeRegistryEntry(rows[0].entryJson, rows[0].updatedAt) };
    };
    if (typeof this.mainDataSource.transaction === 'function') {
      return this.mainDataSource.transaction(manager => runWithQuery((sql, params) => manager.query(sql, params)));
    }
    return runWithQuery((sql, params) => this.mainDataSource!.query(sql, params));
  }

  private normalizeForJsonComparison(value: unknown): unknown {
    return normalizeForJsonComparison(value);
  }

  /**
   * Whether two registry snapshots differ in any runtime-reconciled field (operator enable intent,
   * base config, active sessions, or per-session config). Ignores metadata-only fields like
   * `version`, `name`, and `updatedAt` so local upgrades never trigger spurious remote reconciles.
   */
  private hasRuntimeRegistryDelta(a: PluginRegistryEntry, b: PluginRegistryEntry): boolean {
    return (
      (a.enabledByOperator ?? false) !== (b.enabledByOperator ?? false) ||
      !isDeepStrictEqual(
        this.normalizeForJsonComparison(a.config ?? {}),
        this.normalizeForJsonComparison(b.config ?? {}),
      ) ||
      !isDeepStrictEqual(
        this.normalizeForJsonComparison(a.activeSessions ?? null),
        this.normalizeForJsonComparison(b.activeSessions ?? null),
      ) ||
      !isDeepStrictEqual(
        this.normalizeForJsonComparison(a.sessionConfig ?? null),
        this.normalizeForJsonComparison(b.sessionConfig ?? null),
      )
    );
  }

  private enqueueBestEffortPostgresPatch(pluginId: string, change: Partial<PluginRegistryEntry>): void {
    void this.enqueueRegistryOp(async () => {
      if (this.destroyed) return;
      const current = this.registry.get(pluginId);
      if (!current) return;
      const updatedAt = new Date();
      try {
        const persisted = await this.patchRegistryRow(pluginId, change, updatedAt);
        if (this.destroyed) return;
        if (!persisted) {
          this.registry.delete(pluginId);
          this.notifyRemoteListeners(pluginId);
          return;
        }
        const expectedLocal: PluginRegistryEntry = { ...current, ...change, updatedAt };
        this.registry.set(pluginId, persisted);
        this.publishRegistryInvalidation(pluginId);
        if (this.hasRuntimeRegistryDelta(expectedLocal, persisted)) {
          this.notifyRemoteListeners(pluginId);
        }
      } catch (error) {
        this.logger.error('Failed to save plugin registry row to PostgreSQL', String(error), {
          pluginId: pluginId.split('\u0000').join('\\u0000'),
          action: 'registry_save_failed',
        });
        if (error instanceof PluginRegistryNulError) {
          return;
        }
        Object.assign(current, change, { updatedAt });
        this.registry.set(pluginId, current);
      }
    });
  }

  private enqueueBestEffortPostgresSetEntry(snapshot: PluginRegistryEntry): void {
    const pluginId = snapshot.id;
    void this.enqueueRegistryOp(async () => {
      if (this.destroyed) return;
      const updatedAt =
        snapshot.updatedAt instanceof Date ? snapshot.updatedAt : new Date(snapshot.updatedAt ?? Date.now());
      const candidate: PluginRegistryEntry = { ...snapshot, updatedAt };
      if (containsNul(candidate)) {
        this.logger.error(
          'Failed to save plugin registry row to PostgreSQL',
          'Plugin registry entry must not contain NUL characters',
          {
            pluginId: pluginId.split('\u0000').join('\\u0000'),
            action: 'registry_save_failed',
          },
        );
        return;
      }
      const serialized = JSON.stringify(candidate);
      try {
        await this.upsertRegistryRow(pluginId, serialized, updatedAt);
        if (this.destroyed) return;
        this.registry.set(pluginId, candidate);
        this.publishRegistryInvalidation(pluginId);
      } catch (error) {
        if (this.destroyed) return;
        this.logger.error('Failed to save plugin registry row to PostgreSQL', String(error), {
          pluginId,
          action: 'registry_save_failed',
        });
        this.registry.set(pluginId, candidate);
      }
    });
  }

  private enqueueBestEffortPostgresDelete(pluginId: string): void {
    void this.enqueueRegistryOp(async () => {
      if (this.destroyed) return;
      try {
        await this.deleteRegistryRow(pluginId);
        if (this.destroyed) return;
        this.registry.delete(pluginId);
        this.publishRegistryInvalidation(pluginId);
      } catch (error) {
        if (this.destroyed) return;
        this.logger.error('Failed to delete plugin registry row from PostgreSQL', String(error), {
          pluginId,
          action: 'registry_save_failed',
        });
        this.registry.delete(pluginId);
      }
    });
  }

  private loadRegistry(): void {
    try {
      if (fs.existsSync(this.registryPath)) {
        const content = fs.readFileSync(this.registryPath, 'utf-8');
        const entries: unknown = JSON.parse(content);
        if (!Array.isArray(entries)) throw new Error('registry is not a JSON array');
        this.registry = new Map((entries as PluginRegistryEntry[]).map(e => [e.id, e]));
        this.logger.debug(`Loaded ${this.registry.size} plugins from registry`, {
          action: 'registry_loaded',
        });
      }
    } catch (error) {
      // The next save (every boot registers plugins) would replace the unreadable file with an empty
      // registry, losing every plugin's config, secrets and enable decision for good. Move it aside
      // first so the operator can repair and restore it.
      const movedTo = `${this.registryPath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.registryPath, movedTo);
        this.logger.error(`Failed to load plugin registry; moved it to ${movedTo}`, String(error), {
          action: 'registry_load_failed',
          movedTo,
        });
      } catch {
        this.logger.error('Failed to load plugin registry', String(error), {
          action: 'registry_load_failed',
        });
      }
    }
  }

  /** Best-effort write, for the load path and runtime status, where a disk fault must not fail the caller. */
  private saveRegistry(): void {
    if (this.isPostgresBacked()) return;
    try {
      this.writeRegistry();
    } catch {
      /* logged by writeRegistry */
    }
  }

  private writeRegistry(): void {
    try {
      const dir = path.dirname(this.registryPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      try {
        // Preserve an intentionally owner-readonly directory while removing group/other access.
        fs.chmodSync(dir, fs.statSync(dir).mode & 0o7700);
      } catch {
        /* best-effort hardening */
      }

      const entries = Array.from(this.registry.values());
      // Owner-only: plugin config can hold secrets (e.g. an API key). writeFileSync's mode only
      // applies on CREATE, so chmod an already-existing, looser file too (best-effort).
      atomicWriteFileSync(this.registryPath, JSON.stringify(entries, null, 2), { mode: 0o600, durable: true });
      try {
        fs.chmodSync(this.registryPath, 0o600);
      } catch {
        /* best-effort hardening */
      }
    } catch (error) {
      this.logger.error('Failed to save plugin registry', String(error), {
        action: 'registry_save_failed',
      });
      throw error;
    }
  }

  /**
   * Apply a change to an entry and write it. With `mustPersist` a registry that cannot be written puts the entry
   * back and throws PluginRegistryWriteError; without it the change stays and the write is best-effort.
   */
  private commitEntryChange(
    pluginId: string,
    change: Partial<PluginRegistryEntry>,
    { mustPersist = false }: RegistryWriteOptions = {},
  ): void {
    if (this.isPostgresBacked()) {
      if (mustPersist) {
        throw new Error(
          'PluginStorageService.commitEntryChange with mustPersist=true is not supported on PostgreSQL; use commitEntryChangeDurable',
        );
      }
      this.enqueueBestEffortPostgresPatch(pluginId, change);
      return;
    }
    const entry = this.registry.get(pluginId);
    if (!entry) return;
    if (!mustPersist) {
      Object.assign(entry, change, { updatedAt: new Date() });
      this.saveRegistry();
      return;
    }
    const keys = [...Object.keys(change), 'updatedAt'] as (keyof PluginRegistryEntry)[];
    const previous = Object.fromEntries(keys.map(key => [key, entry[key]])) as Partial<PluginRegistryEntry>;
    Object.assign(entry, change, { updatedAt: new Date() });
    try {
      this.writeRegistry();
    } catch (error) {
      Object.assign(entry, previous);
      throw new PluginRegistryWriteError(error);
    }
  }

  /**
   * Async durable counterpart to {@link commitEntryChange}: awaits PostgreSQL persistence when
   * `MAIN_DATABASE_TYPE=postgres`, reading the latest entry, cloning/serializing, writing to
   * PostgreSQL, and updating the in-memory cache strictly inside `enqueueRegistryOp` so concurrent
   * writes or remote reloads can never interleave or leak failed mutations. On SQLite, delegates
   * directly to synchronous {@link commitEntryChange}.
   */
  private async commitEntryChangeDurable(
    pluginId: string,
    change: Partial<PluginRegistryEntry>,
    { mustPersist = false }: RegistryWriteOptions = {},
  ): Promise<void> {
    if (!this.isPostgresBacked()) {
      this.commitEntryChange(pluginId, change, { mustPersist });
      return;
    }
    await this.enqueueRegistryOp(async () => {
      const current = this.registry.get(pluginId);
      if (!current && !mustPersist) {
        return;
      }
      const updatedAt = new Date();
      try {
        const persisted = await this.patchRegistryRow(pluginId, change, updatedAt);
        if (!persisted) {
          this.registry.delete(pluginId);
          if (!this.destroyed) {
            this.notifyRemoteListeners(pluginId);
          }
          if (mustPersist) {
            throw new PluginRegistryWriteError(new Error(`Plugin ${pluginId} no longer exists in registry`));
          }
          return;
        }
        const expectedLocal: PluginRegistryEntry | undefined = current
          ? { ...current, ...change, updatedAt }
          : undefined;
        this.registry.set(pluginId, persisted);
        this.publishRegistryInvalidation(pluginId);
        if (!this.destroyed && (!expectedLocal || this.hasRuntimeRegistryDelta(expectedLocal, persisted))) {
          this.notifyRemoteListeners(pluginId);
        }
      } catch (error) {
        if (error instanceof PluginRegistryWriteError) throw error;
        this.logger.error('Failed to save plugin registry row to PostgreSQL', String(error), {
          pluginId: pluginId.split('\u0000').join('\\u0000'),
          action: 'registry_save_failed',
        });
        if (mustPersist) {
          throw new PluginRegistryWriteError(error);
        }
        if (error instanceof PluginRegistryNulError) {
          return;
        }
        if (current) {
          Object.assign(current, change, { updatedAt });
          this.registry.set(pluginId, current);
        }
      }
    });
  }

  // ============================================================================
  // Registry Methods
  // ============================================================================

  getPluginEntry(pluginId: string): PluginRegistryEntry | undefined {
    return this.registry.get(pluginId);
  }

  setPluginEntry(entry: PluginRegistryEntry): void {
    if (this.isPostgresBacked() && containsNul(entry)) {
      this.logger.error(
        'Failed to save plugin registry row to PostgreSQL',
        'Plugin registry entry must not contain NUL characters',
        {
          pluginId: typeof entry.id === 'string' ? entry.id.split('\u0000').join('\\u0000') : String(entry.id),
          action: 'registry_save_failed',
        },
      );
      return;
    }
    entry.updatedAt = new Date();
    this.registry.set(entry.id, entry);
    if (this.isPostgresBacked()) {
      this.enqueueBestEffortPostgresSetEntry({ ...entry });
      return;
    }
    this.saveRegistry();
  }

  /**
   * Boot-time entry reconciliation for a loaded plugin.
   *
   * On SQLite (single-node), reconciles the local registry row with status=INSTALLED while preserving
   * operator config, per-session settings, and enabledByOperator.
   *
   * On PostgreSQL (multi-replica HA), avoids clobbering concurrent peer updates or status and avoids
   * emitting redundant Redis invalidations when a replica boots: inserts with ON CONFLICT DO NOTHING
   * only if absent, and otherwise re-reads the current database row inside the serialized queue,
   * writing back only if manifest metadata, missing schema defaults, or legacy enabledByOperator
   * normalization actually differ.
   */
  ensurePluginEntry(
    manifest: Pick<PluginManifest, 'id' | 'type' | 'name' | 'version'>,
    builtIn: boolean,
    seedConfig: (stored: Record<string, unknown>) => Record<string, unknown>,
  ): void {
    const existing = this.registry.get(manifest.id);
    const previous = existing ? { ...existing } : undefined;
    const isPlainConfigObject = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!this.isPostgresBacked()) {
      const enabledByOperator = existing?.enabledByOperator ?? existing?.status === PluginStatus.ENABLED;
      const existingConfig = isPlainConfigObject(existing?.config) ? existing.config : {};
      this.registry.set(manifest.id, {
        id: manifest.id,
        type: manifest.type,
        name: manifest.name,
        version: manifest.version,
        status: PluginStatus.INSTALLED,
        config: seedConfig(existingConfig),
        builtIn,
        installedAt: existing?.installedAt ?? new Date(),
        updatedAt: new Date(),
        activeSessions: existing?.activeSessions,
        sessionConfig: existing?.sessionConfig,
        enabledByOperator,
      });
      try {
        this.writeRegistry();
        this.pendingEnsureOps.delete(manifest.id);
      } catch (error) {
        const writeErr = error instanceof Error ? error : new Error(String(error));
        this.pendingEnsureOps.set(manifest.id, { done: Promise.resolve(writeErr), previous });
      }
      return;
    }

    let optimisticEntry: PluginRegistryEntry | undefined;
    const manifestFields = {
      id: manifest.id,
      type: manifest.type,
      name: manifest.name,
      version: manifest.version,
    };
    const rejectNulEnsure = (): void => {
      const err = new Error('Plugin registry entry must not contain NUL characters');
      this.logger.error('Failed to ensure plugin registry row in PostgreSQL', err.message, {
        pluginId: manifest.id.split('\u0000').join('\\u0000'),
        action: 'registry_save_failed',
      });
      this.pendingEnsureOps.set(manifest.id, { done: Promise.resolve(err), previous });
    };
    if (containsNul(manifestFields)) {
      rejectNulEnsure();
      return;
    }
    if (!existing) {
      const now = new Date();
      optimisticEntry = {
        id: manifest.id,
        type: manifest.type,
        name: manifest.name,
        version: manifest.version,
        status: PluginStatus.INSTALLED,
        config: seedConfig({}),
        builtIn,
        installedAt: now,
        updatedAt: now,
        enabledByOperator: false,
      };
      if (containsNul(optimisticEntry)) {
        rejectNulEnsure();
        return;
      }
      this.registry.set(manifest.id, optimisticEntry);
    } else {
      const existingConfigIsObject = isPlainConfigObject(existing.config);
      const existingConfig = existingConfigIsObject ? existing.config : {};
      const mergedConfig = seedConfig(existingConfig);
      const enabledByOperator = existing.enabledByOperator ?? existing.status === PluginStatus.ENABLED;
      const changed =
        existing.type !== manifest.type ||
        existing.name !== manifest.name ||
        existing.version !== manifest.version ||
        existing.builtIn !== builtIn ||
        existing.enabledByOperator !== enabledByOperator ||
        !existingConfigIsObject ||
        !isDeepStrictEqual(
          this.normalizeForJsonComparison(existingConfig),
          this.normalizeForJsonComparison(mergedConfig),
        );
      if (changed) {
        optimisticEntry = {
          ...existing,
          type: manifest.type,
          name: manifest.name,
          version: manifest.version,
          builtIn,
          config: mergedConfig,
          enabledByOperator,
        };
        if (containsNul(optimisticEntry)) {
          rejectNulEnsure();
          return;
        }
        this.registry.set(manifest.id, optimisticEntry);
      }
    }

    const done = this.enqueueRegistryOp<Error | null>(async () => {
      if (this.destroyed || !this.mainDataSource) return null;
      type RegistryRow = { pluginId: string; entryJson: string; updatedAt: Date | string };
      try {
        const registryTable = this.pgTable('plugin_registry');
        let rows = await this.mainDataSource.query<RegistryRow[]>(
          `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable} WHERE "pluginId" = $1`,
          [manifest.id],
        );
        if (this.destroyed) return null;

        if (rows.length === 0) {
          const now = new Date();
          const initial: PluginRegistryEntry = {
            id: manifest.id,
            type: manifest.type,
            name: manifest.name,
            version: manifest.version,
            status: PluginStatus.INSTALLED,
            config: seedConfig({}),
            builtIn,
            installedAt: now,
            updatedAt: now,
            enabledByOperator: false,
          };
          assertNoNulForPostgres(initial);
          const rawInserted = await this.mainDataSource.query<
            Array<{ pluginId: string }> | [Array<{ pluginId: string }>, number]
          >(
            `INSERT INTO ${registryTable} ("pluginId", "entryJson", "updatedAt")
             VALUES ($1, $2, $3)
             ON CONFLICT ("pluginId") DO NOTHING
             RETURNING "pluginId"`,
            [manifest.id, JSON.stringify(initial), now],
          );
          if (this.destroyed) return null;
          const inserted = this.unwrapReturningRows(rawInserted);
          if (inserted.length > 0) {
            this.registry.set(manifest.id, initial);
            this.publishRegistryInvalidation(manifest.id);
            return null;
          }
          rows = await this.mainDataSource.query<RegistryRow[]>(
            `SELECT "pluginId", "entryJson", "updatedAt" FROM ${registryTable} WHERE "pluginId" = $1`,
            [manifest.id],
          );
          if (this.destroyed) return null;
          if (rows.length === 0) {
            this.registry.delete(manifest.id);
            this.notifyRemoteListeners(manifest.id);
            return null;
          }
        }

        const dbEntry = this.deserializeRegistryEntry(rows[0].entryJson, rows[0].updatedAt);
        const prevInMemory = this.registry.get(manifest.id);
        const rawDbConfig = dbEntry.config;
        const dbConfigIsObject = isPlainConfigObject(rawDbConfig);
        const baseConfig = dbConfigIsObject ? rawDbConfig : {};
        const mergedConfig = seedConfig(baseConfig);
        const configDefaults = Object.fromEntries(
          Object.entries(seedConfig({})).filter(([, value]) => value !== undefined),
        );
        const isPureDefaultFill = isDeepStrictEqual(
          this.normalizeForJsonComparison({ ...configDefaults, ...baseConfig }),
          this.normalizeForJsonComparison(mergedConfig),
        );
        const enabledByOperator = dbEntry.enabledByOperator ?? dbEntry.status === PluginStatus.ENABLED;
        const metadataChanged =
          dbEntry.type !== manifest.type ||
          dbEntry.name !== manifest.name ||
          dbEntry.version !== manifest.version ||
          dbEntry.builtIn !== builtIn;
        const enabledChanged = dbEntry.enabledByOperator !== enabledByOperator;
        const configSeeded =
          !dbConfigIsObject ||
          !isDeepStrictEqual(
            this.normalizeForJsonComparison(baseConfig),
            this.normalizeForJsonComparison(mergedConfig),
          );
        const needsWrite = metadataChanged || enabledChanged || configSeeded;

        if (!needsWrite) {
          this.registry.set(manifest.id, dbEntry);
          if (prevInMemory && this.hasRuntimeRegistryDelta(prevInMemory, dbEntry)) {
            this.notifyRemoteListeners(manifest.id);
          }
          return null;
        }

        const patch: Partial<PluginRegistryEntry> = {
          ...(metadataChanged ? { type: manifest.type, name: manifest.name, version: manifest.version, builtIn } : {}),
          ...(enabledChanged ? { enabledByOperator } : {}),
          ...(configSeeded && !isPureDefaultFill ? { config: mergedConfig } : {}),
        };
        const persisted = await this.patchRegistryRow(
          manifest.id,
          patch,
          new Date(),
          configSeeded && isPureDefaultFill ? configDefaults : undefined,
        );
        if (this.destroyed) return null;
        if (!persisted) {
          this.registry.delete(manifest.id);
          this.notifyRemoteListeners(manifest.id);
          return null;
        }
        this.registry.set(manifest.id, persisted);
        this.publishRegistryInvalidation(manifest.id);
        if (prevInMemory && this.hasRuntimeRegistryDelta(prevInMemory, persisted)) {
          this.notifyRemoteListeners(manifest.id);
        }
        return null;
      } catch (error) {
        this.logger.error('Failed to ensure plugin registry row in PostgreSQL', String(error), {
          pluginId: manifest.id,
          action: 'registry_save_failed',
        });
        if (optimisticEntry && this.registry.get(manifest.id) === optimisticEntry) {
          if (previous) this.registry.set(manifest.id, previous);
          else this.registry.delete(manifest.id);
        }
        return error instanceof Error ? error : new Error(String(error));
      }
    });
    const record = { done, previous };
    this.pendingEnsureOps.set(manifest.id, record);
    void done.then(err => {
      if (err === null && this.pendingEnsureOps.get(manifest.id) === record) {
        this.pendingEnsureOps.delete(manifest.id);
      }
    });
  }

  /**
   * Wait for the most recent {@link ensurePluginEntry} for `pluginId` to finish persisting,
   * throwing {@link PluginRegistryWriteError} (and rolling back the local entry on SQLite) if
   * persistence failed or the row is absent after commit.
   */
  async awaitEnsuredPluginEntryDurable(pluginId: string): Promise<void> {
    const pending = this.pendingEnsureOps.get(pluginId);
    if (pending) {
      this.pendingEnsureOps.delete(pluginId);
      const err = await pending.done;
      if (err) {
        if (!this.isPostgresBacked()) {
          if (pending.previous) this.registry.set(pluginId, pending.previous);
          else this.registry.delete(pluginId);
        }
        throw new PluginRegistryWriteError(err);
      }
    } else if (this.isPostgresBacked()) {
      await this.flushRegistryWrites();
    }
    if (!this.registry.has(pluginId)) {
      throw new PluginRegistryWriteError(new Error(`Plugin ${pluginId} was not persisted in registry`));
    }
  }

  /**
   * Durable counterpart to {@link ensurePluginEntry}: persists the entry and throws
   * {@link PluginRegistryWriteError} if the write fails.
   */
  async ensurePluginEntryDurable(
    manifest: Pick<PluginManifest, 'id' | 'type' | 'name' | 'version'>,
    builtIn: boolean,
    seedConfig: (stored: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    this.ensurePluginEntry(manifest, builtIn, seedConfig);
    await this.awaitEnsuredPluginEntryDurable(manifest.id);
  }

  /** Throws PluginRegistryWriteError, keeping the entry, when the registry cannot be written. */
  deletePluginEntry(pluginId: string): void {
    if (this.isPostgresBacked()) {
      this.enqueueBestEffortPostgresDelete(pluginId);
      return;
    }
    const entry = this.registry.get(pluginId);
    if (!entry) return;
    this.registry.delete(pluginId);
    try {
      this.writeRegistry();
    } catch (error) {
      this.registry.set(pluginId, entry);
      throw new PluginRegistryWriteError(error);
    }
  }

  /** Async durable counterpart to {@link deletePluginEntry}: awaits PostgreSQL deletion when enabled. */
  async deletePluginEntryDurable(pluginId: string): Promise<void> {
    if (!this.isPostgresBacked()) {
      this.deletePluginEntry(pluginId);
      return;
    }
    await this.enqueueRegistryOp(async () => {
      try {
        await this.deleteRegistryRow(pluginId);
        this.registry.delete(pluginId);
        this.publishRegistryInvalidation(pluginId);
      } catch (error) {
        this.logger.error('Failed to delete plugin registry row from PostgreSQL', String(error), {
          pluginId,
          action: 'registry_save_failed',
        });
        throw new PluginRegistryWriteError(error);
      }
    });
  }

  getAllEntries(): PluginRegistryEntry[] {
    return Array.from(this.registry.values());
  }

  // ============================================================================
  // Status Management
  // ============================================================================

  getPluginStatus(pluginId: string): PluginStatus | null {
    const entry = this.registry.get(pluginId);
    return entry?.status ?? null;
  }

  setPluginStatus(pluginId: string, status: PluginStatus): void {
    this.commitEntryChange(pluginId, { status });
  }

  /**
   * Record the operator's standing enable decision, which outlives the process (#856). Deliberately
   * separate from setPluginStatus: `status` tracks where the runtime is right now and is reset on every
   * load, so writing intent through it would lose it on the next boot. Call this only from the
   * operator-facing enable/disable — never from the shutdown teardown, which disables every running
   * plugin and would otherwise erase the decision on the way out. Throws PluginRegistryWriteError when the
   * decision cannot be stored.
   */
  setPluginEnabledByOperator(pluginId: string, enabled: boolean): void {
    this.commitEntryChange(pluginId, { enabledByOperator: enabled }, { mustPersist: true });
  }

  /** Async durable counterpart to {@link setPluginEnabledByOperator}. */
  async setPluginEnabledByOperatorDurable(pluginId: string, enabled: boolean): Promise<void> {
    await this.commitEntryChangeDurable(pluginId, { enabledByOperator: enabled }, { mustPersist: true });
  }

  /**
   * Empty an entry of what the operator set (config, session activation and per-session config, the enable
   * decision), keeping the entry. The decision is stored as false: left absent, a lingering ENABLED status would be
   * adopted as one at the next load. With `mustPersist`, throws PluginRegistryWriteError when it cannot be stored.
   */
  clearOperatorSettings(pluginId: string, opts?: RegistryWriteOptions): void {
    this.commitEntryChange(
      pluginId,
      { config: {}, activeSessions: undefined, sessionConfig: undefined, enabledByOperator: false },
      opts,
    );
  }

  /** Async durable counterpart to {@link clearOperatorSettings}. */
  async clearOperatorSettingsDurable(pluginId: string, opts?: RegistryWriteOptions): Promise<void> {
    await this.commitEntryChangeDurable(
      pluginId,
      { config: {}, activeSessions: undefined, sessionConfig: undefined, enabledByOperator: false },
      opts,
    );
  }

  // ============================================================================
  // Config Management
  // ============================================================================

  getPluginConfig(pluginId: string): Record<string, unknown> | null {
    const entry = this.registry.get(pluginId);
    return entry?.config ?? null;
  }

  /** With `mustPersist`, throws PluginRegistryWriteError when the config cannot be stored. */
  setPluginConfig(pluginId: string, config: Record<string, unknown>, opts?: RegistryWriteOptions): void {
    this.commitEntryChange(pluginId, { config }, opts);
  }

  /** Async durable counterpart to {@link setPluginConfig}. */
  async setPluginConfigDurable(
    pluginId: string,
    config: Record<string, unknown>,
    opts?: RegistryWriteOptions,
  ): Promise<void> {
    await this.commitEntryChangeDurable(pluginId, { config }, opts);
  }

  /**
   * Atomically compute and persist a config (and optional sessionConfig) update against the live
   * PostgreSQL row inside a `SELECT ... FOR UPDATE` transaction, preventing cross-replica clobber
   * when concurrent peers update disjoint config keys or retract stale wildcard projections.
   * Returning `null` from `computeChange` aborts cleanly without modifying the row or cache.
   */
  async patchPluginConfigDurable(
    pluginId: string,
    computeChange: (current: PluginRegistryEntry) => {
      config: Record<string, unknown>;
      sessionConfig?: Record<string, Record<string, unknown>>;
    } | null,
    { mustPersist = false }: RegistryWriteOptions = {},
  ): Promise<PluginRegistryEntry | undefined> {
    if (!this.isPostgresBacked()) {
      const entry = this.registry.get(pluginId);
      if (!entry) return undefined;
      const change = computeChange(entry);
      if (change === null) return undefined;
      this.commitEntryChange(
        pluginId,
        change.sessionConfig !== undefined
          ? { config: change.config, sessionConfig: change.sessionConfig }
          : { config: change.config },
        { mustPersist },
      );
      return this.registry.get(pluginId);
    }

    return this.enqueueRegistryOp(async () => {
      const current = this.registry.get(pluginId);
      if (!current && !mustPersist) {
        return undefined;
      }
      const updatedAt = new Date();
      let computedChange: ReturnType<typeof computeChange> | undefined;
      try {
        const result = await this.patchConfigLockedRow(
          pluginId,
          dbEntry => {
            try {
              computedChange = computeChange(dbEntry);
            } catch (error) {
              throw new CallbackRejectedError(error);
            }
            return computedChange;
          },
          updatedAt,
        );
        if (result.kind === 'aborted') {
          return undefined;
        }
        if (result.kind === 'missing') {
          this.registry.delete(pluginId);
          if (!this.destroyed) {
            this.notifyRemoteListeners(pluginId);
          }
          if (mustPersist) {
            throw new PluginRegistryWriteError(new Error(`Plugin ${pluginId} no longer exists in registry`));
          }
          return undefined;
        }
        const persisted = result.entry;
        const expectedLocal: PluginRegistryEntry | undefined =
          current && computedChange
            ? {
                ...current,
                config: computedChange.config,
                ...(computedChange.sessionConfig !== undefined ? { sessionConfig: computedChange.sessionConfig } : {}),
                updatedAt,
              }
            : undefined;
        this.registry.set(pluginId, persisted);
        this.publishRegistryInvalidation(pluginId);
        if (!this.destroyed && (!expectedLocal || this.hasRuntimeRegistryDelta(expectedLocal, persisted))) {
          this.notifyRemoteListeners(pluginId);
        }
        return persisted;
      } catch (error) {
        if (error instanceof CallbackRejectedError) throw error.original;
        if (error instanceof PluginRegistryWriteError) throw error;
        this.logger.error('Failed to save plugin registry row to PostgreSQL', String(error), {
          pluginId: pluginId.split('\u0000').join('\\u0000'),
          action: 'registry_save_failed',
        });
        if (mustPersist) {
          throw new PluginRegistryWriteError(error);
        }
        if (error instanceof PluginRegistryNulError) {
          return undefined;
        }
        if (current) {
          const fallbackChange = computedChange === undefined ? computeChange(current) : computedChange;
          if (fallbackChange === null) return undefined;
          Object.assign(
            current,
            fallbackChange.sessionConfig !== undefined
              ? { config: fallbackChange.config, sessionConfig: fallbackChange.sessionConfig, updatedAt }
              : { config: fallbackChange.config, updatedAt },
          );
          this.registry.set(pluginId, current);
          return current;
        }
        return undefined;
      }
    });
  }

  /**
   * Atomically store both base config and per-session config in a single registry write so a disk
   * failure cannot persist a redirected base host alongside stale per-session secrets.
   */
  setPluginConfigAndSessionConfig(
    pluginId: string,
    config: Record<string, unknown>,
    sessionConfig: Record<string, Record<string, unknown>>,
    opts?: RegistryWriteOptions,
  ): void {
    this.commitEntryChange(pluginId, { config, sessionConfig }, opts);
  }

  /** Async durable counterpart to {@link setPluginConfigAndSessionConfig}. */
  async setPluginConfigAndSessionConfigDurable(
    pluginId: string,
    config: Record<string, unknown>,
    sessionConfig: Record<string, Record<string, unknown>>,
    opts?: RegistryWriteOptions,
  ): Promise<void> {
    await this.commitEntryChangeDurable(pluginId, { config, sessionConfig }, opts);
  }

  getPluginSessions(pluginId: string): string[] | null {
    const entry = this.registry.get(pluginId);
    return entry?.activeSessions ?? null;
  }

  /** With `mustPersist`, throws PluginRegistryWriteError when the activation cannot be stored. */
  setPluginSessions(pluginId: string, sessions: string[], opts?: RegistryWriteOptions): void {
    this.commitEntryChange(pluginId, { activeSessions: sessions }, opts);
  }

  /** Async durable counterpart to {@link setPluginSessions}. */
  async setPluginSessionsDurable(pluginId: string, sessions: string[], opts?: RegistryWriteOptions): Promise<void> {
    await this.commitEntryChangeDurable(pluginId, { activeSessions: sessions }, opts);
  }

  /**
   * Atomically apply a {@link PluginSessionsDelta} to `activeSessions` so concurrent replicas
   * adding or removing distinct concrete sessions never overwrite each other. Returns the persisted
   * entry when updated, or `undefined` if no entry existed on a best-effort write.
   */
  async updatePluginSessionsDurable(
    pluginId: string,
    delta: PluginSessionsDelta,
    { mustPersist = false }: RegistryWriteOptions = {},
  ): Promise<PluginRegistryEntry | undefined> {
    if (!this.isPostgresBacked()) {
      const entry = this.registry.get(pluginId);
      if (!entry) return undefined;
      const next = applyPluginSessionsDelta(entry.activeSessions, delta);
      this.commitEntryChange(pluginId, { activeSessions: next }, { mustPersist });
      return this.registry.get(pluginId);
    }
    return this.enqueueRegistryOp(async () => {
      const current = this.registry.get(pluginId);
      if (!current && !mustPersist) {
        return undefined;
      }
      const updatedAt = new Date();
      try {
        const persisted = await this.patchSessionsDeltaRow(pluginId, delta, updatedAt);
        if (!persisted) {
          this.registry.delete(pluginId);
          if (!this.destroyed) {
            this.notifyRemoteListeners(pluginId);
          }
          if (mustPersist) {
            throw new PluginRegistryWriteError(new Error(`Plugin ${pluginId} no longer exists in registry`));
          }
          return undefined;
        }
        const expectedLocal: PluginRegistryEntry | undefined = current
          ? { ...current, activeSessions: applyPluginSessionsDelta(current.activeSessions, delta), updatedAt }
          : undefined;
        this.registry.set(pluginId, persisted);
        this.publishRegistryInvalidation(pluginId);
        if (!this.destroyed && (!expectedLocal || this.hasRuntimeRegistryDelta(expectedLocal, persisted))) {
          this.notifyRemoteListeners(pluginId);
        }
        return persisted;
      } catch (error) {
        if (error instanceof PluginRegistryWriteError) throw error;
        this.logger.error('Failed to save plugin registry row to PostgreSQL', String(error), {
          pluginId: pluginId.split('\u0000').join('\\u0000'),
          action: 'registry_save_failed',
        });
        if (mustPersist) {
          throw new PluginRegistryWriteError(error);
        }
        if (error instanceof PluginRegistryNulError) {
          return undefined;
        }
        if (current) {
          const next = applyPluginSessionsDelta(current.activeSessions, delta);
          Object.assign(current, { activeSessions: next, updatedAt });
          this.registry.set(pluginId, current);
          return current;
        }
        return undefined;
      }
    });
  }

  getPluginSessionConfig(pluginId: string): Record<string, Record<string, unknown>> | null {
    const entry = this.registry.get(pluginId);
    return entry?.sessionConfig ?? null;
  }

  /** With `mustPersist`, throws PluginRegistryWriteError when the per-session config cannot be stored. */
  setPluginSessionConfig(
    pluginId: string,
    sessionConfig: Record<string, Record<string, unknown>>,
    opts?: RegistryWriteOptions,
  ): void {
    this.commitEntryChange(pluginId, { sessionConfig }, opts);
  }

  /** Async durable counterpart to {@link setPluginSessionConfig}. */
  async setPluginSessionConfigDurable(
    pluginId: string,
    sessionConfig: Record<string, Record<string, unknown>>,
    opts?: RegistryWriteOptions,
  ): Promise<void> {
    await this.commitEntryChangeDurable(pluginId, { sessionConfig }, opts);
  }

  /**
   * Atomically update or delete a single session entry inside `sessionConfig` without overwriting
   * sibling session entries written concurrently by another replica. Returns the persisted entry
   * when updated, or `undefined` if no entry existed on a best-effort write.
   */
  async updatePluginSessionConfigEntryDurable(
    pluginId: string,
    sessionId: string,
    sessionConfig: Record<string, unknown> | undefined,
    { mustPersist = false }: RegistryWriteOptions = {},
  ): Promise<PluginRegistryEntry | undefined> {
    const normalized = sessionConfig && Object.keys(sessionConfig).length > 0 ? sessionConfig : undefined;
    const buildNextMap = (
      existing: Record<string, Record<string, unknown>> | undefined,
    ): Record<string, Record<string, unknown>> | undefined => {
      const next = { ...(existing ?? {}) };
      if (normalized !== undefined) {
        next[sessionId] = normalized;
      } else {
        delete next[sessionId];
      }
      return Object.keys(next).length > 0 ? next : undefined;
    };

    if (!this.isPostgresBacked()) {
      const entry = this.registry.get(pluginId);
      if (!entry) return undefined;
      this.commitEntryChange(pluginId, { sessionConfig: buildNextMap(entry.sessionConfig) }, { mustPersist });
      return this.registry.get(pluginId);
    }

    return this.enqueueRegistryOp(async () => {
      const current = this.registry.get(pluginId);
      if (!current && !mustPersist) {
        return undefined;
      }
      const updatedAt = new Date();
      try {
        const persisted = await this.patchSessionConfigEntryRow(pluginId, sessionId, normalized, updatedAt);
        if (!persisted) {
          this.registry.delete(pluginId);
          if (!this.destroyed) {
            this.notifyRemoteListeners(pluginId);
          }
          if (mustPersist) {
            throw new PluginRegistryWriteError(new Error(`Plugin ${pluginId} no longer exists in registry`));
          }
          return undefined;
        }
        const expectedLocal: PluginRegistryEntry | undefined = current
          ? { ...current, sessionConfig: buildNextMap(current.sessionConfig), updatedAt }
          : undefined;
        this.registry.set(pluginId, persisted);
        this.publishRegistryInvalidation(pluginId);
        if (!this.destroyed && (!expectedLocal || this.hasRuntimeRegistryDelta(expectedLocal, persisted))) {
          this.notifyRemoteListeners(pluginId);
        }
        return persisted;
      } catch (error) {
        if (error instanceof PluginRegistryWriteError) throw error;
        this.logger.error('Failed to save plugin registry row to PostgreSQL', String(error), {
          pluginId: pluginId.split('\u0000').join('\\u0000'),
          action: 'registry_save_failed',
        });
        if (mustPersist) {
          throw new PluginRegistryWriteError(error);
        }
        if (error instanceof PluginRegistryNulError) {
          return undefined;
        }
        if (current) {
          Object.assign(current, { sessionConfig: buildNextMap(current.sessionConfig), updatedAt });
          this.registry.set(pluginId, current);
          return current;
        }
        return undefined;
      }
    });
  }

  /**
   * Atomically compute and update or delete a single session entry inside `sessionConfig` against
   * the live PostgreSQL row inside a `SELECT ... FOR UPDATE` transaction so callers deriving the
   * next slice from base and per-session state evaluate against fresh locked state. Returns the
   * persisted entry when updated, or `undefined` if no entry existed on a best-effort write.
   */
  async patchPluginSessionConfigEntryDurable(
    pluginId: string,
    sessionId: string,
    computeEntry: (current: PluginRegistryEntry) => Record<string, unknown> | undefined,
    { mustPersist = false }: RegistryWriteOptions = {},
  ): Promise<PluginRegistryEntry | undefined> {
    const buildNextMap = (
      existing: Record<string, Record<string, unknown>> | undefined,
      entryValue: Record<string, unknown> | undefined,
    ): Record<string, Record<string, unknown>> | undefined => {
      const normalized = entryValue && Object.keys(entryValue).length > 0 ? entryValue : undefined;
      const next = { ...(existing ?? {}) };
      if (normalized !== undefined) {
        next[sessionId] = normalized;
      } else {
        delete next[sessionId];
      }
      return Object.keys(next).length > 0 ? next : undefined;
    };

    if (!this.isPostgresBacked()) {
      const entry = this.registry.get(pluginId);
      if (!entry) return undefined;
      const nextValue = computeEntry(entry);
      this.commitEntryChange(
        pluginId,
        { sessionConfig: buildNextMap(entry.sessionConfig, nextValue) },
        { mustPersist },
      );
      return this.registry.get(pluginId);
    }

    return this.enqueueRegistryOp(async () => {
      const current = this.registry.get(pluginId);
      if (!current && !mustPersist) {
        return undefined;
      }
      const updatedAt = new Date();
      let computedValue: Record<string, unknown> | undefined;
      let hasComputed = false;
      try {
        const result = await this.patchSessionConfigEntryLockedRow(
          pluginId,
          sessionId,
          dbEntry => {
            try {
              computedValue = computeEntry(dbEntry);
            } catch (error) {
              throw new CallbackRejectedError(error);
            }
            hasComputed = true;
            return computedValue;
          },
          updatedAt,
        );
        if (result.kind === 'missing') {
          this.registry.delete(pluginId);
          if (!this.destroyed) {
            this.notifyRemoteListeners(pluginId);
          }
          if (mustPersist) {
            throw new PluginRegistryWriteError(new Error(`Plugin ${pluginId} no longer exists in registry`));
          }
          return undefined;
        }
        const persisted = result.entry;
        const expectedLocal: PluginRegistryEntry | undefined =
          current && hasComputed
            ? { ...current, sessionConfig: buildNextMap(current.sessionConfig, computedValue), updatedAt }
            : undefined;
        this.registry.set(pluginId, persisted);
        this.publishRegistryInvalidation(pluginId);
        if (!this.destroyed && (!expectedLocal || this.hasRuntimeRegistryDelta(expectedLocal, persisted))) {
          this.notifyRemoteListeners(pluginId);
        }
        return persisted;
      } catch (error) {
        if (error instanceof CallbackRejectedError) throw error.original;
        if (error instanceof PluginRegistryWriteError) throw error;
        this.logger.error('Failed to save plugin registry row to PostgreSQL', String(error), {
          pluginId: pluginId.split('\u0000').join('\\u0000'),
          action: 'registry_save_failed',
        });
        if (mustPersist) {
          throw new PluginRegistryWriteError(error);
        }
        if (error instanceof PluginRegistryNulError) {
          return undefined;
        }
        if (current) {
          const fallbackValue = hasComputed ? computedValue : computeEntry(current);
          Object.assign(current, { sessionConfig: buildNextMap(current.sessionConfig, fallbackValue), updatedAt });
          this.registry.set(pluginId, current);
          return current;
        }
        return undefined;
      }
    });
  }

  // ============================================================================
  // Plugin Data Storage (sandboxed per-plugin storage)
  // ============================================================================

  /**
   * Serialize mutating KV operations per pluginId so concurrent async writes and deletes cannot
   * race on rename or bypass the per-plugin storage quota. Cleans up the map entry once idle.
   */
  private enqueuePluginMutation<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.storageQueues.get(pluginId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    const tracked: Promise<void> = tail.finally(() => {
      if (this.storageQueues.get(pluginId) === tracked) {
        this.storageQueues.delete(pluginId);
      }
    });
    this.storageQueues.set(pluginId, tracked);
    return run;
  }

  /**
   * Wait for all in-flight mutating KV operations for `pluginId` to settle, then clear its cached
   * usage total so callers can safely copy, swap, or remove the plugin's storage directory.
   */
  async flushPluginStorage(pluginId: string): Promise<void> {
    while (true) {
      const pending = this.storageQueues.get(pluginId);
      if (!pending) break;
      await pending;
      if (this.storageQueues.get(pluginId) === pending) {
        break;
      }
    }
    this.storageUsage.delete(pluginId);
  }

  /**
   * Remove a plugin's entire data-storage directory (<dataDir>/plugins/<id>). Called on uninstall.
   * Containment-guarded exactly like the package-dir delete in the loader: an id that resolves
   * outside the storage root is refused, so only the named plugin's directory can ever be touched.
   * A removal failure is logged and thrown, so the uninstall fails with its registry entry still present,
   * already emptied of its operator settings.
   */
  async deletePluginData(pluginId: string): Promise<void> {
    const root = path.resolve(this.dataDir, 'plugins');
    const dir = path.resolve(root, pluginId);
    if (dir === root || !dir.startsWith(root + path.sep)) {
      this.logger.warn(`Refusing to delete plugin storage outside the storage root: ${pluginId}`, {
        pluginId,
        action: 'plugin_storage_delete_refused',
      });
      return;
    }
    await this.flushPluginStorage(pluginId);
    await this.enqueuePluginMutation(pluginId, async () => {
      const safeDir = path.resolve(root, pluginId);
      if (safeDir === root || !safeDir.startsWith(root + path.sep)) return;
      try {
        if (this.isPostgresBacked() && this.mainDataSource) {
          await this.mainDataSource.query(`DELETE FROM ${this.pgTable('plugin_kv')} WHERE "pluginId" = $1`, [pluginId]);
        }
        await fs.promises.rm(safeDir, { recursive: true, force: true });
        this.storageUsage.delete(pluginId);
        this.logger.debug(`Deleted plugin storage: ${pluginId}`, { pluginId, action: 'plugin_storage_deleted' });
      } catch (error) {
        this.logger.warn(`Failed to delete plugin storage for ${pluginId}`, {
          pluginId,
          action: 'plugin_storage_delete_failed',
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  }

  /**
   * Reject a write that would push the plugin's storage past maxPluginStorageBytes. Only the encoded
   * `key-*.json` files count (they are the only files a plugin can create through this service, and
   * when code and state share a directory the plugin's own package files must not eat its quota).
   * The file being overwritten is excluded from the current usage so replacing a large key does not
   * count its bytes twice.
   */
  private async assertStorageQuota(
    pluginDataDir: string,
    targetPath: string,
    incomingBytes: number,
    pluginId: string,
  ): Promise<number> {
    let replaced = 0;
    try {
      replaced = (await fs.promises.stat(targetPath)).size;
    } catch {
      /* a new key */
    }
    // The running total is seeded by one scan and kept in step by set/delete, so a write costs one stat
    // instead of a read of the whole directory.
    const cached = this.storageUsage.get(pluginId);
    let total = cached ?? (await this.scanStorageBytes(pluginDataDir));
    let used = Math.max(0, total - replaced);
    if (used + incomingBytes > this.maxPluginStorageBytes) {
      if (cached !== undefined) {
        // Files removed behind the service's back leave the total too high; confirm against the directory
        // before refusing the write.
        total = await this.scanStorageBytes(pluginDataDir);
        used = Math.max(0, total - replaced);
      }
      this.storageUsage.set(pluginId, total);
    }
    if (used + incomingBytes > this.maxPluginStorageBytes) {
      throw new Error(
        `Plugin ${pluginId} storage quota exceeded: this write would bring the plugin to ${
          used + incomingBytes
        } bytes (max ${this.maxPluginStorageBytes}). Delete unused keys or raise PLUGIN_STORAGE_MAX_BYTES.`,
      );
    }
    return used;
  }

  /** Bytes held by the plugin's encoded key files, read from the directory. */
  private async scanStorageBytes(pluginDataDir: string): Promise<number> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(pluginDataDir);
    } catch (error) {
      if (isMissingFileError(error)) return 0;
      throw error;
    }
    let total = 0;
    for (const entry of entries) {
      if (!entry.startsWith(ENCODED_KEY_PREFIX) || !entry.endsWith('.json')) continue;
      try {
        const entryPath = path.join(pluginDataDir, entry);
        const entryStat = await fs.promises.lstat(entryPath);
        if (entryStat.isSymbolicLink() || !entryStat.isFile()) continue;
        total += entryStat.size;
      } catch {
        /* vanished between readdir and lstat; ignore */
      }
    }
    return total;
  }

  /**
   * Pre-validate a plugin KV value before JSON.stringify so binary typed arrays / ArrayBuffers
   * (which expand 10x+ in JSON and can stall the host event loop) and payloads whose lower-bound
   * JSON size already exceeds maxPluginStorageBytes fail fast without running JSON.stringify.
   */
  private estimateMinJsonBytesOrThrow(pluginId: string, root: unknown): void {
    const maxBytes = this.maxPluginStorageBytes;
    const quotaError = (): Error =>
      new Error(
        `Plugin ${pluginId} storage quota exceeded: this write would bring the plugin to more than ${maxBytes} bytes (max ${maxBytes}). Delete unused keys or raise PLUGIN_STORAGE_MAX_BYTES.`,
      );
    const checkBudget = (next: number): void => {
      if (next > maxBytes) throw quotaError();
    };
    const isBinary = (v: unknown): boolean =>
      ArrayBuffer.isView(v) || types.isArrayBuffer(v) || types.isSharedArrayBuffer(v);

    type Frame =
      | { kind: 'enter'; value: unknown; inArray: boolean }
      | { kind: 'array'; arr: unknown[]; index: number; startBytes: number; startOmitted: number }
      | { kind: 'exit'; obj: object; startBytes: number; startOmitted: number };
    const stack: Frame[] = [{ kind: 'enter', value: root, inArray: false }];
    const ancestors = new Set<object>();
    const memoized = new Map<object, { bytes: number; omittedProps: number }>();
    const maxMemoEntries = 200_000;
    const recordMemo = (obj: object, bytes: number, omitted: number): void => {
      if (memoized.size >= maxMemoEntries) {
        memoized.clear();
      }
      memoized.set(obj, { bytes, omittedProps: omitted });
    };
    let estimatedBytes = 0;
    let omittedProps = 0;
    const maxOmittedProps = Math.min(Math.max(10_000, maxBytes), 200_000);

    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (frame.kind === 'exit') {
        ancestors.delete(frame.obj);
        recordMemo(frame.obj, estimatedBytes - frame.startBytes, omittedProps - frame.startOmitted);
        continue;
      }
      if (frame.kind === 'array') {
        const arr = frame.arr;
        const len = arr.length;
        let i = frame.index;
        let pausedForChild = false;
        while (i < len) {
          const elem = arr[i++];
          const remaining = len - i;
          if (elem === null || elem === undefined) {
            estimatedBytes += 4;
            checkBudget(estimatedBytes + remaining);
            continue;
          }
          switch (typeof elem) {
            case 'string':
              estimatedBytes += elem.length + 2;
              checkBudget(estimatedBytes + remaining);
              continue;
            case 'boolean':
              estimatedBytes += elem ? 4 : 5;
              checkBudget(estimatedBytes + remaining);
              continue;
            case 'number':
              estimatedBytes += Number.isFinite(elem) ? 1 : 4;
              checkBudget(estimatedBytes + remaining);
              continue;
            case 'bigint':
              throw new TypeError('Do not know how to serialize a BigInt');
            case 'function':
            case 'symbol':
              estimatedBytes += 4;
              checkBudget(estimatedBytes + remaining);
              continue;
            case 'object':
              checkBudget(estimatedBytes + remaining + 1);
              frame.index = i;
              stack.push(frame);
              stack.push({ kind: 'enter', value: elem, inArray: true });
              pausedForChild = true;
              break;
          }
          if (pausedForChild) break;
        }
        if (!pausedForChild) {
          ancestors.delete(arr);
          recordMemo(arr, estimatedBytes - frame.startBytes, omittedProps - frame.startOmitted);
        }
        continue;
      }
      const v = frame.value;
      if (v === null) {
        estimatedBytes += 4;
        checkBudget(estimatedBytes);
        continue;
      }
      switch (typeof v) {
        case 'string':
          estimatedBytes += v.length + 2;
          checkBudget(estimatedBytes);
          continue;
        case 'boolean':
          estimatedBytes += v ? 4 : 5;
          checkBudget(estimatedBytes);
          continue;
        case 'number':
          estimatedBytes += Number.isFinite(v) ? 1 : 4;
          checkBudget(estimatedBytes);
          continue;
        case 'bigint':
          throw new TypeError('Do not know how to serialize a BigInt');
        case 'undefined':
        case 'function':
        case 'symbol':
          if (frame.inArray) {
            estimatedBytes += 4;
            checkBudget(estimatedBytes);
          }
          continue;
        case 'object':
          break;
      }

      if (isBinary(v)) {
        throw new Error(
          'Plugin storage values must be JSON-serializable; binary buffers and typed arrays are not supported',
        );
      }

      const obj: object = v;
      if (ancestors.has(obj)) {
        throw new TypeError('Converting circular structure to JSON');
      }
      const cached = memoized.get(obj);
      if (cached !== undefined) {
        estimatedBytes += cached.bytes;
        checkBudget(estimatedBytes);
        omittedProps += cached.omittedProps;
        if (omittedProps > maxOmittedProps) {
          throw quotaError();
        }
        continue;
      }

      if (types.isDate(obj)) {
        estimatedBytes += 4;
        checkBudget(estimatedBytes);
        continue;
      }
      if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') {
        estimatedBytes += 1;
        checkBudget(estimatedBytes);
        continue;
      }
      if (types.isBigIntObject(obj)) {
        throw new TypeError('Do not know how to serialize a BigInt');
      }
      if (types.isStringObject(obj)) {
        estimatedBytes += String.prototype.valueOf.call(obj).length + 2;
        checkBudget(estimatedBytes);
        continue;
      }
      if (types.isNumberObject(obj)) {
        estimatedBytes += Number.isFinite(Number.prototype.valueOf.call(obj)) ? 1 : 4;
        checkBudget(estimatedBytes);
        continue;
      }
      if (types.isBooleanObject(obj)) {
        estimatedBytes += Boolean.prototype.valueOf.call(obj) ? 4 : 5;
        checkBudget(estimatedBytes);
        continue;
      }

      if (Array.isArray(obj)) {
        const len = obj.length;
        if (len === 0) {
          estimatedBytes += 2;
          checkBudget(estimatedBytes);
          continue;
        }
        const startBytes = estimatedBytes;
        const startOmitted = omittedProps;
        checkBudget(estimatedBytes + len * 2 + 1);
        estimatedBytes += len + 1;
        checkBudget(estimatedBytes);
        ancestors.add(obj);
        stack.push({ kind: 'array', arr: obj, index: 0, startBytes, startOmitted });
        continue;
      }

      const startBytes = estimatedBytes;
      const startOmitted = omittedProps;
      estimatedBytes += 2;
      checkBudget(estimatedBytes);
      ancestors.add(obj);
      stack.push({ kind: 'exit', obj, startBytes, startOmitted });
      let propCount = 0;
      let queuedObjects = 0;
      const record = obj as Record<string, unknown>;
      for (const key in record) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
        const propVal = record[key];
        if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
          omittedProps++;
          if (omittedProps > maxOmittedProps) {
            throw quotaError();
          }
          continue;
        }
        estimatedBytes += key.length + 3 + (propCount > 0 ? 1 : 0);
        propCount++;
        if (propVal === null) {
          estimatedBytes += 4;
          checkBudget(estimatedBytes + queuedObjects);
          continue;
        }
        switch (typeof propVal) {
          case 'string':
            estimatedBytes += propVal.length + 2;
            checkBudget(estimatedBytes + queuedObjects);
            continue;
          case 'boolean':
            estimatedBytes += propVal ? 4 : 5;
            checkBudget(estimatedBytes + queuedObjects);
            continue;
          case 'number':
            estimatedBytes += Number.isFinite(propVal) ? 1 : 4;
            checkBudget(estimatedBytes + queuedObjects);
            continue;
          case 'bigint':
            throw new TypeError('Do not know how to serialize a BigInt');
          case 'object':
            queuedObjects++;
            checkBudget(estimatedBytes + queuedObjects);
            stack.push({ kind: 'enter', value: propVal, inArray: false });
            break;
        }
      }
    }
  }

  /** Validate and serialize a plugin KV value as compact JSON, rejecting binary or over-quota payloads fast. */
  private serializePluginStorageValue(pluginId: string, value: unknown): { payload: string; bytes: number } {
    this.estimateMinJsonBytesOrThrow(pluginId, value);
    const payload = JSON.stringify(value);
    if (payload === undefined) {
      throw new Error('Plugin storage value is not JSON-serializable');
    }
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (bytes > this.maxPluginStorageBytes) {
      throw new Error(
        `Plugin ${pluginId} storage quota exceeded: this write would bring the plugin to ${bytes} bytes (max ${this.maxPluginStorageBytes}). Delete unused keys or raise PLUGIN_STORAGE_MAX_BYTES.`,
      );
    }
    return { payload, bytes };
  }

  /** Take a removed key's bytes out of the running total, if one has been seeded. */
  private releaseStorageBytes(pluginId: string, bytes: number): void {
    const total = this.storageUsage.get(pluginId);
    if (total !== undefined) this.storageUsage.set(pluginId, Math.max(0, total - bytes));
  }

  /**
   * PostgreSQL-backed per-plugin KV store (`plugin_kv` on `main`), shared across every replica.
   * Enforces the same key-safety rules, 184 UTF-8 byte key limit, and `maxPluginStorageBytes`
   * quota as the filesystem store, with a per-plugin transaction advisory lock so concurrent
   * writes across replicas cannot bypass the quota.
   */
  private createPostgresPluginStorage(pluginId: string): PluginStorage {
    const logger = this.logger;
    const ds = this.mainDataSource!;

    const kvTable = this.pgTable('plugin_kv');
    const kvLockKey = this.pgKvLockKey(pluginId);

    return {
      get: async <T = unknown>(key: string): Promise<T | null> => {
        if (!isStorableKey(key)) {
          logger.warn(`Refusing to read plugin data with an unsafe key: ${pluginId}/${key}`);
          return null;
        }
        try {
          const rows = await ds.query<Array<{ valueJson: string }>>(
            `SELECT "valueJson" FROM ${kvTable} WHERE "pluginId" = $1 AND "storageKey" = $2`,
            [pluginId, key],
          );
          if (rows.length === 0) return null;
          return JSON.parse(rows[0].valueJson) as T;
        } catch (error) {
          return this.unreadablePluginData(pluginId, key, error);
        }
      },

      set: <T = unknown>(key: string, value: T): Promise<void> => {
        if (!isStorableKey(key)) {
          return Promise.reject(new Error(`Unsafe plugin storage key: ${key}`));
        }
        const keyBytes = Buffer.byteLength(key, 'utf8');
        if (keyBytes > 184) {
          return Promise.reject(new Error(`Plugin storage key exceeds 184 UTF-8 bytes (received ${keyBytes})`));
        }
        return this.enqueuePluginMutation(pluginId, async () => {
          try {
            const { payload, bytes } = this.serializePluginStorageValue(pluginId, value);
            await ds.transaction(async manager => {
              await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
                POSTGRES_PLUGIN_KV_LOCK_NAMESPACE,
                kvLockKey,
              ]);
              const sumRows = await manager.query<Array<{ used: string | number }>>(
                `SELECT COALESCE(SUM("byteSize"), 0)::bigint AS "used"
                 FROM ${kvTable}
                 WHERE "pluginId" = $1 AND "storageKey" <> $2`,
                [pluginId, key],
              );
              const used = Number(sumRows[0]?.used ?? 0);
              if (used + bytes > this.maxPluginStorageBytes) {
                throw new Error(
                  `Plugin ${pluginId} storage quota exceeded: this write would bring the plugin to ${
                    used + bytes
                  } bytes (max ${this.maxPluginStorageBytes}). Delete unused keys or raise PLUGIN_STORAGE_MAX_BYTES.`,
                );
              }
              await manager.query(
                `INSERT INTO ${kvTable} ("pluginId", "storageKey", "valueJson", "byteSize", "updatedAt")
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT ("pluginId", "storageKey") DO UPDATE
                 SET "valueJson" = EXCLUDED."valueJson",
                     "byteSize" = EXCLUDED."byteSize",
                     "updatedAt" = EXCLUDED."updatedAt"`,
                [pluginId, key, payload, bytes, new Date()],
              );
            });
          } catch (error) {
            logger.error(`Failed to write plugin data: ${pluginId}/${key}`, String(error));
            throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
          }
        });
      },

      delete: (key: string): Promise<void> => {
        if (!isStorableKey(key)) {
          return Promise.reject(new Error(`Unsafe plugin storage key: ${key}`));
        }
        return this.enqueuePluginMutation(pluginId, async () => {
          try {
            await ds.query(`DELETE FROM ${kvTable} WHERE "pluginId" = $1 AND "storageKey" = $2`, [pluginId, key]);
          } catch (error) {
            logger.error(`Failed to delete plugin data: ${pluginId}/${key}`, String(error));
            throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
          }
        });
      },

      list: async (prefix?: string): Promise<string[]> => {
        if (prefix !== undefined && typeof prefix !== 'string') {
          throw new Error('Plugin storage list prefix must be a string');
        }
        try {
          const rows = prefix
            ? await ds.query<Array<{ storageKey: string }>>(
                `SELECT "storageKey" FROM ${kvTable} WHERE "pluginId" = $1 AND LEFT("storageKey", LENGTH($2)) = $2 ORDER BY "storageKey"`,
                [pluginId, prefix],
              )
            : await ds.query<Array<{ storageKey: string }>>(
                `SELECT "storageKey" FROM ${kvTable} WHERE "pluginId" = $1 ORDER BY "storageKey"`,
                [pluginId],
              );
          return rows.map(row => row.storageKey);
        } catch (error) {
          logger.error(`Failed to list plugin data: ${pluginId}`, String(error));
          throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
        }
      },
    };
  }

  /**
   * What a read that threw answers. A value that does not parse is lost, so it reads as none and the plugin can start
   * over. A read that failed rejects: taken for "no value", it had the plugin write over what it could not read.
   */
  private unreadablePluginData(pluginId: string, key: string, error: unknown): null {
    this.logger.error(`Failed to read plugin data: ${pluginId}/${key}`, String(error));
    if (error instanceof SyntaxError) return null;
    throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
  }

  createPluginStorage(pluginId: string): PluginStorage {
    if (this.isPostgresBacked()) {
      return this.createPostgresPluginStorage(pluginId);
    }

    const pluginDataDir = path.join(this.dataDir, 'plugins', pluginId);

    // Ensure directory exists and is a real directory (never a symlink) before tightening permissions.
    // 0o700 (owner-only) because plugin storage holds the same class of secret as the registry
    // (OAuth/refresh tokens, webhook secrets a plugin persists).
    let dirStat: fs.Stats | null = null;
    try {
      dirStat = fs.lstatSync(pluginDataDir);
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
    if (!dirStat) {
      fs.mkdirSync(pluginDataDir, { recursive: true, mode: 0o700 });
      dirStat = fs.lstatSync(pluginDataDir);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Refusing to use symlink or non-directory as plugin storage root: ${pluginId}`);
    }
    try {
      fs.chmodSync(pluginDataDir, dirStat.mode & 0o7700);
    } catch {
      /* best-effort hardening */
    }

    const logger = this.logger;

    // Verify pluginDataDir is still a real directory and that any existing target resolves via realpath
    // strictly inside realpath(pluginDataDir), blocking symlinks planted inside pluginDataDir that point
    // outside (e.g. ../registry.json).
    const checkContainedFile = async (candidate: string): Promise<'ok' | 'missing' | 'unsafe'> => {
      let baseStat: fs.Stats;
      try {
        baseStat = await fs.promises.lstat(pluginDataDir);
      } catch (error) {
        if (isMissingFileError(error)) return 'missing';
        throw error;
      }
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return 'unsafe';
      const realBase = await fs.promises.realpath(pluginDataDir);

      let entryStat: fs.Stats;
      try {
        entryStat = await fs.promises.lstat(candidate);
      } catch (error) {
        if (isMissingFileError(error)) return 'missing';
        throw error;
      }
      let realTarget: string;
      try {
        realTarget = await fs.promises.realpath(candidate);
      } catch (error) {
        if (entryStat.isSymbolicLink()) return 'unsafe';
        if (isMissingFileError(error)) return 'missing';
        throw error;
      }
      if (realTarget === realBase || !realTarget.startsWith(realBase + path.sep)) {
        return 'unsafe';
      }
      return 'ok';
    };

    // Containment: validate the logical key, then encode it to a filesystem-safe filename. This keeps
    // JID-style keys (`group:sess-1:12345@g.us`) portable on Windows while still rejecting traversal.
    const resolveKeyPath = (key: string): string | null => {
      if (!isStorableKey(key)) return null;
      const fileName = `${encodeStorageKey(key)}.json`;
      return isPathWithin(pluginDataDir, fileName) ? path.join(pluginDataDir, fileName) : null;
    };

    // Backward compatibility for pre-encoded storage files (`state.json`). Reads/deletes consult it,
    // but new writes always use the encoded filename above.
    const resolveLegacyKeyPath = async (key: string): Promise<string | null> => {
      if (!isStorableKey(key)) return null;
      // A canonical encoded filename belongs to the key it decodes to, not to a legacy key spelled like it.
      if (decodeStorageFileName(key) !== null) return null;
      const fileName = `${key}.json`;
      if (!isPathWithin(pluginDataDir, fileName)) return null;
      const legacyPath = path.join(pluginDataDir, fileName);
      // manifest.json and package.json are package-owned files when package code and state share a directory. They
      // must never be treated as legacy plugin storage (or get/delete/set migration can read or remove code). Judged
      // on the file the key reaches, not on how it is spelled: "./manifest" is that file, and so is "Manifest" on a
      // case-insensitive filesystem, or a spelling with a long s or a Kelvin sign on one that also folds those (APFS),
      // while on a case-sensitive one "Manifest.json" is a file of its own and stays a legacy key.
      for (const name of PACKAGE_FILES) {
        const packagePath = path.join(pluginDataDir, name);
        // The exact path needs no file id, which a filesystem may not report (see sameFile).
        if (legacyPath === packagePath || (await sameFile(legacyPath, packagePath))) {
          return null;
        }
      }
      return legacyPath;
    };

    return {
      get: async <T = unknown>(key: string): Promise<T | null> => {
        const filePath = resolveKeyPath(key);
        if (!filePath) {
          logger.warn(`Refusing to read plugin data with an unsafe key: ${pluginId}/${key}`);
          return null;
        }
        try {
          const encodedStatus = await checkContainedFile(filePath);
          if (encodedStatus === 'unsafe') {
            logger.warn(`Refusing to read plugin data outside storage root: ${pluginId}/${key}`);
            return null;
          }
          if (encodedStatus === 'ok') {
            try {
              const content = await fs.promises.readFile(filePath, 'utf-8');
              return JSON.parse(content) as T;
            } catch (error) {
              if (!isMissingFileError(error)) throw error;
            }
          }
          const legacyPath = await resolveLegacyKeyPath(key);
          if (legacyPath && legacyPath !== filePath) {
            const legacyStatus = await checkContainedFile(legacyPath);
            if (legacyStatus === 'unsafe') {
              logger.warn(`Refusing to read legacy plugin data outside storage root: ${pluginId}/${key}`);
              return null;
            }
            if (legacyStatus === 'ok') {
              try {
                const content = await fs.promises.readFile(legacyPath, 'utf-8');
                return JSON.parse(content) as T;
              } catch (error) {
                if (!isMissingFileError(error)) throw error;
              }
            }
          }
        } catch (error) {
          return this.unreadablePluginData(pluginId, key, error);
        }
        return null;
      },

      set: <T = unknown>(key: string, value: T): Promise<void> => {
        const filePath = resolveKeyPath(key);
        if (!filePath) {
          return Promise.reject(new Error(`Unsafe plugin storage key: ${key}`));
        }
        if (Buffer.byteLength(path.basename(filePath), 'utf8') > 255) {
          return Promise.reject(
            new Error(`Plugin storage key exceeds 184 UTF-8 bytes (received ${Buffer.byteLength(key, 'utf8')})`),
          );
        }
        return this.enqueuePluginMutation(pluginId, async () => {
          try {
            const targetStatus = await checkContainedFile(filePath);
            if (targetStatus === 'unsafe') {
              throw new Error(`Unsafe plugin storage key: ${key}`);
            }
            const { payload, bytes } = this.serializePluginStorageValue(pluginId, value);
            const usedByOtherKeys = await this.assertStorageQuota(pluginDataDir, filePath, bytes, pluginId);
            // 0o600 (owner-only): a plugin-persisted secret must not land in a group/other-readable file.
            // atomicWriteFile creates the temp file at 0o600, chmods it, and renames it atomically.
            await atomicWriteFile(filePath, payload, { mode: 0o600 });
            this.storageUsage.set(pluginId, usedByOtherKeys + bytes);
            // Keep any legacy file in place. Encoded-first reads and de-duplicated lists ensure it cannot
            // shadow this write, while avoiding an unlink outside the service-owned key-* namespace.
          } catch (error) {
            logger.error(`Failed to write plugin data: ${pluginId}/${key}`, String(error));
            throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
          }
        });
      },

      delete: (key: string): Promise<void> => {
        const filePath = resolveKeyPath(key);
        if (!filePath) {
          return Promise.reject(new Error(`Unsafe plugin storage key: ${key}`));
        }
        return this.enqueuePluginMutation(pluginId, async () => {
          try {
            const legacyPath = await resolveLegacyKeyPath(key);
            const candidates = legacyPath && legacyPath !== filePath ? [filePath, legacyPath] : [filePath];
            for (const candidate of candidates) {
              const status = await checkContainedFile(candidate);
              if (status === 'missing') continue;
              if (status === 'unsafe') {
                throw new Error(`Unsafe plugin storage key: ${key}`);
              }
              // Only the encoded file counts toward the quota; a legacy file is never in the total.
              let bytes = 0;
              if (candidate === filePath) {
                try {
                  bytes = (await fs.promises.stat(candidate)).size;
                } catch (error) {
                  if (isMissingFileError(error)) continue;
                  throw error;
                }
              }
              try {
                await fs.promises.unlink(candidate);
              } catch (error) {
                if (isMissingFileError(error)) {
                  if (bytes > 0) this.releaseStorageBytes(pluginId, bytes);
                  continue;
                }
                throw error;
              }
              if (bytes > 0) {
                this.releaseStorageBytes(pluginId, bytes);
              }
            }
          } catch (error) {
            logger.error(`Failed to delete plugin data: ${pluginId}/${key}`, String(error));
            throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
          }
        });
      },

      list: async (prefix?: string): Promise<string[]> => {
        if (prefix !== undefined && typeof prefix !== 'string') {
          throw new Error('Plugin storage list prefix must be a string');
        }
        try {
          const baseStat = await fs.promises.lstat(pluginDataDir);
          if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return [];
          const files = await fs.promises.readdir(pluginDataDir);
          // A legacy stem is listed only when get()/delete() would consult it, so the package's own
          // manifest.json/package.json never surface as keys that read back null. In a package directory
          // (storage and the installed package share it by default) every other root JSON file is package
          // content too, so only encoded keys are listed there; get()/delete() still honor a legacy key
          // the plugin names explicitly.
          const isPackageDir = files.includes('manifest.json');
          const resolved = await Promise.all(
            files
              .filter(f => f.endsWith('.json') && !f.includes('.tmp.'))
              .map(async file => {
                if ((await checkContainedFile(path.join(pluginDataDir, file))) !== 'ok') return null;
                const stem = file.slice(0, -'.json'.length);
                // A listed key must be one get/set/delete accept, so a canonical name that decodes to an
                // unsafe or empty key is not listed (and is not a legacy key either, see resolveLegacyKeyPath).
                const decoded = decodeStorageFileName(stem);
                if (decoded !== null) return isSafeStorageKey(decoded) ? decoded : null;
                return !isPackageDir && (await resolveLegacyKeyPath(stem)) ? stem : null;
              }),
          );
          let keys = Array.from(new Set(resolved.filter((k): k is string => k !== null)));

          if (prefix) {
            keys = keys.filter(k => k.startsWith(prefix));
          }

          return keys;
        } catch (error) {
          if (isMissingFileError(error)) return [];
          logger.error(`Failed to list plugin data: ${pluginId}`, String(error));
          throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
        }
      },
    };
  }
}
