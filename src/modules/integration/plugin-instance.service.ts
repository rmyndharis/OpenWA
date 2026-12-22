import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, QueryDeepPartialEntity, Repository } from 'typeorm';
import { PluginInstance } from './entities/plugin-instance.entity';
import { ConversationMapping } from './entities/conversation-mapping.entity';
import { isUniqueViolation } from '../../common/utils/db-errors';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { awaitNoOpenTransaction } from '../../common/utils/shared-connection';
import { sessionScopeVisible } from '../../common/security/session-scope';
import type { PluginConfigSchema, PluginManifest } from '../../core/plugins/plugin.interfaces';
import {
  type ConfigLayerManifest,
  isAllSessionsScope,
  redirectedHostKeys,
  restorableConfig,
  stripInheritedSecretsForRedirect,
} from '../../core/plugins/plugin-activation';
import { redactSecretConfig, restoreSecretConfig, SECRET_SENTINEL } from '../plugins/redact-config';
// Type-only: the module binds this class to PLUGIN_INSTANCE_PORT with a `useExisting` alias, which
// TypeScript does not check, so `implements` is what keeps the two in step.
import type { PluginInstancePort } from '../../core/plugins/plugin-host-ports';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { createLogger } from '../../common/services/logger.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { qualifyPgTable } from '../../database/pg-schema-ddl';

// A supplied ingress secret must be a real, guessing-resistant value; an empty/short one would make the
// public HMAC forgeable. Absent => auto-generate. Trimmed so pasted whitespace can't slip a weak secret in.
function normalizeSecret(supplied?: string): string {
  if (supplied === undefined) return randomBytes(32).toString('hex');
  const s = supplied.trim();
  if (s.length < 16) {
    throw new BadRequestException('instance secret must be a non-empty string of at least 16 characters');
  }
  return s;
}

export class InstanceExistsError extends Error {
  constructor(pluginId: string, instanceId: string) {
    super(`instance ${instanceId} already exists for plugin ${pluginId}`);
    this.name = 'InstanceExistsError';
  }
}

const INSTANCE_SANITIZATION_DRAIN_MS = 5000;

/** How long after a session lease a takeover handback looks again at the sessions other nodes held (see recheckLater). */
const LEASE_RECHECK_MARGIN_MS = 5_000;

// The mode a data import's restore takes: it conflicts with itself and with every row write.
function lockInstancesSql(options: { type?: string; schema?: string }): string {
  return `LOCK TABLE ${qualifyPgTable(options, 'plugin_instances')} IN SHARE ROW EXCLUSIVE MODE`;
}

interface SanitizationBarrier {
  promise: Promise<void>;
  isRetry: boolean;
}

@Injectable()
export class PluginInstanceService implements PluginInstancePort, OnModuleDestroy {
  /** Per-plugin write/sanitization queue so create/update/remove cannot interleave with redirect sanitization. */
  private readonly mutationChains = new Map<string, Promise<void>>();
  /** Tracks which pluginId's mutation turn the current async call holds so internal resolve() never self-deadlocks. */
  private readonly inMutation = new AsyncLocalStorage<string>();
  /** Per-plugin set of active sanitization/retry barriers awaited by external reads before reading persisted rows. */
  private readonly pendingSanitizations = new Map<string, Set<SanitizationBarrier>>();
  /** Redirect sanitizations whose DB write failed after commit; retried fail-closed before subsequent reads. */
  private readonly pendingRetries = new Map<
    string,
    Array<{ redirectedKeys: string[]; manifest: ConfigLayerManifest }>
  >();
  /** The redirect sanitization passes and the takeover rechecks past the restore hold, until they settle. */
  private readonly sanitizing = new Set<Promise<void>>();
  /** Set while a data import restores the rows, see holdSanitization. */
  private restoreHold?: Promise<void>;
  private readonly logger = createLogger('PluginInstanceService');
  /** The second looks of the takeover handbacks that left sessions to other nodes (see recheckLater). */
  private readonly rechecks = new Set<ReturnType<typeof setTimeout>>();
  /** Set as the module stops: no second look is set up after that. */
  private stopped = false;

