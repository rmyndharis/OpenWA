import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Capability, CurrentApiKey, RequireRole, RequireUnblockedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { type ApiKey, ApiKeyRole } from '../auth/entities/api-key.entity';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { AuditService } from '../audit/audit.service';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { isAllSessionsScope, recordsBinding, sessionScopeKey } from '../../core/plugins/plugin-activation';
import { InstanceExistsError, PluginInstanceService } from './plugin-instance.service';
import { ScopeBindingService, type ActivationChange } from './scope-binding.service';
import { PluginInstance } from './entities/plugin-instance.entity';
import { buildIngressUrls } from './ingress-url';
import { CreateInstanceDto, InstanceView, UpdateInstanceDto } from './dto/instance.dto';
import { sessionScopeVisible } from '../../common/security/session-scope';
import { ApiBody, ApiTags, ApiResponse } from '@nestjs/swagger';

// A session-restricted key narrows nothing outside its own sessions: binding or releasing its instance
// must not retire the plugin's all-sessions activation, which an unrestricted operator set.
const isScopedKey = (apiKey: ApiKey | undefined): boolean => (apiKey?.allowedSessions?.length ?? 0) > 0;

/**
 * What the instance has put into the plugin's base config: its config while it is enabled on the wildcard
 * scope, nothing otherwise. That merged config is where a secret the instance stops contributing would stay
 * behind (see ScopeBindingService.applyScopeBinding), and an instance that was not contributing, being
 * disabled or on one session, left nothing there to take back.
 */
const contributedConfig = (inst: PluginInstance): Record<string, unknown> | undefined =>
  inst.enabled && isAllSessionsScope(inst.sessionScope) ? (inst.config ?? undefined) : undefined;

// ADMIN-only provisioning surface for per-plugin instances (e.g. one Chatwoot account). Only plugins
// that declare an ingress route AND the webhook:ingress permission can have instances; everything
// else is rejected before touching persistence.
@ApiTags('integration')
@Controller('integration/plugins/:pluginId/instances')
@RequireRole(ApiKeyRole.ADMIN)
@RequireUnblockedKey()
export class IntegrationInstanceController {
  constructor(
    private readonly instances: PluginInstanceService,
    private readonly loader: PluginLoaderService,
    private readonly audit: AuditService,
    private readonly scopeBinding: ScopeBindingService,
  ) {}

  @Capability(ApiKeyCapability.INTEGRATIONS_MANAGE)
  @Post()
  @HttpCode(201)
  @ApiResponse({
    status: 201,
    description:
      'Instance created. The plaintext ingress secret and verifyToken are revealed once in this response — store them immediately (both masked on every later read).',
    type: InstanceView,
  })
  @ApiResponse({ status: 400, description: 'Validation failed, or the plugin is not ingress-capable.' })
  @ApiResponse({ status: 403, description: "sessionScope is outside the key's allowedSessions." })
  @ApiResponse({ status: 404, description: 'Plugin not found.' })
  @ApiResponse({ status: 409, description: 'An instance with that id already exists for the plugin' })
  @ApiResponse({
    status: 503,
    description:
      'The database could not serve the binding of the new instance; its row is deleted again, and the message says ' +
      'whether it was.',
  })
  async create(
    @Param('pluginId') pluginId: string,
    @Body() dto: CreateInstanceDto,
    @CurrentApiKey() apiKey?: ApiKey,
  ): Promise<InstanceView> {
    const routes = this.assertIngressCapable(pluginId);
    this.assertScopeWritable(apiKey, dto.sessionScope);
    return this.scopeBinding.runChange(pluginId, async () => {
      try {
        const inst = await this.instances.create(pluginId, dto.instanceId, {
          sessionScope: dto.sessionScope,
          verifyToken: dto.verifyToken,
          secret: dto.secret,
          config: dto.config,
        });
        try {
          await this.scopeBinding.applyScopeBinding(pluginId, inst.sessionScope, inst.config ?? {}, inst.enabled, {
            additive: isScopedKey(apiKey),
            action: AuditAction.INTEGRATION_INSTANCE_CREATED,
            failOnDatabase: true,
          });
        } catch (err) {
          if (!(err instanceof ServiceUnavailableException)) throw err;
          // It bound nothing: the row it wrote goes too, and nothing else, so the create sent again starts clean.
          throw await this.refuse(pluginId, dto.instanceId, AuditAction.INTEGRATION_INSTANCE_CREATED, err, () =>
            this.instances.discard(inst),
          );
        }
        void this.audit.logInfo(AuditAction.INTEGRATION_INSTANCE_CREATED, {
          metadata: { pluginId, instanceId: dto.instanceId },
        });
        return this.view(inst, routes, /* reveal */ true);
      } catch (err) {
        if (err instanceof InstanceExistsError) throw new ConflictException(err.message);
        throw err;
      }
    });
  }

