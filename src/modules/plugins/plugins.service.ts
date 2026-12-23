import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  HttpException,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import {
  PluginLoaderService,
  PluginRegistryWriteError,
  PluginStatus,
  PluginType,
  resolvePluginEntryPath,
} from '../../core/plugins';
import { pluginUpdateBackupDirName, pluginUpdateStagingDirName } from '../../core/plugins';
import type { PluginConfigSchema } from '../../core/plugins';
import { PluginDto } from './dto/plugin.dto';
import { redactSecretConfig, restoreSecretConfig } from './redact-config';
import { restorableConfig } from '../../core/plugins/plugin-activation';
import { dropMalformedDisplayFields } from '../../core/plugins/plugin-manifest';
import { assertWritePathNoSymlinks, lstatIfPresent } from '../../core/plugins/plugin-paths';
import {
  getBuiltInBaseConfig,
  PluginInstanceSanitizationError,
  updatePluginConfigDurable,
} from '../../core/plugins/plugin-lifecycle';
import { PluginUninstallingError } from '../../core/plugins/plugin-uninstaller';
import { DEFAULT_PACKAGE_LIMITS, parsePluginPackage, type ParsedPackage } from './plugin-installer';
import { assertDownloadSha256, assertPluginInstallUrl, fetchSafeBuffer } from './plugin-download';
import { annotateCatalog, CatalogEntry, CatalogPlugin, isCatalogEntry } from './catalog';
import { redactSsrfError } from '../../common/security/ssrf-guard';
import { createLogger } from '../../common/services/logger.service';
import { isDatabaseError } from '../../common/utils/db-errors';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';

/** Cap on the catalog JSON download (the catalog is small; this bounds a hostile response). */
const CATALOG_MAX_BYTES = 1 * 1024 * 1024;

/**
 * Module-level logger so the SSRF redactor can log the full blocked-address detail server-side before
 * returning the generic message (the service has no `this.logger` and its methods are sync/void-returning
 * around the download calls).
 */
const logger = createLogger('PluginsService');

/** A change the plugin registry could not store is answered as not applied, like any other refused change. */
/** The topmost directory of `target`'s path that does not exist yet, which is the first one a recursive mkdir creates. */
function firstMissingDir(target: string): string | null {
  let missing: string | null = null;
  for (let current = target; !fs.existsSync(current); current = path.dirname(current)) missing = current;
  return missing;
}

function notApplied(error: unknown): { success: boolean; message: string } {
  if (error instanceof PluginRegistryWriteError) return { success: false, message: error.message };
  throw error;
}

/** A plugin can host provisioned instances iff it declares an ingress route AND the webhook:ingress
 *  permission — mirrors IntegrationInstanceController.assertIngressCapable. */
export function isIngressCapable(manifest: { ingress?: unknown[]; permissions?: string[] }): boolean {
  return (manifest.ingress?.length ?? 0) > 0 && (manifest.permissions ?? []).includes('webhook:ingress');
}

@Injectable()
export class PluginsService {
  constructor(
    private readonly pluginLoader: PluginLoaderService,
    private readonly configService: ConfigService,
  ) {}

  // Serialize the directory/lifecycle-mutating operations (enable/disable/uninstall/update/install) for a
  // given plugin id so two of them on the SAME id can't interleave (e.g. enable racing uninstall, or two
  // updates racing on the backup dir). Mirrors the promise-chain serializer in session.service.ts.
  private readonly opChains = new Map<string, Promise<unknown>>();
  /** Per-install filesystem rollback callbacks so installPackage can undo disk writes if registry persistence fails. */
  private readonly installRollbacks = new WeakMap<PluginDto, () => void>();

