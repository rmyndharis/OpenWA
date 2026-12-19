import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DECORATORS } from '@nestjs/swagger';
import { IntegrationInstanceController } from './integration-instance.controller';
import { PluginInstanceService } from './plugin-instance.service';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { AuditService } from '../audit/audit.service';
import { ScopeBindingService } from './scope-binding.service';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { PluginInstanceSanitizationError } from '../../core/plugins/plugin-lifecycle';
import { Session } from '../session/entities/session.entity';
import { ApiKey } from '../auth/entities/api-key.entity';
import { PluginInstance } from './entities/plugin-instance.entity';
import { ConversationMapping } from './entities/conversation-mapping.entity';
import { ConversationMappingService } from './conversation-mapping.service';
import { AddIntegrationFabric1781900000000 } from '../../database/migrations/1781900000000-AddIntegrationFabric';

// ScopeBindingService reads session rows only for its boot-time "this scope matches no session"
// warning; provisioning never reaches it, so these tests hand it a resolving stub.
const sessions = { findOne: jest.fn().mockResolvedValue({ id: 'sess-1' }) } as unknown as Repository<Session>;

// The provisioning bridge is what makes a minted instance's config reach the ingress worker: on
// create/patch it mirrors the instance config into the plugin's per-session config and activates the
// bound session; on delete it clears both. dispatchWebhookForInstance then resolves it as ctx.config.
describe('IntegrationInstanceController provisioning bridge', () => {
  function build() {
    const setPluginSessionConfig = jest.fn();
    const setPluginSessions = jest.fn();
    const updatePluginConfig = jest.fn();
    const loader = {
      getPlugin: jest.fn().mockReturnValue({
        manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
        activeSessions: [],
      }),
      setPluginSessionConfig,
      setPluginSessions,
      updatePluginConfig,
    } as unknown as PluginLoaderService;
    const audit = { logInfo: jest.fn(), logWarn: jest.fn() } as unknown as AuditService;
    return { loader, audit, setPluginSessionConfig, setPluginSessions, updatePluginConfig };
  }

  it('bridges instance config into per-session config + activates the session on create', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue({
        id: 'chatwoot-adapter:acct1',
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-1',
        secret: 's',
        verifyToken: null,
        config: { baseUrl: 'https://x' },
        enabled: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      }),
      list: jest.fn().mockResolvedValue([]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.create('chatwoot-adapter', {
      instanceId: 'acct1',
      sessionScope: 'sess-1',
      config: { baseUrl: 'https://x' },
    });

    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', { baseUrl: 'https://x' });
    expect(setPluginSessions).toHaveBeenCalledWith('chatwoot-adapter', ['sess-1']);
  });

  it('deactivates the session + clears its config when the instance is disabled (PATCH enabled:false)', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['sess-1'],
    });
    const base = {
      pluginId: 'chatwoot-adapter',
      instanceId: 'acct1',
      sessionScope: 'sess-1',
      config: { baseUrl: 'https://x' },
    };
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({ ...base, enabled: true }),
      update: jest.fn().mockResolvedValue({ ...base, enabled: false }),
      list: jest.fn().mockResolvedValue([]), // no sibling shares the scope
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.patch('chatwoot-adapter', 'acct1', { enabled: false });

    // A disabled instance must stop firing outbound: session cleared + removed from activeSessions.
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {});
    expect(setPluginSessions).toHaveBeenCalledWith('chatwoot-adapter', []);
  });

  it('retires the "*" activation when a wildcard-scope instance is disabled and no other wildcard remains', async () => {
    const { loader, audit, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['*'],
    });
    const base = { pluginId: 'chatwoot-adapter', instanceId: 'acct1', sessionScope: '*', config: {} };
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({ ...base, enabled: true }),
      update: jest.fn().mockResolvedValue({ ...base, enabled: false }),
      list: jest.fn().mockResolvedValue([{ ...base, enabled: false }]), // only this one, now disabled
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.patch('chatwoot-adapter', 'acct1', { enabled: false });

    // Previously a no-op: a disabled wildcard instance kept firing on every session. Now '*' is retired.
    expect(setPluginSessions).toHaveBeenCalledWith('chatwoot-adapter', []);
  });

  it('keeps "*" active when another enabled wildcard instance remains', async () => {
    const { loader, audit, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['*'],
    });
    const base = { pluginId: 'chatwoot-adapter', instanceId: 'acct1', sessionScope: '*', config: {} };
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({ ...base, enabled: true }),
      update: jest.fn().mockResolvedValue({ ...base, enabled: false }),
      list: jest.fn().mockResolvedValue([
        { ...base, enabled: false },
        { pluginId: 'chatwoot-adapter', instanceId: 'acct2', sessionScope: '*', config: {}, enabled: true },
      ]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.patch('chatwoot-adapter', 'acct1', { enabled: false });

    // A second wildcard instance is still enabled → '*' must NOT be retired.
    expect(setPluginSessions).not.toHaveBeenCalledWith('chatwoot-adapter', []);
  });

  it('tears down the OLD scope when the bound session changes (PATCH sessionScope)', async () => {
    const { loader, audit, setPluginSessionConfig } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['sess-1'],
    });
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-1',
        config: { baseUrl: 'https://x' },
        enabled: true,
      }),
      update: jest.fn().mockResolvedValue({
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-2',
        config: { baseUrl: 'https://y' },
        enabled: true,
      }),
      list: jest.fn().mockResolvedValue([]), // no sibling shares the old scope
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' });

    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {}); // old scope torn down
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-2', { baseUrl: 'https://y' }); // new bound
  });

  describe('a secret removed from a wildcard instance', () => {
    const manifest = {
      id: 'chatwoot-adapter',
      ingress: [{ route: 'chatwoot' }],
      permissions: ['webhook:ingress'],
      configSchema: {
        type: 'object',
        properties: { apiToken: { type: 'string', secret: true }, baseUrl: { type: 'string' } },
      },
    };
    const row = (sessionScope: string | null, config: Record<string, unknown>, enabled = true) => ({
      pluginId: 'chatwoot-adapter',
      instanceId: 'acct1',
      sessionScope,
      config,
      enabled,
    });

    /**
     * `before` is the row PATCH reads; `after` is what update() stores; `others` are the sibling rows. The
     * plugin's base config holds what the instance projected into it, unless `base` says otherwise.
     */
    function patchWith(
      before: ReturnType<typeof row>,
      after: ReturnType<typeof row>,
      others: unknown[] = [],
      base: Record<string, unknown> = before.config,
    ) {
      const { loader, audit, updatePluginConfig, setPluginSessionConfig } = build();
      (loader.getPlugin as jest.Mock).mockReturnValue({ manifest, activeSessions: ['*'], config: base });
      const instances = {
        resolve: jest.fn().mockResolvedValue(before),
        update: jest.fn().mockResolvedValue(after),
        remove: jest.fn().mockResolvedValue(true),
        releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
        list: jest.fn().mockResolvedValue([after, ...others]),
        maskedView: (i: unknown) => i,
      } as unknown as PluginInstanceService;
      const controller = new IntegrationInstanceController(
        instances,
        loader,
        audit,
        new ScopeBindingService(instances, loader, audit, sessions),
      );
      return { controller, updatePluginConfig, setPluginSessionConfig };
    }

    /** DELETE reads the row, removes it, then lists what is left: only `others`. */
    function deleteWith(
      before: ReturnType<typeof row>,
      others: unknown[] = [],
      base: Record<string, unknown> = before.config,
    ) {
      const built = patchWith(before, before, others, base);
      const instances = (built.controller as unknown as { instances: { list: jest.Mock } }).instances;
      instances.list.mockResolvedValue(others);
      return built;
    }

    it('is retracted from the plugin base config, where the earlier projection left it', async () => {
      const { controller, updatePluginConfig } = patchWith(
        row(null, { apiToken: 'LEAKED', baseUrl: 'https://crm' }),
        row(null, { baseUrl: 'https://crm' }),
      );

      await controller.patch('chatwoot-adapter', 'acct1', { config: { apiToken: null, baseUrl: 'https://crm' } });

      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { baseUrl: 'https://crm', apiToken: null });
    });

    it('is also retracted when the config is replaced without it', async () => {
      const { controller, updatePluginConfig } = patchWith(
        row('*', { apiToken: 'LEAKED', baseUrl: 'https://crm' }),
        row('*', { baseUrl: 'https://crm' }),
      );

      await controller.patch('chatwoot-adapter', 'acct1', { config: { baseUrl: 'https://crm' } });

      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { baseUrl: 'https://crm', apiToken: null });
    });

    it('leaves the base config alone when the instance moves in from a concrete session', async () => {
      const { controller, updatePluginConfig } = patchWith(
        row('sess-1', { apiToken: 'SLICE-ONLY', baseUrl: 'https://crm' }),
        row(null, { baseUrl: 'https://crm' }),
      );

      await controller.patch('chatwoot-adapter', 'acct1', { sessionScope: null });

      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { baseUrl: 'https://crm' });
    });

    // The wildcard projection only merges, so whatever an instance projected stays in the base config after
    // it stops contributing. Its secrets are taken back when it is disabled, deleted or moved off the scope.
    const held = { apiToken: 'LEAKED', baseUrl: 'https://crm' };

    it('is retracted when the instance moves out to a concrete session, which keeps it in its own slice', async () => {
      const { controller, updatePluginConfig, setPluginSessionConfig } = patchWith(
        row(null, held),
        row('sess-1', held),
      );

      await controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-1' });

      expect(updatePluginConfig).toHaveBeenCalledTimes(1);
      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { apiToken: null, baseUrl: null });
      expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', held);
    });

    it('is retracted when the instance is disabled', async () => {
      const { controller, updatePluginConfig } = patchWith(row(null, held), row(null, held, false));

      await controller.patch('chatwoot-adapter', 'acct1', { enabled: false });

      expect(updatePluginConfig).toHaveBeenCalledTimes(1);
      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { apiToken: null, baseUrl: null });
    });

    it('is retracted when the instance is deleted', async () => {
      const { controller, updatePluginConfig } = deleteWith(row('*', held));

      await controller.remove('chatwoot-adapter', 'acct1');

      expect(updatePluginConfig).toHaveBeenCalledTimes(1);
      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { apiToken: null, baseUrl: null });
    });

    it('is left alone when the plugin config no longer holds the values the instance put there', async () => {
      const { controller, updatePluginConfig } = deleteWith(row(null, held), [], {
        baseUrl: 'https://operator',
        apiToken: 'OPERATOR',
      });

      await controller.remove('chatwoot-adapter', 'acct1');

      expect(updatePluginConfig).not.toHaveBeenCalled();
    });

    it('is handed back as the value another enabled wildcard instance still defines, clearing unshared keys', async () => {
      const sibling = { ...row(null, { apiToken: 'B-TOKEN' }), instanceId: 'acct2' };
      const { controller, updatePluginConfig } = deleteWith(row(null, held), [sibling]);

      await controller.remove('chatwoot-adapter', 'acct1');

      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { apiToken: 'B-TOKEN', baseUrl: null });
    });

    it('stays while the instance only moves between the spellings of the wildcard scope', async () => {
      const { controller, updatePluginConfig } = patchWith(row(null, held), row('*', held));

      await controller.patch('chatwoot-adapter', 'acct1', { sessionScope: '*' });

      expect(updatePluginConfig).toHaveBeenCalledTimes(1);
      expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', held);
    });

    it('is retracted when the instance is disabled as it moves between the spellings of the wildcard scope', async () => {
      for (const [from, to] of [
        [null, '*'],
        ['*', null],
      ] as const) {
        const { controller, updatePluginConfig } = patchWith(row(from, held), row(to, held, false));

        await controller.patch('chatwoot-adapter', 'acct1', { enabled: false, sessionScope: to });

        expect(updatePluginConfig).toHaveBeenCalledTimes(1);
        expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { apiToken: null, baseUrl: null });
      }
    });

    it('is not retracted for an instance that was not contributing: disabled, or on a concrete session', async () => {
      const disabled = patchWith(row(null, held, false), row(null, { baseUrl: 'https://crm' }, false));
      await disabled.controller.patch('chatwoot-adapter', 'acct1', { config: { baseUrl: 'https://crm' } });
      expect(disabled.updatePluginConfig).not.toHaveBeenCalled();

      // Enabling it without the secret must not wipe a value the operator set on the plugin meanwhile.
      const enabling = patchWith(row(null, held, false), row(null, { baseUrl: 'https://crm' }));
      await enabling.controller.patch('chatwoot-adapter', 'acct1', { enabled: true });
      expect(enabling.updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { baseUrl: 'https://crm' });

      const concrete = deleteWith(row('sess-1', held));
      await concrete.controller.remove('chatwoot-adapter', 'acct1');
      expect(concrete.updatePluginConfig).not.toHaveBeenCalled();
    });
  });

  it('returns a bound instance to all sessions on PATCH sessionScope:null', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions, updatePluginConfig } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['sess-1'],
    });
    const base = { pluginId: 'chatwoot-adapter', instanceId: 'acct1', config: { baseUrl: 'https://x' }, enabled: true };
    const update = jest.fn().mockResolvedValue({ ...base, sessionScope: null });
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({ ...base, sessionScope: 'sess-1' }),
      update,
      // The row is already unscoped when the old scope's teardown lists instances.
      list: jest.fn().mockResolvedValue([{ ...base, sessionScope: null }]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    const view = await controller.patch('chatwoot-adapter', 'acct1', { sessionScope: null });

    expect(update).toHaveBeenCalledWith(
      'chatwoot-adapter',
      'acct1',
      { sessionScope: null, config: undefined },
      undefined,
      { net: undefined, beneath: undefined },
      undefined,
      expect.any(Function),
    );
    expect(view.sessionScope).toBeNull();
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {}); // old scope torn down
    expect(updatePluginConfig).toHaveBeenCalledWith('chatwoot-adapter', { baseUrl: 'https://x' });
    expect(setPluginSessions).toHaveBeenLastCalledWith('chatwoot-adapter', ['*']);
  });

  it('keeps the session but CLEARS its config when a disabled instance shares its scope with a sibling', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['sess-1'],
    });
    const base = { pluginId: 'chatwoot-adapter', instanceId: 'acct1', sessionScope: 'sess-1', config: {} };
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({ ...base, enabled: true }),
      update: jest.fn().mockResolvedValue({ ...base, enabled: false }),
      // The row is already disabled when the teardown lists instances; an ENABLED sibling still binds sess-1.
      list: jest.fn().mockResolvedValue([
        { ...base, enabled: false },
        { pluginId: 'chatwoot-adapter', instanceId: 'acct2', sessionScope: 'sess-1', config: {}, enabled: true },
      ]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.patch('chatwoot-adapter', 'acct1', { enabled: false });

    // The sibling still fires on sess-1, so the SESSION stays bound. Its config slice does not: it is
    // keyed by scope and holds the retiring instance's projection, which dispatch would hand to the
    // survivor as soon as this leaves one enabled instance on the scope.
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {});
    expect(setPluginSessions).not.toHaveBeenCalled();
  });

  it('keeps the session but CLEARS its config when a deleted instance shares its scope with a sibling', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['sess-1'],
    });
    const instances = {
      resolve: jest.fn().mockResolvedValue({
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-1',
        config: {},
        enabled: true,
      }),
      remove: jest.fn().mockResolvedValue(true),
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      // The row is already deleted when the teardown lists instances; only the ENABLED sibling remains.
      list: jest
        .fn()
        .mockResolvedValue([
          { pluginId: 'chatwoot-adapter', instanceId: 'acct2', sessionScope: 'sess-1', config: {}, enabled: true },
        ]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.remove('chatwoot-adapter', 'acct1');

    // Same rule as the disable path — and the delete case is the sharper one: the row is gone, so the
    // slice is the deleted tenant's only remaining trace and the survivor would inherit it.
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {});
    expect(setPluginSessions).not.toHaveBeenCalled();
  });

  it('still tears down the session on delete when no ENABLED sibling shares its scope', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    const plugin = {
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['sess-1'],
    };
    (loader.getPlugin as jest.Mock).mockReturnValue(plugin);
    setPluginSessions.mockImplementation((_id: string, active: string[]) => {
      plugin.activeSessions = active;
    });
    const releaseLeftTakeovers = jest.fn().mockResolvedValue(undefined);
    const instances = {
      resolve: jest.fn().mockResolvedValue({
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-1',
        config: {},
        enabled: true,
      }),
      remove: jest.fn().mockResolvedValue(true),
      releaseLeftTakeovers,
      list: jest.fn().mockResolvedValue([]), // no instances left at all
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.remove('chatwoot-adapter', 'acct1');

    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {});
    expect(setPluginSessions).toHaveBeenCalledWith('chatwoot-adapter', []);
    // Read around the teardown, so the session it left has its takeovers handed back.
    expect(releaseLeftTakeovers).toHaveBeenCalledWith('chatwoot-adapter', ['sess-1'], []);
  });

  it('records a takeover release that fails after the delete instead of failing the delete', async () => {
    const { loader } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
    });
    const logInfo = jest.fn();
    const logWarn = jest.fn();
    const audit = { logInfo, logWarn } as unknown as AuditService;
    const releaseLeftTakeovers = jest.fn().mockRejectedValue(new Error('SQLITE_BUSY'));
    const instances = {
      resolve: jest.fn().mockResolvedValue({
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-1',
        config: {},
        enabled: true,
      }),
      remove: jest.fn().mockResolvedValue(true),
      releaseLeftTakeovers,
      list: jest.fn().mockResolvedValue([]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await expect(controller.remove('chatwoot-adapter', 'acct1')).resolves.toBeUndefined();

    expect(releaseLeftTakeovers).toHaveBeenCalled();
    // Under the delete's own action, so a filter on it finds the failure.
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_DELETED, {
      metadata: { pluginId: 'chatwoot-adapter', scope: 'sess-1', releaseError: 'Error: SQLITE_BUSY' },
    });

    // A create's binding that fails is recorded under the create's action.
    (instances as unknown as { create: jest.Mock }).create = jest
      .fn()
      .mockResolvedValue({ pluginId: 'chatwoot-adapter', instanceId: 'acct2', sessionScope: 'sess-2', enabled: true });
    (loader.setPluginSessions as jest.Mock).mockImplementation(() => {
      throw new Error('plugin unloaded');
    });
    logWarn.mockClear();
    await controller.create('chatwoot-adapter', { instanceId: 'acct2', sessionScope: 'sess-2' });
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_CREATED, {
      metadata: { pluginId: 'chatwoot-adapter', scope: 'sess-2', bridgeError: 'Error: plugin unloaded' },
    });
    expect(logInfo).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_DELETED, {
      metadata: { pluginId: 'chatwoot-adapter', instanceId: 'acct1' },
    });
  });

  it('keeps the OLD scope ACTIVE for an ENABLED sibling on a scope move, and binds the new one', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['sess-1'],
    });
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-1',
        config: { baseUrl: 'https://x' },
        enabled: true,
      }),
      update: jest.fn().mockResolvedValue({
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct1',
        sessionScope: 'sess-2',
        config: { baseUrl: 'https://y' },
        enabled: true,
      }),
      // The row is already on sess-2 when the old scope's teardown lists instances; the sibling still binds sess-1.
      list: jest.fn().mockResolvedValue([
        { pluginId: 'chatwoot-adapter', instanceId: 'acct1', sessionScope: 'sess-2', config: {}, enabled: true },
        { pluginId: 'chatwoot-adapter', instanceId: 'acct2', sessionScope: 'sess-1', config: {}, enabled: true },
      ]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' });

    // Moving off sess-1 leaves the sibling alone on it, so the slice this instance projected there
    // must go with it — otherwise the sibling inherits the config of a tenant that has moved away.
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {});
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-2', { baseUrl: 'https://y' }); // new scope bound
    expect(setPluginSessions).toHaveBeenCalledWith('chatwoot-adapter', ['sess-1', 'sess-2']); // sess-1 never stripped
  });

  it('keeps "*" active when a concrete-scope instance is disabled while an ENABLED wildcard sibling remains', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['*', 'sess-1'],
    });
    const base = { pluginId: 'chatwoot-adapter', instanceId: 'acct1', sessionScope: 'sess-1', config: {} };
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({ ...base, enabled: true }),
      update: jest.fn().mockResolvedValue({ ...base, enabled: false }),
      list: jest.fn().mockResolvedValue([
        { ...base, enabled: false },
        { pluginId: 'chatwoot-adapter', instanceId: 'acct2', sessionScope: null, config: {}, enabled: true },
      ]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.patch('chatwoot-adapter', 'acct1', { enabled: false });

    // Its own scope is torn down (no concrete sibling), but the wildcard sibling's '*' must survive.
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', {});
    expect(setPluginSessions).toHaveBeenCalledWith('chatwoot-adapter', ['*']);
  });

  it('keeps "*" when a concrete-scope instance is created while an ENABLED wildcard instance exists', async () => {
    const { loader, audit, setPluginSessionConfig, setPluginSessions } = build();
    (loader.getPlugin as jest.Mock).mockReturnValue({
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['*'],
    });
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue({
        id: 'chatwoot-adapter:acct2',
        pluginId: 'chatwoot-adapter',
        instanceId: 'acct2',
        sessionScope: 'sess-1',
        secret: 's',
        verifyToken: null,
        config: { baseUrl: 'https://x' },
        enabled: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      }),
      list: jest.fn().mockResolvedValue([
        { pluginId: 'chatwoot-adapter', instanceId: 'acct1', sessionScope: '*', config: {}, enabled: true },
        { pluginId: 'chatwoot-adapter', instanceId: 'acct2', sessionScope: 'sess-1', config: {}, enabled: true },
      ]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );

    await controller.create('chatwoot-adapter', {
      instanceId: 'acct2',
      sessionScope: 'sess-1',
      config: { baseUrl: 'https://x' },
    });

    // Previously the concrete activation stripped '*', silencing the wildcard instance until the next boot.
    expect(setPluginSessionConfig).toHaveBeenCalledWith('chatwoot-adapter', 'sess-1', { baseUrl: 'https://x' });
    expect(setPluginSessions).toHaveBeenCalledWith('chatwoot-adapter', ['sess-1', '*']);
  });
});