  @Capability(ApiKeyCapability.INTEGRATIONS_MANAGE)
  @Get()
  @ApiResponse({ status: 200, description: 'Instances for the plugin (secrets masked).', type: [InstanceView] })
  async list(@Param('pluginId') pluginId: string, @CurrentApiKey() apiKey?: ApiKey): Promise<InstanceView[]> {
    const routes = this.pluginRoutes(pluginId);
    const rows = await this.instances.list(pluginId);
    return rows
      .filter(r => sessionScopeVisible(apiKey?.allowedSessions, r.sessionScope))
      .map(r => this.view(r, routes, false));
  }

  @Capability(ApiKeyCapability.INTEGRATIONS_MANAGE)
  @Get(':instanceId')
  @ApiResponse({ status: 200, description: 'The instance (secret masked).', type: InstanceView })
  @ApiResponse({ status: 404, description: "Unknown instance, or one outside the key's allowedSessions." })
  async getOne(
    @Param('pluginId') pluginId: string,
    @Param('instanceId') instanceId: string,
    @CurrentApiKey() apiKey?: ApiKey,
  ): Promise<InstanceView> {
    const inst = await this.resolveVisible(pluginId, instanceId, apiKey);
    return this.view(inst, this.pluginRoutes(pluginId), false);
  }

  @Capability(ApiKeyCapability.INTEGRATIONS_MANAGE)
  @Post(':instanceId/regenerate-secret')
  @HttpCode(200)
  @ApiResponse({
    status: 200,
    description:
      'Secret regenerated. The new plaintext secret is revealed once in this response; the verifyToken is also shown (unchanged).',
    type: InstanceView,
  })
  @ApiResponse({ status: 404, description: "Unknown instance, or one outside the key's allowedSessions." })
  async regenerate(
    @Param('pluginId') pluginId: string,
    @Param('instanceId') instanceId: string,
    @CurrentApiKey() apiKey?: ApiKey,
  ): Promise<InstanceView> {
    return this.scopeBinding.runChange(pluginId, async () => {
      await this.resolveVisible(pluginId, instanceId, apiKey);
      const inst = await this.instances.regenerateSecret(pluginId, instanceId, apiKey?.allowedSessions);
      // regenerateSecret() answers null when the row it would write is gone, or outside the key's sessions: another
      // gateway or a data import can have deleted or replaced it after resolveVisible read it.
      if (!inst) throw new NotFoundException('instance not found');
      void this.audit.logInfo(AuditAction.INTEGRATION_INSTANCE_SECRET_REGENERATED, {
        metadata: { pluginId, instanceId },
      });
      return this.view(inst, this.pluginRoutes(pluginId), true);
    });
  }