  private serialize<T>(id: string, op: () => Promise<T>): Promise<T> {
    // A boot restore that outlasted the boot wait enables plugins in the background, outside this chain, so a
    // change to a plugin it has not finished with would interleave with its enable (see isRestorePending).
    if (this.pluginLoader.isRestorePending(id)) {
      return Promise.reject(
        new ConflictException(`Plugin ${id} is still being restored after startup. Retry in a moment.`),
      );
    }
    const fencedOp = (): Promise<T> =>
      typeof this.pluginLoader.runLocalLifecycleOp === 'function'
        ? this.pluginLoader.runLocalLifecycleOp(id, op)
        : op();
    const prior = this.opChains.get(id) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(fencedOp);
    this.opChains.set(id, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.opChains.get(id) === next) this.opChains.delete(id);
      });
    return next;
  }

  findAll(): PluginDto[] {
    const plugins = this.pluginLoader.getAllPlugins();

    return plugins.map(plugin => ({
      id: plugin.manifest.id,
      name: plugin.manifest.name,
      version: plugin.manifest.version,
      type: plugin.manifest.type,
      description: plugin.manifest.description,
      author: plugin.manifest.author,
      status: plugin.status,
      config: redactSecretConfig(plugin.config, plugin.manifest.configSchema),
      builtIn: this.pluginLoader.isBuiltIn(plugin.manifest.id),
      provides: plugin.manifest.provides ?? [],
      ingressCapable: isIngressCapable(plugin.manifest),
      configSchema: plugin.manifest.configSchema,
      configUi: plugin.manifest.configUi,
      i18n: plugin.manifest.i18n,
      sessionConfig: this.redactSessionConfig(plugin.sessionConfig, plugin.manifest.configSchema),
      sessionScoped: plugin.manifest.sessionScoped !== false,
      activeSessions: plugin.activeSessions ?? ['*'],
      loadedAt: plugin.loadedAt?.toISOString(),
      enabledAt: plugin.enabledAt?.toISOString(),
      error: plugin.error,
    }));
  }

  findOne(id: string): PluginDto {
    const plugin = this.pluginLoader.getPlugin(id);

    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }

    return {
      id: plugin.manifest.id,
      name: plugin.manifest.name,
      version: plugin.manifest.version,
      type: plugin.manifest.type,
      description: plugin.manifest.description,
      author: plugin.manifest.author,
      status: plugin.status,
      config: redactSecretConfig(plugin.config, plugin.manifest.configSchema),
      builtIn: this.pluginLoader.isBuiltIn(plugin.manifest.id),
      provides: plugin.manifest.provides ?? [],
      ingressCapable: isIngressCapable(plugin.manifest),
      configSchema: plugin.manifest.configSchema,
      configUi: plugin.manifest.configUi,
      i18n: plugin.manifest.i18n,
      sessionConfig: this.redactSessionConfig(plugin.sessionConfig, plugin.manifest.configSchema),
      sessionScoped: plugin.manifest.sessionScoped !== false,
      activeSessions: plugin.activeSessions ?? ['*'],
      loadedAt: plugin.loadedAt?.toISOString(),
      enabledAt: plugin.enabledAt?.toISOString(),
      error: plugin.error,
    };
  }

  enable(id: string): Promise<{ success: boolean; message: string }> {
    return this.serialize(id, () => this.enableInner(id).catch(notApplied));
  }

  private async persistOperatorEnabled(id: string, enabled: boolean): Promise<void> {
    if (this.pluginLoader.setOperatorEnabledDurable) {
      await this.pluginLoader.setOperatorEnabledDurable(id, enabled);
    } else {
      this.pluginLoader.setOperatorEnabled(id, enabled);
    }
  }

  private async enableInner(id: string): Promise<{ success: boolean; message: string }> {
    const plugin = this.pluginLoader.getPlugin(id);

    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }

    const canonicalId = plugin.manifest.id;
    if (plugin.status === PluginStatus.ENABLED) {
      // Converge the persisted decision even on the no-op path, so a plugin left running by an older
      // build (which had no such field) is still restored after the next restart.
      await this.persistOperatorEnabled(canonicalId, true);
      return { success: true, message: `Plugin ${canonicalId} is already enabled` };
    }

    try {
      await this.pluginLoader.enablePlugin(canonicalId);
      // Only after the lifecycle actually succeeded: a plugin that failed to enable must not be
      // restored on every boot just to fail again.
      await this.persistOperatorEnabled(canonicalId, true);
      return { success: true, message: `Plugin ${canonicalId} enabled successfully` };
    } catch (error) {
      // Running, but the decision could not be stored: stop it again, or it would run now and not after a restart.
      if (error instanceof PluginRegistryWriteError) {
        await this.pluginLoader.disablePlugin(canonicalId).catch(() => undefined);
      }
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  disable(id: string): Promise<{ success: boolean; message: string }> {
    return this.serialize(id, () => this.disableInner(id).catch(notApplied));
  }

  private async disableInner(id: string): Promise<{ success: boolean; message: string }> {
    const plugin = this.pluginLoader.getPlugin(id);

    if (!plugin) {
      // Not loaded, but the registry may still hold its entry — and with it `enabledByOperator`, the
      // standing instruction to enable it on every boot. A plugin whose code went missing (an
      // interrupted update, a package directory outside the data volume) is exactly that case: there is
      // no runtime to tear down, so `disablePlugin` can never run, and until now the operator had no way
      // to withdraw the decision at all. `disable` expresses intent rather than performing a runtime
      // operation, so honour it against the registry; reinstalling the code must not silently resurrect
      // a plugin the operator switched off. A 404 now means only what it should: an id nobody knows.
      if (!this.pluginLoader.getRegistryEntry(id)) {
        throw new NotFoundException(`Plugin ${id} not found`);
      }
      await this.persistOperatorEnabled(id, false);
      return { success: true, message: `Plugin ${id} is not loaded; it will not be enabled on boot` };
    }

    if (
      plugin.manifest.type === PluginType.ENGINE &&
      id === (this.configService.get<string>('engine.type') ?? 'whatsapp-web.js')
    ) {
      // The engine factory is pinned to engine.type and never reads plugin status, and boot re-enables
      // that engine regardless: "disabling" it here reported success while sessions kept starting on
      // it. Refuse it in the same shape enable uses for a non-active engine. Kept at this layer, not in
      // the lifecycle, because shutdown and unload must still tear engines down. An engine that is not
      // engine.type runs nothing, so it takes the ordinary path below.
      return {
        success: false,
        message: `Engine "${id}" cannot be disabled at runtime. Set engine.type and restart to switch engines.`,
      };
    }

    if (plugin.status !== PluginStatus.ENABLED && plugin.status !== PluginStatus.ERROR) {
      // Clear the decision here too so disabling an installed/disabled plugin stops the gateway
      // from retrying it on boot if an older registry entry kept enabledByOperator set.
      await this.persistOperatorEnabled(id, false);
      return { success: true, message: `Plugin ${id} is not enabled` };
    }

    // The decision is stored before the plugin stops: one that cannot be stored refuses the disable (see
    // notApplied) with the plugin still running, as the answer says. A failed stop keeps the stored decision.
    await this.persistOperatorEnabled(id, false);
    try {
      await this.pluginLoader.disablePlugin(id);
      return { success: true, message: `Plugin ${id} disabled successfully` };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async updateSessions(id: string, sessions: string[]): Promise<PluginDto> {
    const plugin = this.pluginLoader.getPlugin(id);
    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }
    const before = plugin.activeSessions;
    // Full-replacement PUT: setPluginSessions overwrites the ENTIRE activeSessions array. The route
    // is fenced with @RequireUnscopedKey, so only an unrestricted key can reach this — a scoped key
    // must never be allowed to delete another tenant's activation by sending [] or its own session.
    try {
      if (this.pluginLoader.setPluginSessionsDurable) {
        await this.pluginLoader.setPluginSessionsDurable(id, sessions, { mustPersist: true });
      } else {
        this.pluginLoader.setPluginSessions(id, sessions, { mustPersist: true });
      }
    } catch (error) {
      if (error instanceof PluginRegistryWriteError) throw new InternalServerErrorException(error.message);
      if (error instanceof PluginUninstallingError) throw new ConflictException(error.message);
      throw new BadRequestException(error instanceof Error ? error.message : String(error));
    }
    // A session the new list drops has its takeovers handed back, unless an instance of the plugin still binds it.
    await this.pluginLoader.releaseLeftTakeovers(id, before);
    return this.findOne(id);
  }

  async updateConfig(id: string, config: Record<string, unknown>): Promise<{ success: boolean; message: string }> {
    const plugin = this.pluginLoader.getPlugin(id);

    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }

    try {
      // The dashboard PUTs the whole (redacted) config back, so a sentinel secret means "unchanged":
      // restore the stored value instead of overwriting the real secret with the mask. From the stored
      // config, not the runtime one: a built-in's runtime config carries its env-derived settings, and
      // restoring a mask from those would store them over every later .env change. A write that points
      // an allowConfigHosts key at another origin gets no stored secret back.
      // Evaluate secret restoration inside PluginLifecycle's per-plugin lock so a racing base-host
      // redirect or sibling config write cannot cause stale secrets to be restored.
      const buildMerged = (current: typeof plugin, storedConfig?: Record<string, unknown>): Record<string, unknown> => {
        const stored = storedConfig ?? this.pluginLoader.getRegistryEntry(id)?.config ?? {};
        const base = getBuiltInBaseConfig(current);
        return restoreSecretConfig(
          config,
          restorableConfig(stored, config, current.manifest, base, { nullRevertsToBeneath: Boolean(base) }),
          current.manifest.configSchema,
          { mergedOverStored: true },
        );
      };
      if (!(await updatePluginConfigDurable(plugin, buildMerged, { mustPersist: true }))) {
        this.pluginLoader.updatePluginConfig(id, buildMerged(plugin), { mustPersist: true });
      }
      return { success: true, message: `Plugin ${id} configuration updated` };
    } catch (error) {
      if (error instanceof PluginUninstallingError) throw new ConflictException(error.message);
      if (error instanceof PluginInstanceSanitizationError) {
        // Nothing was stored: a database that could not serve the strip answers the retryable 503, as on every route,
        // and so does a strip that waited too long for another transaction on SQLite's one connection.
        const { cause } = error;
        if (cause instanceof ServiceUnavailableException || (isDatabaseError(cause) && isDatabaseUnavailable(cause))) {
          throw cause;
        }
        throw new InternalServerErrorException(error.message);
      }
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Set a plugin's per-session config override for `sessionId`. Like updateConfig, the dashboard PUTs
   * the whole (redacted) slice back, so a sentinel secret restores the stored per-session value. An
   * empty slice clears the override (the session falls back to the base config).
   */
  async updateSessionConfig(
    id: string,
    sessionId: string,
    config: Record<string, unknown>,
  ): Promise<{ success: boolean; message: string }> {
    const plugin = this.pluginLoader.getPlugin(id);

    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }
    if (plugin.manifest.sessionScoped === false) {
      // A global plugin has no per-session config — reject with 400 (mirrors PUT /:id/sessions).
      throw new BadRequestException(`Plugin ${id} is global (not session-scoped) and has no per-session config`);
    }

    try {
      const buildMerged = (current: typeof plugin): Record<string, unknown> => {
        const existing = current.sessionConfig?.[sessionId];
        return restoreSecretConfig(
          config,
          restorableConfig(existing, config, current.manifest, current.config),
          current.manifest.configSchema,
        );
      };
      if (this.pluginLoader.setPluginSessionConfigDurable) {
        await this.pluginLoader.setPluginSessionConfigDurable(id, sessionId, buildMerged, { mustPersist: true });
      } else {
        this.pluginLoader.setPluginSessionConfig(id, sessionId, buildMerged(plugin), { mustPersist: true });
      }
      return { success: true, message: `Plugin ${id} configuration for session ${sessionId} updated` };
    } catch (error) {
      if (error instanceof PluginUninstallingError) throw new ConflictException(error.message);
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Redact secrets in every per-session config slice for the DTO (mirrors the base config redaction). */
  private redactSessionConfig(
    sessionConfig: Record<string, Record<string, unknown>> | undefined,
    schema: PluginConfigSchema | undefined,
  ): Record<string, Record<string, unknown>> | undefined {
    if (!sessionConfig) return undefined;
    return Object.fromEntries(
      Object.entries(sessionConfig).map(([sid, cfg]) => [sid, redactSecretConfig(cfg, schema)]),
    );
  }

  /**
   * Read a plugin's sandboxed config-UI entry HTML (manifest `configUi.entry`). The dashboard fetches
   * this with the API key and injects it as an iframe `srcdoc`, so the file must be self-contained.
   * Path is escape-guarded against the plugin directory; the entry is plugin-author-supplied.
   */
  getConfigUiHtml(id: string): string {
    const plugin = this.pluginLoader.getPlugin(id);
    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }
    const entry = plugin.manifest.configUi?.entry;
    // `entry` is untrusted manifest JSON — a non-string (or escaping) value is treated as "no config
    // UI" (404), never a raw 500.
    if (!entry || typeof entry !== 'string') {
      throw new NotFoundException(`Plugin ${id} has no config UI`);
    }
    // Anchored to the package's own directory: the plugin is loaded by this point, and a package
    // found in the legacy plugins directory does not live under the configured root.
    const base = path.resolve(this.pluginLoader.getPluginPackageDir(plugin.manifest.id));
    const basePrefix = base.endsWith(path.sep) ? base : base + path.sep;
    let file: string;
    try {
      file = path.resolve(resolvePluginEntryPath(base, entry));
    } catch {
      throw new NotFoundException(`Config UI entry not found for plugin ${id}`);
    }
    if (file === base || !file.startsWith(basePrefix)) {
      throw new NotFoundException(`Config UI entry not found for plugin ${id}`);
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new NotFoundException(`Config UI entry not found for plugin ${id}`);
    }
    // Defense-in-depth: the lexical guard above is symlink-blind; resolve links on BOTH the file and
    // the plugin dir (so a symlinked tmp root like macOS /var→/private/var doesn't false-positive) and
    // re-check containment before reading an arbitrary host file into the main process and serving it.
    const real = fs.realpathSync(file);
    const realBase = fs.realpathSync(base);
    const realBasePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
    if (real === realBase || !real.startsWith(realBasePrefix)) {
      throw new NotFoundException(`Config UI entry not found for plugin ${id}`);
    }
    return fs.readFileSync(real, 'utf-8');
  }

  /**
   * parsePluginPackage under this host's ingress policy: install, the id peek of installPackage and an update all
   * refuse at parse time what the loader would refuse at load, so a package it would refuse is never written and
   * never replaces a running plugin.
   */
  private parsePackage(buffer: Buffer): ParsedPackage {
    return parsePluginPackage(buffer, DEFAULT_PACKAGE_LIMITS, {
      allowUnsignedIngress: this.configService.get<boolean>('ingress.allowUnsigned', false),
    });
  }

  /** Install a plugin from an uploaded .zip: validate the package, write it to the plugins dir, and load it. */
  install(file?: { buffer?: Buffer }): PluginDto {
    if (!file?.buffer?.length) {
      throw new BadRequestException('No plugin file uploaded');
    }

    const { manifest, entries } = this.parsePackage(file.buffer);

    if (this.pluginLoader.getPlugin(manifest.id)) {
      throw new ConflictException(`Plugin "${manifest.id}" is already installed`);
    }
    const pluginsDir = path.resolve(this.pluginLoader.getPluginsDir());
    const pluginsDirPrefix = pluginsDir.endsWith(path.sep) ? pluginsDir : pluginsDir + path.sep;
    const dir = path.resolve(pluginsDir, manifest.id);
    if (dir === pluginsDir || !dir.startsWith(pluginsDirPrefix)) {
      throw new BadRequestException(`Invalid plugin id "${manifest.id}"`);
    }
    // A surviving directory does not prove a surviving package. Under the shipped layout it is also
    // the plugin's `ctx.storage` root, created the first time the plugin was enabled and left behind
    // when the code goes (a container recreate with the packages in the image layer and the data on
    // a volume). Reinstalling is the recovery the boot warning prescribes, so refuse only a
    // directory the gateway never installed — a loaded plugin is already refused above.
    const dirExisted = fs.existsSync(dir);
    if (dirExisted) {
      if (!this.pluginLoader.getRegistryEntry(manifest.id)) {
        throw new ConflictException(`A plugin directory "${manifest.id}" already exists`);
      }
      // `existsSync` answers for the link's TARGET, so narrowing the guard above must not also
      // narrow containment: a link planted at this path, or anywhere along an archive entry's path,
      // would send every write below, and the rollback's delete, wherever it points.
      const dirStat = lstatIfPresent(dir, pluginsDir);
      if (dirStat?.isSymbolicLink() || fs.realpathSync(dir) !== path.join(fs.realpathSync(pluginsDir), manifest.id)) {
        throw new ConflictException(`A plugin directory "${manifest.id}" already exists`);
      }
      // Merging into a pre-existing directory means an entry path can already be occupied by a
      // directory or symlink. Refusing here keeps that a conflict; writing into a directory fails
      // with EISDIR and writing into a symlink (including a dangling one) escapes containment.
      for (const entry of entries) {
        assertWritePathNoSymlinks(
          dir,
          entry.relPath,
          detail => new ConflictException(`Cannot install "${manifest.id}": "${entry.relPath}" ${detail}`),
        );
        const dest = path.resolve(dir, entry.relPath);
        if (!dest.startsWith(dir + path.sep)) {
          throw new ConflictException(
            `Cannot install "${manifest.id}": "${entry.relPath}" escapes the plugin directory`,
          );
        }
        const destStat = lstatIfPresent(dest, dir);
        if (destStat && destStat.isDirectory()) {
          throw new ConflictException(`Cannot install "${manifest.id}": "${entry.relPath}" is a directory`);
        }
      }
    }

    // Write the validated entries then load; roll back on any failure so a bad package never leaves
    // a half-installed plugin behind. Into a pre-existing directory the rollback touches only the
    // files this install reached: the directory holds the operator's stored data, and deleting it to
    // undo a failed reinstall would destroy exactly what the reinstall promised to keep. A file the
    // install created is removed; one it replaced (an entry named like a stored file) gets its bytes
    // back, and a directory it created goes too, so a failed reinstall leaves the directory as it found it.
    const written: Array<{ dest: string; previous: Buffer | null }> = [];
    // The first directory each mkdir is to create: nothing below it existed before, so all of it is this install's.
    // Recorded before the call, since a mkdir that fails part-way (a name past the filesystem limit) leaves what it made.
    const createdDirs: string[] = [];
    const rollbackFiles = (): void => {
      if (dirExisted) {
        for (const { dest, previous } of written) {
          // One file that cannot be put back must not stop the others or hide why the install failed.
          try {
            if (previous === null) fs.rmSync(dest, { force: true });
            else fs.writeFileSync(dest, previous);
          } catch (undoError) {
            logger.warn(`Could not undo the write of ${dest} after a failed install of ${manifest.id}`, {
              pluginId: manifest.id,
              action: 'plugin_install_undo_failed',
              error: undoError instanceof Error ? undoError.message : String(undoError),
            });
          }
        }
        for (const created of [...createdDirs].reverse()) {
          try {
            fs.rmSync(created, { recursive: true, force: true });
          } catch (undoError) {
            logger.warn(`Could not remove ${created} after a failed install of ${manifest.id}`, {
              pluginId: manifest.id,
              action: 'plugin_install_undo_failed',
              error: undoError instanceof Error ? undoError.message : String(undoError),
            });
          }
        }
      } else {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    try {
      for (const entry of entries) {
        const dest = path.join(dir, entry.relPath);
        const firstMissing = firstMissingDir(path.dirname(dest));
        if (firstMissing) createdDirs.push(firstMissing);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const previous = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
        // A file this install replaces is recorded before the write, because a write that fails midway leaves it
        // truncated. One it creates is recorded after, so a write that failed at open (a name too long for the
        // filesystem) leaves nothing to undo, unless the write failed after the file came to exist.
        if (previous !== null) written.push({ dest, previous });
        try {
          fs.writeFileSync(dest, entry.data);
        } catch (writeError) {
          if (previous === null && fs.existsSync(dest)) written.push({ dest, previous });
          throw writeError;
        }
        if (previous === null) written.push({ dest, previous });
      }
      this.pluginLoader.loadPlugin(dir);
    } catch (error) {
      rollbackFiles();
      if (error instanceof HttpException) throw error;
      throw new BadRequestException(
        `Failed to install plugin: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const dto = this.findOne(manifest.id);
    this.installRollbacks.set(dto, rollbackFiles);
    return dto;
  }

  /**
   * Install a plugin from a URL: download the .zip through the SSRF guard (host validated,
   * connection pinned, redirects followed with every hop re-validated through the guard and the
   * chain capped at 5 hops, size-capped), then run the exact same validate-write-load
   * pipeline as an uploaded package. The downloaded buffer is treated as untrusted, identical to an
   * upload. When the URL pins a digest (`#sha256=<hex>` fragment — the only honored marker; query
   * params are deliberately ignored, see plugin-download.ts), the bytes MUST match it: a mismatch
   * means the package was substituted in transit and the install fails closed.
   */
  async installFromUrl(url: string): Promise<PluginDto> {
    // The SSRF download stays outside the lock; the install itself takes it.
    return this.installPackage({ buffer: await this.downloadPackage(url) });
  }

  /**
   * {@link install} under the same per-id lock as uninstall and update. The id is peeked from the package
   * first, so an install (which writes the plugin directory) cannot interleave with a teardown of that
   * plugin that is still awaiting its takeovers, and then remove the files the install just wrote.
   * Awaits durable registry persistence before returning so HTTP 201 is never returned for an
   * unpersisted plugin.
   */
  async installPackage(file?: { buffer?: Buffer }): Promise<PluginDto> {
    if (!file?.buffer?.length) {
      throw new BadRequestException('No plugin file uploaded');
    }
    const { manifest } = this.parsePackage(file.buffer);
    return this.serialize(manifest.id, async () => {
      const dto = this.install(file);
      const rollbackFiles = this.installRollbacks.get(dto);
      this.installRollbacks.delete(dto);
      try {
        if (typeof this.pluginLoader.ensurePluginEntryDurable === 'function') {
          await this.pluginLoader.ensurePluginEntryDurable(manifest.id);
        }
      } catch (error) {
        await this.pluginLoader.unloadPlugin(manifest.id, { persistStatus: false }).catch(() => undefined);
        rollbackFiles?.();
        if (error instanceof PluginRegistryWriteError) {
          throw new InternalServerErrorException(error.message);
        }
        if (error instanceof HttpException) throw error;
        throw new InternalServerErrorException(
          `Failed to persist plugin registry entry: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return this.findOne(manifest.id);
    });
  }

  /**
   * The single funnel every URL-sourced package download passes through (install + update):
   * enforce the transport rule (https, or plain http carrying a `#sha256=` content pin) BEFORE any
   * fetch, download through the SSRF-guarded path, then verify a pinned digest against the bytes.
   * The remote catalog is deliberately NOT routed through here — its URL is operator configuration
   * and its JSON is data, not executable code.
   */
  private async downloadPackage(url: string): Promise<Buffer> {
    try {
      assertPluginInstallUrl(url);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : String(error));
    }
    const maxBytes = this.configService.get<number>('plugins.downloadMaxBytes') ?? 5 * 1024 * 1024;
    let buffer: Buffer;
    try {
      buffer = await fetchSafeBuffer(url, { maxBytes });
    } catch (error) {
      throw new BadRequestException(
        `Failed to download plugin from URL: ${redactSsrfError(error, logger, 'plugin download')}`,
      );
    }
    try {
      assertDownloadSha256(url, buffer);
    } catch (error) {
      throw new BadRequestException(
        `Plugin download integrity check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return buffer;
  }

  /**
   * Fetch the configured remote catalog (a plugins.json array) through the SSRF guard and annotate each
   * entry with this instance's install state (installed / installedVersion / updateAvailable).
   */
  async getCatalog(): Promise<CatalogPlugin[]> {
    const url = this.configService.get<string>('plugins.catalogUrl');
    if (!url) return [];

    let raw: Buffer;
    try {
      raw = await fetchSafeBuffer(url, { maxBytes: CATALOG_MAX_BYTES });
    } catch (error) {
      throw new BadRequestException(
        `Failed to fetch plugin catalog: ${redactSsrfError(error, logger, 'plugin catalog download')}`,
      );
    }

    let entries: CatalogEntry[];
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!Array.isArray(parsed)) throw new Error('catalog is not a JSON array');
      if (!parsed.every(isCatalogEntry)) {
        throw new Error('catalog entries must be JSON objects with a string id, name and version');
      }
      entries = parsed;
      for (const entry of entries) dropMalformedDisplayFields(entry);
    } catch (error) {
      throw new BadRequestException(
        `Invalid plugin catalog JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const installed = this.pluginLoader.getAllPlugins().map(p => ({ id: p.manifest.id, version: p.manifest.version }));
    return annotateCatalog(entries, installed);
  }

  /**
   * Update an installed plugin in place from a validated package buffer, preserving operator config and
   * the enabled state. The package id must match the installed id. Config survives because `unloadPlugin`
   * drops the plugin from memory but keeps its registry entry (config); `loadPlugin` re-reads it.
   *
   * Crash-safety: the new tree is written to a staging sibling and validated BEFORE the running
   * plugin is stopped, so a staging failure leaves the current install completely untouched. The
   * swap itself is two renames (live → backup, staging → live); a process crash between them is
   * reconciled at boot by the loader's interrupted-update recovery, which restores the backup when
   * the live dir is missing — an interrupted update can no longer make the plugin silently vanish.
   * If loading/enabling the new version fails, the backup is restored and reloaded, so a bad update
   * never leaves the plugin broken. An update of a plugin the operator switched on that is still
   * applying once shutdown has begun is refused or rolled back the same way (with a 503), since the
   * new version cannot be enabled to prove it works.
   */
  updatePackage(id: string, buffer: Buffer): Promise<PluginDto> {
    return this.serialize(id, () => this.updatePackageInner(id, buffer));
  }

  private async updatePackageInner(id: string, buffer: Buffer): Promise<PluginDto> {
    const plugin = this.pluginLoader.getPlugin(id);
    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }
    if (this.pluginLoader.isBuiltIn(id)) {
      throw new BadRequestException(`Cannot update built-in plugin ${id}`);
    }

    // Validate the new package BEFORE touching the running plugin. An update must be the same plugin.
    const { manifest, entries } = this.parsePackage(buffer);
    if (manifest.id !== id) {
      throw new BadRequestException(`Package id "${manifest.id}" does not match the plugin being updated ("${id}")`);
    }

    const wasEnabled = plugin.status === PluginStatus.ENABLED;
    // Shutdown refuses new enables, so an update of a plugin meant to run cannot prove the new version
    // starts. It is refused with a 503 and the previous version stays, so the next boot restores that
    // one from the persisted operator decision. wasEnabled alone is not enough: once teardown has
    // disabled the plugin, it reads false while enabledByOperator stays true. A plugin the operator
    // switched off, or one in ERROR (which is not running either way), is never enabled after an
    // update, so its update still applies.
    const meantToRun =
      wasEnabled ||
      (plugin.status !== PluginStatus.ERROR && this.pluginLoader.getRegistryEntry(id)?.enabledByOperator === true);
    const refuseDuringShutdown = (): void => {
      if (meantToRun && this.pluginLoader.isShuttingDown()) {
        throw new ServiceUnavailableException(`Plugin ${id} was not updated: the gateway is shutting down`);
      }
    };
    // Already shutting down (a slow download or a queued operation): refuse before touching disk or
    // running any plugin code.
    refuseDuringShutdown();
    // The tree the package was loaded from, which is the legacy plugins directory for a host that
    // has not migrated. Updating in the configured root instead renames a directory that is not
    // there, after unloadPlugin has already dropped the plugin from the runtime.
    const dir = this.pluginLoader.getPluginPackageDir(id);
    const pluginsDir = path.dirname(dir);
    // Dot-prefixed siblings inside that same directory: same filesystem (so the renames stay
    // EXDEV-safe) but skipped by the loader's directory scan, so a crash mid-update can't leave them
    // loaded as a duplicate. The loader's boot-time recovery runs per scanned directory and keys off
    // these exact names, so it reconciles the legacy tree too.
    const backup = path.join(pluginsDir, pluginUpdateBackupDirName(id));
    const staging = path.join(pluginsDir, pluginUpdateStagingDirName(id));

    // Stage the new tree BEFORE stopping the running plugin: any failure here (validation above,
    // disk error below) leaves the current install completely untouched.
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      for (const entry of entries) {
        const dest = path.join(staging, entry.relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, entry.data);
      }
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw new BadRequestException(
        `Failed to stage plugin update: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    logger.log(`Plugin update staged: ${id} → v${manifest.version}`, {
      pluginId: id,
      version: manifest.version,
      action: 'plugin_update_staged',
    });

    // Stop the running plugin (terminates its sandbox worker) but keep its registry entry so config
    // survives, then swap the directories. Self-heal first: a previously interrupted swap may have
    // left the live dir missing with only the backup remaining (normally reconciled at boot — do it
    // here too so this update proceeds from the restored previous version).
    await this.pluginLoader.unloadPlugin(id);
    try {
      if (!fs.existsSync(dir) && fs.existsSync(backup)) {
        fs.renameSync(backup, dir);
        logger.warn(`Restored plugin ${id} from its update backup before applying a new update`, {
          pluginId: id,
          action: 'plugin_update_backup_restored',
        });
      }
      // ctx.storage files share the package directory under shipped defaults. Carry them into the staged
      // tree before the swap, so the live directory is complete the moment it takes the name: a crash after
      // the swap must not leave state only in a backup that boot recovery drops once a live directory exists.
      // Everything is carried unless the new package explicitly supplied that exact path: encoded key-* files
      // and the legacy <key>.json files the storage service still reads (every top-level *.json except the
      // package's manifest.json/package.json). Copy (rather than move) so the rollback below still has a
      // complete original directory.
      const packagePaths = new Set(entries.map(entry => entry.relPath));
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          !entry.name.endsWith('.json') ||
          entry.name === 'manifest.json' ||
          entry.name === 'package.json' ||
          packagePaths.has(entry.name)
        ) {
          continue;
        }
        const stateFile = path.join(staging, entry.name);
        fs.copyFileSync(path.join(dir, entry.name), stateFile);
        fs.chmodSync(stateFile, 0o600);
      }
      fs.rmSync(backup, { recursive: true, force: true });
      fs.renameSync(dir, backup);
      fs.renameSync(staging, dir);
    } catch (error) {
      // A swap-step failure must leave a loadable install behind: put the backup back when the live
      // dir is missing, drop the staging tree, and bring the previous version back up (best-effort).
      if (!fs.existsSync(dir) && fs.existsSync(backup)) {
        fs.renameSync(backup, dir);
      }
      fs.rmSync(staging, { recursive: true, force: true });
      try {
        this.pluginLoader.loadPlugin(dir);
        if (wasEnabled) await this.pluginLoader.enablePlugin(id);
      } catch {
        /* best-effort restore; surface the original failure below */
      }
      throw new BadRequestException(
        `Failed to update plugin: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    logger.log(`Plugin update swapped in: ${id} → v${manifest.version}`, {
      pluginId: id,
      action: 'plugin_update_swapped',
    });

    try {
      this.pluginLoader.loadPlugin(dir);
      if (typeof this.pluginLoader.ensurePluginEntryDurable === 'function') {
        await this.pluginLoader.ensurePluginEntryDurable(id);
      }
      // Shutdown may have begun while the old version was being stopped: roll back below rather than
      // keep the new version untested with its backup deleted.
      refuseDuringShutdown();
      if (wasEnabled) await this.pluginLoader.enablePlugin(id);
      fs.rmSync(backup, { recursive: true, force: true });
      logger.log(`Plugin updated: ${id} → v${manifest.version}`, {
        pluginId: id,
        version: manifest.version,
        action: 'plugin_update_applied',
      });
    } catch (error) {
      // Roll back to the previous version: restore the backed-up directory and reload it.
      // The failed forward path may have left the NEW version in the loader map (loadPlugin
      // succeeded; enablePlugin failed with status=ERROR but did NOT remove it), so drop it first —
      // otherwise the restore's loadPlugin() hits the "already loaded" guard and the runtime stays
      // desynced from disk (new manifest in memory, old files on disk). unloadPlugin throws when
      // nothing is loaded (the loadPlugin-itself-failed case), hence the catch.
      logger.warn(`Plugin update failed for ${id}; rolling back to the previous version`, {
        pluginId: id,
        action: 'plugin_update_rollback',
        error: error instanceof Error ? error.message : String(error),
      });
      await this.pluginLoader.unloadPlugin(id).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(backup, dir);
      try {
        this.pluginLoader.loadPlugin(dir);
        if (typeof this.pluginLoader.ensurePluginEntryDurable === 'function') {
          await this.pluginLoader.ensurePluginEntryDurable(id).catch(() => undefined);
        }
        if (wasEnabled) await this.pluginLoader.enablePlugin(id);
      } catch {
        /* best-effort restore; surface the original failure below */
      }
      if (error instanceof PluginRegistryWriteError) {
        throw new InternalServerErrorException(error.message);
      }
      if (error instanceof HttpException) throw error;
      throw new BadRequestException(
        `Failed to update plugin: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return this.findOne(id);
  }

  /** Update an installed plugin by downloading the new package from a URL (SSRF-guarded), then in place. */
  async updateFromUrl(id: string, url: string): Promise<PluginDto> {
    const buffer = await this.downloadPackage(url);
    return this.updatePackage(id, buffer);
  }

  /** Uninstall an installed user plugin: disable, unload, and delete its files. Built-ins are protected. */
  uninstall(id: string): Promise<{ success: boolean; message: string }> {
    return this.serialize(id, () => this.uninstallInner(id));
  }

  private async uninstallInner(id: string): Promise<{ success: boolean; message: string }> {
    // As in `disable`: not loaded is not unknown. A plugin whose code went missing still owns a
    // registry entry with its config and secrets, and `uninstallPlugin` already tolerates having no
    // runtime to tear down — so removing it is the one recovery left when the package cannot be
    // obtained again. A 404 means only what it should: an id nobody knows.
    if (!this.pluginLoader.getPlugin(id) && !this.pluginLoader.getRegistryEntry(id)) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }

    try {
      const { registryEntryKept } = await this.pluginLoader.uninstallPlugin(id);
      if (registryEntryKept) {
        // The plugin has no card left on the Plugins page, so the answer names the call that removes the entry.
        return {
          success: true,
          message:
            `Plugin ${id} uninstalled, but the plugin registry could not be written: registry.json keeps its entry, ` +
            'emptied of config, sessions and the enable decision, reported at startup as a plugin with no code ' +
            `until DELETE /api/plugins/${id} is repeated once the registry is writable`,
        };
      }
      return { success: true, message: `Plugin ${id} uninstalled successfully` };
    } catch (error) {
      // Raised only by the write that empties the entry, before anything is removed, so nothing was applied.
      if (error instanceof PluginRegistryWriteError) throw new InternalServerErrorException(error.message);
      // The cause tells the controller whether the failure came after the entry was emptied (it audits that one).
      // With options, Nest drops the body's `error` field unless the description is passed too.
      throw new BadRequestException(error instanceof Error ? error.message : String(error), {
        cause: error,
        description: 'Bad Request',
      });
    }
  }

  async healthCheck(id: string): Promise<{ healthy: boolean; message?: string }> {
    const plugin = this.pluginLoader.getPlugin(id);

    if (!plugin) {
      throw new NotFoundException(`Plugin ${id} not found`);
    }

    try {
      // Delegate to the loader so a sandboxed plugin's healthCheck (which runs in the worker, where
      // plugin.instance is null) is reached too — the old plugin.instance check always returned the
      // default "healthy" for sandboxed plugins, blinding health monitoring.
      return await this.pluginLoader.checkPluginHealth(id);
    } catch (error) {
      return {
        healthy: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
