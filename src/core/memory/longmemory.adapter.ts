/**
 * Opt-in adapter for the official `longmemory` npm package (ESM-only, Node.js >= 20).
 *
 * The package is an `optionalDependencies` entry and is never resolved on the default runtime path:
 * the module is pulled in with a lazy `import('longmemory')` only when an operation runs, so
 * deployments that do not configure LongMemory are unaffected. Callers own the lifecycle and
 * should call `close`/`closeAll` on shutdown.
 *
 * Verified surface of longmemory@2.1.6: `createMemory`, and per instance `ingest`, `recall`, `close`.
 * `recall()` takes no user identifier, so each user gets their own memory instance built with
 * `tenant_id` + `user_id` (persisting to SQLite when `dbPath` is set, otherwise in-memory).
 *
 * Complexity: O(1) lookup per operation (Map keyed by user) with one instance per distinct user.
 */

export interface LongMemoryIngestInput {
  user_id: string;
  text: string;
}

export interface LongMemoryRecallInput {
  text: string;
  mode: string;
}

export interface LongMemoryInstance {
  ingest(input: LongMemoryIngestInput): Promise<unknown>;
  recall(input: LongMemoryRecallInput): Promise<unknown>;
  close(): Promise<void>;
}

export interface LongMemoryCreateOptions {
  store?: 'sqlite';
  db_path?: string;
  tenant_id: string;
  user_id: string;
}

export interface LongMemoryModule {
  createMemory(options: LongMemoryCreateOptions): Promise<LongMemoryInstance>;
}

export type LongMemoryLoader = () => Promise<LongMemoryModule>;

export type LongMemoryErrorCode = 'invalid_input' | 'unavailable' | 'timeout' | 'sdk_error';

export class LongMemoryAdapterError extends Error {
  readonly code: LongMemoryErrorCode;

  constructor(message: string, code: LongMemoryErrorCode) {
    super(message);
    this.name = 'LongMemoryAdapterError';
    this.code = code;
  }
}

export interface LongMemoryAdapterOptions {
  /** Tenant boundary passed to `createMemory`; every memory instance is scoped to it. */
  tenantId: string;
  /** SQLite file path. Omit for the package's in-memory store. */
  dbPath?: string;
  /** Per-operation deadline in milliseconds. Defaults to 10s. */
  timeoutMs?: number;
  /** Test seam; production default lazily imports the optional `longmemory` package. */
  loadModule?: LongMemoryLoader;
}

const DEFAULT_TIMEOUT_MS = 10_000;

const defaultLoader: LongMemoryLoader = async () => {
  const module = (await import('longmemory')) as unknown as LongMemoryModule;
  return module;
};

function requireNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new LongMemoryAdapterError(`${name} must be a non-empty string`, 'invalid_input');
  }
  return value;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class LongMemoryAdapter {
  private readonly tenantId: string;
  private readonly dbPath: string | undefined;
  private readonly timeoutMs: number;
  private readonly loadModule: LongMemoryLoader;
  private modulePromise: Promise<LongMemoryModule> | undefined;
  private readonly instances = new Map<string, Promise<LongMemoryInstance>>();
  /**
   * Users this adapter has already served. Closing someone else is a caller bug, while closing a
   * user that was closed before must stay a no-op, so instances alone cannot tell them apart.
   * Grows with the number of distinct users per adapter instance (O(users) memory, O(1) lookups).
   */
  private readonly knownUsers = new Set<string>();

  constructor(options: LongMemoryAdapterOptions) {
    this.tenantId = requireNonEmptyString(options.tenantId, 'tenantId');
    this.dbPath = options.dbPath;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new LongMemoryAdapterError('timeoutMs must be a positive number', 'invalid_input');
    }
    this.timeoutMs = timeoutMs;
    this.loadModule = options.loadModule ?? defaultLoader;
  }

  async ingest(userId: string, text: string): Promise<unknown> {
    const user = requireNonEmptyString(userId, 'userId');
    const body = requireNonEmptyString(text, 'text');
    const memory = await this.instanceFor(user);
    return this.run('ingest', () => memory.ingest({ user_id: user, text: body }));
  }

  async recall(userId: string, text: string): Promise<unknown> {
    const user = requireNonEmptyString(userId, 'userId');
    const query = requireNonEmptyString(text, 'text');
    const memory = await this.instanceFor(user);
    return this.run('recall', () => memory.recall({ text: query, mode: 'strict' }));
  }

  /**
   * Close one user's memory instance. Closing a user this adapter never served is rejected, while
   * closing an already closed user stays a no-op so shutdown paths can run repeatedly.
   */
  async close(userId: string): Promise<void> {
    const user = requireNonEmptyString(userId, 'userId');
    if (!this.knownUsers.has(user)) {
      const message = `no longmemory instance exists for user ${JSON.stringify(user)}`;
      throw new LongMemoryAdapterError(message, 'invalid_input');
    }
    const pending = this.instances.get(user);
    if (!pending) return;
    this.instances.delete(user);
    const memory = await pending.then(
      instance => instance,
      () => undefined,
    );
    if (!memory) return;
    await this.run('close', () => memory.close());
  }

  async closeAll(): Promise<void> {
    for (const user of [...this.instances.keys()]) {
      await this.close(user);
    }
  }

  private instanceFor(userId: string): Promise<LongMemoryInstance> {
    const existing = this.instances.get(userId);
    if (existing) return existing;
    this.knownUsers.add(userId);
    const pending = this.createInstance(userId);
    this.instances.set(userId, pending);
    // Never cache a failed creation: a later call retries once the dependency/env is fixed.
    pending.catch(() => {
      if (this.instances.get(userId) === pending) this.instances.delete(userId);
    });
    return pending;
  }

  private async createInstance(userId: string): Promise<LongMemoryInstance> {
    const module = await this.getModule();
    const options: LongMemoryCreateOptions = { tenant_id: this.tenantId, user_id: userId };
    if (this.dbPath) {
      options.store = 'sqlite';
      options.db_path = this.dbPath;
    }
    return this.run('createMemory', () => module.createMemory(options));
  }

  private getModule(): Promise<LongMemoryModule> {
    if (!this.modulePromise) {
      this.modulePromise = this.loadModule().catch((error: unknown) => {
        // Allow a retry once the optional dependency is installed.
        this.modulePromise = undefined;
        throw new LongMemoryAdapterError(
          `longmemory is unavailable (install the optional dependency with \`npm install longmemory\`): ${describeError(error)}`,
          'unavailable',
        );
      });
    }
    return this.modulePromise;
  }

  private async run<T>(label: string, factory: () => Promise<T>): Promise<T> {
    try {
      return await this.withTimeout(label, factory);
    } catch (error) {
      if (error instanceof LongMemoryAdapterError) throw error;
      throw new LongMemoryAdapterError(`longmemory ${label} failed: ${describeError(error)}`, 'sdk_error');
    }
  }

  private async withTimeout<T>(label: string, factory: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        factory(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new LongMemoryAdapterError(`longmemory ${label} timed out after ${this.timeoutMs}ms`, 'timeout'));
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
