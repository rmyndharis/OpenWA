import { promises as fsp } from 'fs';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { AuthenticationCreds, AuthenticationState, CacheStore, SignalDataTypeMap } from '@whiskeysockets/baileys';
import { type createLogger } from '../../common/services/logger.service';

/** The parts of the lazily loaded Baileys module the store needs (Baileys is ESM-only, never imported here). */
export type BaileysAuthLib = Pick<typeof BaileysLib, 'initAuthCreds' | 'BufferJSON' | 'proto'>;

export interface MessageSecretStoreOptions {
  /** Maximum number of `message-secret` entries retained (LRU). Defaults to 10,000. */
  maxEntries?: number;
  /** Maximum age in milliseconds before a `message-secret` entry expires. Defaults to 30 days. */
  maxAgeMs?: number;
  /** Longest wait in milliseconds before a changed `message-secret` map is rewritten. Defaults to 15 minutes. */
  flushDebounceMs?: number;
}

export const DEFAULT_MESSAGE_SECRET_MAX_ENTRIES = 10_000;
export const DEFAULT_MESSAGE_SECRET_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MESSAGE_SECRET_FLUSH_DEBOUNCE_MS = 15 * 60 * 1000;

const MESSAGE_SECRETS_FILE = 'message-secrets.json';
const LEGACY_SECRET_PREFIX = 'message-secret-';
const LEGACY_MIGRATION_CONCURRENCY = 64;
const KEY_IO_CONCURRENCY = 32;
/** Written once the pairs stored in a folder were checked; see {@link dropUnreportedPairs}. */
const PAIRS_CHECKED_FILE = 'pairs-checked';
const STORED_PAIR = /^lid-mapping-(\d+)(_reverse)?\.json$/;

/** The phone WhatsApp reported for each of these bare lids, or null; rejects when that cannot be read. */
type PhonesForLids = (lids: string[]) => Promise<Record<string, string | null>>;

interface StoredMessageSecret {
  value: unknown;
  updatedAt: number;
}

interface PendingFlusher {
  folder: string;
  flush: () => Promise<boolean>;
}

interface OpenAuthStore {
  folder: string;
  discard: () => void;
}

/**
 * Per-file operation chains, module-level like Baileys' own file locks, so an old socket's in-flight
 * save and a reconnect's read of the same file stay ordered within this process.
 */
const fileChains = new Map<string, Promise<unknown>>();
const pendingFlushers = new Set<PendingFlusher>();
const openStores = new Set<OpenAuthStore>();