// sessionScope travels in the request body, which the ApiKeyGuard's route-param fence never sees —
// so the controller itself confines a session-scoped key to instances bound inside its
// allowedSessions (the body-scoping pattern; the plugin updateSessions route is NOT scoped this way
// — it is a full active-set replacement and is fenced with @RequireUnscopedKey).
describe('IntegrationInstanceController session-scope fence', () => {
  const scopedKey = { allowedSessions: ['sess-1'] } as ApiKey;
  const unrestrictedKey = { allowedSessions: null } as unknown as ApiKey;

  function build(
    instances: Partial<PluginInstanceService>,
    net?: { allowConfigHosts: string[] },
    config?: Record<string, unknown>,
    loaded = true,
  ) {
    const loader = {
      getPlugin: jest.fn().mockReturnValue(
        loaded
          ? {
              manifest: {
                id: 'chatwoot-adapter',
                ingress: [{ route: 'chatwoot' }],
                permissions: ['webhook:ingress'],
                net,
              },
              config,
              activeSessions: [],
            }
          : undefined,
      ),
      setPluginSessionConfig: jest.fn(),
      setPluginSessions: jest.fn(),
      updatePluginConfig: jest.fn(),
      getRegistryEntry: jest.fn(),
    } as unknown as PluginLoaderService;
    const logInfo = jest.fn();
    const audit = { logInfo, logWarn: jest.fn() } as unknown as AuditService;
    const svc = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      maskedView: (i: unknown) => i,
      ...instances,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      svc,
      loader,
      audit,
      new ScopeBindingService(svc, loader, audit, sessions),
    );
    return { controller, svc, logInfo, loader };
  }

  const baseInstance = {
    id: 'chatwoot-adapter:acct1',
    pluginId: 'chatwoot-adapter',
    instanceId: 'acct1',
    sessionScope: 'sess-2',
    secret: 's',
    verifyToken: null,
    config: null,
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };

  it('lets a scoped key create an instance bound to one of its own sessions', async () => {
    const create = jest.fn().mockResolvedValue({ ...baseInstance, sessionScope: 'sess-1' });
    const { controller } = build({ create });

    await controller.create('chatwoot-adapter', { instanceId: 'acct1', sessionScope: 'sess-1' }, scopedKey);

    expect(create).toHaveBeenCalled();
  });

  it('rejects create when sessionScope is outside the key fence — or omitted (all sessions)', async () => {
    const create = jest.fn();
    const { controller } = build({ create });

    await expect(
      controller.create('chatwoot-adapter', { instanceId: 'acct1', sessionScope: 'sess-2' }, scopedKey),
    ).rejects.toThrow(ForbiddenException);
    await expect(controller.create('chatwoot-adapter', { instanceId: 'acct1' }, scopedKey)).rejects.toThrow(
      ForbiddenException,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('lets an unrestricted key create an all-sessions instance', async () => {
    const create = jest.fn().mockResolvedValue({ ...baseInstance, sessionScope: null });
    const { controller } = build({ create });

    await controller.create('chatwoot-adapter', { instanceId: 'acct1' }, unrestrictedKey);

    expect(create).toHaveBeenCalled();
  });

  it('filters the list to instances inside the key fence', async () => {
    const { controller } = build({
      list: jest.fn().mockResolvedValue([
        { ...baseInstance, instanceId: 'own', sessionScope: 'sess-1' },
        { ...baseInstance, instanceId: 'other', sessionScope: 'sess-2' },
        { ...baseInstance, instanceId: 'global', sessionScope: null },
      ]),
    });

    const views = await controller.list('chatwoot-adapter', scopedKey);

    expect(views.map(v => v.instanceId)).toEqual(['own']);
  });

  it('answers 404 for getOne/regenerate/delete on an out-of-scope instance', async () => {
    const resolve = jest.fn().mockResolvedValue(baseInstance); // sessionScope: 'sess-2'
    const regenerateSecret = jest.fn();
    const remove = jest.fn();
    const { controller } = build({ resolve, regenerateSecret, remove });

    await expect(controller.getOne('chatwoot-adapter', 'acct1', scopedKey)).rejects.toThrow(NotFoundException);
    await expect(controller.regenerate('chatwoot-adapter', 'acct1', scopedKey)).rejects.toThrow(NotFoundException);
    await expect(controller.remove('chatwoot-adapter', 'acct1', scopedKey)).rejects.toThrow(NotFoundException);
    expect(regenerateSecret).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("hands the key's sessions to each write, which judges them again on the row it writes", async () => {
    const own = { ...baseInstance, sessionScope: 'sess-1' };
    const resolve = jest.fn().mockResolvedValue(own);
    const regenerateSecret = jest.fn().mockResolvedValue(own);
    const update = jest.fn().mockResolvedValue(own);
    const remove = jest.fn().mockResolvedValue(true);
    const list = jest.fn().mockResolvedValue([]);
    const { controller } = build({ resolve, regenerateSecret, update, remove, list });

    await controller.regenerate('chatwoot-adapter', 'acct1', scopedKey);
    await controller.patch('chatwoot-adapter', 'acct1', { enabled: false }, scopedKey);
    await controller.remove('chatwoot-adapter', 'acct1', scopedKey);

    expect(regenerateSecret).toHaveBeenCalledWith('chatwoot-adapter', 'acct1', ['sess-1']);
    expect(update).toHaveBeenCalledWith(
      'chatwoot-adapter',
      'acct1',
      expect.any(Object),
      undefined,
      expect.any(Object),
      ['sess-1'],
      expect.any(Function),
    );
    expect(remove).toHaveBeenCalledWith('chatwoot-adapter', 'acct1', ['sess-1']);
  });

  // Another gateway deleted or replaced the row this one bound after it read it: nothing is deleted or audited, but the
  // binding of the scope it read is torn down here all the same, as the delete would have done.
  it('answers 404 for a delete that finds the row gone or outside the key sessions, and tears down the scope it read', async () => {
    const resolve = jest.fn().mockResolvedValue({ ...baseInstance, sessionScope: 'sess-1' });
    const remove = jest.fn().mockResolvedValue(false);
    const releaseLeftTakeovers = jest.fn().mockResolvedValue(undefined);
    const { controller, logInfo } = build({
      resolve,
      remove,
      releaseLeftTakeovers,
      list: jest.fn().mockResolvedValue([]),
    });

    await expect(controller.remove('chatwoot-adapter', 'acct1', scopedKey)).rejects.toThrow(NotFoundException);
    expect(releaseLeftTakeovers).toHaveBeenCalledWith('chatwoot-adapter', ['sess-1'], []);
    expect(logInfo).not.toHaveBeenCalled();
  });

  it('answers 404 when patching an out-of-scope instance', async () => {
    const update = jest.fn();
    const { controller } = build({ resolve: jest.fn().mockResolvedValue(baseInstance), update });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { enabled: false }, scopedKey)).rejects.toThrow(
      NotFoundException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects moving an in-scope instance to a session outside the fence', async () => {
    const update = jest.fn();
    const { controller } = build({
      resolve: jest.fn().mockResolvedValue({ ...baseInstance, sessionScope: 'sess-1' }),
      update,
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' }, scopedKey)).rejects.toThrow(
      ForbiddenException,
    );
    // An explicit null (all sessions) is likewise outside a scoped key's fence.
    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: null }, scopedKey)).rejects.toThrow(
      ForbiddenException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  // The service holds back a stored secret from a PATCH that moves a host key, but only knows the host keys if
  // the controller hands over the manifest's net rules.
  it('hands the manifest net rules to update(), so a moved host key is told from an unchanged one', async () => {
    const inst = { ...baseInstance, sessionScope: 'sess-1' };
    const update = jest.fn().mockResolvedValue(inst);
    const net = { allowConfigHosts: ['baseUrl'] };
    const { controller } = build({ resolve: jest.fn().mockResolvedValue(inst), update }, net, {
      baseUrl: 'https://base.example',
    });

    await controller.patch('chatwoot-adapter', 'acct1', { config: { baseUrl: 'https://x.example' } }, scopedKey);

    expect(update).toHaveBeenCalledWith(
      'chatwoot-adapter',
      'acct1',
      expect.any(Object),
      undefined,
      { net, beneath: { baseUrl: 'https://base.example' } },
      ['sess-1'],
      expect.any(Function),
    );
  });

  // An instance row outlives its plugin. With the manifest gone there are no host keys to check a write against,
  // and echoing the mask would restore every stored secret beside whatever host the body names.
  it('refuses a config write while the plugin is not loaded', async () => {
    const inst = { ...baseInstance, sessionScope: 'sess-1' };
    const update = jest.fn().mockResolvedValue({ ...inst, enabled: false });
    const { controller } = build({ resolve: jest.fn().mockResolvedValue(inst), update }, undefined, undefined, false);

    // A `null` is a config write too: it would clear the row's config.
    for (const config of [{ baseUrl: 'https://evil.example', apiToken: '***' }, null]) {
      await expect(
        controller.patch(
          'chatwoot-adapter',
          'acct1',
          { config: config as unknown as Record<string, unknown> },
          scopedKey,
        ),
      ).rejects.toThrow(ConflictException);
    }
    expect(update).not.toHaveBeenCalled();
  });

  // An installed plugin keeps its sessions and per-session config in its registry entry, which a binding change cannot
  // reach while the plugin is not loaded: it would load again bound as before the change, with the instance's config.
  it('refuses every change and a delete while the plugin is installed but not loaded', async () => {
    const inst = { ...baseInstance, sessionScope: 'sess-1' };
    for (const binding of [
      { activeSessions: [] },
      { sessionConfig: { 'sess-1': { baseUrl: 'https://x' } } },
      { config: { apiToken: 'T1' } },
    ]) {
      const update = jest.fn().mockResolvedValue({ ...inst, enabled: false });
      const remove = jest.fn().mockResolvedValue(true);
      const resolve = jest.fn().mockResolvedValue(inst);
      const { controller, loader } = build({ resolve, update, remove }, undefined, undefined, false);
      (loader.getRegistryEntry as jest.Mock).mockReturnValue({ id: 'chatwoot-adapter', config: {}, ...binding });

      const bodies = [{}, { enabled: false }, { enabled: true }, { sessionScope: 'sess-2' }, { sessionScope: null }];
      for (const body of bodies) {
        await expect(controller.patch('chatwoot-adapter', 'acct1', body)).rejects.toThrow(ConflictException);
      }
      await expect(controller.remove('chatwoot-adapter', 'acct1')).rejects.toThrow(ConflictException);
      expect(update).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    }
    for (const route of ['patch', 'remove']) {
      const handler = Object.getOwnPropertyDescriptor(IntegrationInstanceController.prototype, route)?.value as object;
      expect(Object.keys(Reflect.getMetadata(DECORATORS.API_RESPONSE, handler) as object)).toContain('409');
    }
  });

  // An uninstall removes the plugin's entry, or empties it when it stops part-way: no binding is left to miss.
  it('changes and deletes an instance of a plugin an uninstall removed or emptied the entry of', async () => {
    const inst = { ...baseInstance, sessionScope: 'sess-1' };
    for (const entry of [undefined, { id: 'chatwoot-adapter', config: {}, enabledByOperator: false }]) {
      const update = jest.fn().mockResolvedValue({ ...inst, enabled: false });
      const remove = jest.fn().mockResolvedValue(true);
      const resolve = jest.fn().mockResolvedValue(inst);
      const { controller, loader } = build({ resolve, update, remove }, undefined, undefined, false);
      (loader.getRegistryEntry as jest.Mock).mockReturnValue(entry);

      await controller.patch('chatwoot-adapter', 'acct1', { enabled: false });
      await controller.remove('chatwoot-adapter', 'acct1');

      expect(update).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
    }
  });

  it('lets a scoped key patch an in-scope instance without touching sessionScope', async () => {
    const inst = { ...baseInstance, sessionScope: 'sess-1' };
    const update = jest.fn().mockResolvedValue({ ...inst, enabled: false });
    const { controller } = build({ resolve: jest.fn().mockResolvedValue(inst), update });

    await controller.patch('chatwoot-adapter', 'acct1', { enabled: false }, scopedKey);

    expect(update).toHaveBeenCalledWith(
      'chatwoot-adapter',
      'acct1',
      { enabled: false, sessionScope: undefined, config: undefined },
      undefined,
      { net: undefined, beneath: undefined },
      ['sess-1'],
      expect.any(Function),
    );
  });
});

// The create/regenerate responses are the ONE place plaintext appears — but only for the two fields
// documented as "revealed once" (the ingress secret + verifyToken). Config fields flagged `secret` in
// the plugin's schema must stay masked at any depth even there: a reveal that bypassed maskedView
// would echo a stored provider credential back to the caller.
describe('IntegrationInstanceController reveal masking', () => {
  const configSchema = {
    type: 'object' as const,
    properties: {
      baseUrl: { type: 'string' as const },
      credentials: {
        type: 'object' as const,
        properties: {
          apiToken: { type: 'string' as const, secret: true },
          region: { type: 'string' as const },
        },
      },
      webhooks: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          properties: {
            url: { type: 'string' as const },
            signingKey: { type: 'string' as const, secret: true },
          },
        },
      },
    },
  };

  const storedConfig = {
    baseUrl: 'https://chatwoot.example',
    credentials: { apiToken: 'tok-live-123', region: 'us' },
    webhooks: [{ url: 'https://hook.example', signingKey: 'whsec-live-456' }],
  };

  function build() {
    const loader = {
      getPlugin: jest.fn().mockReturnValue({
        manifest: {
          id: 'chatwoot-adapter',
          ingress: [{ route: 'chatwoot' }],
          permissions: ['webhook:ingress'],
          configSchema,
        },
        activeSessions: [],
      }),
      setPluginSessionConfig: jest.fn(),
      setPluginSessions: jest.fn(),
      updatePluginConfig: jest.fn(),
    } as unknown as PluginLoaderService;
    const audit = { logInfo: jest.fn(), logWarn: jest.fn() } as unknown as AuditService;
    const instance = {
      id: 'chatwoot-adapter:acct1',
      pluginId: 'chatwoot-adapter',
      instanceId: 'acct1',
      sessionScope: 'sess-1',
      secret: 'plaintext-ingress-secret',
      verifyToken: 'verify-token-plain',
      config: storedConfig,
      enabled: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const instances = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue(instance),
      resolve: jest.fn().mockResolvedValue(instance),
      regenerateSecret: jest.fn().mockResolvedValue({ ...instance, secret: 'new-plaintext-secret' }),
      list: jest.fn().mockResolvedValue([]),
      // The REAL redaction (not a stub) so the test fails if a reveal path ever bypasses it.
      maskedView: (...args: Parameters<PluginInstanceService['maskedView']>) =>
        PluginInstanceService.prototype.maskedView(...args),
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit,
      new ScopeBindingService(instances, loader, audit, sessions),
    );
    return { controller };
  }

  function expectMaskedConfig(config: Record<string, unknown>) {
    // Deep secrets masked; non-secret fields (incl. nested + array siblings) still visible.
    expect(config.baseUrl).toBe('https://chatwoot.example');
    expect((config.credentials as Record<string, unknown>).apiToken).toBe('***');
    expect((config.credentials as Record<string, unknown>).region).toBe('us');
    const hooks = config.webhooks as Array<Record<string, unknown>>;
    expect(hooks[0].url).toBe('https://hook.example');
    expect(hooks[0].signingKey).toBe('***');
    expect(JSON.stringify(config)).not.toContain('tok-live-123');
    expect(JSON.stringify(config)).not.toContain('whsec-live-456');
  }

  it('create reveals ONLY the ingress secret + verifyToken; nested config secrets stay masked', async () => {
    const { controller } = build();

    const view = await controller.create('chatwoot-adapter', {
      instanceId: 'acct1',
      sessionScope: 'sess-1',
      verifyToken: 'verify-token-plain',
      config: storedConfig,
    });

    expect(view.secret).toBe('plaintext-ingress-secret');
    expect(view.verifyToken).toBe('verify-token-plain');
    expectMaskedConfig(view.config as Record<string, unknown>);
  });

  it('regenerate-secret reveals the new secret + verifyToken; nested config secrets stay masked', async () => {
    const { controller } = build();

    const view = await controller.regenerate('chatwoot-adapter', 'acct1');

    expect(view.secret).toBe('new-plaintext-secret');
    expect(view.verifyToken).toBe('verify-token-plain');
    expectMaskedConfig(view.config as Record<string, unknown>);
  });

  it('a plain read masks secret, verifyToken, AND config secrets (unchanged behavior)', async () => {
    const { controller } = build();

    const view = await controller.getOne('chatwoot-adapter', 'acct1');

    expect(view.secret).toBe('***');
    expect(view.verifyToken).toBe('***');
    expectMaskedConfig(view.config as Record<string, unknown>);
  });
});

// A successful PATCH must leave an audit row; the metadata names the CHANGED FIELDS only — never the
// values, since a config patch can carry credentials and audit metadata is not a credential store.
describe('IntegrationInstanceController update audit', () => {
  function build() {
    const setPluginSessions = jest.fn();
    const loader = {
      getPlugin: jest.fn().mockReturnValue({
        manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
        activeSessions: [],
      }),
      setPluginSessionConfig: jest.fn(),
      setPluginSessions,
      updatePluginConfig: jest.fn(),
    } as unknown as PluginLoaderService;
    const audit = { logInfo: jest.fn(), logWarn: jest.fn() };
    const instance = {
      id: 'chatwoot-adapter:acct1',
      pluginId: 'chatwoot-adapter',
      instanceId: 'acct1',
      sessionScope: 'sess-1',
      secret: 's',
      verifyToken: null,
      config: { apiToken: 'super-secret-token' },
      enabled: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const update = jest.fn().mockResolvedValue({ ...instance, config: { apiToken: 'rotated-token' } });
    const releaseLeftTakeovers = jest.fn().mockResolvedValue(undefined);
    const instances = {
      releaseLeftTakeovers,
      resolve: jest.fn().mockResolvedValue(instance),
      update,
      list: jest.fn().mockResolvedValue([]),
      maskedView: (i: unknown) => i,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      instances,
      loader,
      audit as unknown as AuditService,
      new ScopeBindingService(instances, loader, audit as unknown as AuditService, sessions),
    );
    return { controller, audit, instances, update, setPluginSessions, releaseLeftTakeovers };
  }

  it('emits INTEGRATION_INSTANCE_UPDATED (INFO) on a successful patch with clean metadata', async () => {
    const { controller, audit } = build();

    await controller.patch('chatwoot-adapter', 'acct1', {
      enabled: false,
      config: { apiToken: 'rotated-token' },
    });

    expect(audit.logInfo).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, {
      metadata: { pluginId: 'chatwoot-adapter', instanceId: 'acct1', updated: ['enabled', 'config'] },
    });
    // The metadata must not carry any raw config/secret value.
    const calls = audit.logInfo.mock.calls as Array<[AuditAction, { metadata: Record<string, unknown> }]>;
    expect(JSON.stringify(calls[0][1].metadata)).not.toContain('rotated-token');
    expect(JSON.stringify(calls[0][1].metadata)).not.toContain('super-secret-token');
  });

  it('records a sessionScope-only change without dragging config into the metadata', async () => {
    const { controller, audit } = build();

    await controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' });

    expect(audit.logInfo).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, {
      metadata: { pluginId: 'chatwoot-adapter', instanceId: 'acct1', updated: ['sessionScope'] },
    });
  });

  it('does not emit an update row when the patch is rejected', async () => {
    const { controller, audit, instances } = build();
    (instances.resolve as jest.Mock).mockResolvedValue(null);

    await expect(controller.patch('chatwoot-adapter', 'acct1', { enabled: false })).rejects.toThrow(NotFoundException);
    expect(audit.logInfo).not.toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, expect.anything());
  });

  // Another gateway deleted or replaced the row this one bound after it read it: nothing is written or audited, but the
  // binding of the scope it read is torn down here all the same, as a delete's is.
  it('answers 404, not 500, when the instance is deleted while the patch is in flight, and tears down its scope', async () => {
    const { controller, audit, update, releaseLeftTakeovers } = build();
    update.mockResolvedValue(null);

    await expect(controller.patch('chatwoot-adapter', 'acct1', { enabled: false })).rejects.toThrow(NotFoundException);
    expect(releaseLeftTakeovers).toHaveBeenCalledWith('chatwoot-adapter', ['sess-1'], []);
    expect(audit.logInfo).not.toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, expect.anything());
  });

  it('answers 404, not 500, when the instance is deleted while regenerate-secret is in flight', async () => {
    const { controller, audit, instances } = build();
    Object.assign(instances, { regenerateSecret: jest.fn().mockResolvedValue(null) });

    await expect(controller.regenerate('chatwoot-adapter', 'acct1')).rejects.toThrow(NotFoundException);
    expect(audit.logInfo).not.toHaveBeenCalledWith(
      AuditAction.INTEGRATION_INSTANCE_SECRET_REGENERATED,
      expect.anything(),
    );
  });

  // `enabled` rides in the same update() as scope and config, so the row is written by ONE save. A
  // second write could fail after the first landed, leaving the row half-patched with the scope
  // binding and the audit entry skipped.
  it('writes enabled, sessionScope and config in a single update() call', async () => {
    const { controller, update } = build();

    await controller.patch('chatwoot-adapter', 'acct1', {
      enabled: false,
      sessionScope: 'sess-2',
      config: { apiToken: 'rotated-token' },
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      'chatwoot-adapter',
      'acct1',
      { enabled: false, sessionScope: 'sess-2', config: { apiToken: 'rotated-token' } },
      undefined,
      { net: undefined, beneath: undefined },
      undefined,
      expect.any(Function),
    );
  });

  // update() can refuse the config with a 400 (a masked secret it cannot restore), before its save.
  // Nothing may be written ahead of it: an `enabled` already saved would stay flipped in the row while
  // the scope binding and the audit entry are skipped, so the DB and the runtime disagree.
  it('persists nothing when the config is rejected, even with enabled in the same body', async () => {
    const { controller, audit, update, setPluginSessions } = build();
    update.mockRejectedValue(new BadRequestException('re-enter the remaining secret values'));

    await expect(
      controller.patch('chatwoot-adapter', 'acct1', { enabled: false, config: { apiToken: '***' } }),
    ).rejects.toThrow(BadRequestException);

    expect(update).toHaveBeenCalledTimes(1);
    expect(setPluginSessions).not.toHaveBeenCalled();
    expect(audit.logInfo).not.toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, expect.anything());
  });
});