  constructor(
    @InjectRepository(PluginInstance, 'data') private readonly repo: Repository<PluginInstance>,
    private readonly moduleRef?: ModuleRef,
  ) {}

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    for (const timer of this.rechecks) clearTimeout(timer);
    this.rechecks.clear();
    const inflight = [
      ...this.sanitizing,
      ...this.mutationChains.values(),
      ...[...this.pendingSanitizations.values()].flatMap(set => [...set].map(entry => entry.promise)),
    ];
    if (inflight.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, INSTANCE_SANITIZATION_DRAIN_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private addBarrier(pluginId: string, barrier: SanitizationBarrier): void {
    let set = this.pendingSanitizations.get(pluginId);
    if (!set) {
      set = new Set();
      this.pendingSanitizations.set(pluginId, set);
    }
    set.add(barrier);
  }

  private removeBarrier(pluginId: string, barrier: SanitizationBarrier): void {
    const set = this.pendingSanitizations.get(pluginId);
    if (!set) return;
    set.delete(barrier);
    if (set.size === 0) this.pendingSanitizations.delete(pluginId);
  }

  private runTrackedRetries(
    pluginId: string,
    retries: Array<{ redirectedKeys: string[]; manifest: ConfigLayerManifest }>,
    run: () => Promise<void>,
  ): Promise<void> {
    const retryPromise = run().catch((err: unknown) => {
      // Restore pendingRetries BEFORE finally removes the barrier so no arriving reader slips through.
      const current = this.pendingRetries.get(pluginId) ?? [];
      this.pendingRetries.set(pluginId, [...retries, ...current]);
      throw err;
    });
    const tracked = retryPromise.finally(() => {
      this.removeBarrier(pluginId, entry);
    });
    void tracked.catch(() => undefined);
    const entry: SanitizationBarrier = { promise: tracked, isRetry: true };
    // Register the active retry barrier synchronously BEFORE removing pendingRetries.
    this.addBarrier(pluginId, entry);
    this.pendingRetries.delete(pluginId);
    return entry.promise;
  }

  private serializeMutation<T>(pluginId: string, op: () => Promise<T>): Promise<T> {
    const prev = this.mutationChains.get(pluginId) ?? Promise.resolve();
    const result = prev.catch(() => undefined).then(() => this.inMutation.run(pluginId, op));
    const settled = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.mutationChains.get(pluginId) === settled) {
          this.mutationChains.delete(pluginId);
        }
      });
    this.mutationChains.set(pluginId, settled);
    return result;
  }

  private async runSanitizePass(
    pluginId: string,
    redirectedKeys: readonly string[],
    manifest: ConfigLayerManifest,
  ): Promise<void> {
    while (this.restoreHold) await this.restoreHold;
    const pass = this.stripRedirectedSecrets(pluginId, redirectedKeys, manifest);
    this.sanitizing.add(pass);
    const settle = (): void => void this.sanitizing.delete(pass);
    pass.then(settle, settle);
    return pass;
  }

  /**
   * Hold every redirect sanitization pass back until the returned release is called, once each pass under way has
   * settled. A pass reads the plugin's rows and writes each back by id, so one that straddled a data import's restore
   * wrote the config it read over the row the restore put in that id's place. The import takes this before it holds
   * the database, which a pass under way may still need, and releases it once the restore has ended: its plugin
   * rebinding reads the instances only after the passes held meanwhile have stripped the restored rows.
   */
  async holdSanitization(): Promise<() => void> {
    let release!: () => void;
    this.restoreHold = new Promise(resolve => (release = resolve));
    await Promise.allSettled(this.sanitizing);
    return () => {
      this.restoreHold = undefined;
      release();
    };
  }

  /**
   * Run `work` on the instance rows with no other write to them between what it reads and what it writes. On PostgreSQL
   * it takes the instance table as a data import's restore does, so a change another gateway serves on the same
   * database waits for the restore, or the restore for it, and reads the rows it writes once it holds the table. Nothing
   * in this process may be awaited inside `work`. Elsewhere this process is the only writer, and runChange,
   * serializeMutation and the import's holds keep its writes apart; `work` that writes several rows (`atomic`) runs in a
   * transaction there too, so a failure part way changes none of them.
   */
  private async exclusive<T>(work: (rows: Repository<PluginInstance>) => Promise<T>, atomic = false): Promise<T> {
    const dataSource = this.repo.manager.dataSource;
    const postgres = dataSource.options.type === 'postgres';
    if (!postgres && !atomic) return work(this.repo);
    // On SQLite every caller shares one connection: see remove().
    if (!(await awaitNoOpenTransaction(dataSource))) {
      throw new ServiceUnavailableException('Another database transaction stayed open. Retry the change.');
    }
    return this.repo.manager.transaction(async manager => {
      if (postgres) await manager.query(lockInstancesSql(dataSource.options));
      return work(manager.withRepository(this.repo));
    });
  }

  private stripRedirectedSecrets(
    pluginId: string,
    redirectedKeys: readonly string[],
    manifest: ConfigLayerManifest,
  ): Promise<void> {
    return this.exclusive(async rows => {
      for (const row of await rows.find({ where: { pluginId } })) {
        if (!row.config) continue;
        const stripped = stripInheritedSecretsForRedirect(row.config, redirectedKeys, manifest);
        if (stripped === undefined) continue;
        await rows.update({ id: row.id }, {
          config: stripped,
          updatedAt: stampPast(row),
        } as QueryDeepPartialEntity<PluginInstance>);
      }
    }, true);
  }

  private async awaitPendingSanitization(pluginId: string): Promise<void> {
    // When already holding this pluginId's exclusive mutation turn, no earlier sanitization is still in
    // flight and any later sanitization is queued behind us; only failed post-commit retries need draining
    // (still tracked in pendingSanitizations so concurrent external readers wait for the retry pass).
    if (this.inMutation.getStore() === pluginId) {
      while (true) {
        const retries = this.pendingRetries.get(pluginId);
        if (!retries?.length) return;
        await this.runTrackedRetries(pluginId, retries, async () => {
          for (const item of retries) {
            await this.runSanitizePass(pluginId, item.redirectedKeys, item.manifest);
          }
        });
      }
    }

    while (true) {
      const barriers = this.pendingSanitizations.get(pluginId);
      if (barriers?.size) {
        for (const barrier of [...barriers]) {
          if (barrier.isRetry) {
            await barrier.promise;
          } else {
            await barrier.promise.catch(() => undefined);
          }
        }
        continue;
      }
      const retries = this.pendingRetries.get(pluginId);
      if (!retries?.length) return;
      await this.runTrackedRetries(pluginId, retries, () =>
        this.serializeMutation(pluginId, async () => {
          for (const item of retries) {
            await this.runSanitizePass(pluginId, item.redirectedKeys, item.manifest);
          }
        }),
      );
    }
  }

  private async awaitAllPendingSanitizations(): Promise<void> {
    while (this.pendingSanitizations.size > 0 || this.pendingRetries.size > 0) {
      const ids = new Set([...this.pendingSanitizations.keys(), ...this.pendingRetries.keys()]);
      for (const pluginId of ids) {
        await this.awaitPendingSanitization(pluginId);
      }
    }
  }

  /**
   * Strip secrets from every persisted instance row of `pluginId` whose config leaves any host key
   * redirected between `previousBase` and `nextBase` unset (inheriting the base host). Registers the
   * in-flight barrier synchronously so subsequent reads and mutations serialize cleanly around it.
   */
  sanitizeForBaseRedirect(
    pluginId: string,
    previousBase: Record<string, unknown>,
    nextBase: Record<string, unknown>,
    manifest: ConfigLayerManifest,
    options?: { retryOnFailure?: boolean },
  ): Promise<void> {
    const redirectedKeys = redirectedHostKeys(previousBase, nextBase, manifest);
    if (redirectedKeys.length === 0) return Promise.resolve();
    const retryOnFailure = options?.retryOnFailure ?? true;
    const task = this.serializeMutation(pluginId, () => this.runSanitizePass(pluginId, redirectedKeys, manifest));
    const tracked = task
      .catch(() => {
        if (retryOnFailure) {
          const list = this.pendingRetries.get(pluginId) ?? [];
          list.push({ redirectedKeys, manifest });
          this.pendingRetries.set(pluginId, list);
        }
      })
      .finally(() => {
        this.removeBarrier(pluginId, entry);
      });
    const entry: SanitizationBarrier = { promise: tracked, isRetry: false };
    this.addBarrier(pluginId, entry);
    return task;
  }

  // A plain INSERT, never save(): with the primary key set, save() re-selects and turns a concurrent
  // duplicate into an UPDATE that overwrites the first row's secret. Null when the id already exists.
  private async insert(
    pluginId: string,
    instanceId: string,
    opts: { sessionScope?: string; verifyToken?: string; secret?: string; config?: Record<string, unknown> },
  ): Promise<PluginInstance | null> {
    const inst = this.repo.create({
      id: `${pluginId}:${instanceId}`,
      pluginId,
      instanceId,
      sessionScope: opts.sessionScope || null,
      secret: normalizeSecret(opts.secret),
      verifyToken: opts.verifyToken || randomBytes(16).toString('hex'),
      config: opts.config ?? null,
      enabled: true,
    });
    try {
      await this.repo.insert(inst as QueryDeepPartialEntity<PluginInstance>);
    } catch (err) {
      if (isUniqueViolation(err)) return null;
      throw err;
    }
    return inst;
  }

  async resolve(pluginId: string, instanceId: string): Promise<PluginInstance | null> {
    await this.awaitPendingSanitization(pluginId);
    return this.repo.findOne({ where: { id: `${pluginId}:${instanceId}` } });
  }

  // Operator-facing view: never leak the raw secret, and mask any `secret:true` config field (e.g. a
  // provider apiToken) per the plugin's configSchema — recursively, at any depth, and fail-closed when
  // the schema is unavailable — by reusing the shared redactSecretConfig (single source of truth).
  maskedView(instance: PluginInstance, schema?: PluginConfigSchema): PluginInstance {
    return {
      ...instance,
      secret: SECRET_SENTINEL,
      config: instance.config == null ? instance.config : redactSecretConfig(instance.config, schema),
    };
  }

  create(
    pluginId: string,
    instanceId: string,
    opts: { sessionScope?: string; verifyToken?: string; secret?: string; config?: Record<string, unknown> },
  ): Promise<PluginInstance> {
    return this.serializeMutation(pluginId, async () => {
      if (await this.resolve(pluginId, instanceId)) throw new InstanceExistsError(pluginId, instanceId);
      const inst = await this.insert(pluginId, instanceId, opts);
      if (!inst) throw new InstanceExistsError(pluginId, instanceId);
      return inst;
    });
  }

  async list(pluginId: string): Promise<PluginInstance[]> {
    await this.awaitPendingSanitization(pluginId);
    return this.repo.find({ where: { pluginId } });
  }

  /** Every persisted instance across all plugins — used by the boot-time scope-binding reconciliation. */
  async listAll(): Promise<PluginInstance[]> {
    await this.awaitAllPendingSanitizations();
    return this.repo.find();
  }

  // update() and regenerateSecret() write only the columns they change, and only to a row that still
  // exists: a whole-row save() would re-insert a row deleted meanwhile, or write back a stale secret
  // over a concurrent rotation. Both re-read the row after the write so the result carries the
  // updatedAt the write left. `sessions`, the allowedSessions of a restricted key, must hold the
  // row they write: the caller checked them on its own read, which another gateway's change or a data
  // import can have replaced by then. Either answers null for a row it does not write.
  regenerateSecret(pluginId: string, instanceId: string, sessions?: string[] | null): Promise<PluginInstance | null> {
    return this.serializeMutation(pluginId, async () => {
      await this.awaitPendingSanitization(pluginId);
      const id = `${pluginId}:${instanceId}`;
      return this.exclusive(async rows => {
        const inst = await rows.findOneBy({ id });
        if (!inst || !sessionScopeVisible(sessions, inst.sessionScope)) return null;
        const { affected } = await rows.update({ id }, { secret: randomBytes(32).toString('hex') });
        return affected ? rows.findOneBy({ id }) : null;
      });
    });
  }

  update(
    pluginId: string,
    instanceId: string,
    patch: { enabled?: boolean; sessionScope?: string | null; config?: Record<string, unknown> },
    schema?: PluginConfigSchema,
    layer?: { net?: PluginManifest['net']; beneath?: Record<string, unknown> },
    sessions?: string[] | null,
    /** Given the row as read under the lock, before it is written: what an undo of the update writes back. */
    read?: (row: PluginInstance) => void,
  ): Promise<PluginInstance | null> {
    return this.serializeMutation(pluginId, async () => {
      await this.awaitPendingSanitization(pluginId);
      const id = `${pluginId}:${instanceId}`;
      return this.exclusive(async rows => {
        const inst = await rows.findOneBy({ id });
        if (!inst || !sessionScopeVisible(sessions, inst.sessionScope)) return null;
        // The write below goes through update() and changes nothing on `inst`, so it stays the row as read.
        read?.(inst);
        const changes: Partial<Pick<PluginInstance, 'enabled' | 'sessionScope' | 'config'>> = {};
        if (patch.enabled !== undefined) changes.enabled = patch.enabled;
        if (patch.sessionScope !== undefined) changes.sessionScope = patch.sessionScope || null;
        if (patch.config !== undefined) {
          // The operator view masks secrets as the sentinel, so a round-tripped config carries '***' for
          // unchanged secrets. Restore the stored values instead of persisting the mask (which would corrupt
          // the credential); genuinely-new values are written as provided.
          // A PATCH that points a host key at another origin gets no stored secret back, see restorableConfig.
          const stored = restorableConfig(
            inst.config ?? undefined,
            patch.config,
            { configSchema: schema, net: layer?.net },
            layer?.beneath,
          );
          changes.config = restoreSecretConfig(patch.config, stored, schema);
        }
        if (Object.keys(changes).length === 0) return inst;
        const { affected } = await rows.update({ id }, {
          ...changes,
          updatedAt: stampPast(inst),
        } as QueryDeepPartialEntity<PluginInstance>);
        return affected ? rows.findOneBy({ id }) : null;
      });
    });
  }

  /**
   * `sessions`, the allowedSessions of a restricted key that deletes it, must hold the row, as for update(), and bound
   * the takeovers it hands back. Answers the row it deleted, as read under its lock, or null when nothing was deleted.
   */
  remove(pluginId: string, instanceId: string, sessions?: string[]): Promise<PluginInstance | null> {
    return this.serializeMutation(pluginId, async () => {
      await this.awaitPendingSanitization(pluginId);
      // On SQLite every caller shares one connection: opened beside another caller's transaction, this one would be a
      // savepoint in it or carry that one's writes, and either rollback could undo what the other had answered for.
      if (!(await awaitNoOpenTransaction(this.repo.manager.dataSource))) {
        throw new ServiceUnavailableException(
          `Instance ${instanceId} was not deleted: another database transaction stayed open. Retry the delete.`,
        );
      }
      return this.repo.manager.transaction(async manager => {
        // See exclusive(): this transaction also writes the conversation mappings, so it takes the table itself.
        if (this.repo.manager.dataSource.options.type === 'postgres') {
          await manager.query(lockInstancesSql(this.repo.manager.dataSource.options));
        }
        const id = `${pluginId}:${instanceId}`;
        const inst = await manager.findOneBy(PluginInstance, { id });
        if (!inst || !sessionScopeVisible(sessions, inst.sessionScope)) return null;
        const result = await manager.delete(PluginInstance, { id });
        // They are pruned by age once the instance is gone, so their age starts here.
        await manager.update(ConversationMapping, { pluginId, instanceId }, { updatedAt: () => 'CURRENT_TIMESTAMP' });
        // Its conversation mappings stay, so the same instance provisioned again keeps its provider
        // conversations. A takeover they hold does not: it is scoped to the chat, not to the plugin, and
        // with the instance gone nothing can hand the chat back, so it would keep every other plugin
        // silent there for good. A plugin that keys its rows by session, as chatwoot-adapter does, files a
        // session's rows under the session id for the enabled instance that serves it: the one scoped to it, else an
        // all-sessions one. A row filed under this id in the session named like it is this instance's only if
        // the instance served that session; one it did not serve is left to the session's teardown, which hands
        // it back once the plugin leaves (releaseLeftTakeovers). A restricted key reaches its own sessions only.
        const served =
          inst.enabled &&
          (inst.sessionScope === instanceId ||
            (isAllSessionsScope(inst.sessionScope) &&
              !(await manager.existsBy(PluginInstance, { pluginId, sessionScope: instanceId }))));
        const reach = sessions?.filter(s => served || s !== instanceId);
        if (reach?.length !== 0) {
          await manager.update(
            ConversationMapping,
            {
              pluginId,
              instanceId,
              handoverState: In(['human', 'closed']),
              ...(reach ? { sessionId: In(reach) } : served ? {} : { sessionId: Not(instanceId) }),
            },
            { handoverState: 'bot' },
          );
        }
        return (result.affected ?? 0) > 0 ? inst : null;
      });
    });
  }

  /**
   * Delete the row a create wrote (`written`) and nothing else: the undo of a create whose binding the database could not
   * serve. True once that row is gone, one another gateway deleted first included; false while another write stands in
   * its place, as another gateway's create of the same id or a change to the row.
   */
  discard(written: PluginInstance): Promise<boolean> {
    return this.serializeMutation(written.pluginId, () =>
      this.exclusive(async rows => {
        const now = await rows.findOneBy({ id: written.id });
        if (now && !sameStoredFields(now, written)) return false;
        if (now) await rows.delete({ id: written.id });
        return true;
      }, true),
    );
  }

  /**
   * Write an instance back as it was read (`before`) ahead of a change whose binding the database could not serve, and
   * answer whether it did. An updated row goes back only while it still holds what the change wrote (`written`), so
   * another gateway's change since then, or a strip of its secrets for a moved host, stands. A deleted row comes back only
   * while no row has its id. Written as read, secrets included, with no masking, and only while `safe` holds when its
   * turn comes, after any strip queued ahead of it, as a host the plugin calls still being the one the row was read with.
   */
  restore(before: PluginInstance, written?: PluginInstance, safe: () => boolean = () => true): Promise<boolean> {
    return this.serializeMutation(before.pluginId, async () => {
      await this.awaitPendingSanitization(before.pluginId);
      return this.exclusive(async rows => {
        const now = await rows.findOneBy({ id: before.id });
        if (written ? !now || !sameStoredFields(now, written) : now) return false;
        if (!safe()) return false;
        await rows.save(before);
        return true;
      }, true);
    });
  }

  /**
   * Hand back the plugin's takeovers on the sessions an activation change took it off (`before` and `after` are its
   * `activeSessions` around the change, none recorded reading as all sessions), unless an instance of the plugin still
   * binds the session, a disabled one included: enabling it runs the plugin there again, on the chats it holds.
   * Otherwise nothing can hand them back, since ctx.handover only reaches a session the plugin runs on, and
   * an adapter may key its rows by session, as chatwoot-adapter does, so no instance delete reaches them either.
   * A session another node holds on a live lease is left alone: the activation is each node's own, and that node's
   * decides whether the plugin runs there. It is looked at once more a lease later, when a node that stopped without
   * handing its sessions back holds them no more (`again` false for that look).
   */
  async releaseLeftTakeovers(pluginId: string, before?: string[], after?: string[], again = true): Promise<void> {
    const now = after ?? ['*'];
    if (now.includes('*')) return;
    const was = before ?? ['*'];
    const staying = new Set(now);
    const left = was.includes('*') ? null : was.filter(s => !staying.has(s));
    if (left?.length === 0) return;
    const instances = await this.repo.findBy({ pluginId });
    if (instances.some(i => isAllSessionsScope(i.sessionScope))) return;
    const ownership = this.sessionOwnership();
    const elsewhere = (await ownership?.heldByOtherNodes()) ?? [];
    const bound = new Set([...now, ...instances.flatMap(i => i.sessionScope ?? [])]);
    const served = new Set([...bound, ...elsewhere]);
    await this.repo.manager.update(
      ConversationMapping,
      {
        pluginId,
        // An all-sessions activation left every session but the ones still served.
        sessionId: left ? In(left.filter(s => !served.has(s))) : Not(In([...served])),
        // A change also writes the rows no takeover holds, whose age for the retention prune starts here. The boot
        // pass, which repeats, must not restart it.
        ...(before ? {} : { handoverState: In(['human', 'closed']) }),
      },
      { handoverState: 'bot' },
    );
    const heldOff = elsewhere.filter(s => !bound.has(s) && (!left || left.includes(s)));
    if (again && ownership && heldOff.length) this.recheckLater(pluginId, heldOff, ownership.leaseTtlMs);
  }

  /**
   * Hand back once more, a lease later, the takeovers on `sessions`, which other nodes held when the plugin left them:
   * a node still running holds them still, and one that stopped without handing them back no longer does. The plugin's
   * activation then decides, and a plugin no longer loaded keeps its takeovers, as at start.
   */
  private recheckLater(pluginId: string, sessions: string[], leaseMs: number): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.rechecks.delete(timer);
      const look = this.recheck(pluginId, sessions).catch((error: unknown) => {
        this.logger.warn('The takeovers on the sessions a plugin left could not be handed back', {
          action: 'takeover_release_failed',
          pluginId,
          error: error instanceof Error ? error.message : String(error),
        });
        // A database that does not answer yet: looked at again a lease later.
        if (isDatabaseUnavailable(error)) this.recheckLater(pluginId, sessions, leaseMs);
      });
      // A data import waits for it before it restores, and a stop for it as for a sanitization pass.
      this.sanitizing.add(look);
      void look.finally(() => this.sanitizing.delete(look));
    }, leaseMs + LEASE_RECHECK_MARGIN_MS);
    timer.unref();
    this.rechecks.add(timer);
  }

  /** One second look, held back while a data import restores the rows, as a sanitization pass is. */
  private async recheck(pluginId: string, sessions: string[]): Promise<void> {
    while (this.restoreHold) await this.restoreHold;
    const plugin = this.pluginLoader()?.getPlugin(pluginId);
    if (plugin) await this.releaseLeftTakeovers(pluginId, sessions, plugin.activeSessions, false);
  }

  /** The loaded plugins, absent where no plugin loader is wired (a minimal test module). */
  private pluginLoader(): PluginLoaderService | undefined {
    try {
      return this.moduleRef?.get(PluginLoaderService, { strict: false });
    } catch {
      return undefined;
    }
  }

  /** The session claims of the nodes, absent where no session module is wired (a minimal test module). */
  private sessionOwnership(): SessionOwnershipService | undefined {
    try {
      return this.moduleRef?.get(SessionOwnershipService, { strict: false });
    } catch {
      return undefined;
    }
  }
}