function isInsideFolder(file: string, folder: string): boolean {
  const rel = path.relative(path.resolve(folder), path.resolve(file));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function serialized<T>(file: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const run = (fileChains.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(
    () => {
      if (fileChains.get(key) === tail) fileChains.delete(key);
    },
    () => {
      if (fileChains.get(key) === tail) fileChains.delete(key);
    },
  );
  fileChains.set(key, tail);
  return run;
}

async function flushPendingSecretsInFolder(folder: string, visited: Set<PendingFlusher>): Promise<boolean> {
  const flushes: Promise<unknown>[] = [];
  for (const flusher of [...pendingFlushers]) {
    if (visited.has(flusher) || !isInsideFolder(flusher.folder, folder)) continue;
    flushes.push(
      flusher.flush().then(
        ok => {
          if (!ok) visited.add(flusher);
        },
        () => {
          visited.add(flusher);
        },
      ),
    );
  }
  if (flushes.length === 0) return false;
  await Promise.allSettled(flushes);
  return true;
}

/**
 * Wait for every currently queued auth-file operation under `folder` to settle before wiping the directory.
 * Flushes any pending debounced message-secret writes inside `folder` first and keeps draining while
 * either new debounced flushers or file-chain operations remain.
 */
export async function drainAuthFolder(folder: string): Promise<void> {
  const visited = new Set<PendingFlusher>();
  for (;;) {
    const flushed = await flushPendingSecretsInFolder(folder, visited);
    const pending: Promise<unknown>[] = [];
    for (const [file, chain] of fileChains) {
      if (isInsideFolder(file, folder)) pending.push(chain);
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
      continue;
    }
    if (!flushed) return;
  }
}

/**
 * Write to a sibling temp file, fsync it, then rename it over the target: a crash or a full disk
 * mid-write leaves the previous complete file, never a truncated one.
 */
async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fsp.open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Record types whose name is a prefix of another type's name (`${type}-${id}.json`). */
const TYPES_WITH_PREFIX_COLLISIONS: readonly string[] = ['sender-key', 'sender-key-memory'];

const fixFileName = (file: string): string => file.replace(/[/\\]/g, '__').replace(/:/g, '-');

/**
 * Reverse {@link fixFileName} for the two key types whose ids contain mangled characters,
 * matching Baileys' `useMultiFileAuthState`: `sender-key` uses `::` (`--`) and
 * `app-state-sync-key` uses base64 `/` (`__`). All other types (`message-secret`, `session`,
 * `tctoken` including `__index`, etc.) are returned unchanged.
 */
function decodeIdForType(type: string, encodedId: string): string {
  if (type === 'sender-key') return encodedId.replace(/--/g, '::');
  if (type === 'app-state-sync-key') return encodedId.replace(/__/g, '/');
  return encodedId;
}

function isSecretExpired(entry: StoredMessageSecret, now: number, maxAgeMs: number): boolean {
  if (maxAgeMs > 0 && now - entry.updatedAt > maxAgeMs) return true;
  const record = entry.value as { expiresAtS?: unknown } | null | undefined;
  if (
    record &&
    typeof record === 'object' &&
    typeof record.expiresAtS === 'number' &&
    record.expiresAtS * 1000 <= now
  ) {
    return true;
  }
  return false;
}

async function runBatched<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn));
  }
}

/** Where a session's sealed scheduled messages are kept, one file each. */
const SCHEDULED_MESSAGES_DIR = 'scheduled-messages';
/** How long one waits for its key: the default of Baileys' own cache, which is WhatsApp Web's. */
const SCHEDULED_MESSAGE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Any contact can send them, so past either bound the oldest go first. */
const SCHEDULED_MESSAGE_MAX_ENTRIES = 10_000;
const SCHEDULED_MESSAGE_MAX_BYTES = 64 * 1024 * 1024;

/** How long after its key a scheduled message's content may still sit in Baileys' event buffer. */
const REVEAL_WINDOW_MS = 5 * 60 * 1000;

export interface ScheduledMessageCache extends CacheStore {
  /** As `set`, and answers whether the value was written. */
  keep(key: string, value: unknown): Promise<boolean>;
  /** As `get`, with when the value was kept (epoch ms), and not taken for a look up (see `revealing`). */
  read(key: string): Promise<{ at: number; value: unknown } | undefined>;
  /** Whether Baileys looked up the received message of this id for its key moments ago, so its content follows. */
  revealing(messageId: string): boolean;
}

/**
 * Baileys' cache of scheduled messages, kept in the session's auth folder: a message comes sealed when it is scheduled
 * and its key only when it is due, so one held in memory alone was lost with every restart in between. Not tied to one
 * open of the auth state, as it outlives the sockets of a session. The folder is deleted with the auth folder and never
 * creates it.
 */