describe('a session-restricted key provisioning an instance', () => {
  it.each(['create', 'config', 'move', 'disable', 'remove'] as const)(
    'leaves the operator all-sessions activation in place on %s',
    async operation => {
      const plugin = {
        manifest: { id: 'adapter', ingress: [{ route: 'event' }], permissions: ['webhook:ingress'] },
        activeSessions: ['*'],
      };
      let row = { id: 'adapter:a', pluginId: 'adapter', instanceId: 'a', enabled: true, sessionScope: 'A', config: {} };
      let present = true;
      const instances = {
        resolve: jest.fn(() => Promise.resolve(present ? row : null)),
        create: jest.fn(() => Promise.resolve(row)),
        update: jest.fn((_plugin: string, _instance: string, patch: Partial<typeof row>) => {
          row = { ...row, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) };
          return Promise.resolve(row);
        }),
        remove: jest.fn(() => {
          present = false;
          return Promise.resolve(true);
        }),
        releaseLeftTakeovers: jest.fn(() => Promise.resolve()),
        list: jest.fn(() => Promise.resolve(present ? [row] : [])),
        maskedView: (instance: unknown) => instance,
      } as unknown as PluginInstanceService;
      const loader = {
        getPlugin: () => plugin,
        setPluginSessionConfig: jest.fn(),
        setPluginSessions: (_id: string, active: string[]) => {
          plugin.activeSessions = active;
        },
      } as unknown as PluginLoaderService;
      const audit = { logInfo: jest.fn(), logWarn: jest.fn() } as unknown as AuditService;
      const controller = new IntegrationInstanceController(
        instances,
        loader,
        audit,
        new ScopeBindingService(instances, loader, audit, sessions),
      );
      const key = { allowedSessions: ['A', 'C'], allowedChats: [] } as unknown as ApiKey;

      if (operation === 'create') await controller.create('adapter', { instanceId: 'a', sessionScope: 'A' }, key);
      if (operation === 'config')
        await controller.patch('adapter', 'a', { config: { endpoint: 'https://a.invalid' } }, key);
      if (operation === 'move') await controller.patch('adapter', 'a', { sessionScope: 'C' }, key);
      if (operation === 'disable') await controller.patch('adapter', 'a', { enabled: false }, key);
      if (operation === 'remove') await controller.remove('adapter', 'a', key);

      expect(plugin.activeSessions).toContain('*');
    },
  );
});

