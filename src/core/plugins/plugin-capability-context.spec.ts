import { HookManager } from '../hooks';
import { PluginCapabilityContext } from './plugin-capability-context';
import { PluginHostServices } from './plugin-host-services';
import { PLUGIN_INSTANCE_PORT, type PluginInstanceRecord } from './plugin-host-ports';
import * as pluginNet from './plugin-net';
import { PluginStorageService } from './plugin-storage.service';
import { PluginCapabilityError, PluginInstance, PluginStatus, PluginType } from './plugin.interfaces';
import { createLogger } from '../../common/services/logger.service';
import { ModuleRef } from '@nestjs/core';

interface TestInstanceRow extends PluginInstanceRecord {
  instanceId: string;
}

describe('PluginCapabilityContext - global (sessionScoped: false) concrete-scoped instances', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest
      .spyOn(pluginNet, 'performPluginFetch')
      .mockResolvedValue({ ok: true, status: 200, statusText: 'OK', headers: {}, body: '' });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function makeInstance(
    instanceId: string,
    sessionScope: string | null,
    baseUrl: string,
    enabled = true,
  ): TestInstanceRow {
    return {
      instanceId,
      sessionScope,
      config: { baseUrl },
      enabled,
    };
  }

  function buildContext(rows: TestInstanceRow[], pluginOverrides: Partial<PluginInstance> = {}) {
    const hookManager = new HookManager();
    const moduleRef = {
      get: jest.fn((token: unknown) =>
        token === PLUGIN_INSTANCE_PORT
          ? {
              list: jest.fn().mockResolvedValue(rows),
              resolve: jest.fn((_pluginId: string, instanceId: string) =>
                Promise.resolve(rows.find(r => r.instanceId === instanceId) ?? null),
              ),
            }
          : undefined,
      ),
    } as unknown as ModuleRef;
    const hostServices = new PluginHostServices(moduleRef);
    const pluginStorage = { createPluginStorage: jest.fn().mockReturnValue({}) } as unknown as PluginStorageService;
    const capabilityContext = new PluginCapabilityContext(
      createLogger('test'),
      hostServices,
      hookManager,
      pluginStorage,
    );
    const plugin: PluginInstance = {
      manifest: {
        id: 'global-ext',
        name: 'Global Extension',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        sessionScoped: false,
        permissions: ['net:fetch'],
        net: { allow: ['static.example:443'], allowConfigHosts: ['baseUrl'] },
      },
      status: PluginStatus.ENABLED,
      config: {},
      instance: null,
      ...pluginOverrides,
    };
    return {
      capabilityContext,
      hookManager,
      ctx: capabilityContext.createPluginContext(plugin),
    };
  }

  it('allows a concrete-scoped instance on a sessionScoped:false plugin to fetch its allowConfigHosts during ingress dispatch', async () => {
    const rows = [
      makeInstance('inst-1', 'sess-1', 'https://tenant-1.example'),
      makeInstance('inst-2', 'sess-2', 'https://tenant-2.example'),
    ];
    const { capabilityContext, ctx } = buildContext(rows);

    await capabilityContext.runWithDispatchContext({ sessionId: 'sess-1', instanceId: 'inst-1' }, async () => {
      await expect(ctx.net.fetch('https://tenant-1.example/hook')).resolves.toMatchObject({ ok: true });
      await expect(ctx.net.fetch('https://tenant-2.example/hook')).rejects.toBeInstanceOf(PluginCapabilityError);
    });
  });

  it('respects manifest.sessions allowlist for concrete-scoped instances on a sessionScoped:false plugin', async () => {
    const rows = [makeInstance('inst-denied', 'sess-denied', 'https://denied.example')];
    const { capabilityContext, ctx } = buildContext(rows, {
      manifest: {
        id: 'global-ext',
        name: 'Global Extension',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        sessionScoped: false,
        sessions: ['sess-1'],
        permissions: ['net:fetch'],
        net: { allow: [], allowConfigHosts: ['baseUrl'] },
      },
    });

    await capabilityContext.runWithDispatchContext(
      { sessionId: 'sess-denied', instanceId: 'inst-denied' },
      async () => {
        await expect(ctx.net.fetch('https://denied.example/hook')).rejects.toBeInstanceOf(PluginCapabilityError);
      },
    );
  });

  it('admits concrete-scoped instance allowConfigHosts during hook dispatch and explicit off-dispatch sessionId', async () => {
    const rows = [
      makeInstance('inst-1', 'sess-1', 'https://tenant-1.example'),
      makeInstance('inst-2', 'sess-2', 'https://tenant-2.example'),
      makeInstance('inst-wild', '*', 'https://wild.example'),
    ];
    const { capabilityContext, ctx } = buildContext(rows);

    await capabilityContext.runWithDispatchContext({ sessionId: 'sess-1' }, async () => {
      await expect(ctx.net.fetch('https://tenant-1.example/hook')).resolves.toMatchObject({ ok: true });
      await expect(ctx.net.fetch('https://wild.example/hook')).resolves.toMatchObject({ ok: true });
      await expect(ctx.net.fetch('https://tenant-2.example/hook')).rejects.toBeInstanceOf(PluginCapabilityError);
    });

    await expect(ctx.net.fetch('https://tenant-1.example/bg', { sessionId: 'sess-1' })).resolves.toMatchObject({
      ok: true,
    });
    await expect(ctx.net.fetch('https://tenant-2.example/bg', { sessionId: 'sess-1' })).rejects.toBeInstanceOf(
      PluginCapabilityError,
    );
  });

  it('preserves off-dispatch multi-tenant isolation when no dispatch context or concrete init.sessionId is active', async () => {
    const rows = [
      makeInstance('inst-1', 'sess-1', 'https://tenant-1.example'),
      makeInstance('inst-wild', '*', 'https://wild.example'),
    ];
    const { ctx } = buildContext(rows, { config: { baseUrl: 'https://base-wild.example' } });

    await expect(ctx.net.fetch('https://static.example/ok')).resolves.toMatchObject({ ok: true });
    await expect(ctx.net.fetch('https://tenant-1.example/leak')).rejects.toBeInstanceOf(PluginCapabilityError);
    await expect(ctx.net.fetch('https://wild.example/leak')).rejects.toBeInstanceOf(PluginCapabilityError);
    await expect(ctx.net.fetch('https://base-wild.example/leak')).rejects.toBeInstanceOf(PluginCapabilityError);
    await expect(ctx.net.fetch('https://wild.example/leak', { sessionId: '*' })).rejects.toBeInstanceOf(
      PluginCapabilityError,
    );
  });
});