  @Capability(ApiKeyCapability.INTEGRATIONS_MANAGE)
  @Patch(':instanceId')
  // Stated whole: a body built from the schema would bind the instance to another session and empty its config.
  @ApiBody({
    type: UpdateInstanceDto,
    examples: { pause: { summary: 'One field; an omitted one keeps its value', value: { enabled: false } } },
  })
  @ApiResponse({ status: 200, description: 'Instance updated (secret masked).', type: InstanceView })
  @ApiResponse({ status: 400, description: 'Validation failed, or the masked config could not be restored.' })
  @ApiResponse({ status: 403, description: "The new sessionScope is outside the key's allowedSessions." })
  @ApiResponse({ status: 404, description: "Unknown instance, or one outside the key's allowedSessions." })
  @ApiResponse({
    status: 409,
    description:
      'The plugin is installed but not loaded with the sessions it runs on or its config recorded, or the body ' +
      'changes config while the plugin is not loaded. Nothing is written.',
  })
  @ApiResponse({
    status: 503,
    description:
      'The database could not serve the binding of the change; the row is written back as it was read when it can ' +
      '(takeovers a move handed back stay handed back), and the message says whether it was.',
  })
  async patch(
    @Param('pluginId') pluginId: string,
    @Param('instanceId') instanceId: string,
    @Body() dto: UpdateInstanceDto,
    @CurrentApiKey() apiKey?: ApiKey,
  ): Promise<InstanceView> {
    return this.scopeBinding.runChange(pluginId, async () => {
      let inst: PluginInstance | null = await this.resolveVisible(pluginId, instanceId, apiKey);
      // The hosts the plugin calls before the change, and the row as update() reads it under its lock: what an undo
      // puts back when the binding of the change fails on the database.
      const hostsBefore = this.baseHosts(pluginId);
      let lockedRead: PluginInstance | undefined;
      if (dto.sessionScope !== undefined) this.assertScopeWritable(apiKey, dto.sessionScope);
      const previousScope = inst.sessionScope;
      const previousEnabled = inst.enabled;
      const previousConfig = contributedConfig(inst);
      this.assertBindingReachable(pluginId);
      // One update() writes every field in a single save. Restoring the masked config can refuse the
      // PATCH with a 400 before that save, so a rejected body changes nothing, `enabled` included.
      if (dto.enabled !== undefined || dto.sessionScope !== undefined || dto.config !== undefined) {
        const plugin = this.loader.getPlugin(pluginId);
        // An instance row outlives its plugin. Without the manifest there are no host keys to tell a moved host
        // from an unchanged one, and echoing the mask would put every stored secret back beside whatever host
        // the body names, so a config write, a clearing `null` included, waits for the plugin to be loaded.
        if (dto.config !== undefined && !plugin) {
          throw new ConflictException(`Plugin ${pluginId} is not loaded, so its instance config cannot be changed`);
        }
        inst = await this.instances.update(
          pluginId,
          instanceId,
          { enabled: dto.enabled, sessionScope: dto.sessionScope, config: dto.config },
          this.schemaFor(pluginId),
          { net: plugin?.manifest.net, beneath: plugin?.config },
          apiKey?.allowedSessions,
          row => (lockedRead = row),
        );
        // update() answers null as regenerateSecret() does. The row this gateway bound is then gone, so its binding
        // comes down as a delete's does.
        if (!inst) {
          await this.scopeBinding.applyScopeBinding(pluginId, previousScope, {}, false, {
            previousConfig,
            additive: isScopedKey(apiKey),
            bound: previousEnabled,
          });
          throw new NotFoundException('instance not found');
        }
      }
      const updated = inst;
      // The spellings of the all-sessions scope (null, '*') are one scope.
      const sameScope = sessionScopeKey(previousScope) === sessionScopeKey(updated.sessionScope);
      // If the bound session changed, tear down the OLD scope (incl. a wildcard/null scope) so it stops
      // firing with stale config. The new scope is (re)bound right after; teardown runs first with the new
      // scope already persisted, so the wildcard retirement check sees the current state correctly.
      let tornDown = false;
      let teardown: ActivationChange | undefined;
      try {
        if (!sameScope) {
          teardown = await this.scopeBinding.applyScopeBinding(pluginId, previousScope, {}, false, {
            previousConfig,
            additive: isScopedKey(apiKey),
            bound: previousEnabled,
            failOnDatabase: true,
          });
          tornDown = true;
        }
        // An update that leaves the session and state alone, such as a config edit, makes no decision about where the
        // plugin runs: it narrows nothing, as a restricted key's does not.
        const unmoved = sameScope && previousEnabled === updated.enabled;
        await this.scopeBinding.applyScopeBinding(
          pluginId,
          updated.sessionScope,
          updated.config ?? {},
          updated.enabled,
          {
            previousConfig,
            additive: isScopedKey(apiKey) || unmoved,
            // A disabled instance binds the scope it ends up on only if it bound it, enabled, before the change.
            bound: previousEnabled && sameScope,
            failOnDatabase: true,
          },
        );
      } catch (err) {
        if (!(err instanceof ServiceUnavailableException)) throw err;
        const before = lockedRead;
        const action = AuditAction.INTEGRATION_INSTANCE_UPDATED;
        // A body that changes no field writes nothing, so there is nothing to put back.
        if (!before) throw await this.refuse(pluginId, instanceId, action, err);
        // The binding failed before it changed anything, though a move may have torn down the old scope first. The row
        // goes back as update() read it while it still holds what this change wrote and no host moved meanwhile, and a
        // torn-down scope is bound again. That bind sets where the plugin runs as the gateway's start would, so it then
        // goes back to what the teardown replaced, or to what something set since, as an operator's
        // PUT /api/plugins/:id/sessions, which stands.
        throw await this.refuse(pluginId, instanceId, action, err, async () => {
          if (!(await this.instances.restore(before, updated, () => this.baseHosts(pluginId) === hostsBefore))) {
            return false;
          }
          if (!tornDown || !previousEnabled) return true;
          const rebind = await this.scopeBinding.applyScopeBinding(pluginId, previousScope, before.config ?? {}, true, {
            additive: true,
            throwOnFailure: true,
          });
          // A global plugin has no activation: neither bind wrote one.
          if (!rebind) return true;
          const back = teardown && sameSessions(rebind.from, teardown.to) ? teardown.from : rebind.from;
          // Unless something set it while the bind handed takeovers back: that is newer still.
          if (sameSessions(this.loader.getPlugin(pluginId)?.activeSessions, rebind.to)) {
            if (this.loader.setPluginSessionsDurable) {
              await this.loader.setPluginSessionsDurable(pluginId, back ?? ['*']);
            } else {
              this.loader.setPluginSessions(pluginId, back ?? ['*']);
            }
          }
          return true;
        });
      }
      // Audit the successful update with the CHANGED FIELD NAMES only — never the values: a config patch
      // can carry credentials, and audit metadata is not a credential store.
      const updatedFields = (['enabled', 'sessionScope', 'config'] as const).filter(f => dto[f] !== undefined);
      void this.audit.logInfo(AuditAction.INTEGRATION_INSTANCE_UPDATED, {
        metadata: { pluginId, instanceId, updated: updatedFields },
      });
      return this.view(updated, this.pluginRoutes(pluginId), false);
    });
  }

