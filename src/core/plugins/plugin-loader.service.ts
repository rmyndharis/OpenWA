import { ShutdownService } from '../../common/services/shutdown.service';
import { Injectable, OnApplicationBootstrap, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import * as path from 'path';
import { DEFAULT_PLUGINS_DIR } from '../../config/configuration';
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
import { PluginStorageService, type PluginSessionsDelta, type RegistryWriteOptions } from './plugin-storage.service';
import { PluginHostServices } from './plugin-host-services';
import type { PluginConversationMappingPort, PluginInstancePort } from './plugin-host-ports';
import { PluginCapabilityContext } from './plugin-capability-context';
import { PluginSandboxBridge } from './plugin-sandbox-bridge';
import { PluginPackageScanner } from './plugin-package-scanner';
import { PluginLifecycle, type PluginConfigInput } from './plugin-lifecycle';
import { PluginUninstaller } from './plugin-uninstaller';
import { PluginWorkerHost, type CapabilityDispatcher } from './sandbox/plugin-worker-host';
import { WorkerThreadChannel } from './sandbox/worker-thread-channel';
import { PluginLogLevel, SANDBOX_MAX_INFLIGHT_CAPS } from './sandbox/protocol';
import { resolvePluginMainPath } from './plugin-paths';
import type { IngressJobData } from '../../modules/queue/processors/ingress.processor';

// The shared path/containment helpers stay re-exported from this module: the feature-side installer
// (PluginsService) and the specs import them from here / from the core barrel.
export {
  resolvePluginMainPath,
  resolvePluginEntryPath,
  pluginUpdateStagingDirName,
  pluginUpdateBackupDirName,
} from './plugin-paths';

/** Default per-plugin heap cap for the sandbox worker; an OOM terminates the worker, not the host. */
const SANDBOX_MAX_OLD_GEN_MB = 256;

/**
 * Host-side budget for ONE worker-initiated capability call. A plugin whose calls hang would otherwise
 * hold all SANDBOX_MAX_INFLIGHT_CAPS slots forever (self-DoS). On timeout the worker gets an error and
 * the slot frees; the late-settling host work is only WARN-logged (see PluginWorkerHost.withCapTimeout —
 * a bound, not an atomicity guarantee). Default; plugins.capTimeoutMs (PLUGIN_CAP_TIMEOUT_MS) overrides.
 */
const SANDBOX_CAP_TIMEOUT_MS = 30000;

/** Total time the plugin shutdown phase may take (disable pass, in-flight enables, second pass). See shutdown-budget.ts. */
export const PLUGIN_SHUTDOWN_WAIT_MS = 10_000;

/**
 * Longest the boot waits for the operator-enabled plugins to be restored before the gateway starts
 * listening. Under the Docker health check's retries and the Helm startup probe, and above what a healthy
 * plugin needs. See onApplicationBootstrap for what a plugin that is still restoring misses meanwhile.
 */
export const PLUGIN_RESTORE_BOOT_BUDGET_MS = 60_000;

/**
 * How long a worker has to answer the liveness ping the host sends after a dispatch times out. A worker
 * stuck in a synchronous loop is terminated about 5 s after its first dispatch timeout (about 10 s after
 * a stalled hook or ingress dispatch, 15 s after a stalled search); a slow async handler answers at once
 * and is never affected.
 */
const SANDBOX_LIVENESS_TIMEOUT_MS = 5000;

/**
 * Host process.env keys an untrusted plugin worker is allowed to see. Everything else (secrets like
 * API_MASTER_KEY, API_KEY_PEPPER, the DATABASE_/REDIS_ vars, DOCKER_HOST) is left out of the worker's
 * process.env object. That keeps secrets from being handed over ambiently; it does not put them out of
 * reach, since a thread in the same OS process can read /proc/self/environ and the data directory. The
 * worker is a thread, so it needs no PATH to start and require() resolves via module paths, not env.
 */
const SANDBOX_ENV_ALLOWLIST = ['NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'TZ'] as const;

/**
 * Build the minimal, allowlisted env for a plugin worker so its process.env never carries host secrets.
 * Only {@link SANDBOX_ENV_ALLOWLIST} keys are forwarded (unset keys are omitted, not emitted as
 * `undefined`), and NODE_ENV defaults to 'production' when the host has none.
 */
export function buildSandboxWorkerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SANDBOX_ENV_ALLOWLIST) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  env.NODE_ENV = source.NODE_ENV ?? 'production';
  return env;
}

/**
 * The public facade of the plugin runtime. Every consumer — the REST surface, the installer, the
 * engine factory, the ingress pipeline — keeps calling this class; the jobs behind the surface are
 * collocated collaborators constructed below, each owning one job and sharing the loader's registry
 * Maps BY REFERENCE (so the specs that poke them on the loader and the collaborators see one map):
 *
 * - {@link PluginPackageScanner} — boot scan/registry: find packages on disk, validate manifests,
 *   recover interrupted updates, keep the persisted registry entries honest.
 * - {@link PluginLifecycle} — enable/disable/unload, config + per-session activation writes,
 *   programmatic built-in registration.
 * - {@link PluginUninstaller} — full removal of an installed user plugin.
 * - {@link PluginCapabilityContext} — the capability surface handed to plugins.
 * - {@link PluginSandboxBridge} — the sandboxed-worker IPC bridge (spawn/teardown, relay, health,
 *   ingress dispatch). The loader keeps only the protected worker-host factory seam the bridge
 *   calls back through, so spec subclasses can still inject fakes.
 *
 * What remains HERE is the facade itself: the Nest lifecycle hooks, the registry reads, and the
 * delegation to each collaborator.
 */
