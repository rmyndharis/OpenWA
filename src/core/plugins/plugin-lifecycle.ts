import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { ConfigService } from '@nestjs/config';
import { createLogger } from '../../common/services/logger.service';
import { HookManager } from '../hooks';
import {
  IPlugin,
  PluginInstance,
  PluginManifest,
  PluginRegistryEntry,
  PluginStatus,
  PluginType,
} from './plugin.interfaces';
import {
  applyPluginSessionsDelta,
  normalizeForJsonComparison,
  PluginStorageService,
  type PluginSessionsDelta,
  type RegistryWriteOptions,
} from './plugin-storage.service';
import { PluginHostServices } from './plugin-host-services';
import { PluginCapabilityContext } from './plugin-capability-context';
import { PluginSandboxBridge } from './plugin-sandbox-bridge';
import { PluginWorkerHost } from './sandbox/plugin-worker-host';
import { unregisterPluginSearchProvider } from './search-provider-registration.util';
import { seedConfigDefaults } from './config-defaults.util';
import { resolvePluginMainPath } from './plugin-paths';
import { assertNotUninstalling } from './plugin-uninstaller';
import {
  deepMerge,
  redirectedHostKeys,
  restorableConfig,
  sanitizeSessionConfigsForBaseRedirect,
} from './plugin-activation';

/** Env-derived base config registered for each built-in PluginInstance, readable by config write helpers. */
const builtInBaseByPlugin = new WeakMap<PluginInstance, Record<string, unknown>>();

/** WeakRefs to live PluginLifecycle instances so durable async config updates resolve their owner without leaking. */
const activeLifecycles = new Set<WeakRef<PluginLifecycle>>();

/**
 * Thrown when persisting secret-stripping updates to `plugin_instances` fails before a base-host
 * redirect commits to registry.json, so the redirect aborts rather than persisting a split state.
 */