  @Capability(ApiKeyCapability.INTEGRATIONS_MANAGE)
  @Delete(':instanceId')
  @HttpCode(204)
  @ApiResponse({ status: 204, description: 'Instance deleted and its session scope torn down.' })
  @ApiResponse({ status: 404, description: "Unknown instance, or one outside the key's allowedSessions." })
  @ApiResponse({
    status: 409,
    description:
      'The plugin is installed but not loaded with the sessions it runs on or its config recorded. Nothing is deleted.',
  })
  @ApiResponse({
    status: 503,
    description:
      'On SQLite, another database transaction stayed open for 10 s, or the database could not serve the teardown of ' +
      'the binding; the instance is put back when it can (takeovers it handed back stay handed back), and the message ' +
      'says whether it was.',
  })
  async remove(
    @Param('pluginId') pluginId: string,
    @Param('instanceId') instanceId: string,
    @CurrentApiKey() apiKey?: ApiKey,
  ): Promise<void> {
    return this.scopeBinding.runChange(pluginId, async () => {
      const inst = await this.resolveVisible(pluginId, instanceId, apiKey);
      this.assertBindingReachable(pluginId);
      const scope = inst.sessionScope;
      const hostsBefore = this.baseHosts(pluginId);
      // Delete the row FIRST, then tear down its scope: for a wildcard/null scope the teardown lists the
      // remaining instances to decide whether to retire '*', and that check must not count this instance.
      // remove() answers false as regenerateSecret() answers null, and then deletes nothing.
      const removed = await this.instances.remove(
        pluginId,
        instanceId,
        isScopedKey(apiKey) ? (apiKey?.allowedSessions ?? []) : undefined,
      );
      // The teardown also hands back the takeovers on a session it takes the plugin off (applyScopeBinding). It runs
      // when nothing was deleted too: another gateway deleted or replaced the row this one bound after it read it.
      try {
        await this.scopeBinding.applyScopeBinding(pluginId, scope, {}, false, {
          previousConfig: contributedConfig(inst),
          additive: isScopedKey(apiKey),
          action: AuditAction.INTEGRATION_INSTANCE_DELETED,
          bound: inst.enabled,
          failOnDatabase: true,
        });
      } catch (err) {
        if (!(err instanceof ServiceUnavailableException)) throw err;
        if (!removed) {
          // Another gateway deleted it first, so there is nothing here to put back: the teardown is audited, as before.
          void this.audit.logWarn(AuditAction.INTEGRATION_INSTANCE_DELETED, {
            metadata: { pluginId, scope, bridgeError: reason(err) },
          });
          throw new NotFoundException('instance not found');
        }
        // It tore nothing down: the row comes back as remove() read it, while no host moved meanwhile, so the delete
        // sent again starts clean. The takeovers the delete handed back stay handed back.
        throw await this.refuse(pluginId, instanceId, AuditAction.INTEGRATION_INSTANCE_DELETED, err, () =>
          this.instances.restore(removed, undefined, () => this.baseHosts(pluginId) === hostsBefore),
        );
      }
      if (!removed) throw new NotFoundException('instance not found');
      void this.audit.logInfo(AuditAction.INTEGRATION_INSTANCE_DELETED, { metadata: { pluginId, instanceId } });
    });
  }