export function createScheduledMessageCache(
  authFolder: string,
  logger: Pick<ReturnType<typeof createLogger>, 'warn'>,
  bounds: { maxEntries?: number; maxBytes?: number; now?: () => number } = {},
): ScheduledMessageCache {
  const folder = path.join(authFolder, SCHEDULED_MESSAGES_DIR);
  const now = bounds.now ?? Date.now;
  const maxEntries = bounds.maxEntries ?? SCHEDULED_MESSAGE_MAX_ENTRIES;
  const maxBytes = bounds.maxBytes ?? SCHEDULED_MESSAGE_MAX_BYTES;
  const looked = new Map<string, number>();
  // The key holds an id the sender chose, which may be any text of any length.
  const nameOf = (key: string): string => `${createHash('sha256').update(key).digest('hex')}.json`;
  const remove = (name: string): Promise<void> => {
    const file = path.join(folder, name);
    return serialized(file, () => fsp.rm(file, { force: true }));
  };
  const warn = (message: string, err: unknown): void =>
    logger.warn(message, { folder, error: err instanceof Error ? err.message : String(err) });

  /** The files oldest first, read once and kept up to date by this process's own writes. */
  let files: Promise<Map<string, { at: number; size: number }>> | undefined;
  const listed = (): NonNullable<typeof files> => {
    files ??= (async () => {
      const names = await fsp.readdir(folder).catch((err: unknown): string[] => {
        if (isMissing(err)) return [];
        throw err;
      });
      const found: Array<[string, { at: number; size: number }]> = [];
      await runBatched(names, KEY_IO_CONCURRENCY, async name => {
        const st = await fsp.stat(path.join(folder, name)).catch(() => undefined);
        if (st) found.push([name, { at: st.mtimeMs, size: st.size }]);
      });
      return new Map(found.sort((a, b) => a[1].at - b[1].at));
    })();
    files.catch(() => (files = undefined));
    return files;
  };

  return {
    async read(key: string): Promise<{ at: number; value: unknown } | undefined> {
      const file = path.join(folder, nameOf(key));
      let entry: { at: number; value: unknown };
      try {
        entry = JSON.parse(await serialized(file, () => fsp.readFile(file, 'utf-8'))) as typeof entry;
      } catch (err) {
        if (!isMissing(err)) warn('A scheduled message kept for its time could not be read', err);
        return undefined;
      }
      return now() - entry.at > SCHEDULED_MESSAGE_MAX_AGE_MS ? undefined : entry;
    },
    async get<T>(key: string): Promise<T> {
      const value = (await this.read(key))?.value;
      const message = (value as { key?: { id?: string; fromMe?: boolean } } | null | undefined)?.key;
      if (message?.id && !message.fromMe) {
        for (const [id, at] of looked) if (now() - at > REVEAL_WINDOW_MS) looked.delete(id);
        looked.set(message.id, now());
      }
      return value as T;
    },
    async set<T>(key: string, value: T): Promise<void> {
      await this.keep(key, value);
    },
    async keep(key: string, value: unknown): Promise<boolean> {
      const name = nameOf(key);
      const file = path.join(folder, name);
      const json = JSON.stringify({ at: now(), value });
      try {
        const all = await listed();
        await serialized(file, async () => {
          // Not recursive: a session deleted meanwhile must not get its folder back.
          await fsp.mkdir(folder).catch((err: unknown) => {
            if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
          });
          await writeFileAtomic(file, json);
        });
        all.delete(name);
        all.set(name, { at: now(), size: Buffer.byteLength(json) });
        let bytes = 0;
        for (const { size } of all.values()) bytes += size;
        let early = 0;
        for (const [oldest, { at, size }] of all) {
          const expired = now() - at > SCHEDULED_MESSAGE_MAX_AGE_MS;
          if (!expired && all.size <= maxEntries && bytes <= maxBytes) break;
          if (!expired) early++;
          all.delete(oldest);
          bytes -= size;
          await remove(oldest);
        }
        if (early) logger.warn('Too many scheduled messages are waiting; the oldest will not be reported', { early });
        return true;
      } catch (err) {
        warn('A scheduled message could not be kept for its time and may not be reported', err);
        return false;
      }
    },
    async del(key: string): Promise<void> {
      const name = nameOf(key);
      try {
        await remove(name);
        (await files)?.delete(name);
      } catch (err) {
        warn('A scheduled message that is done with could not be deleted', err);
      }
    },
    async flushAll(): Promise<void> {
      files = undefined;
      await fsp.rm(folder, { recursive: true, force: true });
    },
    revealing: (messageId: string): boolean => now() - (looked.get(messageId) ?? -Infinity) <= REVEAL_WINDOW_MS,
  };
}

/**
 * Baileys 7.1.1 to 7.2.0 also stored phone and lid pairs WhatsApp had not reported, and Baileys answers from its store
 * before it asks WhatsApp. Once per folder, this deletes every stored pair that was not reported; Baileys asks for one
 * of those again when it next needs it.
 */