export class PluginInstanceSanitizationError extends Error {
  constructor(pluginId: string, cause: unknown) {
    super(
      `Failed to sanitize plugin instances for ${pluginId} before redirecting base host: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
    this.name = 'PluginInstanceSanitizationError';
  }
}

/** Return the env-derived base config of a registered built-in plugin, or undefined for extensions. */
export function getBuiltInBaseConfig(plugin: PluginInstance): Record<string, unknown> | undefined {
  return builtInBaseByPlugin.get(plugin);
}

/** Static config object or deferred builder evaluated inside the per-plugin config serialization lock. */
export type PluginConfigInput =
  | Record<string, unknown>
  | ((plugin: PluginInstance, storedConfig?: Record<string, unknown>) => Record<string, unknown>);

/**
 * Apply a base config update durably through the plugin's owning PluginLifecycle: any persisted
 * `plugin_instances` rows inheriting a redirected host key are sanitized in the database BEFORE
 * registry.json is written. Returns `false` when `plugin` does not belong to a live PluginLifecycle
 * (for example, in unit tests using a mocked PluginLoaderService).
 */
export async function updatePluginConfigDurable(
  plugin: PluginInstance,
  config: PluginConfigInput,
  opts?: RegistryWriteOptions,
): Promise<boolean> {
  for (const ref of activeLifecycles) {
    const lifecycle = ref.deref();
    if (!lifecycle) {
      activeLifecycles.delete(ref);
      continue;
    }
    if (lifecycle.ownsPlugin(plugin)) {
      await lifecycle.updatePluginConfigDurable(plugin.manifest.id, config, opts);
      return true;
    }
  }
  return false;
}

/**
 * The runtime half of the plugin loader: everything that happens to a plugin AFTER the boot scan has
 * registered it — enable/disable/unload (routing untrusted plugins into the sandbox bridge, trusted
 * built-ins in-process), operator config and per-session activation writes, and programmatic
 * built-in registration.
 *
 * Split out of PluginLoaderService so the loader reads as the public facade while the lifecycle
 * state machine — status transitions, the enable concurrency lock, failure cleanup — is reviewed on
 * its own. A plain class, not a Nest provider: the loader constructs it in its constructor (the same
 * pattern as PluginSandboxBridge / PluginCapabilityContext), so the loader's public constructor
 * signature — which specs build directly — is unchanged.
 */
export class PluginLifecycle {
  /** In-flight enables by plugin id so concurrent enables are rejected and unload awaits completion. */
  private readonly enabling = new Map<string, Promise<void>>();
  /** In-flight disables by plugin id, so a concurrent disable joins the running teardown. */
  private readonly disabling = new Map<string, Promise<void>>();
  /** In-flight unloads by plugin id, so concurrent enables are rejected before spawning a worker. */
  private readonly unloading = new Set<string>();
  /** Per-plugin serialization chain for durable config, session-config, and session-activation writes. */
  private readonly configQueues = new Map<string, Promise<void>>();
  /** The env-derived config each built-in was registered with, under the operator's stored keys. */
  private readonly builtInBase = new Map<string, Record<string, unknown>>();

  constructor(
    // The LOADER's logger, deliberately — lifecycle lines carry the PluginLoaderService tag, and
    // that context is operator-visible. Creating a second logger here would silently retag every
    // enable/disable log line the moment this moved.
    private readonly logger: ReturnType<typeof createLogger>,
    private readonly configService: ConfigService,
    private readonly hookManager: HookManager,
    private readonly pluginStorage: PluginStorageService,
    /** Owns the capability surface handed to plugins — permissions, session scope, engine resolution. */
    private readonly capabilities: PluginCapabilityContext,
    /** Owns the sandboxed-worker IPC bridge — enable/teardown, hook/log relay, health + webhook dispatch. */
    private readonly sandboxBridge: PluginSandboxBridge,
    /** Resolves the host service ports; see PluginHostServices for why it is not constructor-injected. */
    private readonly hostServices: PluginHostServices,
    /** The scanner's registry-entry writer, for programmatic built-in registration. */
    private readonly ensureRegistryEntry: (manifest: PluginManifest, builtIn: boolean) => void,
    // The LOADER's registry + sandbox state, passed BY REFERENCE (see the class doc): mutations here
    // are visible to the loader, the bridge, and to the specs that poke these Maps on the loader.
    private readonly plugins: Map<string, PluginInstance>,
    private readonly sandboxHosts: Map<string, PluginWorkerHost>,
    private readonly lastSandboxHookError: Map<string, { event: string; error: string; at: Date }>,
    private readonly pluginsDir: string,
  ) {
    activeLifecycles.add(new WeakRef(this));
  }

  /** Serialize durable config/session mutations per plugin id without blocking enable or disable. */
  private enqueueConfigMutation<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.configQueues.get(pluginId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    const tracked: Promise<void> = tail.finally(() => {
      if (this.configQueues.get(pluginId) === tracked) {
        this.configQueues.delete(pluginId);
      }
    });
    this.configQueues.set(pluginId, tracked);
    return run;
  }

  /** Whether this lifecycle's plugin registry map holds `plugin` by identity. */
  ownsPlugin(plugin: PluginInstance): boolean {
    return this.plugins.get(plugin.manifest.id) === plugin;
  }

  async enablePlugin(pluginId: string, opts?: { persistStatus?: boolean }): Promise<void> {
    const persistStatus = opts?.persistStatus ?? true;
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }
    assertNotUninstalling(pluginId, plugin);
    if (this.unloading.has(pluginId)) {
      throw new Error(`Plugin ${pluginId} is being unloaded`);
    }

    if (plugin.status === PluginStatus.ENABLED) {
      return; // Already enabled
    }

    // Engines are mutually exclusive and pinned to the deployment's engine.type config (the factory
    // reads that, not plugin status). Enabling a second engine at runtime would show two "active"
    // engines and desync the factory, so reject anything but the configured active engine.
    if (plugin.manifest.type === PluginType.ENGINE) {
      const activeEngine = this.configService.get<string>('engine.type') ?? 'whatsapp-web.js';
      if (pluginId !== activeEngine) {
        throw new Error(
          `Engine "${pluginId}" is not the active engine ("${activeEngine}"). Set engine.type and restart to switch engines.`,
        );
      }
    }

    // Concurrency guard: status flips to ENABLED only AFTER the awaits below, so two concurrent enable
    // calls would both pass the check above, both run onEnable, and both register the plugin's hooks
    // (duplicate side effects). Claim the enable synchronously here so a racing caller is rejected
    // before any await; released in finally.
    if (this.enabling.has(pluginId)) {
      throw new Error(`Plugin ${pluginId} is already being enabled`);
    }
    const running = this.performEnable(pluginId, plugin, persistStatus).finally(() => {
      if (this.enabling.get(pluginId) === running) {
        this.enabling.delete(pluginId);
      }
    });
    this.enabling.set(pluginId, running);
    return running;
  }

  /** Whether an enablePlugin() call is currently in flight for `pluginId`. */
  isEnabling(pluginId: string): boolean {
    return this.enabling.has(pluginId);
  }

  /** Wait for any in-flight enablePlugin() attempt for `pluginId` to settle, swallowing its error. */
  async awaitEnabling(pluginId: string): Promise<void> {
    const inFlight = this.enabling.get(pluginId);
    if (!inFlight) return;
    await inFlight.catch(() => undefined);
  }

  private async performEnable(pluginId: string, plugin: PluginInstance, persistStatus: boolean): Promise<void> {
    const retainPriorShims =
      plugin.builtIn === false && plugin.status === PluginStatus.ERROR && this.hookManager.isPreEgressFailClosed();
    const priorHookIds = retainPriorShims ? this.hookManager.getPluginHookIds(pluginId) : new Set<string>();

    try {
      if (plugin.builtIn === false) {
        await this.sandboxBridge.enableSandboxed(pluginId, plugin, {
          preserveExistingHooks: priorHookIds.size > 0,
        });
      } else {
        await this.enableInProcess(pluginId, plugin);
      }

      plugin.status = PluginStatus.ENABLED;
      plugin.enabledAt = new Date();
      plugin.error = undefined;
      if (priorHookIds.size > 0) {
        this.hookManager.unregisterPluginHookIds(pluginId, priorHookIds);
      }

      // Persist status (skipped during remote peer reconciliation so peers do not ping-pong writes)
      if (persistStatus) {
        this.pluginStorage.setPluginStatus(pluginId, PluginStatus.ENABLED);
      }

      this.logger.log(`Plugin enabled: ${plugin.manifest.name}`, {
        pluginId,
        action: 'plugin_enabled',
      });
    } catch (error) {
      plugin.status = PluginStatus.ERROR;
      plugin.error = error instanceof Error ? error.message : String(error);

      if (persistStatus) {
        this.pluginStorage.setPluginStatus(pluginId, PluginStatus.ERROR);
      }

      // Drop any partial hooks registered during the failed attempt while keeping fail-closed
      // shims that were already retained for an ERROR plugin before this attempt began.
      this.hookManager.unregisterPluginHooksNotIn(pluginId, priorHookIds);

      throw error;
    }
  }

  /**
   * Disable an enabled plugin (best-effort force-teardown for sandboxed ones). `opts.unload` is set
   * ONLY by the unload path (uninstall / in-place update): it additionally dispatches the plugin's
   * onUnload hook. A plain disable (REST / shutdown teardown) deliberately does NOT fire onUnload —
   * disable is reversible and its cleanup hook is onDisable, while onUnload means "removed from the
   * runtime". (For a sandboxed plugin the worker thread does die on disable, but terminate() itself
   * releases its timers/sockets; the hook contract stays: onUnload only on unload.)
   */
  async disablePlugin(pluginId: string, opts?: { unload?: boolean; persistStatus?: boolean }): Promise<void> {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }

    if (plugin.status !== PluginStatus.ENABLED && plugin.status !== PluginStatus.ERROR) {
      return; // Not enabled or errored
    }

    // Status flips to DISABLED only after the teardown awaits, so a second disable arriving meanwhile
    // (shutdown overlapping a REST disable, an uninstall or an update unload) would pass the check
    // above and run onDisable again. Join the teardown already in flight instead. An unload that joins a plain
    // disable of a sandboxed plugin gets no onUnload, the same as unloading one already disabled.
    const inFlight = this.disabling.get(pluginId);
    if (inFlight) {
      return inFlight;
    }
    const disabling = this.teardown(pluginId, plugin, opts).finally(() => this.disabling.delete(pluginId));
    this.disabling.set(pluginId, disabling);
    return disabling;
  }

  private async teardown(
    pluginId: string,
    plugin: PluginInstance,
    opts?: { unload?: boolean; persistStatus?: boolean },
  ): Promise<void> {
    const persistStatus = opts?.persistStatus ?? true;
    const wasEnabled = plugin.status === PluginStatus.ENABLED;
    try {
      const host = this.sandboxHosts.get(pluginId);
      if (host) {
        await this.sandboxBridge.teardownSandboxed(pluginId, host, opts);
      } else if (wasEnabled) {
        const context = this.capabilities.createPluginContext(plugin);
        if (plugin.instance?.onDisable) {
          await plugin.instance.onDisable(context);
        }
      }

      // Unregister all hooks for this plugin (including any pre-egress shims retained in ERROR)
      this.hookManager.unregisterPlugin(pluginId);
      // Drop the plugin's search-provider entry (if any) so queries don't route to a terminated worker.
      unregisterPluginSearchProvider(this.hostServices.getSearchRegistryPort(), pluginId);

      // Drain any in-flight async KV writes before marking the plugin disabled or returning control.
      await this.pluginStorage?.flushPluginStorage?.(pluginId);

      plugin.status = PluginStatus.DISABLED;
      plugin.error = undefined;

      if (persistStatus) {
        this.pluginStorage.setPluginStatus(pluginId, PluginStatus.DISABLED);
      }
      // A fresh enable starts with a clean hook-error slate (the state is per runtime, not persisted).
      this.lastSandboxHookError.delete(pluginId);

      this.logger.log(`Plugin disabled: ${plugin.manifest.name}`, {
        pluginId,
        action: 'plugin_disabled',
      });
    } catch (error) {
      await this.pluginStorage?.flushPluginStorage?.(pluginId);
      plugin.status = PluginStatus.ERROR;
      plugin.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async unloadPlugin(pluginId: string, opts?: { persistStatus?: boolean }): Promise<void> {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }

    const addedUnloading = !this.unloading.has(pluginId);
    this.unloading.add(pluginId);
    try {
      // Wait for any in-flight enable to settle before checking status and tearing down so a worker
      // spawned mid-enable is cleanly disabled and terminated instead of orphaned.
      while (this.enabling.has(pluginId)) {
        await this.enabling.get(pluginId)?.catch(() => undefined);
      }
      if (this.plugins.get(pluginId) !== plugin) {
        return;
      }

      // Disable first if enabled or errored. `unload: true` so a SANDBOXED plugin also gets its
      // onUnload hook, and an ERROR plugin releases any retained fail-closed pre-egress shims.
      if (plugin.status === PluginStatus.ENABLED || plugin.status === PluginStatus.ERROR) {
        await this.disablePlugin(pluginId, { unload: true, persistStatus: opts?.persistStatus });
      }
      this.hookManager.unregisterPlugin(pluginId);

      // Call onUnload (in-process plugins; a sandboxed one received it above, before terminate)
      try {
        if (plugin.instance?.onUnload) {
          const context = this.capabilities.createPluginContext(plugin);
          await plugin.instance.onUnload(context);
        }
      } finally {
        // Ensure all async KV writes settle before callers copy state files or swap directories.
        await this.pluginStorage?.flushPluginStorage?.(pluginId);
      }

      this.plugins.delete(pluginId);

      // Drain any in-flight durable config/session mutations after removing the plugin from the live
      // map (so no new mutation can start) before returning to callers that may immediately reload it.
      while (this.configQueues.has(pluginId)) {
        await this.configQueues.get(pluginId)?.catch(() => undefined);
      }

      this.logger.log(`Plugin unloaded: ${plugin.manifest.name}`, {
        pluginId,
        action: 'plugin_unloaded',
      });
    } finally {
      if (addedUnloading) {
        this.unloading.delete(pluginId);
      }
    }
  }

  private effectiveConfigForStored(
    plugin: PluginInstance,
    pluginId: string,
    stored: Record<string, unknown>,
  ): Record<string, unknown> {
    const base = this.builtInBase.get(pluginId);
    return base
      ? deepMerge(restorableConfig(base, stored, plugin.manifest) ?? {}, stored)
      : seedConfigDefaults(plugin.manifest.configSchema, { ...stored });
  }

  private planConfigUpdateForStored(
    plugin: PluginInstance,
    pluginId: string,
    storedConfig: Record<string, unknown>,
    config: Record<string, unknown>,
  ) {
    // Persist only the operator's keys on top of what was persisted before, not the effective merge:
    // a built-in's effective config carries its env-derived defaults, and storing those would freeze
    // them over later .env changes (see registerBuiltInPlugin). Persisted first: a write that must be stored
    // and cannot be throws here and leaves the running config as it was.
    // On a built-in a null at any depth removes the stored key, so the key goes back to its env-derived value; a
    // stored null would outrank .env on every boot. An extension plugin stores the null as sent.
    const base = this.builtInBase.get(pluginId);
    const previousEffective = plugin.config;
    const previous =
      restorableConfig(storedConfig, config, plugin.manifest, base, {
        nullRevertsToBeneath: Boolean(base),
      }) ?? {};
    const stored = base ? deepMerge(previous, config, true) : { ...previous, ...config };
    const current = restorableConfig(previousEffective, config, plugin.manifest) ?? {};
    const nextConfig = base
      ? deepMerge(restorableConfig(base, stored, plugin.manifest) ?? {}, stored)
      : { ...current, ...config };
    const redirected = redirectedHostKeys(previousEffective, nextConfig, plugin.manifest);
    const nextSessionConfig = sanitizeSessionConfigsForBaseRedirect(
      plugin.sessionConfig,
      previousEffective,
      nextConfig,
      plugin.manifest,
    );
    return { previousEffective, stored, nextConfig, redirected, nextSessionConfig };
  }

  private planConfigUpdate(plugin: PluginInstance, pluginId: string, config: Record<string, unknown>) {
    return this.planConfigUpdateForStored(plugin, pluginId, this.pluginStorage.getPluginConfig(pluginId) ?? {}, config);
  }

  private notifyConfigChange(plugin: PluginInstance, pluginId: string): void {
    // Notify the running plugin of the config change (fire and forget). A sandboxed plugin's
    // onConfigChange lives in the worker (plugin.instance is null), so route it through the live worker
    // host so it refreshes ctx.config too; built-ins go through the in-process instance.
    if (plugin.status === PluginStatus.ENABLED) {
      const sandboxHost = this.sandboxHosts.get(pluginId);
      if (sandboxHost) {
        sandboxHost.sendConfigChange(plugin.config);
      } else if (plugin.instance?.onConfigChange) {
        const context = this.capabilities.createPluginContext(plugin);
        const nextConfig = plugin.config;
        void Promise.resolve()
          .then(() => plugin.instance?.onConfigChange?.(context, nextConfig))
          .catch((error: unknown) => {
            this.logger.error(
              `Plugin ${pluginId} onConfigChange failed`,
              error instanceof Error ? (error.stack ?? error.message) : String(error),
              {
                pluginId,
                action: 'plugin_config_change_failed',
              },
            );
          });
      }
    }
  }

  private commitPlannedConfigUpdate(
    plugin: PluginInstance,
    pluginId: string,
    plan: ReturnType<PluginLifecycle['planConfigUpdate']>,
    opts?: RegistryWriteOptions,
  ): void {
    if (plan.nextSessionConfig !== undefined) {
      this.pluginStorage.setPluginConfigAndSessionConfig(pluginId, plan.stored, plan.nextSessionConfig, opts);
      plugin.sessionConfig = plan.nextSessionConfig;
    } else {
      this.pluginStorage.setPluginConfig(pluginId, plan.stored, opts);
    }
    plugin.config = plan.nextConfig;
    this.notifyConfigChange(plugin, pluginId);

    this.logger.debug(`Plugin config updated: ${pluginId}`, {
      pluginId,
      action: 'plugin_config_updated',
    });
  }

  private async commitPlannedConfigUpdateDurable(
    plugin: PluginInstance,
    pluginId: string,
    plan: ReturnType<PluginLifecycle['planConfigUpdate']>,
    opts?: RegistryWriteOptions,
  ): Promise<void> {
    if (plan.nextSessionConfig !== undefined) {
      if (this.pluginStorage.setPluginConfigAndSessionConfigDurable) {
        await this.pluginStorage.setPluginConfigAndSessionConfigDurable(
          pluginId,
          plan.stored,
          plan.nextSessionConfig,
          opts,
        );
      } else {
        this.pluginStorage.setPluginConfigAndSessionConfig(pluginId, plan.stored, plan.nextSessionConfig, opts);
      }
      plugin.sessionConfig = plan.nextSessionConfig;
    } else if (this.pluginStorage.setPluginConfigDurable) {
      await this.pluginStorage.setPluginConfigDurable(pluginId, plan.stored, opts);
    } else {
      this.pluginStorage.setPluginConfig(pluginId, plan.stored, opts);
    }
    plugin.config = plan.nextConfig;
    this.notifyConfigChange(plugin, pluginId);

    this.logger.debug(`Plugin config updated: ${pluginId}`, {
      pluginId,
      action: 'plugin_config_updated',
    });
  }

  private getPluginInstancePortOrUndefined(): ReturnType<PluginHostServices['getPluginInstancePort']> | undefined {
    try {
      return this.hostServices.getPluginInstancePort();
    } catch {
      return undefined;
    }
  }

  updatePluginConfig(pluginId: string, config: Record<string, unknown>, opts?: RegistryWriteOptions): void {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }
    assertNotUninstalling(pluginId, plugin);

    const plan = this.planConfigUpdate(plugin, pluginId, config);
    this.commitPlannedConfigUpdate(plugin, pluginId, plan, opts);
    if (plan.redirected.length > 0) {
      this.sanitizeInstancesAfterBaseRedirect(pluginId, plan.previousEffective, plan.nextConfig, plugin.manifest);
    }
  }

  /**
   * Async durable counterpart to {@link updatePluginConfig}: sanitizes persisted `plugin_instances`
   * rows in the database BEFORE committing a redirected base host to registry.json so a DB failure
   * aborts cleanly and an immediate restart after return cannot resurrect stripped instance secrets.
   */
  async updatePluginConfigDurable(
    pluginId: string,
    config: PluginConfigInput,
    opts?: RegistryWriteOptions,
  ): Promise<void> {
    return this.enqueueConfigMutation(pluginId, async () => {
      const resolveConfig = (
        current: PluginInstance,
        storedConfig?: Record<string, unknown>,
      ): Record<string, unknown> => (typeof config === 'function' ? config(current, storedConfig) : config);

      let plugin = this.plugins.get(pluginId);
      if (!plugin) {
        throw new Error(`Plugin ${pluginId} not found`);
      }
      assertNotUninstalling(pluginId, plugin);

      const sanitizedKeys = new Set<string>();

      if (this.pluginStorage.isPostgresBacked?.() && this.pluginStorage.patchPluginConfigDurable) {
        let persisted: PluginRegistryEntry | undefined;
        let appliedNextConfig: Record<string, unknown> | undefined;
        let appliedNextSessionConfig: Record<string, Record<string, unknown>> | undefined;

        for (;;) {
          const currentPlugin = plugin;
          const port = this.getPluginInstancePortOrUndefined();
          let pendingRedirect:
            | { previousEffective: Record<string, unknown>; nextConfig: Record<string, unknown>; keys: string[] }
            | undefined;

          persisted = await this.pluginStorage.patchPluginConfigDurable(
            pluginId,
            dbEntry => {
              const dbStored = dbEntry.config ?? {};
              const liveEffective = this.effectiveConfigForStored(currentPlugin, pluginId, dbStored);
              const livePlugin: PluginInstance = {
                ...currentPlugin,
                config: liveEffective,
                sessionConfig: dbEntry.sessionConfig,
              };
              const builtInBase = this.builtInBase.get(pluginId);
              if (builtInBase) builtInBaseByPlugin.set(livePlugin, builtInBase);
              const livePlan = this.planConfigUpdateForStored(
                livePlugin,
                pluginId,
                dbStored,
                resolveConfig(livePlugin, dbStored),
              );
              const unsanitized = livePlan.redirected.filter(key => !sanitizedKeys.has(key));
              if (unsanitized.length > 0 && port?.sanitizeForBaseRedirect) {
                pendingRedirect = {
                  previousEffective: livePlan.previousEffective,
                  nextConfig: livePlan.nextConfig,
                  keys: unsanitized,
                };
                return null;
              }
              appliedNextConfig = livePlan.nextConfig;
              appliedNextSessionConfig = livePlan.nextSessionConfig;
              return {
                config: livePlan.stored,
                ...(livePlan.nextSessionConfig !== undefined ? { sessionConfig: livePlan.nextSessionConfig } : {}),
              };
            },
            opts,
          );

          if (!pendingRedirect) break;
          if (port?.sanitizeForBaseRedirect) {
            try {
              await port.sanitizeForBaseRedirect(
                pluginId,
                pendingRedirect.previousEffective,
                pendingRedirect.nextConfig,
                currentPlugin.manifest,
                { retryOnFailure: false },
              );
            } catch (error) {
              throw new PluginInstanceSanitizationError(pluginId, error);
            }
          }
          for (const key of pendingRedirect.keys) sanitizedKeys.add(key);

          const refreshed = this.plugins.get(pluginId);
          if (!refreshed) {
            throw new Error(`Plugin ${pluginId} not found`);
          }
          assertNotUninstalling(pluginId, refreshed);
          plugin = refreshed;
        }

        if (persisted) {
          plugin.config = this.effectiveConfigForStored(plugin, pluginId, persisted.config ?? {});
          if (persisted.sessionConfig !== undefined) {
            plugin.sessionConfig = persisted.sessionConfig;
          } else if (appliedNextSessionConfig !== undefined) {
            plugin.sessionConfig = appliedNextSessionConfig;
          }
        } else if (appliedNextConfig !== undefined) {
          plugin.config = appliedNextConfig;
          if (appliedNextSessionConfig !== undefined) {
            plugin.sessionConfig = appliedNextSessionConfig;
          }
        }
        this.notifyConfigChange(plugin, pluginId);
        this.logger.debug(`Plugin config updated: ${pluginId}`, {
          pluginId,
          action: 'plugin_config_updated',
        });
        return;
      }

      let plan = this.planConfigUpdate(
        plugin,
        pluginId,
        resolveConfig(plugin, this.pluginStorage.getPluginConfig(pluginId) ?? {}),
      );
      while (plan.redirected.some(key => !sanitizedKeys.has(key))) {
        const port = this.getPluginInstancePortOrUndefined();
        if (!port?.sanitizeForBaseRedirect) break;
        try {
          await port.sanitizeForBaseRedirect(pluginId, plan.previousEffective, plan.nextConfig, plugin.manifest, {
            retryOnFailure: false,
          });
        } catch (error) {
          throw new PluginInstanceSanitizationError(pluginId, error);
        }
        for (const key of plan.redirected) sanitizedKeys.add(key);

        plugin = this.plugins.get(pluginId);
        if (!plugin) {
          throw new Error(`Plugin ${pluginId} not found`);
        }
        assertNotUninstalling(pluginId, plugin);
        plan = this.planConfigUpdate(
          plugin,
          pluginId,
          resolveConfig(plugin, this.pluginStorage.getPluginConfig(pluginId) ?? {}),
        );
      }

      await this.commitPlannedConfigUpdateDurable(plugin, pluginId, plan, opts);
    });
  }

  /**
   * Strip secrets from persisted plugin_instances rows that inherit a redirected base host key for
   * synchronous callers. PluginInstanceService tracks the in-flight promise synchronously before
   * returning, so subsequent instance reads wait for it and retry fail-closed if the write fails.
   */
  private sanitizeInstancesAfterBaseRedirect(
    pluginId: string,
    previousBase: Record<string, unknown>,
    nextBase: Record<string, unknown>,
    manifest: PluginManifest,
  ): void {
    const port = this.getPluginInstancePortOrUndefined();
    if (!port?.sanitizeForBaseRedirect) return;
    void port.sanitizeForBaseRedirect(pluginId, previousBase, nextBase, manifest).catch((error: unknown) => {
      this.logger.warn(
        `Failed to sanitize plugin instances for ${pluginId} after base host redirect: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { pluginId, action: 'plugin_instance_redirect_sanitize_failed' },
      );
    });
  }

  /**
   * Set the sessions a session-scoped plugin is activated for. `['*']` = all numbers (system-wide),
   * an explicit list scopes it to those sessions, `[]` deactivates it everywhere. Takes effect on the
   * next hook event (the gate reads plugin.activeSessions live) and survives a restart.
   */
  setPluginSessions(pluginId: string, sessions: string[], opts?: RegistryWriteOptions): PluginInstance {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }
    assertNotUninstalling(pluginId, plugin);
    if (plugin.manifest.sessionScoped === false) {
      throw new Error(`Plugin ${pluginId} is global (not session-scoped) and cannot be activated per session`);
    }

    this.pluginStorage.setPluginSessions(pluginId, sessions, opts);
    plugin.activeSessions = sessions;

    this.logger.log(`Plugin active sessions updated: ${pluginId}`, {
      pluginId,
      action: 'plugin_sessions_updated',
      sessions,
    });
    return plugin;
  }

  /** Async durable counterpart to {@link setPluginSessions}. */
  async setPluginSessionsDurable(
    pluginId: string,
    sessions: string[],
    opts?: RegistryWriteOptions,
  ): Promise<PluginInstance> {
    return this.enqueueConfigMutation(pluginId, async () => {
      const plugin = this.plugins.get(pluginId);
      if (!plugin) {
        throw new Error(`Plugin ${pluginId} not found`);
      }
      assertNotUninstalling(pluginId, plugin);
      if (plugin.manifest.sessionScoped === false) {
        throw new Error(`Plugin ${pluginId} is global (not session-scoped) and cannot be activated per session`);
      }

      if (this.pluginStorage.setPluginSessionsDurable) {
        await this.pluginStorage.setPluginSessionsDurable(pluginId, sessions, opts);
      } else {
        this.pluginStorage.setPluginSessions(pluginId, sessions, opts);
      }
      plugin.activeSessions = sessions;

      this.logger.log(`Plugin active sessions updated: ${pluginId}`, {
        pluginId,
        action: 'plugin_sessions_updated',
        sessions,
      });
      return plugin;
    });
  }

  /**
   * Atomically apply a per-session delta to `activeSessions` so concurrent replicas adding or
   * removing distinct concrete sessions never clobber one another, syncing `plugin.activeSessions`
   * from the persisted registry entry.
   */
  async updatePluginSessionsDurable(
    pluginId: string,
    delta: PluginSessionsDelta,
    opts?: RegistryWriteOptions,
  ): Promise<PluginInstance> {
    return this.enqueueConfigMutation(pluginId, async () => {
      const plugin = this.plugins.get(pluginId);
      if (!plugin) {
        throw new Error(`Plugin ${pluginId} not found`);
      }
      assertNotUninstalling(pluginId, plugin);
      if (plugin.manifest.sessionScoped === false) {
        throw new Error(`Plugin ${pluginId} is global (not session-scoped) and cannot be activated per session`);
      }

      if (this.pluginStorage.updatePluginSessionsDurable) {
        const persisted = await this.pluginStorage.updatePluginSessionsDurable(pluginId, delta, opts);
        plugin.activeSessions = persisted?.activeSessions ?? applyPluginSessionsDelta(plugin.activeSessions, delta);
      } else {
        const next = applyPluginSessionsDelta(plugin.activeSessions, delta);
        if (this.pluginStorage.setPluginSessionsDurable) {
          await this.pluginStorage.setPluginSessionsDurable(pluginId, next, opts);
        } else {
          this.pluginStorage.setPluginSessions(pluginId, next, opts);
        }
        plugin.activeSessions = next;
      }

      this.logger.log(`Plugin active sessions updated: ${pluginId}`, {
        pluginId,
        action: 'plugin_sessions_updated',
        sessions: plugin.activeSessions,
      });
      return plugin;
    });
  }

  /**
   * Set (or clear) a plugin's per-session config override for `sessionId`. Hooks for that session then
   * see the override deep-merged over the base via ctx.config (nested objects merge key by key; arrays
   * and scalars replace), applied on the next event (resolution reads plugin.sessionConfig live) and
   * persisted across restart. An empty override removes it (the session falls back to the base).
   * Global plugins have no per-session config.
   */
  setPluginSessionConfig(
    pluginId: string,
    sessionId: string,
    config: Record<string, unknown>,
    opts?: RegistryWriteOptions,
  ): PluginInstance {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }
    assertNotUninstalling(pluginId, plugin);
    if (plugin.manifest.sessionScoped === false) {
      throw new Error(`Plugin ${pluginId} is global (not session-scoped) and has no per-session config`);
    }

    const next = { ...(plugin.sessionConfig ?? {}) };
    if (config && Object.keys(config).length > 0) {
      next[sessionId] = config;
    } else {
      delete next[sessionId];
    }
    this.pluginStorage.setPluginSessionConfig(pluginId, next, opts);
    plugin.sessionConfig = next;

    this.logger.debug(`Plugin session config updated: ${pluginId}`, {
      pluginId,
      action: 'plugin_session_config_updated',
      sessionId,
    });
    return plugin;
  }

  /** Async durable counterpart to {@link setPluginSessionConfig}. */
  async setPluginSessionConfigDurable(
    pluginId: string,
    sessionId: string,
    config: PluginConfigInput,
    opts?: RegistryWriteOptions,
  ): Promise<PluginInstance> {
    return this.enqueueConfigMutation(pluginId, async () => {
      const plugin = this.plugins.get(pluginId);
      if (!plugin) {
        throw new Error(`Plugin ${pluginId} not found`);
      }
      assertNotUninstalling(pluginId, plugin);
      if (plugin.manifest.sessionScoped === false) {
        throw new Error(`Plugin ${pluginId} is global (not session-scoped) and has no per-session config`);
      }

      if (this.pluginStorage.isPostgresBacked?.() && this.pluginStorage.patchPluginSessionConfigEntryDurable) {
        let appliedEntryValue: Record<string, unknown> | undefined;
        let hasAppliedEntry = false;
        const persisted = await this.pluginStorage.patchPluginSessionConfigEntryDurable(
          pluginId,
          sessionId,
          dbEntry => {
            const dbStored = dbEntry.config ?? {};
            const liveEffective = this.effectiveConfigForStored(plugin, pluginId, dbStored);
            const livePlugin: PluginInstance = {
              ...plugin,
              config: liveEffective,
              sessionConfig: dbEntry.sessionConfig,
            };
            const builtInBase = this.builtInBase.get(pluginId);
            if (builtInBase) builtInBaseByPlugin.set(livePlugin, builtInBase);
            const resolved = typeof config === 'function' ? config(livePlugin, dbStored) : config;
            appliedEntryValue = resolved && Object.keys(resolved).length > 0 ? resolved : undefined;
            hasAppliedEntry = true;
            return appliedEntryValue;
          },
          opts,
        );
        if (persisted) {
          const nextEffective = this.effectiveConfigForStored(plugin, pluginId, persisted.config ?? {});
          const configChanged = !isDeepStrictEqual(
            normalizeForJsonComparison(plugin.config),
            normalizeForJsonComparison(nextEffective),
          );
          plugin.config = nextEffective;
          plugin.sessionConfig = persisted.sessionConfig ?? {};
          if (configChanged) {
            this.notifyConfigChange(plugin, pluginId);
          }
        } else if (hasAppliedEntry) {
          const next = { ...(plugin.sessionConfig ?? {}) };
          if (appliedEntryValue) {
            next[sessionId] = appliedEntryValue;
          } else {
            delete next[sessionId];
          }
          plugin.sessionConfig = next;
        }
      } else {
        const resolved = typeof config === 'function' ? config(plugin) : config;
        const entryValue = resolved && Object.keys(resolved).length > 0 ? resolved : undefined;
        if (this.pluginStorage.updatePluginSessionConfigEntryDurable) {
          const persisted = await this.pluginStorage.updatePluginSessionConfigEntryDurable(
            pluginId,
            sessionId,
            entryValue,
            opts,
          );
          if (persisted) {
            plugin.sessionConfig = persisted.sessionConfig ?? {};
          } else {
            const next = { ...(plugin.sessionConfig ?? {}) };
            if (entryValue) {
              next[sessionId] = entryValue;
            } else {
              delete next[sessionId];
            }
            plugin.sessionConfig = next;
          }
        } else {
          const next = { ...(plugin.sessionConfig ?? {}) };
          if (entryValue) {
            next[sessionId] = entryValue;
          } else {
            delete next[sessionId];
          }
          if (this.pluginStorage.setPluginSessionConfigDurable) {
            await this.pluginStorage.setPluginSessionConfigDurable(pluginId, next, opts);
          } else {
            this.pluginStorage.setPluginSessionConfig(pluginId, next, opts);
          }
          plugin.sessionConfig = next;
        }
      }

      this.logger.debug(`Plugin session config updated: ${pluginId}`, {
        pluginId,
        action: 'plugin_session_config_updated',
        sessionId,
      });
      return plugin;
    });
  }

  /**
   * Apply refreshed registry entries (pushed from another replica via PostgreSQL + Redis pub/sub)
   * onto live PluginInstance records so runtime config and session scoping stay converged.
   */
  syncFromRegistry(pluginId?: string): boolean {
    const ids = pluginId ? [pluginId] : Array.from(this.plugins.keys());
    let anyConfigChanged = false;
    for (const id of ids) {
      const plugin = this.plugins.get(id);
      if (!plugin) continue;
      const entry = this.pluginStorage.getPluginEntry(id);
      if (!entry) continue;

      const stored = entry.config ?? {};
      const base = this.builtInBase.get(id);
      const nextConfig = base
        ? deepMerge(restorableConfig(base, stored, plugin.manifest) ?? {}, stored)
        : seedConfigDefaults(plugin.manifest.configSchema, { ...stored });
      const configChanged = !isDeepStrictEqual(
        normalizeForJsonComparison(plugin.config),
        normalizeForJsonComparison(nextConfig),
      );

      if (configChanged) {
        plugin.config = nextConfig;
      }
      plugin.activeSessions = entry.activeSessions;
      plugin.sessionConfig = entry.sessionConfig;

      if (configChanged) {
        anyConfigChanged = true;
        this.notifyConfigChange(plugin, id);
      }
    }
    return anyConfigChanged;
  }

  /** Built-in (trusted) enable: require + run the lifecycle in-process with the live capability context. */
  private async enableInProcess(pluginId: string, plugin: PluginInstance): Promise<void> {
    const context = this.capabilities.createPluginContext(plugin);

    if (!plugin.instance) {
      // Containment guard: reject a manifest.main that escapes the plugin dir.
      // The configured root, not the package dir: this tier runs only for built-ins
      // (enablePlugin routes `builtIn === false` to the sandbox), and a built-in is registered
      // programmatically with no on-disk package, so the two resolve identically here.
      const pluginsRoot = path.resolve(this.pluginsDir);
      const pluginsRootPrefix = pluginsRoot.endsWith(path.sep) ? pluginsRoot : pluginsRoot + path.sep;
      const mainPath = resolvePluginMainPath(pluginsRoot, plugin.manifest.id, plugin.manifest.main);
      if (mainPath === pluginsRoot || !mainPath.startsWith(pluginsRootPrefix)) {
        throw new Error(`Plugin ${plugin.manifest.id} main path escapes the plugins directory`);
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pluginModule = require(mainPath) as { default?: new () => IPlugin };
      if (pluginModule.default) {
        plugin.instance = new pluginModule.default();
      } else {
        throw new Error(`Plugin ${pluginId} does not export a default class`);
      }
    }

    if (plugin.instance.onLoad) {
      await plugin.instance.onLoad(context);
    }
    if (plugin.instance.onEnable) {
      await plugin.instance.onEnable(context);
    }
  }

  registerBuiltInPlugin(manifest: PluginManifest, instance: IPlugin, config: Record<string, unknown> = {}): void {
    // Merge: env-derived defaults stay live each boot (so a changed .env wins), while an operator's
    // persisted overrides win for the keys they actually set. Engine plugin config can carry such an
    // override too (PUT /api/plugins/:id/config), except the auth-dir bases, which EngineFactory
    // passes to every createEngine call from the env config.
    const stored = this.pluginStorage.getPluginConfig(manifest.id) ?? {};
    const effectiveConfig = deepMerge(restorableConfig(config, stored, manifest) ?? {}, stored);
    // Kept so a stored key the operator removes can fall back to it (updatePluginConfig).
    const baseCopy = { ...config };
    this.builtInBase.set(manifest.id, baseCopy);

    const pluginInstance: PluginInstance = {
      manifest,
      status: PluginStatus.INSTALLED,
      config: effectiveConfig,
      instance,
      loadedAt: new Date(),
      builtIn: true,
      // Read persisted per-session activation + config back into the runtime, like loadPlugin —
      // otherwise the delivery gate falls back to all-sessions/base-config after every restart for a
      // session-scoped built-in the operator had restricted.
      activeSessions: this.pluginStorage.getPluginSessions(manifest.id) ?? undefined,
      sessionConfig: this.pluginStorage.getPluginSessionConfig(manifest.id) ?? undefined,
    };
    builtInBaseByPlugin.set(pluginInstance, baseCopy);

    this.plugins.set(manifest.id, pluginInstance);

    // Ensure a registry entry exists so later enable/disable/config writes persist.
    this.ensureRegistryEntry(manifest, true);

    this.logger.debug(`Built-in plugin registered: ${manifest.name}`, {
      pluginId: manifest.id,
      action: 'builtin_plugin_registered',
    });
  }
}