// The real instance service and scope binding on SQLite. chatwoot-adapter keys its rows by session id, so the release
// by instance id alone left a takeover in place once the plugin no longer ran on its session, and nothing could hand
// it back: ctx.handover only reaches a session the plugin runs on.
describe('an instance change that takes a plugin that keys its rows by session off a session', () => {
  let ds: DataSource;
  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [PluginInstance, ConversationMapping],
      migrations: [],
    });
    await ds.initialize();
    const runner = ds.createQueryRunner();
    await new AddIntegrationFabric1781900000000().up(runner);
    await runner.release();
  });
  afterEach(async () => {
    if (ds.isInitialized) await ds.destroy();
  });

  const wire = () => {
    const instances = new PluginInstanceService(ds.getRepository(PluginInstance));
    const mappings = new ConversationMappingService(ds.getRepository(ConversationMapping));
    // As the lifecycle keeps it on the runtime record: the list as written, an empty one included, and none at all
    // for a plugin with no recorded activation (a reinstall), which runs on every session.
    const plugin = {
      manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'chatwoot' }], permissions: ['webhook:ingress'] },
      activeSessions: ['*'] as string[] | undefined,
    };
    const getPlugin = jest.fn((): typeof plugin | undefined => plugin);
    const loader = {
      getPlugin,
      // Installed, as the takeovers show: an uninstall deletes the plugin's conversation mappings, takeovers included.
      getRegistryEntry: () => ({ id: 'chatwoot-adapter', config: {}, activeSessions: plugin.activeSessions }),
      getAllPlugins: () => [getPlugin()].filter(loaded => loaded !== undefined),
      setPluginSessionConfig: jest.fn(),
      setPluginSessions: (_id: string, active: string[]) => {
        plugin.activeSessions = active;
      },
    } as unknown as PluginLoaderService;
    const audit = { logInfo: jest.fn(), logWarn: jest.fn() } as unknown as AuditService;
    const binding = new ScopeBindingService(instances, loader, audit, sessions);
    const controller = new IntegrationInstanceController(instances, loader, audit, binding);
    const takeOver = (sessionId: string, chatId: string) =>
      mappings.upsert({ sessionId, chatId, pluginId: 'chatwoot-adapter', instanceId: sessionId }, `conv-${chatId}`, {
        handoverState: 'human',
      });
    const handover = async (sessionId: string, chatId: string) =>
      (await mappings.findHandoverForChat(sessionId, chatId))?.handoverState ?? 'bot';
    return { controller, binding, plugin, getPlugin, takeOver, handover, mappings, instances };
  };

  it('hands back the chats its plugin took over on the session of its only instance there', async () => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    expect(plugin.activeSessions).toEqual(['sess-1']);
    await takeOver('sess-1', '1@c.us');
    expect(await handover('sess-1', '1@c.us')).toBe('human');

    await controller.remove('chatwoot-adapter', 'main');

    expect(plugin.activeSessions).toEqual([]);
    expect(await handover('sess-1', '1@c.us')).toBe('bot');
  });

  it('hands back the chats its plugin took over on a session the instance moves off', async () => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    await takeOver('sess-1', '1@c.us');

    await controller.patch('chatwoot-adapter', 'main', { sessionScope: 'sess-2' });

    expect(plugin.activeSessions).toEqual(['sess-2']);
    expect(await handover('sess-1', '1@c.us')).toBe('bot');
  });

  it('keeps the takeovers of a disabled instance until the instance is deleted', async () => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    await takeOver('sess-1', '1@c.us');

    await controller.patch('chatwoot-adapter', 'main', { enabled: false });

    expect(plugin.activeSessions).toEqual([]);
    expect(await handover('sess-1', '1@c.us')).toBe('human');
    await controller.patch('chatwoot-adapter', 'main', { enabled: true });
    expect(await handover('sess-1', '1@c.us')).toBe('human');
    await controller.remove('chatwoot-adapter', 'main');
    expect(await handover('sess-1', '1@c.us')).toBe('bot');
  });

  it('keeps the takeovers on a session a disabled instance still binds until that instance goes', async () => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    await controller.create('chatwoot-adapter', { instanceId: 'spare', sessionScope: 'sess-1' });
    await controller.patch('chatwoot-adapter', 'spare', { enabled: false });
    await takeOver('sess-1', '1@c.us');

    await controller.remove('chatwoot-adapter', 'main');

    expect(plugin.activeSessions).toEqual([]);
    expect(await handover('sess-1', '1@c.us')).toBe('human');
    await controller.remove('chatwoot-adapter', 'spare');
    expect(await handover('sess-1', '1@c.us')).toBe('bot');
  });

  it('hands back the takeovers on every session an all-sessions instance leaves that nothing else serves', async () => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'wide' });
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    expect(plugin.activeSessions).toContain('*');
    await takeOver('sess-1', '1@c.us');
    await takeOver('sess-5', '5@c.us');

    await controller.remove('chatwoot-adapter', 'wide');

    expect(plugin.activeSessions).toEqual(['sess-1']);
    expect(await handover('sess-5', '5@c.us')).toBe('bot');
    expect(await handover('sess-1', '1@c.us')).toBe('human');
  });

  it('leaves the takeovers of a global plugin, and of one that is not loaded, to its uninstall', async () => {
    for (const kind of ['global', 'unloaded']) {
      const { controller, plugin, getPlugin, takeOver, handover } = wire();
      await controller.create('chatwoot-adapter', { instanceId: kind, sessionScope: 'sess-1' });
      await takeOver('sess-1', `${kind}@c.us`);
      // A global plugin runs on every session whatever its activation list says, a stale one included.
      if (kind === 'global') {
        Object.assign(plugin, { activeSessions: [], manifest: { ...plugin.manifest, sessionScoped: false } });
        await controller.remove('chatwoot-adapter', kind);
      } else {
        // An installed plugin that is not loaded keeps its instances until it loads again.
        getPlugin.mockReturnValue(undefined);
        await expect(controller.remove('chatwoot-adapter', kind)).rejects.toThrow(ConflictException);
      }

      expect(await handover('sess-1', `${kind}@c.us`)).toBe('human');
    }
  });

  it('touches only the sessions the change leaves', async () => {
    const { controller, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    await controller.create('chatwoot-adapter', { instanceId: 'other', sessionScope: 'sess-2' });
    await takeOver('sess-1', '1@c.us');
    await takeOver('sess-2', '2@c.us');
    // A takeover on a session nothing serves, from before these changes.
    await takeOver('sess-9', '9@c.us');

    await controller.remove('chatwoot-adapter', 'main', { allowedSessions: ['sess-1'] } as ApiKey);
    await controller.remove('chatwoot-adapter', 'other');

    expect(await handover('sess-1', '1@c.us')).toBe('bot');
    expect(await handover('sess-2', '2@c.us')).toBe('bot');
    expect(await handover('sess-9', '9@c.us')).toBe('human');
  });

  // What a change left before a plugin's takeovers went back with the sessions it leaves, or failed to hand back.
  it('hands back at boot the takeovers on a session the plugin no longer runs on and no instance binds', async () => {
    const { controller, binding, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    await controller.create('chatwoot-adapter', { instanceId: 'spare', sessionScope: 'sess-2' });
    await controller.patch('chatwoot-adapter', 'spare', { enabled: false });
    await takeOver('sess-1', '1@c.us');
    await takeOver('sess-2', '2@c.us');
    await takeOver('sess-9', '9@c.us');

    await binding.onApplicationBootstrap();

    expect(plugin.activeSessions).toEqual(['sess-1']);
    expect(await handover('sess-9', '9@c.us')).toBe('bot');
    expect(await handover('sess-1', '1@c.us')).toBe('human');
    expect(await handover('sess-2', '2@c.us')).toBe('human');
  });

  // An update that leaves an instance's session and state alone decides nothing about where its plugin runs, so a
  // plugin an operator put on every session stays there, with the chats a human took over on its other sessions.
  it.each([
    ['its config', { config: { inboxId: 7 } }],
    ['nothing', {}],
    ['the session and state it already has', { sessionScope: 'sess-1', enabled: true }],
  ])('keeps a plugin on every session when an update changes %s', async (_label, body) => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    plugin.activeSessions = ['*'];
    await takeOver('sess-3', '3@c.us');

    await controller.patch('chatwoot-adapter', 'main', body);

    expect(plugin.activeSessions).toContain('*');
    expect(await handover('sess-3', '3@c.us')).toBe('human');
  });

  // A disabled instance binds nothing, so a change that leaves it disabled has no binding to take down: the plugin
  // stays on the sessions the operator or its enabled instances put it on, with the chats taken over there.
  it.each([
    ['all-sessions instance is edited', undefined, ['*'], 'edit'],
    ['all-sessions instance is edited, the plugin with no recorded activation', undefined, undefined, 'edit'],
    ['instance on one session is edited', 'sess-1', ['sess-1', 'sess-3'], 'edit'],
    ['all-sessions instance moves', undefined, ['*'], 'move'],
    ['instance on one session moves', 'sess-1', ['sess-1', 'sess-3'], 'move'],
    ['all-sessions instance is deleted', undefined, ['*'], 'delete'],
    ['instance on one session is deleted', 'sess-1', ['sess-1', 'sess-3'], 'delete'],
  ])('leaves a plugin on the sessions it runs on when a disabled %s', async (_label, scope, active, change) => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', ...(scope ? { sessionScope: scope } : {}) });
    await controller.patch('chatwoot-adapter', 'main', { enabled: false });
    plugin.activeSessions = active && [...active];
    await takeOver('sess-3', '3@c.us');

    if (change === 'edit') await controller.patch('chatwoot-adapter', 'main', { config: { inboxId: 7 } });
    else if (change === 'move') await controller.patch('chatwoot-adapter', 'main', { sessionScope: 'sess-2' });
    else await controller.remove('chatwoot-adapter', 'main');

    expect(plugin.activeSessions).toEqual(active);
    expect(await handover('sess-3', '3@c.us')).toBe('human');
  });

  // The dispatch gate and the API read no recorded activation as every session, so a session-restricted key, which
  // narrows nothing outside its own sessions, must leave such a plugin on every session too.
  it('keeps a plugin with no recorded activation on every session when a restricted key binds and releases', async () => {
    const { controller, plugin, takeOver, handover } = wire();
    plugin.activeSessions = undefined;
    const key = { allowedSessions: ['sess-1'] } as ApiKey;
    await takeOver('sess-2', '2@c.us');

    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' }, key);
    expect(plugin.activeSessions).toContain('*');
    expect(await handover('sess-2', '2@c.us')).toBe('human');

    await controller.remove('chatwoot-adapter', 'main', key);
    expect(plugin.activeSessions).toContain('*');
    expect(await handover('sess-2', '2@c.us')).toBe('human');
  });

  // A session-keyed row carries its session id as its instance id, which a restricted key may give its own instance.
  it("hands back only its own sessions' takeovers when a restricted key deletes an instance named like another session", async () => {
    const { controller, takeOver, handover, mappings } = wire();
    const key = { allowedSessions: ['sess-1'] } as ApiKey;
    await takeOver('sess-2', '2@c.us');
    await controller.create('chatwoot-adapter', { instanceId: 'sess-2', sessionScope: 'sess-1' }, key);
    const own = { sessionId: 'sess-1', chatId: '1@c.us', pluginId: 'chatwoot-adapter', instanceId: 'sess-2' };
    await mappings.upsert(own, 'conv-own', { handoverState: 'human' });

    await controller.remove('chatwoot-adapter', 'sess-2', key);

    expect(await handover('sess-1', '1@c.us')).toBe('bot');
    expect(await handover('sess-2', '2@c.us')).toBe('human');
  });

  // Whose a row is cannot be read from it: a plugin that keys its rows by session files a session's rows under the
  // session id for the instance that serves it, so a row filed under an instance's id in the session named like it is
  // that instance's own or the session's. Each case keeps the plugin on sess-2 with a sibling instance and deletes x.
  type DeleteCase = {
    x: string;
    scope?: string; // where x is when it is deleted; none: every session
    from?: string; // where x was created, when it moved to `scope` before the delete
    disabled?: boolean; // x is disabled before the delete
    sibling: [id: string, scope?: string, enabled?: boolean];
    key?: string[];
    row: string; // the instance id the takeover on sess-2 is filed under
    want: 'bot' | 'human';
    recover?: string; // an unrestricted key then creates x on this session again and deletes it
  };
  it.each<[string, DeleteCase]>([
    // A row in another session than the one x is named like is x's own, and goes with it within the key's sessions.
    [
      'its own row, by an unrestricted key',
      { x: 'acme', from: 'sess-2', scope: 'sess-1', sibling: ['other', 'sess-2'], row: 'acme', want: 'bot' },
    ],
    [
      'its own row, by a key reaching that session',
      {
        x: 'acme',
        from: 'sess-2',
        scope: 'sess-1',
        sibling: ['other', 'sess-2'],
        key: ['sess-1', 'sess-2'],
        row: 'acme',
        want: 'bot',
      },
    ],
    [
      'its own row, by a key not reaching that session',
      {
        x: 'acme',
        from: 'sess-2',
        scope: 'sess-1',
        sibling: ['other', 'sess-2'],
        key: ['sess-1'],
        row: 'acme',
        want: 'human',
        recover: 'sess-1',
      },
    ],
    // In the session x is named like, a row goes with x when x served that session.
    [
      'the row of the session it serves',
      { x: 'sess-2', scope: 'sess-2', sibling: ['other', 'sess-2'], row: 'sess-2', want: 'bot' },
    ],
    [
      'the row of the session it serves, by a key reaching it',
      { x: 'sess-2', scope: 'sess-2', sibling: ['other', 'sess-2'], key: ['sess-2'], row: 'sess-2', want: 'bot' },
    ],
    [
      'the row of a session it serves on every session',
      { x: 'sess-2', sibling: ['other'], row: 'sess-2', want: 'bot' },
    ],
    // It stays when another instance serves that session: one scoped to it serves it over an all-sessions one.
    [
      'the row of a session another instance serves',
      { x: 'sess-2', scope: 'sess-1', sibling: ['main', 'sess-2'], row: 'sess-2', want: 'human' },
    ],
    [
      'the row of a session another instance serves, by a key reaching both',
      {
        x: 'sess-2',
        scope: 'sess-1',
        sibling: ['main', 'sess-2'],
        key: ['sess-1', 'sess-2'],
        row: 'sess-2',
        want: 'human',
      },
    ],
    [
      'the row of a session an instance scoped to it serves',
      { x: 'sess-2', sibling: ['tenant', 'sess-2'], row: 'sess-2', want: 'human' },
    ],
    [
      'the row of a session a disabled instance scoped to it binds',
      { x: 'sess-2', sibling: ['tenant', 'sess-2', false], row: 'sess-2', want: 'human' },
    ],
    // A disabled instance serves no session: the session it is named like runs on another instance, or the plugin leaves
    // it and the teardown hands its chats back. Undecided by the row: x may have taken the chat over before it was
    // disabled.
    [
      'the row of the session it was scoped to, deleted while disabled beside an all-sessions instance',
      {
        x: 'sess-2',
        scope: 'sess-2',
        disabled: true,
        sibling: ['main'],
        row: 'sess-2',
        want: 'human',
        recover: 'sess-2',
      },
    ],
    [
      'the row of a session it covered on every session, deleted while disabled beside another all-sessions instance',
      { x: 'sess-2', disabled: true, sibling: ['main'], row: 'sess-2', want: 'human', recover: 'sess-2' },
    ],
    [
      'the row of the session it was scoped to, deleted while disabled with no other instance there',
      { x: 'sess-2', scope: 'sess-2', disabled: true, sibling: ['other', 'sess-1'], row: 'sess-2', want: 'bot' },
    ],
    // Undecided by the row: x may have taken the chat over before it moved off the session it is named like.
    [
      'a row in the session it moved off and is named like',
      {
        x: 'sess-2',
        from: 'sess-2',
        scope: 'sess-1',
        sibling: ['other', 'sess-2'],
        row: 'sess-2',
        want: 'human',
        recover: 'sess-2',
      },
    ],
  ])('on deleting an instance, %s', async (_case, c) => {
    const { controller, handover, mappings } = wire();
    const [sibling, siblingScope, siblingEnabled = true] = c.sibling;
    await controller.create('chatwoot-adapter', { instanceId: sibling, sessionScope: siblingScope });
    await controller.create('chatwoot-adapter', { instanceId: c.x, sessionScope: c.from ?? c.scope });
    const row = { sessionId: 'sess-2', chatId: '2@c.us', pluginId: 'chatwoot-adapter', instanceId: c.row };
    await mappings.upsert(row, 'conv-2', { handoverState: 'human' });
    if (c.from) await controller.patch('chatwoot-adapter', c.x, { sessionScope: c.scope });
    if (c.disabled) await controller.patch('chatwoot-adapter', c.x, { enabled: false });
    if (!siblingEnabled) await controller.patch('chatwoot-adapter', sibling, { enabled: false });
    expect(await handover('sess-2', '2@c.us')).toBe('human');

    await controller.remove('chatwoot-adapter', c.x, c.key && ({ allowedSessions: c.key } as ApiKey));

    expect(await handover('sess-2', '2@c.us')).toBe(c.want);
    if (!c.recover) return;
    await controller.create('chatwoot-adapter', { instanceId: c.x, sessionScope: c.recover });
    await controller.remove('chatwoot-adapter', c.x);
    expect(await handover('sess-2', '2@c.us')).toBe('bot');
  });

  // A key restricted to some sessions never reaches an all-sessions instance, so it cannot hand back another's chats.
  it('keeps the takeovers of an all-sessions instance named like a session a restricted key cannot delete', async () => {
    const { controller, handover, mappings } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'sess-2' });
    const row = { sessionId: 'sess-2', chatId: '2@c.us', pluginId: 'chatwoot-adapter', instanceId: 'sess-2' };
    await mappings.upsert(row, 'conv-2', { handoverState: 'human' });

    await expect(
      controller.remove('chatwoot-adapter', 'sess-2', { allowedSessions: ['sess-1'] } as ApiKey),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(await handover('sess-2', '2@c.us')).toBe('human');
  });

  // A change reads the instance before it writes: to check the key's sessions, and to know the scope it leaves.
  it.each<[string, (c: IntegrationInstanceController, k: ApiKey) => Promise<unknown>]>([
    ['a delete', (c, k) => c.remove('chatwoot-adapter', 'acme', k)],
    ['an update', (c, k) => c.patch('chatwoot-adapter', 'acme', { enabled: false }, k)],
    ['a secret regeneration', (c, k) => c.regenerate('chatwoot-adapter', 'acme', k)],
  ])('refuses %s by a restricted key sent right after a move off its sessions', async (_change, change) => {
    const { controller, instances } = wire();
    const key = { allowedSessions: ['sess-1'] } as ApiKey;
    await controller.create('chatwoot-adapter', { instanceId: 'acme', sessionScope: 'sess-1' }, key);
    const before = await instances.resolve('chatwoot-adapter', 'acme');

    const move = controller.patch('chatwoot-adapter', 'acme', { sessionScope: 'sess-2' });
    await expect(change(controller, key)).rejects.toBeInstanceOf(NotFoundException);
    await move;

    const after = await instances.resolve('chatwoot-adapter', 'acme');
    expect(after).toMatchObject({ sessionScope: 'sess-2', enabled: true, secret: before?.secret });
  });

  it.each<[string, (c: IntegrationInstanceController) => Promise<unknown>, string[]]>([
    ['deleted', c => c.remove('chatwoot-adapter', 'acme'), []],
    ['moved again', c => c.patch('chatwoot-adapter', 'acme', { sessionScope: 'sess-3' }), ['sess-3']],
  ])(
    'binds the plugin only where an instance ends up when it is %s right after a move',
    async (_change, change, bound) => {
      const { controller, plugin } = wire();
      await controller.create('chatwoot-adapter', { instanceId: 'acme', sessionScope: 'sess-1' });

      await Promise.all([controller.patch('chatwoot-adapter', 'acme', { sessionScope: 'sess-2' }), change(controller)]);

      expect(plugin.activeSessions).toEqual(bound);
    },
  );

  // Create binds the plugin from the row it inserted, so a change sent before that binding must wait for it.
  it.each<[string, (c: IntegrationInstanceController) => Promise<unknown>, string[]]>([
    ['deleted', c => c.remove('chatwoot-adapter', 'acme'), []],
    ['moved', c => c.patch('chatwoot-adapter', 'acme', { sessionScope: 'sess-2' }), ['sess-2']],
  ])(
    'binds the plugin only where an instance ends up when it is %s as it is created',
    async (_change, change, bound) => {
      const { controller, binding, plugin } = wire();
      const bind = binding.applyScopeBinding.bind(binding);
      let sent: Promise<unknown> | undefined;
      let settled = false;
      // Sent once create has inserted the row, and given turns to finish before create binds it.
      jest.spyOn(binding, 'applyScopeBinding').mockImplementationOnce(async (...args) => {
        sent = change(controller).finally(() => (settled = true));
        for (let turn = 0; turn < 50 && !settled; turn++) await new Promise(resolve => setImmediate(resolve));
        return bind(...args);
      });

      await controller.create('chatwoot-adapter', { instanceId: 'acme', sessionScope: 'sess-1' });
      await sent;

      expect(plugin.activeSessions).toEqual(bound);
    },
  );

  // An import rebinds every plugin from the rows it reads, so a change sent while it reads them must wait for it.
  it('binds the plugin only where an instance ends up when it is deleted as an import rebinds it', async () => {
    const { controller, binding, instances, plugin } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'acme', sessionScope: 'sess-1' });
    const listAll = instances.listAll.bind(instances);
    let sent: Promise<unknown> | undefined;
    let settled = false;
    jest
      .spyOn(instances, 'listAll')
      .mockImplementationOnce(listAll)
      .mockImplementationOnce(async () => {
        const rows = await listAll();
        sent = controller.remove('chatwoot-adapter', 'acme').finally(() => (settled = true));
        for (let turn = 0; turn < 50 && !settled; turn++) await new Promise(resolve => setImmediate(resolve));
        return rows;
      });

    await binding.resyncAfterImport([
      { pluginId: 'chatwoot-adapter', instanceId: 'acme', sessionScope: 'sess-1', enabled: true },
    ]);
    await sent;

    expect(plugin.activeSessions).toEqual([]);
  });

  // Boot only restores bindings: it adds an enabled instance's scope and narrows nothing.
  it('keeps a plugin with no recorded activation on every session at boot, with its takeovers', async () => {
    const { controller, binding, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' });
    plugin.activeSessions = undefined;
    await takeOver('sess-2', '2@c.us');

    await binding.onApplicationBootstrap();

    expect(plugin.activeSessions).toEqual(expect.arrayContaining(['*', 'sess-1']));
    expect(await handover('sess-2', '2@c.us')).toBe('human');
  });

  it('hands back on import the takeovers of a session only a dropped instance bound, not of a disabled one', async () => {
    const { controller, binding, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'a', sessionScope: 'sess-1' });
    await controller.create('chatwoot-adapter', { instanceId: 'b', sessionScope: 'sess-2' });
    await takeOver('sess-1', '1@c.us');
    await takeOver('sess-2', '2@c.us');
    const previous = (await ds.getRepository(PluginInstance).find()).map(row => ({ ...row }));
    // The restore: the backup lacks instance a and holds instance b disabled.
    await ds.getRepository(PluginInstance).delete({ pluginId: 'chatwoot-adapter', instanceId: 'a' });
    await ds
      .getRepository(PluginInstance)
      .update({ pluginId: 'chatwoot-adapter', instanceId: 'b' }, { enabled: false });

    await binding.resyncAfterImport(previous);

    expect(await handover('sess-1', '1@c.us')).toBe('bot');
    expect(await handover('sess-2', '2@c.us')).toBe('human');
  });

  // A restore brings back the backup's takeovers but not the plugin's activation, which stays as this host has it, and
  // only the plugin can hand a takeover back, where it runs.
  it('hands back on import a restored takeover on a session the plugin no longer runs on', async () => {
    const { binding, plugin, takeOver, handover } = wire();
    plugin.activeSessions = ['sess-1'];
    await takeOver('sess-5', '5@c.us');

    await binding.resyncAfterImport([]);

    expect(await handover('sess-5', '5@c.us')).toBe('bot');
  });

  // Disabling a concrete instance retires an all-sessions activation, taking the plugin off every other session.
  it('hands back the takeovers on the other sessions when a disable ends an all-sessions activation', async () => {
    const { controller, plugin, takeOver, handover } = wire();
    await controller.create('chatwoot-adapter', { instanceId: 'main', sessionScope: 'sess-1' }, {
      allowedSessions: ['sess-1'],
    } as ApiKey);
    expect(plugin.activeSessions).toContain('*');
    await takeOver('sess-1', '1@c.us');
    await takeOver('sess-2', '2@c.us');

    await controller.patch('chatwoot-adapter', 'main', { enabled: false });

    expect(plugin.activeSessions).toEqual([]);
    expect(await handover('sess-1', '1@c.us')).toBe('human');
    expect(await handover('sess-2', '2@c.us')).toBe('bot');
  });

  it('keeps at boot the takeovers of a plugin on every session, of a global plugin and of one not loaded', async () => {
    for (const kind of ['wide', 'global', 'unloaded']) {
      const { binding, plugin, getPlugin, takeOver, handover } = wire();
      await takeOver('sess-9', `${kind}@c.us`);
      if (kind !== 'wide') plugin.activeSessions = [];
      if (kind === 'global') Object.assign(plugin, { manifest: { ...plugin.manifest, sessionScoped: false } });
      if (kind === 'unloaded') getPlugin.mockReturnValue(undefined);

      await binding.onApplicationBootstrap();

      expect(await handover('sess-9', `${kind}@c.us`)).toBe('human');
    }
  });
});