async function dropUnreportedPairs(folder: string, phonesForLids: PhonesForLids): Promise<void> {
  const names = await fsp.readdir(folder);
  if (names.includes(PAIRS_CHECKED_FILE)) return;
  const pairs: Array<{ file: string; lid: string; phone: string }> = [];
  await runBatched(names, KEY_IO_CONCURRENCY, async name => {
    const [, user, reverse] = STORED_PAIR.exec(name) ?? [];
    if (!user) return;
    const file = path.join(folder, name);
    // A file that cannot be read names no pair, and goes as an unreported one does.
    const other = await fsp.readFile(file, 'utf-8').then(
      raw => raw.replace(/\D/g, ''),
      () => '',
    );
    pairs.push(reverse ? { file, lid: user, phone: other } : { file, lid: other, phone: user });
  });
  const phones = await phonesForLids([...new Set(pairs.map(pair => pair.lid))]);
  const unreported = pairs.filter(({ lid, phone }) => phones[lid] !== phone);
  await runBatched(unreported, KEY_IO_CONCURRENCY, ({ file }) => fsp.rm(file, { force: true }));
  await writeFileAtomic(path.join(folder, PAIRS_CHECKED_FILE), '');
}

/**
 * Baileys' multi-file auth state (same folder layout and file names as its useMultiFileAuthState,
 * so existing auth dirs load unchanged) with three differences: every write is atomic; a
 * creds.json that exists but does not parse is moved aside with its key files to `corrupt-<ms>-<suffix>/`
 * and logged before a new link is started, instead of being silently replaced by a fresh identity;
 * and `message-secret` keys are stored in a single bounded LRU+TTL file (`message-secrets.json`) with
 * coalesced atomic writes rather than one file per message. A creds.json that cannot be read for
 * another reason (EACCES, EIO) fails the connect rather than relinking.
 * Given `phonesForLids`, a linked folder's stored pairs are checked once; see {@link dropUnreportedPairs}.
 */
