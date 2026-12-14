import { isDeepStrictEqual } from 'node:util';
import { Injectable, OnApplicationBootstrap, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { AuditService } from '../audit/audit.service';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { applyPluginSessionsDelta, type PluginSessionsDelta } from '../../core/plugins/plugin-storage.service';
import { recordsBinding, sessionScopeKey } from '../../core/plugins/plugin-activation';
import {
  PluginInstanceSanitizationError,
  type PluginConfigInput,
  updatePluginConfigDurable,
} from '../../core/plugins/plugin-lifecycle';
import { Session } from '../session/entities/session.entity';
import { PluginInstanceService } from './plugin-instance.service';
import { PluginInstance } from './entities/plugin-instance.entity';
import { createLogger } from '../../common/services/logger.service';
import { isDatabaseError } from '../../common/utils/db-errors';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { KeyedAsyncLock } from './ordering-lock';

const isDefined = (value: unknown): boolean => value != null && value !== '';

/**
 * Owns the provisioning bridge that makes a persisted plugin instance's config reach the ingress
 * worker: it mirrors the instance config into the plugin's per-session config and toggles the bound
 * session in activeSessions, so `dispatchWebhookForInstance` resolves it as `ctx.config`. Extracted
 * from IntegrationInstanceController so the SAME binding runs both on provisioning (create/patch/remove)
 * and as a boot-time reconciliation over the authoritative `plugin_instances` rows.
 */
@Injectable()
export class ScopeBindingService implements OnApplicationBootstrap {
  private readonly logger = createLogger('ScopeBindingService');
  private readonly changes = new KeyedAsyncLock();
  /** The changes past the hold, until they settle: one running or queued behind another. */
  private readonly underWay = new Set<Promise<unknown>>();
  /** Set while a data import holds every change back, see holdChanges. */
  private held?: Promise<void>;

  constructor(
    private readonly instances: PluginInstanceService,
    private readonly loader: PluginLoaderService,
    private readonly audit: AuditService,
    @InjectRepository(Session, 'data')
    private readonly sessions: Repository<Session>,
  ) {}

  /**
   * Run an instance change of the plugin after every earlier one. A change binds the plugin from the instance as it
   * read or wrote it, and an update, a secret regeneration or a delete checks the key's sessions on that read, so two
   * at once could act on what the other replaced. An import rebinds while it holds every plugin's turn, and one sent
   * while an import runs waits for it to end (holdChanges).
   */
  async runChange<T>(pluginId: string, change: () => Promise<T>): Promise<T> {
    while (this.held) await this.held;
    const run = this.changes.run(pluginId, change);
    this.underWay.add(run);
    const settle = (): void => void this.underWay.delete(run);
    run.then(settle, settle);
    return run;
  }

  /**
   * Hold every change back until the returned release is called, once each change under way has settled. A data
   * import replaces the instance rows a change checks the calling key's sessions against before it writes the row by
   * its id, so a change that straddled the restore wrote the row put in that id's place, in a session it never checked.
   * Nothing a change waits for is held yet when the import takes this, ahead of its first read.
   */
  async holdChanges(): Promise<() => void> {
    let release!: () => void;
    this.held = new Promise(resolve => (release = resolve));
    await Promise.allSettled(this.underWay);
    return () => {
      this.held = undefined;
      release();
    };
  }

  /**
   * Re-derive every ENABLED instance's runtime scope binding from the persisted `plugin_instances`
   * rows, so a binding lost at provisioning time (the plugin was momentarily unloaded, so
   * applyScopeBinding was swallowed as a WARN audit) is restored on the next boot without an operator
   * re-PATCH — otherwise the row shows `enabled` but the ingress handler resolves base config only.
   * Runs after every module's onModuleInit (so PluginLoaderService has loaded all plugins).
   *
   * Only enabled rows are (re)activated: a disabled instance must never be force-activated, and issuing
   * its deactivate here could clear a scope a sibling ENABLED instance still binds. applyScopeBinding
   * already no-ops/logs for an unloaded plugin, and its internal try/catch means one instance's failure
   * cannot abort the rest.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.reconcile();
    } catch (err) {
      this.logger.error('Scope-binding reconciliation failed', String(err));
    }
    await this.releaseUnservedTakeovers();
  }

  /**
   * Hand back the takeovers a session-scoped plugin holds on a session it no longer runs on and no instance of it
   * binds. A change hands back the sessions it leaves; this hands back what a change left before that, or failed to.
   */
  private async releaseUnservedTakeovers(): Promise<void> {
    for (const plugin of this.loader.getAllPlugins()) {
      if (plugin.manifest.sessionScoped === false) continue;
      try {
        await this.instances.releaseLeftTakeovers(plugin.manifest.id, undefined, plugin.activeSessions);
      } catch (err) {
        this.logger.warn('The takeovers on the sessions a plugin no longer runs on could not be handed back', {
          action: 'takeover_release_failed',
          pluginId: plugin.manifest.id,
          error: String(err),
        });
      }
    }
  }

  /**
   * The boot pass itself, shared with {@link resyncAfterImport}. Rejects only when the instance rows
   * cannot be listed; a single binding failure is absorbed by applyScopeBinding.
   */
  async reconcile(previousWildcardConfigs?: ReadonlyMap<string, Record<string, unknown>>): Promise<void> {
    const rows = await this.instances.listAll();

    // Order-independent reconciliation: listAll() is repo.find() with no ORDER BY, so its row order
    // is DB/restart-dependent (differs between SQLite and Postgres). applyScopeBinding mutates the
    // SAME in-memory plugin.activeSessions each iteration — the concrete-scope path strips '*' (unless
    // an enabled wildcard sibling still binds it) while the wildcard path overwrites with ['*'] — so for
    // a plugin with BOTH a wildcard and a concrete instance the final set would otherwise depend on row
    // order (a concrete processed after a wildcard could drop the '*'). Sort concrete scopes before
    // wildcard/null so the wildcard's ['*'] is the last write (correct: '*' subsumes every concrete
    // scope), making the result stable across DBs and restarts. instanceId is the deterministic
    // tiebreak among same-rank rows.
    rows.sort((a, b) => {
      const rank = (i: PluginInstance) => (!i.sessionScope || i.sessionScope === '*' ? 1 : 0);
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      return String(a.instanceId).localeCompare(String(b.instanceId));
    });

    let count = 0;
    for (const inst of rows) {
      if (!inst.enabled) continue;
      // Skip instances whose plugin isn't loaded — applyScopeBinding would only no-op/log for them.
      if (!this.loader.getPlugin(inst.pluginId)) continue;
      const isWildcard = !inst.sessionScope || inst.sessionScope === '*';
      await this.applyScopeBinding(inst.pluginId, inst.sessionScope, inst.config ?? {}, true, {
        additive: true,
        previousConfig: isWildcard ? previousWildcardConfigs?.get(inst.pluginId) : undefined,
      });
      await this.warnIfScopeHasNoSession(inst);
      count++;
    }

    if (count > 0) {
      this.logger.log(`Reconciled scope bindings for ${count} enabled plugin instance(s)`, {
        action: 'scope_bindings_reconciled',
        count,
      });
    }
  }

  /**
   * Bring the runtime bindings back in line after a restore replaced every `plugin_instances` row.
   *
   * The boot pass only adds, so on its own it can never retire a binding whose instance the restore
   * dropped (or restored disabled): the plugin would keep firing on that session with the retired
   * instance's config, across restarts. So first tear down every scope that was bound by an enabled
   * row BEFORE the import and is bound by no enabled row now, then re-run the boot pass over the
   * restored rows. The teardown set comes only from the pre-import rows, never from activeSessions,
   * so a session an operator activated through PUT /api/plugins/:id/sessions is left alone. The
   * teardown is additive for the same reason: a restore makes no new narrowing decision, so it drops
   * the retired scope without also retiring an operator's '*'. A retired wildcard still loses its '*'
   * unless a restored wildcard row keeps it. applyScopeBinding runs after the commit, so its sibling
   * checks read the restored rows.
   *
   * Resolves to the installed plugins that are not loaded whose enabled bindings the restore changed: it dropped or
   * changed one their registry entry records, which would load again as the pre-import instance left it, or added one
   * a load in this process would not bind.
   */
  async resyncAfterImport(
    previous: ReadonlyArray<{
      pluginId: string;
      instanceId?: string;
      sessionScope: string | null;
      enabled: boolean;
      config?: Record<string, unknown> | null;
    }>,
  ): Promise<string[]> {
    const unreached = new Set<string>();
    // Every plugin's turn, taken one after another in id order: a change holds one and waits for no other, and the
    // order keeps two rebinds from each holding a turn the other waits for.
    const plugins = [...new Set(this.loader.getAllPlugins().map(plugin => plugin.manifest.id))].sort();
    const rebind = plugins.reduceRight<() => Promise<void>>(
      (inner, pluginId) => () => this.changes.run(pluginId, inner),
      async () => {
        type Row = { pluginId: string; sessionScope: string | null; enabled: boolean; config?: unknown };
        const scopeOf = (row: Pick<Row, 'pluginId' | 'sessionScope'>): string =>
          `${row.pluginId}\u0000${sessionScopeKey(row.sessionScope)}`;
        // The configs the enabled rows bind on each scope.
        const configsByScope = (rows: readonly Row[]): Map<string, unknown[]> => {
          const bindings = new Map<string, unknown[]>();
          for (const row of rows) {
            if (!row.enabled) continue;
            const configs = bindings.get(scopeOf(row));
            if (configs) configs.push(row.config ?? {});
            else bindings.set(scopeOf(row), [row.config ?? {}]);
          }
          return bindings;
        };
        const restored = await this.instances.listAll();
        const bound = configsByScope(restored);
        const was = configsByScope(previous);
        const bindsAs = (bindings: Map<string, unknown[]>, row: Row): boolean =>
          bindings.get(scopeOf(row))?.some(config => isDeepStrictEqual(config, row.config ?? {})) ?? false;
        // The rebind reaches loaded plugins only. One installed but not loaded keeps in its registry entry what the
        // pre-import rows bound, so it is named when the restore drops or changes such a binding, or adds one.
        const unloaded = (pluginId: string) =>
          this.loader.getPlugin(pluginId) ? undefined : this.loader.getRegistryEntry(pluginId);
        for (const row of previous) {
          if (row.enabled && !bindsAs(bound, row) && recordsBinding(unloaded(row.pluginId)))
            unreached.add(row.pluginId);
        }
        for (const row of restored) {
          if (row.enabled && !bindsAs(was, row) && unloaded(row.pluginId)) unreached.add(row.pluginId);
        }
        const previousWildcardConfigs = new Map<string, Record<string, unknown>>();
        const wildcardRows = previous
          .filter(row => row.enabled && sessionScopeKey(row.sessionScope) === '*' && row.config)
          .slice()
          .sort((a, b) => String(a.instanceId ?? '').localeCompare(String(b.instanceId ?? '')));
        for (const row of wildcardRows) {
          const currentPluginConfig = this.loader.getPlugin(row.pluginId)?.config;
          const merged = { ...(previousWildcardConfigs.get(row.pluginId) ?? {}) };
          for (const [key, value] of Object.entries(row.config ?? {})) {
            if (!isDefined(value) && isDefined(merged[key])) continue;
            if (isDefined(merged[key]) && isDeepStrictEqual(currentPluginConfig?.[key], merged[key])) continue;
            merged[key] = value;
          }
          if (Object.keys(merged).length > 0) {
            previousWildcardConfigs.set(row.pluginId, merged);
          }
        }
        const retired = new Map<string, { pluginId: string; sessionScope: string | null }>();
        for (const row of previous) {
          if (row.enabled && !bound.has(scopeOf(row))) retired.set(scopeOf(row), row);
        }
        for (const { pluginId, sessionScope } of retired.values()) {
          if (!this.loader.getPlugin(pluginId)) continue;
          const isWildcard = sessionScopeKey(sessionScope) === '*';
          await this.applyScopeBinding(pluginId, sessionScope, {}, false, {
            additive: true,
            previousConfig: isWildcard ? previousWildcardConfigs.get(pluginId) : undefined,
          });
        }
        await this.reconcile(previousWildcardConfigs);
        // The restored mappings carry the backup's takeovers, the plugin's activation is this host's.
        await this.releaseUnservedTakeovers();
      },
    );
    await rebind();
    return [...unreached].sort();
  }

  /**
   * Warn when a just-reconciled instance binds a concrete scope no session row matches — a session the
   * operator deleted, or a scope typed/copied wrong. The plugin is then activated for nothing: the
   * dispatch gate never matches that id, so it receives no events, while every signal an operator can
   * read stays reassuring (the instance row says `enabled`, the plugin's status says `enabled`, hooks
   * are registered and healthCheck is green). This log line is the only place that inertness surfaces.
   *
   * Diagnostic only — it never skips or alters the binding: the id may be recreated (an import or a
   * re-provision can restore the same session id), in which case the restored binding is exactly right.
   */
  private async warnIfScopeHasNoSession(inst: PluginInstance): Promise<void> {
    if (!inst.sessionScope || inst.sessionScope === '*') return;
    try {
      // The same row read SessionService.findOne performs ({ where: { id } }), straight through the
      // repository: a missing row resolves to null instead of throwing NotFoundException, and the
      // service's runtime-state projection is more than this existence check needs.
      const session = await this.sessions.findOne({ where: { id: inst.sessionScope } });
      // A null row (and only a null row) means the session is genuinely missing.
      if (session) return;
      this.logger.warn(
        `Plugin instance ${inst.pluginId}:${inst.instanceId} is bound to session '${inst.sessionScope}', which does not exist — it will receive no events until that session is restored or the instance is re-scoped`,
        {
          action: 'scope_binding_session_missing',
          pluginId: inst.pluginId,
          instanceId: inst.instanceId,
          sessionScope: inst.sessionScope,
        },
      );
    } catch {
      // A failure that throws (a DB hiccup mid-boot) is not evidence the session is gone, and
      // reporting it as gone would send an operator hunting a binding that is in fact fine — so
      // stay quiet rather than cry wolf.
    }
  }

  /**
   * Bind an instance's config to the plugin's runtime so an ingress handler resolves it as ctx.config
   * (see PluginLoaderService.dispatchWebhookForInstance) and activate the session — iff `activate` (a
   * disabled or removed instance must not keep firing). A concrete scope writes sessionConfig[scope] and
   * toggles that session in activeSessions; a null/'*' scope binds the base config + all sessions ('*').
   * A concrete teardown/activation never strips state a still-ENABLED sibling depends on: the scope's
   * session + sessionConfig survive while a sibling binds the same scope, and '*' survives while a
   * sibling binds a wildcard/null scope.
   * Best-effort: provisioning must not fail because the plugin is momentarily unloaded.
   *
   * `additive` is for the boot reconciler, which RESTORES bindings rather than deciding them. Retiring
   * '*' on a concrete activation is a provisioning-time decision — the operator just narrowed this
   * plugin to one session, so it should stop firing on all of them. At boot there is no such new
   * decision to apply: activeSessions (restored from registry.json) already encodes the outcome of
   * every prior decision, including an explicit PUT /api/plugins/:id/sessions. Re-deriving it from the
   * instance row would silently overwrite that operator choice — and bind the plugin to the row's
   * scope even when that session has since been deleted, leaving it activated for nothing. So the boot
   * path only ever ADDS the row's scope; it removes nothing.
   *
   * `previousConfig` is what an enabled wildcard instance contributed to the base config before the change
   * being applied. The base config merges, so keys that the instance no longer defines (activation) or
   * no longer contributes at all (teardown) would otherwise stay in it; see retractedBaseKeys.
   *
   * A session the change takes the plugin off has its takeovers handed back unless an instance still binds it:
   * see PluginInstanceService.releaseLeftTakeovers.
   *
   * `action` is the audit action of the change, under which a binding or a handback that fails is recorded.
   *
   * `bound: false` says the instance did not bind `scope` before the change, as a disabled one does not. Its teardown
   * then takes down nothing, since what runs the plugin there is another instance's binding or the operator's choice,
   * and only hands back the takeovers on the scope.
   */
  async applyScopeBinding(
    pluginId: string,
    scope: string | null,
    config: Record<string, unknown>,
    activate: boolean,
    opts: {
      additive?: boolean;
      previousConfig?: Record<string, unknown> | null;
      action?: AuditAction;
      bound?: boolean;
      /** Answer a binding the database could not serve with a 503, which changed nothing, rather than auditing it. */
      failOnDatabase?: boolean;
      /** Throw a binding that fails for any reason rather than auditing it, for an undo that says whether it bound. */
      throwOnFailure?: boolean;
    } = {},
  ): Promise<ActivationChange | undefined> {
    const active = this.loader.getPlugin(pluginId)?.activeSessions;
    // A teardown also ends the instance's binding of its scope, which kept a disabled instance's takeovers.
    const before = activate ? active : [...new Set([...(active ?? ['*']), scope || '*'])];
    const change =
      activate || opts.bound !== false ? await this.bindScope(pluginId, scope, config, activate, opts) : undefined;
    const plugin = this.loader.getPlugin(pluginId);
    // A global plugin runs on every session whatever its activation says, and one that is not loaded leaves its
    // takeovers to its uninstall.
    if (!plugin || plugin.manifest.sessionScoped === false) return change;
    try {
      await this.instances.releaseLeftTakeovers(pluginId, before, plugin.activeSessions);
    } catch (err) {
      // The binding change stands either way; a repeat of it would leave nothing and so release nothing.
      void this.audit.logWarn(opts.action ?? AuditAction.INTEGRATION_INSTANCE_UPDATED, {
        metadata: { pluginId, scope, releaseError: String(err) },
      });
    }
    return change;
  }

  /** Run the plugin on `sessions`, answering what that replaced, read in the same step as the write. */
  private async activate(pluginId: string, sessions: string[]): Promise<ActivationChange> {
    const from = this.loader.getPlugin(pluginId)?.activeSessions;
    if (this.loader.setPluginSessionsDurable) {
      await this.loader.setPluginSessionsDurable(pluginId, sessions);
    } else {
      this.loader.setPluginSessions(pluginId, sessions);
    }
    return { from, to: sessions };
  }

  /** Atomically apply a per-session activation delta, falling back to full-list activation on minimal mocks. */
  private async activateDelta(
    pluginId: string,
    delta: PluginSessionsDelta,
    fallback?: (current: string[] | undefined) => string[],
  ): Promise<ActivationChange> {
    const from = this.loader.getPlugin(pluginId)?.activeSessions;
    if (this.loader.updatePluginSessionsDurable) {
      const updated = await this.loader.updatePluginSessionsDurable(pluginId, delta);
      return { from, to: updated.activeSessions ?? [] };
    }
    return this.activate(pluginId, fallback ? fallback(from) : applyPluginSessionsDelta(from, delta));
  }

  private async writeSessionConfig(
    pluginId: string,
    sessionId: string,
    config: Record<string, unknown>,
  ): Promise<void> {
    if (this.loader.setPluginSessionConfigDurable) {
      await this.loader.setPluginSessionConfigDurable(pluginId, sessionId, config);
    } else {
      this.loader.setPluginSessionConfig(pluginId, sessionId, config);
    }
  }

  private async bindScope(
    pluginId: string,
    scope: string | null,
    config: Record<string, unknown>,
    activate: boolean,
    opts: {
      additive?: boolean;
      previousConfig?: Record<string, unknown> | null;
      action?: AuditAction;
      failOnDatabase?: boolean;
      throwOnFailure?: boolean;
    },
  ): Promise<ActivationChange | undefined> {
    // Every step that reads or writes the database comes before the first change, so one the database cannot serve
    // leaves the binding as it was.
    try {
      // A global (sessionScoped: false) plugin has no session activation or per-session config, and the loader
      // refuses both; dispatch layers each instance's own row for it. Only a wildcard's base config applies.
      const globalPlugin = this.loader.getPlugin(pluginId)?.manifest.sessionScoped === false;
      if (!scope || scope === '*') {
        // 'all sessions' → base config + activate ['*']. The merged base config cannot be cleanly torn
        // down (updatePluginConfig merges, so one instance's keys aren't separable), but the '*'
        // activation CAN be retired: on deactivate, drop '*' from activeSessions ONLY when no OTHER
        // enabled instance still binds a wildcard/null scope — otherwise disabling/deleting a wildcard
        // instance would leave the plugin firing on every session with stale config.
        if (activate) {
          const retracted = await this.retractedBaseKeys(pluginId, config, opts.previousConfig);
          await this.updateBaseConfig(
            pluginId,
            Object.keys(retracted).length > 0
              ? current => ({
                  ...this.filterRetractedForCurrentConfig(retracted, opts.previousConfig, current.config),
                  ...config,
                })
              : config,
          );
          return globalPlugin ? undefined : await this.activate(pluginId, ['*']);
        }
        // One read of the instances serves the retraction and the activation, before either changes anything.
        const rows = globalPlugin ? [] : await this.instances.list(pluginId);
        const retracted = await this.retractedBaseKeys(
          pluginId,
          {},
          opts.previousConfig,
          globalPlugin ? undefined : rows,
        );
        if (Object.keys(retracted).length > 0) {
          await this.updateBaseConfig(pluginId, current =>
            this.filterRetractedForCurrentConfig(retracted, opts.previousConfig, current.config),
          );
        }
        if (globalPlugin) return;
        const anyWildcardLeft = rows.some(i => i.enabled && (!i.sessionScope || i.sessionScope === '*'));
        if (!anyWildcardLeft) {
          // Activating a wildcard replaced activeSessions with ['*'], dropping the scopes enabled
          // concrete siblings bind, so put those back rather than leave them silenced until a restart.
          const concrete = rows.filter(i => i.enabled && i.sessionScope).map(i => i.sessionScope as string);
          return await this.activateDelta(pluginId, { add: concrete, remove: ['*'] });
        }
        return;
      }
      if (globalPlugin) return;
      // Concrete scope → per-session config + toggle that session in activeSessions. Mirror the
      // wildcard path's retirement guard in BOTH directions: runtime state a still-ENABLED sibling
      // instance depends on must survive this instance's change. The controller persists the row
      // first (PATCH updates/disables it, DELETE removes it), so the list below never counts the
      // instance being torn down.
      const siblings = await this.instances.list(pluginId);
      if (!activate && siblings.some(i => i.enabled && i.sessionScope === scope)) {
        // A sibling still binds this scope, so the SESSION stays active: dropping it would silence
        // that sibling until the next boot-time reconciliation.
        //
        // The config slice does NOT survive with it. It is keyed by scope, so it holds whichever
        // instance was projected last — usually the one being retired here — and once this teardown
        // leaves a single enabled instance on the scope, dispatch re-declares the slice attributable
        // to that survivor (PluginSandboxBridge.scopeHasAtMostOneInstance) and merges it beneath the
        // survivor's own row. A survivor relying on a plugin default for a key it does not define
        // was handed the retired tenant's endpoint and credentials for it — the cross-tenant collapse
        // per-instance resolution exists to prevent, reachable by disabling or deleting one of two
        // instances. Clearing costs the survivor nothing it owns: resolveInstanceConfig layers its
        // own row on top either way, and boot reconciliation re-projects it.
        //
        // An operator's per-session override (PUT /plugins/:id/config/:sessionId) shares this slice
        // and is cleared with it. That is the safe direction — provisioning already overwrites such
        // an override, and a missing default beats another tenant's credential.
        await this.writeSessionConfig(pluginId, scope, {});
        return;
      }
      await this.writeSessionConfig(pluginId, scope, activate ? config : {});
      // Provisioning retires '*' unless an enabled wildcard/null sibling still binds all sessions;
      // the additive boot path keeps the restored set whole so an operator's PUT /plugins/:id/sessions
      // survives a restart. When '*' is retired, narrow it to the sessions of enabled concrete siblings
      // too (an explicit list without '*' stays untouched aside from adding or removing this scope).
      const hasEnabledWildcard = siblings.some(i => i.enabled && (!i.sessionScope || i.sessionScope === '*'));
      const retireWildcard = !opts.additive && !hasEnabledWildcard;
      const enabledConcrete = retireWildcard
        ? siblings.filter(i => i.enabled && i.sessionScope && i.sessionScope !== '*').map(i => i.sessionScope as string)
        : undefined;
      const delta: PluginSessionsDelta = {
        ...(activate ? { add: [scope] } : { remove: [scope] }),
        ...(retireWildcard ? { retireWildcard: true, addWhenWildcardRetired: enabledConcrete } : {}),
      };
      const preserveWildcardOrder = !opts.additive && hasEnabledWildcard;
      return await this.activateDelta(
        pluginId,
        delta,
        preserveWildcardOrder
          ? current => {
              const next = applyPluginSessionsDelta(current, delta);
              return next.includes('*') ? [...next.filter(s => s !== '*'), '*'] : next;
            }
          : undefined,
      );
    } catch (err) {
      // An instance route puts its change back and answers 503 for this, so a retry starts clean.
      if (opts.failOnDatabase && databaseRefused(err)) {
        throw new ServiceUnavailableException(
          `The database could not serve the binding of plugin ${pluginId}; nothing was changed, so retry`,
          { cause: err },
        );
      }
      if (opts.throwOnFailure) throw err;
      // Best-effort: don't fail provisioning if the plugin is momentarily unloaded. WARN (not INFO):
      // the binding is LOST until the next boot-time reconciliation — the instance row reads `enabled`
      // but the ingress worker won't resolve its config — so this degradation must stand out in the
      // audit trail rather than blend into routine update rows.
      void this.audit.logWarn(opts.action ?? AuditAction.INTEGRATION_INSTANCE_UPDATED, {
        metadata: { pluginId, scope, bridgeError: String(err) },
      });
    }
  }

  /**
   * Keep only retracted base keys whose live value still matches what this instance previously
   * projected, so a concurrent peer update serialized in PostgreSQL is never clobbered.
   */
  private filterRetractedForCurrentConfig(
    retracted: Record<string, unknown>,
    previous: Record<string, unknown> | null | undefined,
    currentConfig: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    const before = previous ?? {};
    const filtered: Record<string, unknown> = {};
    for (const [key, replacement] of Object.entries(retracted)) {
      if (
        isDeepStrictEqual(currentConfig?.[key], before[key]) &&
        !isDeepStrictEqual(replacement, currentConfig?.[key])
      ) {
        filtered[key] = replacement;
      }
    }
    return filtered;
  }

  /**
   * Project a wildcard config patch onto the plugin's base config and sanitize any persisted
   * instances whose config inherits a redirected base host key in a single durable pass.
   */
  private async updateBaseConfig(pluginId: string, input: PluginConfigInput): Promise<void> {
    const plugin = this.loader.getPlugin(pluginId);
    if (!plugin) {
      const patch = typeof input === 'function' ? {} : input;
      this.loader.updatePluginConfig(pluginId, patch);
      return;
    }
    if (await updatePluginConfigDurable(plugin, input)) return;
    // Fallback when `this.loader` is a test double without a live PluginLifecycle.
    const previousBase = plugin.config ? { ...plugin.config } : undefined;
    const patch = typeof input === 'function' ? input(plugin) : input;
    this.loader.updatePluginConfig(pluginId, patch);
    if (!previousBase) return;
    const currentBase = this.loader.getPlugin(pluginId)?.config;
    const nextBase =
      currentBase && !isDeepStrictEqual(currentBase, previousBase) ? currentBase : { ...previousBase, ...patch };
    await this.instances.sanitizeForBaseRedirect?.(pluginId, previousBase, nextBase, plugin.manifest);
  }

  /**
   * What to write over the base config to take back keys `previous` held and `config` no longer defines
   * (none, for a teardown). The wildcard projection only merges, so on its own it cannot delete a key:
   * both secret and non-secret keys (such as an endpoint URL) from an instance that was disabled,
   * deleted, edited to drop the key, or moved off the wildcard scope would otherwise stay stranded in
   * the base config and reach remaining wildcard or concrete instances. A key is taken back only while
   * the base config still holds the value the instance put there, leaving manual operator base keys and
   * overrides untouched. Each removed key is rebuilt from the remaining enabled wildcard instances (the
   * last by id, matching boot reconciliation), else cleared with null. Siblings are read only when a
   * projected key was actually removed.
   */
  private async retractedBaseKeys(
    pluginId: string,
    config: Record<string, unknown>,
    previous: Record<string, unknown> | null | undefined,
    /** The plugin's instances when the caller has already read them. */
    instances?: PluginInstance[],
  ): Promise<Record<string, unknown>> {
    const before = previous ?? {};
    const plugin = this.loader.getPlugin(pluginId);
    const removed = Object.keys(before).filter(
      key =>
        isDefined(before[key]) &&
        !isDefined(config[key]) &&
        // Only what this instance put there: a value set on the plugin since, or one a sibling projected
        // after it, is not the instance's to take back.
        isDeepStrictEqual(plugin?.config?.[key], before[key]),
    );
    if (removed.length === 0) return {};
    const siblings = (instances ?? (await this.instances.list(pluginId)))
      .filter(row => row.enabled && (!row.sessionScope || row.sessionScope === '*'))
      .sort((a, b) => String(a.instanceId).localeCompare(String(b.instanceId)));
    const patch: Record<string, unknown> = {};
    for (const key of removed) {
      const replacement = siblings.findLast(row => isDefined(row.config?.[key]))?.config?.[key] ?? null;
      if (!isDeepStrictEqual(replacement, plugin?.config?.[key])) {
        patch[key] = replacement;
      }
    }
    return patch;
  }
}

/**
 * Whether a binding failed because the database could not serve it, as a secret strip refused on its lock or connection.
 * A database error is told by its shape first: a loader error naming a plugin whose id holds "connection" is not one.
 */
function databaseRefused(err: unknown): boolean {
  const cause = err instanceof PluginInstanceSanitizationError ? err.cause : err;
  return cause instanceof ServiceUnavailableException || (isDatabaseError(cause) && isDatabaseUnavailable(cause));
}

/** Where a binding moved a plugin to run: the sessions it replaced (undefined: none recorded) and the ones it set. */
export interface ActivationChange {
  from: string[] | undefined;
  to: string[];
}