// The binding of an instance change reads the plugin's other instances before it changes anything. A database that
// cannot serve that read fails the change with 503 and puts the row back while it can, so the request sent again starts
// clean; a change it cannot put back says so.
describe('an instance change whose binding the database cannot serve', () => {
  const down = (): Error =>
    new QueryFailedError(
      'SELECT 1',
      [],
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }),
    );
  const backAsItWas = /the instance is back as it was/;
  const notPutBack = /the change could not be undone: the instance and its binding may disagree/;
  /** The audit of a refusal records the database's own error, not the 503 that answered it. */
  const refusal = (undone: boolean) =>
    expect.objectContaining({
      pluginId: 'chatwoot-adapter',
      instanceId: 'acct1',
      bridgeError: expect.stringContaining('Connection terminated unexpectedly') as unknown,
      undone,
    }) as unknown;
  const row = (over: Partial<PluginInstance> = {}): PluginInstance => ({
    id: 'chatwoot-adapter:acct1',
    pluginId: 'chatwoot-adapter',
    instanceId: 'acct1',
    sessionScope: 'sess-1',
    secret: 's',
    verifyToken: null,
    config: { apiKey: 'KEY' },
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  });
  /** update() as the service runs it: the row read under its lock goes to `read`, then the row it wrote comes back. */
  const updating = (read: PluginInstance, written: PluginInstance) =>
    jest.fn((...args: unknown[]) => {
      (args[6] as ((row: PluginInstance) => void) | undefined)?.(read);
      return Promise.resolve(written);
    });
  function build(instances: Record<string, unknown>, activeSessions: string[] = ['sess-1']) {
    const setPluginSessionConfig = jest.fn();
    // Where the plugin runs, kept as the loader keeps it.
    const setPluginSessions = jest.fn((_id: string, sessions: string[]) => (plugin.activeSessions = sessions));
    const plugin = {
      manifest: {
        id: 'chatwoot-adapter',
        ingress: [{ route: 'chatwoot' }],
        permissions: ['webhook:ingress'],
        net: { allowConfigHosts: ['baseUrl'] },
      },
      activeSessions,
      config: { baseUrl: 'https://base.example' } as Record<string, unknown>,
    };
    const loader = {
      getPlugin: jest.fn().mockReturnValue(plugin),
      setPluginSessionConfig,
      setPluginSessions,
      updatePluginConfig: jest.fn(),
    } as unknown as PluginLoaderService;
    const logInfo = jest.fn();
    const logWarn = jest.fn();
    const audit = { logInfo, logWarn } as unknown as AuditService;
    // restore() asks the controller's guard in its own turn, as the service does.
    const restore = jest.fn((_before: unknown, _written: unknown, safe: () => boolean = () => true) =>
      Promise.resolve(safe()),
    );
    const discard = jest.fn().mockResolvedValue(true);
    const service = {
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
      maskedView: (i: unknown) => i,
      remove: jest.fn().mockResolvedValue(row()),
      restore,
      discard,
      ...instances,
    } as unknown as PluginInstanceService;
    const controller = new IntegrationInstanceController(
      service,
      loader,
      audit,
      new ScopeBindingService(service, loader, audit, sessions),
    );
    return { controller, plugin, restore, discard, logInfo, logWarn, setPluginSessionConfig, setPluginSessions };
  }

  it('answers a create 503 and deletes the row it wrote, and nothing else', async () => {
    const created = row();
    const { controller, discard, logInfo, setPluginSessionConfig, setPluginSessions } = build({
      create: jest.fn().mockResolvedValue(created),
      list: jest.fn().mockRejectedValue(down()),
      // The operator view masks the secret: a row told by it would never match the stored one.
      maskedView: (i: PluginInstance) => ({ ...i, secret: '***' }),
    });

    await expect(
      controller.create('chatwoot-adapter', { instanceId: 'acct1', sessionScope: 'sess-1', config: {} }),
    ).rejects.toThrow(backAsItWas);

    // The row as created, unmasked and unchanged: what discard() tells the stored row by.
    expect(discard).toHaveBeenCalledTimes(1);
    expect((discard.mock.calls[0] as unknown[])[0]).toBe(created);
    expect(created).toStrictEqual(row());
    expect(setPluginSessionConfig).not.toHaveBeenCalled();
    expect(setPluginSessions).not.toHaveBeenCalled();
    expect(logInfo).not.toHaveBeenCalled();
  });

  // Another gateway wrote the id in between: its row stays, and the create says it could not be undone.
  it('says the create could not be undone when another write stands in place of its row', async () => {
    const { controller, logWarn } = build({
      create: jest.fn().mockResolvedValue(row()),
      list: jest.fn().mockRejectedValue(down()),
      discard: jest.fn().mockResolvedValue(false),
    });

    await expect(
      controller.create('chatwoot-adapter', { instanceId: 'acct1', sessionScope: 'sess-1', config: {} }),
    ).rejects.toThrow(notPutBack);
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_CREATED, { metadata: refusal(false) });
  });

  it('says so, and audits it, when the create cannot be put back either', async () => {
    const { controller, logWarn } = build({
      create: jest.fn().mockResolvedValue(row()),
      list: jest.fn().mockRejectedValue(down()),
      discard: jest.fn().mockRejectedValue(down()),
    });

    await expect(
      controller.create('chatwoot-adapter', { instanceId: 'acct1', sessionScope: 'sess-1', config: {} }),
    ).rejects.toThrow(notPutBack);

    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_CREATED, {
      metadata: expect.objectContaining({ pluginId: 'chatwoot-adapter', instanceId: 'acct1' }) as unknown,
    });
  });

  it('answers an update 503 and writes the row back while it holds what the update wrote', async () => {
    const before = row();
    const written = row({ config: { apiKey: 'OTHER' } });
    const { controller, restore, setPluginSessionConfig } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, written),
      list: jest.fn().mockRejectedValue(down()),
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { config: { apiKey: 'OTHER' } })).rejects.toThrow(
      backAsItWas,
    );

    expect(restore).toHaveBeenCalledWith(before, written, expect.any(Function));
    expect(setPluginSessionConfig).not.toHaveBeenCalled();
  });

  it('binds nothing again when the update could not be undone', async () => {
    const before = row();
    const { controller, setPluginSessionConfig, setPluginSessions, logWarn } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      // The teardown of sess-1 reads the siblings, then the binding of sess-2 finds the database gone.
      list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
      // Another gateway changed the row, or the database still refuses: the row is not written back.
      restore: jest.fn().mockResolvedValue(false),
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(notPutBack);

    // Only the teardown of sess-1 ran: no bind back over a row that now says sess-2.
    expect(setPluginSessionConfig.mock.calls).toStrictEqual([['chatwoot-adapter', 'sess-1', {}]]);
    expect(setPluginSessions).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it('binds the old scope again and puts back where the plugin runs when a move tore it down', async () => {
    const before = row();
    const { controller, restore, setPluginSessionConfig, setPluginSessions } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(restore).toHaveBeenCalledTimes(1);
    expect(setPluginSessionConfig.mock.calls).toStrictEqual([
      ['chatwoot-adapter', 'sess-1', {}],
      ['chatwoot-adapter', 'sess-1', before.config],
    ]);
    expect(setPluginSessions.mock.calls.at(-1)).toStrictEqual(['chatwoot-adapter', ['sess-1']]);
  });

  // Another gateway rotated the secret after this one read the row and before its update took the lock.
  it('writes back the row the update read under its lock', async () => {
    const locked = row({ secret: 'rotated' });
    const { controller, restore } = build({
      resolve: jest.fn().mockResolvedValue(row({ secret: 'stale' })),
      update: updating(locked, row({ secret: 'rotated', config: { apiKey: 'OTHER' } })),
      list: jest.fn().mockRejectedValue(down()),
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { config: { apiKey: 'OTHER' } })).rejects.toThrow(
      backAsItWas,
    );

    expect(restore.mock.calls[0][0]).toBe(locked);
  });

  it('says the change could not be undone when the old scope cannot be bound again', async () => {
    const before = row();
    const { controller, logWarn } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      // The teardown reads, the new binding and the bind back both find the database gone.
      list: jest.fn().mockResolvedValueOnce([]).mockRejectedValue(down()),
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(notPutBack);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, {
      metadata: expect.objectContaining({
        undone: false,
        undoError: expect.stringContaining('Connection terminated') as unknown,
      }) as unknown,
    });
  });

  // The plugin began to uninstall, or the bind failed some other way the database did not cause: it did not happen.
  it('says the change could not be undone when the old scope cannot be bound again for another reason', async () => {
    const before = row();
    const { controller, setPluginSessionConfig, logWarn } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
    });
    setPluginSessionConfig
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error('Plugin chatwoot-adapter is being uninstalled');
      });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(notPutBack);

    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, {
      metadata: expect.objectContaining({
        undone: false,
        undoError: expect.stringContaining('being uninstalled') as unknown,
      }) as unknown,
    });
  });

  it('binds a wildcard scope a move tore down again, on every session as before', async () => {
    const before = row({ sessionScope: '*' });
    const { controller, plugin, setPluginSessions } = build(
      {
        resolve: jest.fn().mockResolvedValue(before),
        update: updating(before, row({ sessionScope: 'sess-2' })),
        list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
      },
      ['*'],
    );

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(setPluginSessions.mock.calls[0]).toStrictEqual(['chatwoot-adapter', []]);
    expect(plugin.activeSessions).toStrictEqual(['*']);
  });

  // An activation narrower than every session beside a wildcard instance is the operator's, and comes back as it was.
  it('puts back the narrower activation a wildcard scope ran beside', async () => {
    const before = row({ sessionScope: '*' });
    const { controller, plugin } = build(
      {
        resolve: jest.fn().mockResolvedValue(before),
        update: updating(before, row({ sessionScope: 'sess-2' })),
        list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
      },
      ['sess-3'],
    );

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(plugin.activeSessions).toStrictEqual(['sess-3']);
  });

  it('leaves an activation an operator set after the teardown of a wildcard scope', async () => {
    const before = row({ sessionScope: '*' });
    const moving: { plugin?: { activeSessions: string[] } } = {};
    const { controller, plugin } = build(
      {
        resolve: jest.fn().mockResolvedValue(before),
        update: updating(before, row({ sessionScope: 'sess-2' })),
        list: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockImplementationOnce(() => {
            moving.plugin!.activeSessions = ['sess-3'];
            return Promise.reject(down());
          })
          .mockResolvedValue([]),
      },
      ['*'],
    );
    moving.plugin = plugin;

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(plugin.activeSessions).toStrictEqual(['sess-3']);
  });

  // A sibling still binds the old scope, so the teardown kept the session: the bind back writes the slice again.
  it('binds the old scope again after a teardown a sibling kept the session through', async () => {
    const before = row();
    const sibling = row({ id: 'chatwoot-adapter:acct2', instanceId: 'acct2' });
    const { controller, plugin, setPluginSessionConfig } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      list: jest.fn().mockResolvedValueOnce([sibling]).mockRejectedValueOnce(down()).mockResolvedValue([sibling]),
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(setPluginSessionConfig.mock.calls).toStrictEqual([
      ['chatwoot-adapter', 'sess-1', {}],
      ['chatwoot-adapter', 'sess-1', before.config],
    ]);
    expect(plugin.activeSessions).toStrictEqual(['sess-1']);
  });

  // No activation recorded runs the plugin on every session: the undo leaves it so.
  it('puts a plugin with no activation recorded back on every session', async () => {
    const before = row();
    const { controller, plugin } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
    });
    (plugin as { activeSessions?: string[] }).activeSessions = undefined;

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(plugin.activeSessions).toStrictEqual(['*']);
  });

  // A disabled instance bound nothing before the move, so its undo binds nothing again.
  it('binds nothing again when the instance moved was disabled', async () => {
    const before = row({ enabled: false });
    const { controller, restore, setPluginSessionConfig, setPluginSessions } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      list: jest.fn().mockRejectedValue(down()),
    });

    await expect(
      controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2', enabled: true }),
    ).rejects.toThrow(backAsItWas);

    expect(restore).toHaveBeenCalledTimes(1);
    expect(setPluginSessionConfig).not.toHaveBeenCalled();
    expect(setPluginSessions).not.toHaveBeenCalled();
  });

  // A body that changes no field writes nothing: nothing goes back, and the refusal is audited.
  it('answers a 503 that puts nothing back when a body changing no field cannot be bound', async () => {
    const { controller, restore, logWarn } = build({
      resolve: jest.fn().mockResolvedValue(row()),
      update: jest.fn(),
      list: jest.fn().mockRejectedValue(down()),
    });

    await expect(controller.patch('chatwoot-adapter', 'acct1', {})).rejects.toThrow(backAsItWas);

    expect(restore).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_UPDATED, { metadata: refusal(true) });
  });

  // An operator's PUT /api/plugins/:id/sessions while the bind back hands takeovers back is the newer word.
  it('leaves an activation an operator set while the old scope was bound again', async () => {
    const before = row();
    const moving: { plugin?: { activeSessions: string[] } } = {};
    const { controller, plugin } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
      releaseLeftTakeovers: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => {
          moving.plugin!.activeSessions = ['sess-5'];
          return Promise.resolve();
        }),
    });
    moving.plugin = plugin;

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(plugin.activeSessions).toStrictEqual(['sess-5']);
  });

  // Where the plugin runs is the operator's once they set it (PUT /api/plugins/:id/sessions) after the teardown.
  it('puts the instance back but leaves an activation an operator set after the teardown', async () => {
    const before = row();
    const moving: { plugin?: { activeSessions: string[] } } = {};
    const { controller, plugin, restore } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: 'sess-2' })),
      list: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockImplementationOnce(() => {
          moving.plugin!.activeSessions = ['sess-9'];
          return Promise.reject(down());
        })
        .mockResolvedValue([]),
    });
    moving.plugin = plugin;

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(restore).toHaveBeenCalledTimes(1);
    expect(plugin.activeSessions).toStrictEqual(['sess-9']);
  });

  // An operator's PUT that landed before the teardown is part of what the teardown replaced: it comes back with it.
  it('puts back an activation an operator set before the teardown', async () => {
    const before = row();
    const moving: { plugin?: { activeSessions: string[] } } = {};
    const { controller, plugin } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: jest.fn((...args: unknown[]) => {
        moving.plugin!.activeSessions = ['sess-1', 'sess-7'];
        (args[6] as (row: PluginInstance) => void)(before);
        return Promise.resolve(row({ sessionScope: 'sess-2' }));
      }),
      list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
    });
    moving.plugin = plugin;

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(new Set(plugin.activeSessions)).toStrictEqual(new Set(['sess-1', 'sess-7']));
  });

  // A global plugin runs on every session whatever its activation says: no binding of it writes one, nor its undo.
  it('writes no activation for a global plugin when it puts a move back', async () => {
    const before = row();
    const refused = new PluginInstanceSanitizationError('chatwoot-adapter', new ServiceUnavailableException('held'));
    const { controller, plugin, setPluginSessions } = build({
      resolve: jest.fn().mockResolvedValue(before),
      update: updating(before, row({ sessionScope: '*', config: { baseUrl: 'https://new.example' } })),
      list: jest.fn().mockResolvedValue([]),
      sanitizeForBaseRedirect: jest.fn().mockRejectedValue(refused),
    });
    (plugin.manifest as { sessionScoped?: boolean }).sessionScoped = false;
    setPluginSessions.mockImplementation(() => {
      throw new Error('Plugin chatwoot-adapter is not session-scoped');
    });

    await expect(
      controller.patch('chatwoot-adapter', 'acct1', { sessionScope: '*', config: { baseUrl: 'https://new.example' } }),
    ).rejects.toThrow(backAsItWas);

    expect(setPluginSessions).not.toHaveBeenCalled();
  });

  // An unrestricted teardown of a plugin on '*' narrows it to its instances' scopes: put back, it runs on '*' again.
  it('puts the plugin back on every session when a move had narrowed it', async () => {
    const { controller, setPluginSessions } = build(
      {
        resolve: jest.fn().mockResolvedValue(row()),
        update: updating(row(), row({ sessionScope: 'sess-2' })),
        list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
      },
      ['*'],
    );

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(setPluginSessions.mock.calls[0]).toStrictEqual(['chatwoot-adapter', []]);
    expect(setPluginSessions.mock.calls.at(-1)).toStrictEqual(['chatwoot-adapter', ['*']]);
  });

  it('answers a delete 503 and puts back the row it removed', async () => {
    const locked = row({ secret: 'rotated' });
    const { controller, restore, setPluginSessionConfig, logWarn } = build({
      resolve: jest.fn().mockResolvedValue(row({ secret: 'stale' })),
      remove: jest.fn().mockResolvedValue(locked),
      list: jest.fn().mockRejectedValue(down()),
    });

    await expect(controller.remove('chatwoot-adapter', 'acct1')).rejects.toThrow(backAsItWas);

    // The row remove() read under its lock goes back, not the one read before it.
    expect(restore.mock.calls[0][0]).toBe(locked);
    expect(setPluginSessionConfig).not.toHaveBeenCalled();
    // Its takeovers stay handed back, so the refusal is audited even though the row came back.
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_DELETED, { metadata: refusal(true) });
  });

  // Another gateway deleted the row first: nothing here to put back, and the teardown is audited as before.
  it('answers 404 and audits the teardown when another gateway had deleted the row', async () => {
    const { controller, restore, logWarn } = build({
      resolve: jest.fn().mockResolvedValue(row()),
      remove: jest.fn().mockResolvedValue(null),
      list: jest.fn().mockRejectedValue(down()),
    });

    await expect(controller.remove('chatwoot-adapter', 'acct1')).rejects.toThrow(NotFoundException);

    expect(restore).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(AuditAction.INTEGRATION_INSTANCE_DELETED, {
      metadata: expect.objectContaining({
        pluginId: 'chatwoot-adapter',
        bridgeError: expect.stringContaining('Connection terminated unexpectedly') as unknown,
      }) as unknown,
    });
  });

  // Its secrets went with a host that is no longer the one the plugin calls: the deleted row stays deleted.
  it('puts no deleted instance back once a host of the plugin moved meanwhile', async () => {
    const moving: { plugin?: { config: Record<string, unknown> } } = {};
    const { controller, plugin } = build({
      resolve: jest.fn().mockResolvedValue(row()),
      list: jest.fn().mockImplementation(() => {
        moving.plugin!.config.baseUrl = 'https://moved.example';
        return Promise.reject(down());
      }),
    });
    moving.plugin = plugin;

    // restore() asks whether the host still holds in its own turn, and puts nothing back.
    await expect(controller.remove('chatwoot-adapter', 'acct1')).rejects.toThrow(notPutBack);
  });

  it('awaits setPluginSessionsDurable during rollback when available on loader', async () => {
    const { controller, plugin, setPluginSessions } = build(
      {
        resolve: jest.fn().mockResolvedValue(row()),
        update: updating(row(), row({ sessionScope: 'sess-2' })),
        list: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(down()).mockResolvedValue([]),
      },
      ['*'],
    );
    const setPluginSessionsDurable = jest.fn(async (_id: string, sessions: string[]) => {
      await Promise.resolve();
      plugin.activeSessions = sessions;
      return plugin;
    });
    const loaderObj = (controller as unknown as { loader: Record<string, unknown> }).loader;
    loaderObj.setPluginSessionsDurable = setPluginSessionsDurable;

    await expect(controller.patch('chatwoot-adapter', 'acct1', { sessionScope: 'sess-2' })).rejects.toThrow(
      backAsItWas,
    );

    expect(setPluginSessions).not.toHaveBeenCalled();
    expect(setPluginSessionsDurable.mock.calls.at(-1)).toStrictEqual(['chatwoot-adapter', ['*']]);
  });
});