/**
 * The stamp of a write over `row`: past the one it holds. PostgreSQL's own is the start of the transaction, taken before
 * the instance lock, so a later write could carry the stamp of an earlier one, and an undo tells writes apart by it. A
 * new secret needs none: no later write gives the row its old one back.
 */
function stampPast(row: PluginInstance): Date {
  const stamp = new Date(Math.max(Date.now(), Number(row.updatedAt) + 1));
  // A stamp that reads as no time, or as the last one a Date holds, has none past it: the clock's time then.
  return Number.isNaN(stamp.getTime()) ? new Date() : stamp;
}

/**
 * Whether a row as read is the one a write left (`b`, read back or as created): the same fields, the same write stamp,
 * which a create takes from the database and an update or a secret strip moves past the one the row held, so a row
 * created or written again with the same fields is another, and the same config as stored, which keeps no -0 or
 * Infinity.
 */
function sameStoredFields(a: PluginInstance, b: PluginInstance): boolean {
  return (
    a.enabled === b.enabled &&
    a.sessionScope === b.sessionScope &&
    a.secret === b.secret &&
    a.verifyToken === b.verifyToken &&
    // A data import can store a stamp that reads as no Date: Number() compares it all the same.
    Object.is(Number(a.updatedAt), Number(b.updatedAt)) &&
    isDeepStrictEqual(asStored(a.config), asStored(b.config))
  );
}

/** A config as the JSON column gives it back. */
function asStored(config: Record<string, unknown> | null | undefined): unknown {
  return JSON.parse(JSON.stringify(config ?? null));
}