  /**
   * Audit an instance change whose binding the database could not serve (`refusal`), put back by `work` when there is
   * one to put back, and answer the 503 that says whether the instance is back as it was. A change that could not be
   * put back, as while the database still refuses or another change came in, says so in the audit too.
   */
  private async refuse(
    pluginId: string,
    instanceId: string,
    action: AuditAction,
    refusal: ServiceUnavailableException,
    work?: () => Promise<boolean>,
  ): Promise<ServiceUnavailableException> {
    let undone = true;
    let undoError: string | undefined;
    if (work) {
      try {
        undone = await work();
        if (!undone) undoError = 'another change came in, or a host of the plugin moved';
      } catch (err) {
        undone = false;
        undoError = reason(err);
      }
    }
    void this.audit.logWarn(action, {
      metadata: { pluginId, instanceId, bridgeError: reason(refusal), undone, ...(undoError && { undoError }) },
    });
    return bindingRefused(undone);
  }

  /** The base config values of the plugin's `net.allowConfigHosts` keys, to tell a host moved during a change. */
  private baseHosts(pluginId: string): string {
    const plugin = this.loader.getPlugin(pluginId);
    return JSON.stringify((plugin?.manifest.net?.allowConfigHosts ?? []).map(key => plugin?.config?.[key] ?? null));
  }

  // Resolve an instance the calling key may see: a session-scoped key only reaches instances bound
  // to one of its own sessions. Out-of-scope instances answer 404 (identical to a missing one) so
  // the endpoint cannot be used to probe which instances exist on other sessions.
  private async resolveVisible(pluginId: string, instanceId: string, apiKey?: ApiKey): Promise<PluginInstance> {
    const inst = await this.instances.resolve(pluginId, instanceId);
    if (!inst || !sessionScopeVisible(apiKey?.allowedSessions, inst.sessionScope)) {
      throw new NotFoundException('instance not found');
    }
    return inst;
  }