export async function useAtomicMultiFileAuthState(
  folder: string,
  lib: BaileysAuthLib,
  logger: Pick<ReturnType<typeof createLogger>, 'warn' | 'error'>,
  options?: MessageSecretStoreOptions,
  phonesForLids?: PhonesForLids,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; close: () => Promise<void> }> {
  const { BufferJSON, proto, initAuthCreds } = lib;
  const maxSecretEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MESSAGE_SECRET_MAX_ENTRIES);
  const maxSecretAgeMs = Math.max(0, options?.maxAgeMs ?? DEFAULT_MESSAGE_SECRET_MAX_AGE_MS);
  const secretFlushDebounceMs = Math.max(0, options?.flushDebounceMs ?? DEFAULT_MESSAGE_SECRET_FLUSH_DEBOUNCE_MS);
  // A backslash separates path parts on Windows, as a slash does everywhere.
  const filePath = (file: string): string => path.join(folder, fixFileName(file));
  let closed = false;
  let discarded = false;
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(settled);
    void settled.then(() => inFlight.delete(settled));
    return work;
  };

  const writeData = (data: unknown, file: string): Promise<void> => {
    if (closed) return Promise.resolve();
    const target = filePath(file);
    const json = JSON.stringify(data, BufferJSON.replacer);
    return track(serialized(target, () => (closed ? Promise.resolve() : writeFileAtomic(target, json))));
  };

  const readKey = (file: string): Promise<unknown> => {
    if (closed) return Promise.resolve(null);
    const target = filePath(file);
    return track(
      serialized(target, async () => {
        if (closed) return null;
        try {
          return JSON.parse(await fsp.readFile(target, 'utf-8'), BufferJSON.reviver) as unknown;
        } catch (err) {
          // A missing or unreadable key reads as absent, as in Baileys: the Signal session renegotiates.
          if (!isMissing(err)) logger.warn('Unreadable Baileys key file ignored', { file: target });
          return null;
        }
      }),
    );
  };

  const removeData = (file: string): Promise<void> => {
    if (closed) return Promise.resolve();
    const target = filePath(file);
    return track(
      serialized(target, () => (closed ? Promise.resolve() : fsp.rm(target, { force: true }).catch(() => undefined))),
    );
  };

  const secretsFile = filePath(MESSAGE_SECRETS_FILE);
  const secrets = new Map<string, StoredMessageSecret>();
  let secretsDirty = false;
  // Set when message-secrets.json exists but could not be read: this store then never writes it.
  let secretsUnread = false;
  let secretsFlushTimer: ReturnType<typeof setTimeout> | undefined;

  const pruneSecrets = (now: number): boolean => {
    let changed = false;
    for (const [id, entry] of secrets) {
      if (isSecretExpired(entry, now, maxSecretAgeMs)) {
        secrets.delete(id);
        changed = true;
      }
    }
    while (secrets.size > maxSecretEntries) {
      const oldest = secrets.keys().next().value;
      if (oldest === undefined) break;
      secrets.delete(oldest);
      changed = true;
    }
    return changed;
  };

  const serializeSecrets = (): string => {
    const entries: Array<[string, unknown, number]> = [];
    for (const [id, entry] of secrets) {
      entries.push([id, entry.value, entry.updatedAt]);
    }
    return JSON.stringify({ version: 1, entries }, BufferJSON.replacer);
  };

  const clearSecretsTimer = (): void => {
    if (secretsFlushTimer !== undefined) {
      clearTimeout(secretsFlushTimer);
      secretsFlushTimer = undefined;
    }
  };

  const flusher: PendingFlusher = {
    folder,
    flush: () => (secretsDirty ? flushSecrets(false) : Promise.resolve(true)),
  };

  const flushSecrets = (allowWhileClosing = false): Promise<boolean> => {
    clearSecretsTimer();
    pendingFlushers.delete(flusher);
    if (!secretsDirty) return Promise.resolve(true);
    if (closed && !allowWhileClosing) return Promise.resolve(true);
    secretsDirty = false;
    const empty = secrets.size === 0;
    const json = empty ? '' : serializeSecrets();
    return track(
      serialized(secretsFile, async () => {
        if (discarded) return true;
        try {
          if (empty) {
            await fsp.rm(secretsFile, { force: true });
          } else {
            await writeFileAtomic(secretsFile, json);
          }
          return true;
        } catch (err) {
          if (!closed) {
            secretsDirty = true;
            pendingFlushers.add(flusher);
          }
          logger.warn('Failed to persist Baileys message secrets', {
            file: secretsFile,
            error: err instanceof Error ? err.message : String(err),
          });
          return false;
        }
      }),
    );
  };

  const scheduleSecretsFlush = (): void => {
    if (closed || secretsUnread) return;
    secretsDirty = true;
    pendingFlushers.add(flusher);
    if (secretsFlushTimer !== undefined) return;
    secretsFlushTimer = setTimeout(() => {
      secretsFlushTimer = undefined;
      void flushSecrets(false);
    }, secretFlushDebounceMs);
    secretsFlushTimer.unref();
  };

  const discard = (): void => {
    closed = true;
    discarded = true;
    secretsDirty = false;
    clearSecretsTimer();
    pendingFlushers.delete(flusher);
    secrets.clear();
    openStores.delete(storeHandle);
  };

  const storeHandle: OpenAuthStore = {
    folder,
    discard,
  };

  const close = async (): Promise<void> => {
    if (closed) {
      try {
        await Promise.allSettled([...inFlight]);
      } finally {
        openStores.delete(storeHandle);
      }
      await drainAuthFolder(folder);
      return;
    }
    closed = true;
    pendingFlushers.delete(flusher);
    clearSecretsTimer();
    if (secretsDirty) {
      void flushSecrets(true);
    }
    try {
      await Promise.allSettled([...inFlight]);
    } finally {
      openStores.delete(storeHandle);
    }
    await drainAuthFolder(folder);
  };

  const folderInfo = await fsp.stat(folder).catch(() => undefined);
  if (folderInfo && !folderInfo.isDirectory()) {
    throw new Error(
      `found something that is not a directory at ${folder}, either delete it or specify a different location`,
    );
  }
  if (!folderInfo) await fsp.mkdir(folder, { recursive: true });

  const discardOpenStoresInFolder = (): void => {
    for (const store of [...openStores]) {
      if (isInsideFolder(store.folder, folder)) store.discard();
    }
  };

  const credsFile = filePath('creds.json');
  let credsQuarantined = false;
  const creds = await serialized(credsFile, async (): Promise<AuthenticationCreds> => {
    let raw: string;
    try {
      raw = await fsp.readFile(credsFile, 'utf-8');
    } catch (err) {
      if (isMissing(err)) return initAuthCreds();
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw, BufferJSON.reviver);
    } catch {
      parsed = undefined;
    }
    // Baileys dereferences creds unconditionally, so `null`, an array, or a bare value is as unusable as bad JSON.
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as AuthenticationCreds;
    // Discard prior open stores and drain non-creds file chains before moving files aside so in-flight Signal key
    // writes settle and are quarantined with the corrupt identity.
    const credsKey = path.resolve(credsFile);
    for (;;) {
      discardOpenStoresInFolder();
      const pending: Promise<unknown>[] = [];
      for (const [file, chain] of fileChains) {
        if (file !== credsKey && isInsideFolder(file, folder)) pending.push(chain);
      }
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
    // Move the key files aside too: a new identity must not reuse the old one's Signal sessions and pre-keys.
    const quarantined = await fsp.mkdtemp(path.join(folder, `corrupt-${Date.now()}-`));
    for (const entry of await fsp.readdir(folder)) {
      const from = path.join(folder, entry);
      if (!entry.startsWith('corrupt-') && from !== credsFile) {
        try {
          await fsp.rename(from, path.join(quarantined, entry));
        } catch (err) {
          if (!isMissing(err)) throw err;
        }
      }
    }
    // creds.json goes last: an interrupted move keeps the trigger in place, so the next connect quarantines again.
    await fsp.rename(credsFile, path.join(quarantined, 'creds.json'));
    credsQuarantined = true;
    logger.error(
      `Stored Baileys credentials could not be parsed; moved them to ${quarantined}. The session needs a new QR link.`,
    );
    return initAuthCreds();
  });

  // Flush any prior open instance's pending debounced message-secret writes for this folder before reading
  // message-secrets.json (reconnect opens the next auth state before closing the previous one). When creds.json
  // was just quarantined, prior open instances and non-creds chains were already discarded and drained while
  // holding credsFile, so skip flushing to avoid touching a store opened right behind this one.
  if (!credsQuarantined) {
    const visited = new Set<PendingFlusher>();
    const secretsKey = path.resolve(secretsFile);
    for (;;) {
      const flushed = await flushPendingSecretsInFolder(folder, visited);
      const inFlightSecrets = fileChains.get(secretsKey);
      if (inFlightSecrets) {
        await inFlightSecrets.catch(() => undefined);
        continue;
      }
      if (!flushed) break;
    }
  }

  if (creds.me && phonesForLids) {
    await dropUnreportedPairs(folder, phonesForLids).catch(err =>
      logger.warn('Could not check the stored phone and lid pairs; the next connect tries again', {
        folder,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  // Load bounded message-secrets.json and migrate/remove any pre-existing per-key message-secret-*.json files.
  await serialized(secretsFile, async () => {
    const now = Date.now();
    let hadSecretsFile = false;
    let raw: string | undefined;
    try {
      raw = await fsp.readFile(secretsFile, 'utf-8');
      hadSecretsFile = true;
      const parsed = JSON.parse(raw, BufferJSON.reviver) as { entries?: unknown } | null;
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
        for (const item of parsed.entries) {
          if (!Array.isArray(item) || typeof item[0] !== 'string') continue;
          const id = item[0];
          const value: unknown = item[1];
          const updatedAt = typeof item[2] === 'number' && Number.isFinite(item[2]) ? item[2] : now;
          if (value !== null && value !== undefined) {
            secrets.set(id, { value, updatedAt });
          }
        }
      } else {
        logger.warn('Unreadable Baileys message secrets file ignored', { file: secretsFile });
      }
    } catch (err) {
      if (!isMissing(err)) {
        // Unparseable content is replaced by the next flush; a file that could not be read (EMFILE, EIO) is kept.
        secretsUnread = raw === undefined;
        logger.warn('Unreadable Baileys message secrets file ignored', { file: secretsFile });
      }
    }

    // The secrets are a cache the library can do without, so nothing from here on may fail the connect.
    const dirEntries = await fsp.readdir(folder).catch((err: unknown): string[] => {
      if (!isMissing(err)) {
        logger.warn('Could not look for legacy Baileys message secret files', {
          folder,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return [];
    });
    const legacyFiles = dirEntries.filter(name => name.startsWith(LEGACY_SECRET_PREFIX) && name.endsWith('.json'));

    if (legacyFiles.length > 0) {
      const statted: Array<{ name: string; mtimeMs: number }> = [];
      await runBatched(legacyFiles, LEGACY_MIGRATION_CONCURRENCY, async name => {
        try {
          const st = await fsp.stat(path.join(folder, name));
          statted.push({ name, mtimeMs: st.mtimeMs });
        } catch (err) {
          if (!isMissing(err)) {
            logger.warn('Unreadable Baileys key file ignored', { file: path.join(folder, name) });
          }
        }
      });
      statted.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      let migratedCount = 0;
      for (let i = 0; i < statted.length && migratedCount < maxSecretEntries; i += LEGACY_MIGRATION_CONCURRENCY) {
        const batch = statted.slice(i, i + LEGACY_MIGRATION_CONCURRENCY);
        const results: Array<{ id: string; entry: StoredMessageSecret } | null> = Array.from(
          { length: batch.length },
          () => null,
        );
        await Promise.all(
          batch.map(async (item, idx) => {
            if (maxSecretAgeMs > 0 && now - item.mtimeMs > maxSecretAgeMs) return;
            const full = path.join(folder, item.name);
            try {
              const value = JSON.parse(await fsp.readFile(full, 'utf-8'), BufferJSON.reviver) as unknown;
              if (value === null || value === undefined) return;
              const entry: StoredMessageSecret = { value, updatedAt: item.mtimeMs };
              if (isSecretExpired(entry, now, maxSecretAgeMs)) return;
              const id = decodeIdForType(
                'message-secret',
                item.name.slice(LEGACY_SECRET_PREFIX.length, -'.json'.length),
              );
              results[idx] = { id, entry };
            } catch (err) {
              if (!isMissing(err)) logger.warn('Unreadable Baileys key file ignored', { file: full });
            }
          }),
        );
        for (const result of results) {
          if (!result) continue;
          const existing = secrets.get(result.id);
          if (!existing || existing.updatedAt < result.entry.updatedAt) {
            secrets.set(result.id, result.entry);
          }
          migratedCount += 1;
          if (migratedCount >= maxSecretEntries) break;
        }
      }

      // Rebuild in ascending updatedAt order so LRU eviction drops oldest entries first.
      const ordered = [...secrets.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      secrets.clear();
      for (const [id, entry] of ordered) secrets.set(id, entry);
      pruneSecrets(now);

      // The merge stays in memory: writing it would replace a secrets file that could not be read.
      if (secretsUnread) return;
      // Persist consolidated file BEFORE removing legacy files so a crash mid-migration loses nothing.
      try {
        if (secrets.size > 0) {
          await writeFileAtomic(secretsFile, serializeSecrets());
        } else if (hadSecretsFile) {
          await fsp.rm(secretsFile, { force: true });
        }
      } catch (err) {
        // The legacy files stay for the next open to migrate again; what was merged is written by the next flush.
        logger.warn('Failed to persist Baileys message secrets', {
          file: secretsFile,
          error: err instanceof Error ? err.message : String(err),
        });
        scheduleSecretsFlush();
        return;
      }
      await runBatched(legacyFiles, LEGACY_MIGRATION_CONCURRENCY, async name => {
        await fsp.rm(path.join(folder, name), { force: true }).catch(() => undefined);
      });
    } else if (pruneSecrets(now) && hadSecretsFile) {
      // Not written while opening: the next flush drops what expired, and its failure is logged, not thrown.
      scheduleSecretsFlush();
    }
  });

  async function* iterateType(type: keyof SignalDataTypeMap): AsyncGenerator<{ id: string; filename: string }> {
    if (closed) return;
    let entries: string[];
    try {
      entries = await track(fsp.readdir(folder));
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
    const prefix = `${fixFileName(String(type))}-`;
    const longerPrefixes = TYPES_WITH_PREFIX_COLLISIONS.filter(
      other => other !== type && other.startsWith(`${String(type)}-`),
    ).map(other => `${fixFileName(other)}-`);
    for (const filename of entries) {
      if (closed) return;
      if (!filename.startsWith(prefix) || !filename.endsWith('.json')) continue;
      if (longerPrefixes.some(p => filename.startsWith(p))) continue;
      const encodedId = filename.slice(prefix.length, -'.json'.length);
      yield { id: decodeIdForType(String(type), encodedId), filename };
    }
  }

  openStores.add(storeHandle);

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          if (type === 'message-secret') {
            const absent = null as unknown as SignalDataTypeMap[T];
            if (closed) {
              for (const id of ids) data[id] = absent;
              return data;
            }
            const now = Date.now();
            let dropped = false;
            for (const id of ids) {
              const entry = secrets.get(id);
              if (!entry) {
                data[id] = absent;
                continue;
              }
              if (isSecretExpired(entry, now, maxSecretAgeMs)) {
                secrets.delete(id);
                dropped = true;
                data[id] = absent;
                continue;
              }
              // Refresh LRU position without altering write timestamp used for max-age TTL.
              secrets.delete(id);
              secrets.set(id, entry);
              data[id] = entry.value as SignalDataTypeMap[T];
            }
            if (dropped) scheduleSecretsFlush();
            return data;
          }
          await runBatched(ids, KEY_IO_CONCURRENCY, async id => {
            let value = await readKey(`${type}-${id}.json`);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value as SignalDataTypeMap[T];
          });
          return data;
        },
        set: async data => {
          const tasks: Array<() => Promise<void>> = [];
          for (const category in data) {
            const entries = data[category as keyof SignalDataTypeMap] ?? {};
            if (category === 'message-secret') {
              if (closed) continue;
              const now = Date.now();
              let changed = false;
              for (const id in entries) {
                const value = entries[id];
                if (value !== null && value !== undefined) {
                  secrets.delete(id);
                  secrets.set(id, { value, updatedAt: now });
                  changed = true;
                } else if (secrets.delete(id)) {
                  changed = true;
                }
              }
              if (changed) {
                pruneSecrets(now);
                scheduleSecretsFlush();
              }
              continue;
            }
            for (const id in entries) {
              const value = entries[id];
              const file = `${category}-${id}.json`;
              tasks.push(() => (value ? writeData(value, file) : removeData(file)));
            }
          }
          await runBatched(tasks, KEY_IO_CONCURRENCY, task => task());
        },
        listIds: async function* (type) {
          if (type === 'message-secret') {
            if (closed) return;
            if (pruneSecrets(Date.now())) scheduleSecretsFlush();
            for (const id of [...secrets.keys()]) {
              if (closed) return;
              yield id;
            }
            return;
          }
          for await (const entry of iterateType(type)) {
            yield entry.id;
          }
        },
        list: async function* <T extends keyof SignalDataTypeMap>(type: T) {
          if (type === 'message-secret') {
            if (closed) return;
            if (pruneSecrets(Date.now())) scheduleSecretsFlush();
            for (const [id, entry] of [...secrets.entries()]) {
              if (closed) return;
              yield [id, entry.value as SignalDataTypeMap[T]];
            }
            return;
          }
          for await (const entry of iterateType(type)) {
            let value = await readKey(entry.filename);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            if (value !== null && value !== undefined) {
              yield [entry.id, value as SignalDataTypeMap[T]];
            }
          }
        },
      },
    },
    saveCreds: () => writeData(creds, 'creds.json'),
    close,
  };
}