@Injectable()
export class PluginLoaderService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('PluginLoaderService');
  private readonly plugins = new Map<string, PluginInstance>();
  // Live worker host per enabled sandboxed (untrusted) plugin. Built-ins are not in here.
  private readonly sandboxHosts = new Map<string, PluginWorkerHost>();
  // Last hook-handler error each sandboxed plugin's worker reported, surfaced via checkPluginHealth so a
  // hook that keeps throwing is visible to the operator. Scoped to ONE worker generation: cleared when a
  // generation starts (enableSandboxed) and when one is deliberately ended (disablePlugin). Clearing at
  // the start is what makes it hold for a crash or a failed enable, neither of which runs a disable.
  private readonly lastSandboxHookError = new Map<string, { event: string; error: string; at: Date }>();
  private readonly pluginsDir: string;
  /**
   * The package dir OpenWA defaulted to before it moved under <dataDir>. Scanned as a compatibility
   * fallback so a host that installed plugins there keeps loading them; null when PLUGINS_DIR names a
   * directory explicitly, and null for a ConfigService that carries no app config (unit tests).
   */
  private readonly legacyPluginsDir: string | null;
  /** Resolves the host service ports at call time; see PluginHostServices for why it is not ctor-injected. */
  private readonly hostServices: PluginHostServices;
  /** Owns the capability surface handed to plugins — permissions, session scope, engine resolution. */
  private readonly capabilities: PluginCapabilityContext;
  /** Owns the sandboxed-worker IPC bridge — enable/teardown, hook/log relay, health + webhook dispatch. */
  private readonly sandboxBridge: PluginSandboxBridge;
  /** Owns the boot scan/registry job — package discovery, manifest validation, crash recovery. */
  private readonly scanner: PluginPackageScanner;
  /** Owns the runtime job — enable/disable/unload, config + session activation writes, built-in registration. */
  private readonly lifecycle: PluginLifecycle;
  /** Owns the removal job — uninstall of an installed user plugin. */
  private readonly uninstaller: PluginUninstaller;
  /** Set when shutdown teardown begins; from then on no enable may start. */
  private shuttingDown = false;
  /** Enables in flight, awaited by onModuleDestroy so one that lands during teardown is still disabled. */
  private readonly pendingEnables = new Set<Promise<void>>();
  /** Per-plugin serialization for asynchronous remote registry reconciliation. */
  private readonly remoteSyncQueues = new Map<string, Promise<void>>();
  /** Active local operator lifecycle ops (enable/disable/update/uninstall/install) fenced against remote reconcile. */
  private readonly localLifecycleOps = new Map<string, Promise<void>>();
  private unsubscribeRegistry: (() => void) | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly hookManager: HookManager,
    private readonly pluginStorage: PluginStorageService,
    // Handed straight to PluginHostServices below, which owns the reasoning: ModuleRef rather than
    // constructor injection avoids the provider cycle
    // PluginLoaderService -> SessionService -> SessionEngineLifecycle -> EngineFactory -> PluginLoaderService.
    private readonly moduleRef: ModuleRef,
    // Shared lid->phone table (EngineModule is @Global and exports it). Optional so the many unit tests
    // that construct this service with the 4 prior args still compile; when absent, canonicalChatId
    // degrades to identity (no @lid resolution).
    @Optional() private readonly lidMappingStore?: LidMappingStoreService,
    // The gateway-wide drain flag. The loader's own `shuttingDown` flips only when PluginsModule is
    // destroyed, last of the global modules, so the boot restore would otherwise keep enabling plugins
    // through the grace and every earlier destroy stage.
    @Optional() private readonly shutdownService?: ShutdownService,
  ) {
    // Same default the `plugins.dir` key is built from, so this fallback cannot drift away from the
    // tree PluginStorageService keeps the registry and each plugin's ctx.storage in.
    this.pluginsDir = this.configService.get<string>('plugins.dir') ?? DEFAULT_PLUGINS_DIR;
    this.legacyPluginsDir = this.configService.get<string>('plugins.legacyDir') ?? null;
    this.hostServices = new PluginHostServices(this.moduleRef);
    this.capabilities = new PluginCapabilityContext(
      this.logger,
      this.hostServices,
      this.hookManager,
      this.pluginStorage,
      this.lidMappingStore,
    );
    this.sandboxBridge = new PluginSandboxBridge(
      this.logger,
      this.hookManager,
      this.capabilities,
      this.hostServices,
      this.configService,
      this.pluginStorage,
      // Shared BY REFERENCE: specs poke these Maps on the loader via casts, so the bridge and the
      // loader must see one and the same map, not two copies.
      this.plugins,
      this.sandboxHosts,
      this.lastSandboxHookError,
      this.pluginsDir,
      // A closure, not a method reference: virtual dispatch keeps a subclass's createSandboxHost
      // override (the sandbox specs' worker-host seam) in effect through the bridge.
      (
        capDispatcher,
        onHookSubscribe,
        onWebhookSubscribe,
        onLog,
        runWithHookGuard,
        onSearchProviderRegister,
        onWorkerExit,
        onUnresponsive,
        livenessIntervalMs,
      ) =>
        this.createSandboxHost(
          capDispatcher,
          onHookSubscribe,
          onWebhookSubscribe,
          onLog,
          runWithHookGuard,
          onSearchProviderRegister,
          onWorkerExit,
          onUnresponsive,
          livenessIntervalMs,
        ),
      // Exported from this module (specs import it here); passed so the bridge never imports back.
      resolvePluginMainPath,
    );
    this.scanner = new PluginPackageScanner(
      this.logger,
      this.configService,
      this.pluginStorage,
      this.pluginsDir,
      this.legacyPluginsDir,
      // Shared BY REFERENCE, like the bridge's maps: the loader's registry reads below and the
      // scanner's writes are one and the same map.
      this.plugins,
    );
    this.lifecycle = new PluginLifecycle(
      this.logger,
      this.configService,
      this.hookManager,
      this.pluginStorage,
      this.capabilities,
      this.sandboxBridge,
      this.hostServices,
      (manifest, builtIn) => this.scanner.ensureRegistryEntry(manifest, builtIn),
      this.plugins,
      this.sandboxHosts,
      this.lastSandboxHookError,
      this.pluginsDir,
    );
    this.uninstaller = new PluginUninstaller(
      this.logger,
      this.plugins,
      this.pluginStorage,
      this.pluginsDir,
      pluginId => this.lifecycle.unloadPlugin(pluginId),
      this.legacyPluginsDir,
      pluginId => this.deleteMappings(pluginId),
    );
  }

  /** Wait for plugin registry storage hydration to complete (resolves immediately on SQLite). */
  whenStorageHydrated(): Promise<void> {
    return this.pluginStorage.whenHydrated?.() ?? Promise.resolve();
  }

  async onModuleInit(): Promise<void> {
    if (this.pluginStorage.isPostgresBacked?.() && !this.pluginStorage.isHydrated?.()) {
      await this.whenStorageHydrated();
    }
    if (this.shuttingDown) return;
    this.scanner.scanAtBoot();
    // Marked now, though restored at bootstrap: the BullMQ workers start in between, and a queued ingress job
    // they take for one of these plugins must be held (isRestorePending), not dispatched to a missing worker.
    this.queueRestore();
    this.unsubscribeRegistry =
      this.pluginStorage.onRemoteRegistryChange?.(id => {
        void this.reconcileRemoteRegistryChange(id);
      }) ?? null;
  }

  /**
   * Reconcile a remote replica's mutation to `plugin_registry` (config, session scoping,
   * `enabledByOperator` enable/disable, or remote uninstall removal) onto this replica's live
   * runtime without writing back to PostgreSQL or re-broadcasting on Redis.
   */
  private async reconcileRemoteRegistryChange(pluginId?: string): Promise<void> {
    if (this.shuttingDown || this.shutdownService?.isShuttingDown()) return;
    const ids = pluginId ? [pluginId] : Array.from(this.plugins.keys());
    await Promise.all(ids.map(id => this.enqueueRemoteReconcile(id)));
  }

  /**
   * Fence a local multi-step lifecycle operation (such as enable + persistOperatorEnabled, disable,
   * in-place update, or uninstall) so asynchronous remote registry reconciliations wait until the
   * local transaction commits or rolls back before reading and converging plugin state.
   */
  runLocalLifecycleOp<T>(pluginId: string, op: () => Promise<T>): Promise<T> {
    const previous = this.localLifecycleOps.get(pluginId);
    let run: Promise<T>;
    if (previous) {
      run = previous.catch(() => undefined).then(op);
    } else {
      try {
        run = op();
      } catch (error) {
        run = Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    const tracked: Promise<void> = settled.finally(() => {
      if (this.localLifecycleOps.get(pluginId) === tracked) {
        this.localLifecycleOps.delete(pluginId);
      }
    });
    this.localLifecycleOps.set(pluginId, tracked);
    return run;
  }

  private enqueueRemoteReconcile(pluginId: string): Promise<void> {
    const previous = this.remoteSyncQueues.get(pluginId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        if (this.shuttingDown || this.shutdownService?.isShuttingDown()) return;
        const initialPlugin = this.plugins.get(pluginId);
        if (initialPlugin?.builtIn) {
          this.lifecycle.syncFromRegistry(pluginId);
          return;
        }

        let waitedLocalOp = false;
        while (this.localLifecycleOps.has(pluginId)) {
          waitedLocalOp = true;
          await this.localLifecycleOps.get(pluginId);
          if (this.shuttingDown || this.shutdownService?.isShuttingDown()) return;
        }

        const wasEnabling = !this.isRestorePending(pluginId) && this.lifecycle.isEnabling(pluginId);
        if (wasEnabling) {
          await this.lifecycle.awaitEnabling(pluginId);
          if (this.shuttingDown || this.shutdownService?.isShuttingDown()) return;
        }

        const currentPlugin = this.plugins.get(pluginId);
        if (!currentPlugin) return;
        if (currentPlugin.builtIn) {
          this.lifecycle.syncFromRegistry(pluginId);
          return;
        }

        const currentEntry = this.pluginStorage.getPluginEntry(pluginId);
        if (!currentEntry) {
          try {
            await this.lifecycle.unloadPlugin(pluginId, { persistStatus: false });
          } catch (error) {
            this.logger.warn(
              `Failed to unload remotely removed plugin ${pluginId}: ${
                error instanceof Error ? error.message : String(error)
              }`,
              { pluginId, action: 'plugin_remote_unload_failed' },
            );
          }
          return;
        }

        const configChanged = this.lifecycle.syncFromRegistry(pluginId);
        if (configChanged && this.isRestorePending(pluginId)) {
          this.restoreConfigChanged.add(pluginId);
        }

        if (currentEntry.enabledByOperator === true && currentPlugin.status !== PluginStatus.ENABLED) {
          if (this.isRestorePending(pluginId) || this.lifecycle.isEnabling(pluginId)) return;
          if ((wasEnabling || waitedLocalOp) && currentPlugin.status === PluginStatus.ERROR && !configChanged) return;
          try {
            await this.enablePlugin(pluginId, { persistStatus: false });
          } catch (error) {
            this.logger.warn(
              `Failed to enable plugin ${pluginId} after remote registry change: ${
                error instanceof Error ? error.message : String(error)
              }`,
              { pluginId, action: 'plugin_remote_enable_failed' },
            );
          }
        } else if (
          currentEntry.enabledByOperator === false &&
          (currentPlugin.status === PluginStatus.ENABLED || currentPlugin.status === PluginStatus.ERROR)
        ) {
          try {
            await this.disablePlugin(pluginId, { persistStatus: false });
          } catch (error) {
            this.logger.warn(
              `Failed to disable plugin ${pluginId} after remote registry change: ${
                error instanceof Error ? error.message : String(error)
              }`,
              { pluginId, action: 'plugin_remote_disable_failed' },
            );
          }
        }
      });

    const tracked = run.finally(() => {
      if (this.remoteSyncQueues.get(pluginId) === tracked) {
        this.remoteSyncQueues.delete(pluginId);
      }
    });
    this.remoteSyncQueues.set(pluginId, tracked);
    return tracked;
  }

  /** Delete a plugin's conversation mappings. A host without the conversation store has none to delete. */
  private deleteMappings(pluginId: string): Promise<void> {
    let port: PluginConversationMappingPort;
    try {
      port = this.hostServices.getConversationMappingPort();
    } catch {
      return Promise.resolve();
    }
    return port.deleteForPlugin(pluginId);
  }

  /**
   * Hand back the plugin's takeovers on the sessions its activation left since `before` (see
   * PluginInstanceService.releaseLeftTakeovers). A host without the integration store has none to hand back. A
   * failure is logged, not thrown: the new activation stands, and a repeat of it would leave nothing.
   */
  async releaseLeftTakeovers(pluginId: string, before: string[] | undefined): Promise<void> {
    let port: PluginInstancePort;
    try {
      port = this.hostServices.getPluginInstancePort();
    } catch {
      return;
    }
    try {
      await port.releaseLeftTakeovers?.(pluginId, before, this.getPlugin(pluginId)?.activeSessions);
    } catch (error) {
      this.logger.warn('The takeovers on the sessions a plugin left could not be handed back', {
        pluginId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Re-enable the plugins the operator had enabled (#856). `status` cannot carry that across a restart
   * — it describes the runtime, and loading never runs a plugin — so the decision is read from the
   * separately persisted `enabledByOperator`. Without this, every restart (an upgrade, a host reboot, a
   * Docker restart policy) silently switched off every extension, and a relay simply stopped relaying.
   *
   * Runs at bootstrap rather than in onModuleInit so the rest of the app is wired before any plugin
   * code executes. Built-ins are skipped: an engine is enabled by EngineFactory against the configured
   * engine.type, and enabling a non-active engine here would be rejected anyway.
   *
   * Best-effort and sequential: a plugin that cannot come back is logged and left in ERROR. The HTTP
   * port opens only after this hook returns, and one plugin can take up to 90 s here (load, onLoad and
   * onEnable are each bounded at 30 s), so the wait is capped at PLUGIN_RESTORE_BOOT_BUDGET_MS. Plugins not
   * yet restored when it ends keep coming up, in order, in the background. The trade-off is deliberate:
   * until they are up, the hooks they own (a send moderation veto, for one) are not active, so a request
   * that arrives in that window is not seen by them. Without the cap, plugins whose backends are down after
   * an outage kept the whole gateway from listening and could fail its health checks into a restart loop.
   * A plugin the restore has not finished with also takes no lifecycle change from the operator meanwhile
   * (isRestorePending).
   */
  async onApplicationBootstrap(): Promise<void> {
    const restoring = this.restorePlugins();
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      restoring.then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(resolve, PLUGIN_RESTORE_BOOT_BUDGET_MS, false);
      }),
    ]);
    clearTimeout(timer);
    if (!settled) {
      this.logger.warn(
        'Plugin restore is still running; the gateway starts listening and the remaining plugins come up in the background',
        { waitMs: PLUGIN_RESTORE_BOOT_BUDGET_MS, action: 'plugin_restore_deferred' },
      );
    }
  }

  /** Plugins the boot restore has queued (from module init on) or is enabling, so no lifecycle change interleaves. */
  private readonly restorePending = new Set<string>();
  /** Plugins that received a remote config update while their boot restore enable was in flight. */
  private readonly restoreConfigChanged = new Set<string>();
  // Settled once the boot restore is over, the part that outlasts the boot wait included.
  private restoreOver!: () => void;
  private readonly restored = new Promise<void>(resolve => (this.restoreOver = resolve));

  /** Settles once the boot restore is over: the hooks of every plugin it could bring back are registered by then. */
  whenRestored(): Promise<void> {
    return this.restored;
  }

  /**
   * Whether the boot restore still has this plugin ahead of it or in flight. When the restore outlasts the
   * boot wait it runs while requests are served, and it enables outside the per-plugin operation chain of
   * PluginsService: a disable would be answered "not enabled" and then overtaken by the enable, and an
   * uninstall would leave a live worker without a map entry. PluginsService refuses such a change until the
   * restore is done with the plugin, which is what the closed port did before the boot wait was capped.
   */
  isRestorePending(id: string): boolean {
    return this.restorePending.has(id);
  }

  /** The ids {@link isRestorePending} answers true for, for a caller that has to leave them out of a query. */
  restorePendingIds(): string[] {
    return [...this.restorePending];
  }

  /** Mark the plugins the operator had enabled as restoring, and return their ids in restore order. */
  private queueRestore(): string[] {
    const ids = this.getAllPlugins()
      .filter(p => !p.builtIn && this.pluginStorage.getPluginEntry(p.manifest.id)?.enabledByOperator === true)
      .map(p => p.manifest.id);
    for (const id of ids) this.restorePending.add(id);
    return ids;
  }

  private async restorePlugins(): Promise<void> {
    const restorable = this.queueRestore();
    const restorableSet = new Set(restorable);
    for (const id of this.restorePending) {
      if (!restorableSet.has(id)) {
        this.restorePending.delete(id);
      }
    }
    const isPostgres = this.pluginStorage.isPostgresBacked?.() === true;
    try {
      for (let i = 0; i < restorable.length; i++) {
        if (this.shuttingDown || this.shutdownService?.isShuttingDown()) {
          this.logger.log(`Plugin restore stopped at ${i} of ${restorable.length} plugin(s): shutting down`, {
            action: 'plugin_restore_aborted',
          });
          return;
        }
        const pluginId = restorable[i];
        let attemptedEnable = false;
        let reconcileOutcome: 'ok' | 'unload_failed' | 'disable_failed' | 'enable_failed' = 'ok';
        try {
          if (this.pluginStorage.getPluginEntry(pluginId)?.enabledByOperator !== true) {
            continue;
          }
          attemptedEnable = true;
          this.restoreConfigChanged.delete(pluginId);
          await (isPostgres ? this.enablePlugin(pluginId, { persistStatus: false }) : this.enablePlugin(pluginId));
        } catch (error) {
          this.logger.error(
            `Failed to restore plugin ${pluginId} on startup; it stays disabled until re-enabled`,
            error instanceof Error ? error.message : String(error),
            { pluginId, action: 'plugin_restore_failed' },
          );
        } finally {
          if (!this.shuttingDown && !this.shutdownService?.isShuttingDown()) {
            reconcileOutcome = await this.reconcilePostRestore(pluginId, attemptedEnable);
          }
          this.restorePending.delete(pluginId);
          const pendingConfigRetry = this.restoreConfigChanged.delete(pluginId);
          if (!this.shuttingDown && !this.shutdownService?.isShuttingDown()) {
            this.reconcileDivergenceAfterRestore(pluginId, attemptedEnable, reconcileOutcome, pendingConfigRetry);
          }
        }
      }
    } finally {
      this.restorePending.clear();
      this.restoreConfigChanged.clear();
      this.restoreOver();
    }
  }

  private async reconcilePostRestore(
    pluginId: string,
    attemptedEnable: boolean,
  ): Promise<'ok' | 'unload_failed' | 'disable_failed' | 'enable_failed'> {
    const maxIterations = 5;
    let canEnableInstalled = !attemptedEnable;
    for (let iteration = 0; iteration < maxIterations; iteration++) {
      if (this.shuttingDown || this.shutdownService?.isShuttingDown()) return 'ok';
      const plugin = this.plugins.get(pluginId);
      if (!plugin || plugin.builtIn) return 'ok';
      const latestEntry = this.pluginStorage.getPluginEntry(pluginId);
      if (!latestEntry) {
        try {
          await this.unloadPlugin(pluginId, { persistStatus: false });
          return 'ok';
        } catch (error) {
          this.logger.warn(
            `Failed to unload remotely removed plugin ${pluginId} after boot restore: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { pluginId, action: 'plugin_remote_unload_failed' },
          );
          return 'unload_failed';
        }
      }
      if (this.lifecycle.syncFromRegistry(pluginId)) {
        this.restoreConfigChanged.add(pluginId);
      }
      if (
        latestEntry.enabledByOperator === false &&
        (plugin.status === PluginStatus.ENABLED || plugin.status === PluginStatus.ERROR)
      ) {
        try {
          await this.disablePlugin(pluginId, { persistStatus: false });
        } catch (error) {
          this.logger.warn(
            `Failed to disable plugin ${pluginId} after remote disable during boot restore: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { pluginId, action: 'plugin_remote_disable_failed' },
          );
          return 'disable_failed';
        }
        continue;
      }
      const retryAfterConfigFix =
        latestEntry.enabledByOperator === true &&
        plugin.status === PluginStatus.ERROR &&
        this.restoreConfigChanged.delete(pluginId);
      if (
        latestEntry.enabledByOperator === true &&
        (plugin.status === PluginStatus.DISABLED ||
          (canEnableInstalled && plugin.status === PluginStatus.INSTALLED) ||
          retryAfterConfigFix)
      ) {
        canEnableInstalled = false;
        this.restoreConfigChanged.delete(pluginId);
        try {
          await this.enablePlugin(pluginId, { persistStatus: false });
        } catch (error) {
          this.logger.warn(
            `Failed to enable plugin ${pluginId} after remote ${
              retryAfterConfigFix ? 'config update' : 're-enable'
            } during boot restore: ${error instanceof Error ? error.message : String(error)}`,
            { pluginId, action: 'plugin_remote_enable_failed' },
          );
          return 'enable_failed';
        }
        continue;
      }
      return 'ok';
    }
    return 'ok';
  }

  private reconcileDivergenceAfterRestore(
    pluginId: string,
    attemptedEnable: boolean,
    reconcileOutcome: 'ok' | 'unload_failed' | 'disable_failed' | 'enable_failed',
    pendingConfigRetry = false,
  ): void {
    const plugin = this.plugins.get(pluginId);
    if (!plugin || plugin.builtIn) return;
    const latestEntry = this.pluginStorage.getPluginEntry(pluginId);
    const diverged =
      (!latestEntry && reconcileOutcome !== 'unload_failed') ||
      (latestEntry?.enabledByOperator === true &&
        ((reconcileOutcome !== 'enable_failed' &&
          (plugin.status === PluginStatus.DISABLED ||
            (!attemptedEnable && plugin.status === PluginStatus.INSTALLED))) ||
          (pendingConfigRetry && plugin.status === PluginStatus.ERROR))) ||
      (latestEntry?.enabledByOperator === false &&
        reconcileOutcome !== 'disable_failed' &&
        (plugin.status === PluginStatus.ENABLED || plugin.status === PluginStatus.ERROR));
    if (diverged) {
      void this.enqueueRemoteReconcile(pluginId);
    }
  }

  /**
   * Graceful shutdown (SIGTERM → app.close()): run onDisable for every enabled plugin so it can flush
   * buffers, close connections, and persist state. Previously onDisable only ran via the REST disable
   * and uninstall paths, so a normal restart/deploy/scale-down skipped it and stateful plugins lost
   * in-flight work. Best-effort: plugins are disabled in parallel and one plugin's failure must not
   * block the others.
   *
   * Running plugins are disabled first, so a slow enable still in flight cannot hold back their onDisable.
   * Then the in-flight enables are awaited and a second pass disables the plugins that finished enabling
   * mid-teardown, instead of leaving them running with onDisable never called. Later enables are refused.
   *
   * The whole phase shares one cap, PLUGIN_SHUTDOWN_WAIT_MS, because a sandboxed plugin's lifecycle call
   * alone is bounded at 30 s and the destroy hooks after this one (database close, lease release) have
   * to finish inside the kill deadline. A sandbox worker still running at the cap dies with the process.
   */
  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    this.unsubscribeRegistry?.();
    this.unsubscribeRegistry = null;
    let timer: NodeJS.Timeout | undefined;
    const done = await Promise.race([
      this.disableForShutdown().then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(resolve, PLUGIN_SHUTDOWN_WAIT_MS, false);
      }),
    ]);
    clearTimeout(timer);
    if (!done) {
      this.logger.warn('Plugin shutdown still running at its time cap; continuing without it', {
        waitMs: PLUGIN_SHUTDOWN_WAIT_MS,
        action: 'plugin_shutdown_timeout',
      });
    }
  }

  private async disableForShutdown(): Promise<void> {
    await this.disableEnabledPlugins();
    await Promise.allSettled(this.pendingEnables);
    await this.disableEnabledPlugins();
  }

  private async disableEnabledPlugins(): Promise<void> {
    const isPostgres = this.pluginStorage.isPostgresBacked?.() === true;
    const enabled = this.getAllPlugins().filter(p => p.status === PluginStatus.ENABLED);
    await Promise.allSettled(
      enabled.map(async plugin => {
        try {
          await (isPostgres
            ? this.disablePlugin(plugin.manifest.id, { persistStatus: false })
            : this.disablePlugin(plugin.manifest.id));
        } catch (error) {
          this.logger.error(
            `Failed to disable plugin ${plugin.manifest.id} during shutdown`,
            error instanceof Error ? error.message : String(error),
            { pluginId: plugin.manifest.id, action: 'plugin_shutdown_disable_failed' },
          );
        }
      }),
    );
  }

  /**
   * Record that the operator wants this plugin on (or off), so bootstrap can restore it (#856).
   *
   * Call this ONLY from an operator-facing action. In particular it must never be called from
   * disablePlugin: onModuleDestroy disables every running plugin during a graceful shutdown, and
   * treating that as "the operator turned it off" would erase the decision on the way out — which is
   * the very bug this exists to fix, just moved somewhere harder to see.
   */
  setOperatorEnabled(pluginId: string, enabled: boolean): void {
    this.pluginStorage.setPluginEnabledByOperator(pluginId, enabled);
  }

  /** Async durable counterpart to {@link setOperatorEnabled}. */
  async setOperatorEnabledDurable(pluginId: string, enabled: boolean): Promise<void> {
    if (this.pluginStorage.setPluginEnabledByOperatorDurable) {
      await this.pluginStorage.setPluginEnabledByOperatorDurable(pluginId, enabled);
    } else {
      this.pluginStorage.setPluginEnabledByOperator(pluginId, enabled);
    }
  }

  /**
   * The persisted registry entry for a plugin id, whether or not its code is currently loaded. Lets a
   * caller distinguish "installed but not loaded" — which still owns config, storage and the
   * `enabledByOperator` decision — from an id the gateway has genuinely never seen.
   */
  getRegistryEntry(pluginId: string): PluginRegistryEntry | undefined {
    return this.pluginStorage.getPluginEntry(pluginId);
  }

  loadPlugin(pluginPath: string): PluginInstance {
    return this.scanner.loadPlugin(pluginPath);
  }

  /**
   * Wait for the registry entry of a newly loaded or updated plugin to persist durably,
   * throwing PluginRegistryWriteError on write failure and syncing any authoritative database
   * fields onto the live plugin instance.
   */
  async ensurePluginEntryDurable(pluginId: string): Promise<void> {
    if (typeof this.pluginStorage.awaitEnsuredPluginEntryDurable === 'function') {
      await this.pluginStorage.awaitEnsuredPluginEntryDurable(pluginId);
    } else if (typeof this.pluginStorage.flushRegistryWrites === 'function') {
      await this.pluginStorage.flushRegistryWrites();
    }
    this.lifecycle.syncFromRegistry(pluginId);
  }

  /** True once shutdown teardown has begun; enablePlugin refuses from then on. */
  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  async enablePlugin(pluginId: string, opts?: { persistStatus?: boolean }): Promise<void> {
    if (this.shuttingDown) {
      throw new Error(`Plugin ${pluginId} cannot be enabled while the gateway is shutting down`);
    }
    const enabling = this.lifecycle.enablePlugin(pluginId, opts);
    this.pendingEnables.add(enabling);
    try {
      await enabling;
    } finally {
      this.pendingEnables.delete(enabling);
    }
  }

  disablePlugin(pluginId: string, opts?: { unload?: boolean; persistStatus?: boolean }): Promise<void> {
    return this.lifecycle.disablePlugin(pluginId, opts);
  }

  unloadPlugin(pluginId: string, opts?: { persistStatus?: boolean }): Promise<void> {
    return this.lifecycle.unloadPlugin(pluginId, opts);
  }

  /** Absolute path of the directory user plugins are loaded from (used by install/uninstall). */
  getPluginsDir(): string {
    return this.pluginsDir;
  }

  /**
   * Absolute path of a plugin's own package directory — the tree its code was loaded from.
   *
   * Every operation that acts on the package (enable, uninstall, update, config UI) must use this
   * rather than <plugins.dir>/<id>: the loader also scans the legacy plugins directory, so those are
   * not the same path for a plugin a host has not migrated yet. Falls back to the configured
   * location for an id that is not loaded, which is what a fresh install wants.
   */
  getPluginPackageDir(pluginId: string): string {
    const loaded = this.plugins.get(pluginId)?.packageDir;
    if (loaded) return loaded;
    const root = path.resolve(this.pluginsDir);
    const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
    const resolved = path.resolve(root, pluginId);
    if (resolved === root || !resolved.startsWith(rootPrefix)) {
      throw new Error(`Invalid plugin package id: ${pluginId}`);
    }
    return resolved;
  }

  /** Whether a plugin is a first-party built-in (engine / bundled extension) vs an installed user plugin. */
  isBuiltIn(pluginId: string): boolean {
    return this.pluginStorage.getPluginEntry(pluginId)?.builtIn ?? false;
  }

  uninstallPlugin(pluginId: string): Promise<{ registryEntryKept: boolean }> {
    return this.uninstaller.uninstallPlugin(pluginId);
  }

  updatePluginConfig(pluginId: string, config: Record<string, unknown>, opts?: RegistryWriteOptions): void {
    this.lifecycle.updatePluginConfig(pluginId, config, opts);
  }

  setPluginSessions(pluginId: string, sessions: string[], opts?: RegistryWriteOptions): PluginInstance {
    return this.lifecycle.setPluginSessions(pluginId, sessions, opts);
  }

  /** Async durable counterpart to {@link setPluginSessions}. */
  setPluginSessionsDurable(pluginId: string, sessions: string[], opts?: RegistryWriteOptions): Promise<PluginInstance> {
    return this.lifecycle.setPluginSessionsDurable(pluginId, sessions, opts);
  }

  /** Atomically apply a per-session delta to `activeSessions` across replicas. */
  updatePluginSessionsDurable(
    pluginId: string,
    delta: PluginSessionsDelta,
    opts?: RegistryWriteOptions,
  ): Promise<PluginInstance> {
    return this.lifecycle.updatePluginSessionsDurable(pluginId, delta, opts);
  }

  setPluginSessionConfig(
    pluginId: string,
    sessionId: string,
    config: Record<string, unknown>,
    opts?: RegistryWriteOptions,
  ): PluginInstance {
    return this.lifecycle.setPluginSessionConfig(pluginId, sessionId, config, opts);
  }

  /** Async durable counterpart to {@link setPluginSessionConfig}. */
  setPluginSessionConfigDurable(
    pluginId: string,
    sessionId: string,
    config: PluginConfigInput,
    opts?: RegistryWriteOptions,
  ): Promise<PluginInstance> {
    return this.lifecycle.setPluginSessionConfigDurable(pluginId, sessionId, config, opts);
  }

  /** Health across both tiers; the sandbox-routing implementation lives in PluginSandboxBridge. */
  checkPluginHealth(pluginId: string): Promise<{ healthy: boolean; message?: string }> {
    return this.sandboxBridge.checkPluginHealth(pluginId);
  }

  /**
   * Ingress dispatch into the plugin's live sandbox worker; implemented by PluginSandboxBridge.
   * Queued dispatch gets a longer processing budget after the provider is acknowledged.
   */
  dispatchWebhookForInstance(d: IngressJobData, options?: { queued?: boolean }): Promise<void> {
    return this.sandboxBridge.dispatchWebhookForInstance(d, options);
  }

  /**
   * Build a worker host for a sandboxed (untrusted) plugin. Overridable so tests can inject a fake
   * instead of spawning a real OS thread. Production loads the compiled worker bootstrap from dist.
   */
  protected createSandboxHost(
    capDispatcher?: CapabilityDispatcher,
    onHookSubscribe?: (event: string, priority?: number) => void,
    onWebhookSubscribe?: (route: string) => void,
    onLog?: (level: PluginLogLevel, message: string, meta?: Record<string, unknown>) => void,
    runWithHookGuard?: (inFlightEvents: string[], run: () => Promise<unknown>) => Promise<unknown>,
    onSearchProviderRegister?: () => void,
    onWorkerExit?: (code: number, intentional: boolean, reason?: string) => void,
    onUnresponsive?: () => void,
    livenessIntervalMs = 30_000,
  ): PluginWorkerHost {
    const workerEntry = path.join(__dirname, 'sandbox', 'worker-bootstrap.js');
    return new PluginWorkerHost(
      new WorkerThreadChannel({
        workerEntry,
        maxOldGenerationSizeMb: SANDBOX_MAX_OLD_GEN_MB,
        // Withhold host secrets: the worker gets a minimal allowlisted env, not a copy of process.env.
        env: buildSandboxWorkerEnv(),
      }),
      capDispatcher,
      onHookSubscribe,
      onWebhookSubscribe,
      onLog,
      runWithHookGuard,
      SANDBOX_MAX_INFLIGHT_CAPS,
      onSearchProviderRegister,
      onWorkerExit,
      this.configService.get<number>('plugins.capTimeoutMs') ?? SANDBOX_CAP_TIMEOUT_MS,
      SANDBOX_LIVENESS_TIMEOUT_MS,
      onUnresponsive,
      livenessIntervalMs,
    );
  }

  getPlugin(pluginId: string): PluginInstance | undefined {
    return this.plugins.get(pluginId);
  }

  getAllPlugins(): PluginInstance[] {
    return Array.from(this.plugins.values());
  }

  getPluginsByType(type: PluginType): PluginInstance[] {
    return this.getAllPlugins().filter(p => p.manifest.type === type);
  }

  isPluginEnabled(pluginId: string): boolean {
    const plugin = this.plugins.get(pluginId);
    return plugin?.status === PluginStatus.ENABLED;
  }

  registerBuiltInPlugin(manifest: PluginManifest, instance: IPlugin, config: Record<string, unknown> = {}): void {
    this.lifecycle.registerBuiltInPlugin(manifest, instance, config);
  }
}