  // An installed plugin that is not loaded keeps where it runs and its config in its registry entry, which an instance
  // change cannot reach: the plugin would load again bound as before the change.
  private assertBindingReachable(pluginId: string): void {
    if (!this.loader.getPlugin(pluginId) && recordsBinding(this.loader.getRegistryEntry(pluginId))) {
      throw new ConflictException(`Plugin ${pluginId} is installed but not loaded, so its instances cannot change`);
    }
  }

  // A scoped key may only bind an instance to a session inside its own fence — never to another
  // session, and never to the all-sessions (omitted/'*') scope.
  private assertScopeWritable(apiKey: ApiKey | undefined, sessionScope: string | null | undefined): void {
    if (!sessionScopeVisible(apiKey?.allowedSessions, sessionScope)) {
      throw new ForbiddenException("sessionScope is outside the API key's allowed sessions");
    }
  }

  // The plugin must exist AND declare ingress + the webhook:ingress permission to have instances.
  private assertIngressCapable(pluginId: string): string[] {
    const plugin = this.loader.getPlugin(pluginId);
    if (!plugin) throw new NotFoundException(`plugin ${pluginId} not found`);
    const routes = plugin.manifest.ingress?.map(r => r.route) ?? [];
    const hasPerm = (plugin.manifest.permissions ?? []).includes('webhook:ingress');
    if (routes.length === 0 || !hasPerm) {
      throw new BadRequestException(`plugin ${pluginId} is not ingress-capable`);
    }
    return routes;
  }

  // Best-effort routes for read responses; empty when the plugin is gone or non-ingress (no throw).
  private pluginRoutes(pluginId: string): string[] {
    return this.loader.getPlugin(pluginId)?.manifest.ingress?.map(r => r.route) ?? [];
  }

  // The plugin's declarative config schema, used to restore masked secrets on update (undefined when the
  // plugin is unloaded — restoreSecretConfig then fails closed).
  private schemaFor(pluginId: string) {
    return this.loader.getPlugin(pluginId)?.manifest.configSchema;
  }

  private view(inst: PluginInstance, routes: string[], reveal: boolean): InstanceView {
    const schema = this.loader.getPlugin(inst.pluginId)?.manifest.configSchema;
    // ALWAYS start from the masked view — including the one-shot reveal responses (create /
    // regenerate-secret). `reveal` unmasks ONLY the two fields documented as "revealed once" (the
    // ingress secret and the verifyToken); config fields flagged `secret` in the plugin's schema
    // stay masked at any depth on every response, so a reveal can never echo a stored credential.
    const masked = this.instances.maskedView(inst, schema);
    return {
      id: masked.id,
      pluginId: masked.pluginId,
      instanceId: masked.instanceId,
      sessionScope: masked.sessionScope,
      secret: reveal ? inst.secret : masked.secret,
      verifyToken: reveal ? inst.verifyToken : inst.verifyToken ? '***' : null,
      config: masked.config,
      enabled: masked.enabled,
      createdAt: masked.createdAt,
      updatedAt: masked.updatedAt,
      ingressUrls: buildIngressUrls(process.env.BASE_URL, inst.pluginId, inst.instanceId, routes),
    };
  }
}

/** The 503 of an instance change whose binding the database could not serve, saying whether the change was put back. */
function bindingRefused(undone: boolean): ServiceUnavailableException {
  return new ServiceUnavailableException(
    undone
      ? 'The database could not serve the binding of the instance change; the instance is back as it was, though a ' +
          'takeover it handed back stays handed back, so retry.'
      : 'The database could not serve the binding of the instance change, and the change could not be undone: the ' +
          'instance and its binding may disagree (see the audit log).',
  );
}

/** Whether two activations name the same sessions; none recorded reads as every session. */
function sameSessions(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = new Set(a ?? ['*']);
  const right = new Set(b ?? ['*']);
  return left.size === right.size && [...left].every(session => right.has(session));
}

/** What an error says, the database's own error for a 503 that carries one. */
function reason(err: unknown): string {
  return String(err instanceof Error && err.cause !== undefined ? err.cause : err);
}
