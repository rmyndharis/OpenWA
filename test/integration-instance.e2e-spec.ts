// Seed the well-known dev-admin-key BEFORE AppModule is imported (mirrors mcp-auth.e2e-spec.ts's
// pattern of setting the enabling env var ahead of the import).
process.env.ALLOW_DEV_API_KEY = 'true';
process.env.BASE_URL = 'https://api.example.com';

import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DatabaseError } from 'pg';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { applyGlobalValidation } from '../src/config/app-validation';
import { PluginLoaderService } from '../src/core/plugins/plugin-loader.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { AuditAction, AuditLog } from '../src/modules/audit/entities/audit-log.entity';
import { ApiKeyRole } from '../src/modules/auth/entities/api-key.entity';
import { ApiKeyCapability } from '../src/modules/auth/api-key-permissions';
import { IntegrationDeliveryFailure } from '../src/modules/integration/entities/integration-delivery-failure.entity';
import { IngressEvent } from '../src/modules/integration/entities/ingress-event.entity';
import { IngressReconcilerService } from '../src/modules/integration/ingress-reconciler.service';
import type { IngressJobData } from '../src/modules/queue/processors/ingress.processor';
import { InfraDataService } from '../src/modules/infra/infra-data.service';
import { ScopeBindingService } from '../src/modules/integration/scope-binding.service';
import { PluginInstanceService } from '../src/modules/integration/plugin-instance.service';

// A stub ingress-capable plugin so the capability check passes without a real plugin on disk. The
// configSchema carries a NESTED secret field so the masking tests can prove a `secret:true` config
// value is redacted at depth — including on the one-shot create/regenerate reveal responses.
const INGRESS_PLUGIN = {
  manifest: {
    id: 'chatwoot',
    ingress: [{ route: 'chatwoot' }],
    permissions: ['webhook:ingress', 'conversation:send'],
    configSchema: {
      type: 'object',
      properties: {
        baseUrl: { type: 'string' },
        credentials: {
          type: 'object',
          properties: {
            apiToken: { type: 'string', secret: true },
            region: { type: 'string' },
          },
        },
      },
    },
  },
};
const NON_INGRESS_PLUGIN = { manifest: { id: 'plain', permissions: [] } };

interface InstanceViewBody {
  secret: string;
  verifyToken: string | null;
  enabled: boolean;
  sessionScope: string | null;
  config: { baseUrl?: string; credentials?: { apiToken?: string; region?: string } } | null;
  ingressUrls: Array<{ route: string; url: string }>;
}

describe('IntegrationInstanceController (e2e)', () => {
  let app: INestApplication<App>;
  const key = 'dev-admin-key';
  const base = '/api/integration/plugins';
  // Hoisted so the redrive-provenance test can clear it before the POST and assert exactly which
  // delivery was dispatched inline (the e2e runs with QUEUE_ENABLED unset, so redrive dispatches
  // inline through this mock rather than enqueuing to BullMQ).
  const dispatchWebhookForInstance = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PluginLoaderService)
      .useValue({
        getPlugin: (id: string) =>
          id === 'chatwoot' ? INGRESS_PLUGIN : id === 'plain' ? NON_INGRESS_PLUGIN : undefined,
        getAllPlugins: () => [INGRESS_PLUGIN, NON_INGRESS_PLUGIN],
        dispatchWebhookForInstance,
        // EngineFactory.onModuleInit registers the built-in whatsapp-web.js/baileys engine plugins
        // and auto-enables the configured one through these at boot; no-ops keep app boot working
        // without a real plugin registry (enablePlugin failing is caught+logged, not fatal, but a
        // no-op keeps the test log free of that expected-but-noisy error).
        registerBuiltInPlugin: jest.fn(),
        enablePlugin: jest.fn().mockResolvedValue(undefined),
        // Nothing to restore at boot: what waits for the restore (the recovery queue) goes on at once.
        whenRestored: () => Promise.resolve(),
        restorePendingIds: () => [],
        isRestorePending: () => false,
        onModuleInit: jest.fn(),
        onModuleDestroy: jest.fn(),
      })
      .compile();
    app = moduleRef.createNestApplication();
    applyGlobalValidation(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  // InfraDataService holds instance changes and redirect strips during an import, and re-syncs plugin bindings after
  // it, through non-strict lookups of services that live in another module. Proven against the real module graph.
  it('lets InfraDataService resolve the app ScopeBindingService and PluginInstanceService for an import', () => {
    const infraModuleRef = Reflect.get(app.get(InfraDataService), 'moduleRef') as ModuleRef | undefined;
    expect(infraModuleRef?.get(ScopeBindingService, { strict: false })).toBe(app.get(ScopeBindingService));
    expect(infraModuleRef?.get(PluginInstanceService, { strict: false })).toBe(app.get(PluginInstanceService));
  });

  it('requires an API key (401 without one)', async () => {
    await request(app.getHttpServer()).get(`${base}/chatwoot/instances`).expect(401);
  });

  it('mints an instance and returns the secret + ingress URLs exactly once, then masks on read', async () => {
    const mint = await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances`)
      .set('X-API-Key', key)
      .send({ instanceId: 'acct1', sessionScope: 'sess-1' })
      .expect(201);
    const minted = mint.body as InstanceViewBody;
    expect(minted.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(minted.ingressUrls).toEqual([
      { route: 'chatwoot', url: 'https://api.example.com/api/ingress/chatwoot/acct1/chatwoot' },
    ]);

    const list = await request(app.getHttpServer()).get(`${base}/chatwoot/instances`).set('X-API-Key', key).expect(200);
    expect((list.body as InstanceViewBody[])[0].secret).toBe('***');

    const one = await request(app.getHttpServer())
      .get(`${base}/chatwoot/instances/acct1`)
      .set('X-API-Key', key)
      .expect(200);
    expect((one.body as InstanceViewBody).secret).toBe('***');
  });

  it('rejects minting on a non-ingress plugin (400) and a duplicate (409)', async () => {
    await request(app.getHttpServer())
      .post(`${base}/plain/instances`)
      .set('X-API-Key', key)
      .send({ instanceId: 'x' })
      .expect(400);
    await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances`)
      .set('X-API-Key', key)
      .send({ instanceId: 'acct1' })
      .expect(409);
  });

  it('rejects minting on an unknown plugin (404)', async () => {
    await request(app.getHttpServer())
      .post(`${base}/nonexistent/instances`)
      .set('X-API-Key', key)
      .send({ instanceId: 'x' })
      .expect(404);
  });

  it('rejects an invalid instanceId charset (400)', async () => {
    await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances`)
      .set('X-API-Key', key)
      .send({ instanceId: 'bad:id' })
      .expect(400);
  });

  it('regenerates the secret and returns it once, then masks again on the next read', async () => {
    const regen = await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances/acct1/regenerate-secret`)
      .set('X-API-Key', key)
      .expect(200);
    expect((regen.body as InstanceViewBody).secret).toMatch(/^[0-9a-f]{64}$/);

    const one = await request(app.getHttpServer())
      .get(`${base}/chatwoot/instances/acct1`)
      .set('X-API-Key', key)
      .expect(200);
    expect((one.body as InstanceViewBody).secret).toBe('***');
  });

  it('reveals ONLY the ingress secret + verifyToken on create — nested secret config stays masked', async () => {
    const create = await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances`)
      .set('X-API-Key', key)
      .send({
        instanceId: 'nested1',
        verifyToken: 'vt-plain-123',
        config: {
          baseUrl: 'https://chatwoot.example',
          credentials: { apiToken: 'tok-e2e-live', region: 'us' },
        },
      })
      .expect(201);
    const body = create.body as InstanceViewBody;
    // The two documented "revealed once" fields are plaintext...
    expect(body.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(body.verifyToken).toBe('vt-plain-123');
    // ...while a secret-flagged config field is masked even on this reveal response, at any depth.
    expect(body.config?.baseUrl).toBe('https://chatwoot.example');
    expect(body.config?.credentials?.apiToken).toBe('***');
    expect(body.config?.credentials?.region).toBe('us');
    expect(JSON.stringify(body)).not.toContain('tok-e2e-live');

    const one = await request(app.getHttpServer())
      .get(`${base}/chatwoot/instances/nested1`)
      .set('X-API-Key', key)
      .expect(200);
    const read = one.body as InstanceViewBody;
    expect(read.secret).toBe('***');
    expect(read.verifyToken).toBe('***');
    expect(read.config?.credentials?.apiToken).toBe('***');
    expect(read.config?.baseUrl).toBe('https://chatwoot.example');
  });

  it('keeps nested secret config masked on the regenerate-secret reveal', async () => {
    const regen = await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances/nested1/regenerate-secret`)
      .set('X-API-Key', key)
      .expect(200);
    const body = regen.body as InstanceViewBody;
    expect(body.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(body.verifyToken).toBe('vt-plain-123');
    expect(body.config?.credentials?.apiToken).toBe('***');
    expect(JSON.stringify(body)).not.toContain('tok-e2e-live');
  });

  it('patches enabled + sessionScope and returns a masked view', async () => {
    const patched = await request(app.getHttpServer())
      .patch(`${base}/chatwoot/instances/acct1`)
      .set('X-API-Key', key)
      .send({ enabled: false, sessionScope: 'sess-2' })
      .expect(200);
    const body = patched.body as InstanceViewBody;
    expect(body.enabled).toBe(false);
    expect(body.sessionScope).toBe('sess-2');
    expect(body.secret).toBe('***');
  });

  it('404s GET/PATCH/DELETE for a missing instanceId on an ingress-capable plugin', async () => {
    await request(app.getHttpServer())
      .get(`${base}/chatwoot/instances/does-not-exist`)
      .set('X-API-Key', key)
      .expect(404);
    await request(app.getHttpServer())
      .patch(`${base}/chatwoot/instances/does-not-exist`)
      .set('X-API-Key', key)
      .send({ enabled: false })
      .expect(404);
    await request(app.getHttpServer())
      .delete(`${base}/chatwoot/instances/does-not-exist`)
      .set('X-API-Key', key)
      .expect(404);
  });

  it('deletes the instance (204) and audits it', async () => {
    await request(app.getHttpServer()).delete(`${base}/chatwoot/instances/acct1`).set('X-API-Key', key).expect(204);
    await request(app.getHttpServer()).get(`${base}/chatwoot/instances/acct1`).set('X-API-Key', key).expect(404);

    // The audit write is fire-and-forget, so poll briefly for the row.
    const auditRepo: Repository<AuditLog> = app.get(getRepositoryToken(AuditLog, 'main'));
    let row: AuditLog | undefined;
    for (let i = 0; i < 50 && !row; i++) {
      const rows = await auditRepo.find({ where: { action: AuditAction.INTEGRATION_INSTANCE_DELETED } });
      row = rows.find(r => r.metadata?.pluginId === 'chatwoot' && r.metadata?.instanceId === 'acct1');
      if (!row) await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(row?.metadata).toEqual({ pluginId: 'chatwoot', instanceId: 'acct1' });
  });

  it('refuses a capability-restricted ADMIN on the instance and redrive routes, whatever it blocks', async () => {
    const authService = app.get(AuthService);
    const { rawKey } = await authService.createApiKey({
      name: 'e2e-blocked-int',
      role: ApiKeyRole.ADMIN,
      deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
    });
    await request(app.getHttpServer()).get(`${base}/chatwoot/instances`).set('X-API-Key', rawKey).expect(403);
    await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances`)
      .set('X-API-Key', rawKey)
      .send({ instanceId: 'blocked1', sessionScope: 'sess-1' })
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/integration/instances/chatwoot/blocked1/redrive')
      .set('X-API-Key', rawKey)
      .expect(403);
  });

  /**
   * sessionScope travels in the request body / persisted row, which the ApiKeyGuard's route-param
   * fence never sees — so the controllers themselves confine a session-scoped ADMIN key to
   * instances bound inside its allowedSessions. Out-of-scope instances must look exactly like
   * missing ones (404), and an all-sessions (omitted) scope must be uncreatable/unreachable.
   */
  describe('session-scoped API key fence', () => {
    let scopedKey: string; // ADMIN, allowedSessions: ['sess-1']

    beforeAll(async () => {
      const authService = app.get(AuthService);
      scopedKey = (
        await authService.createApiKey({ name: 'e2e-scoped-int', role: ApiKeyRole.ADMIN, allowedSessions: ['sess-1'] })
      ).rawKey;
      // Fixtures created with the unrestricted key: one instance inside the fence, one outside, one global.
      const mk = (instanceId: string, body: Record<string, unknown>) =>
        request(app.getHttpServer())
          .post(`${base}/chatwoot/instances`)
          .set('X-API-Key', key)
          .send({ instanceId, ...body });
      await mk('own1', { sessionScope: 'sess-1' }).expect(201);
      await mk('other1', { sessionScope: 'sess-2' }).expect(201);
      await mk('global1', {}).expect(201);
    });

    it('allows creating an instance bound to its own session', async () => {
      await request(app.getHttpServer())
        .post(`${base}/chatwoot/instances`)
        .set('X-API-Key', scopedKey)
        .send({ instanceId: 'own2', sessionScope: 'sess-1' })
        .expect(201);
    });

    it('rejects create with a sessionScope outside the fence — or omitted (all sessions)', async () => {
      await request(app.getHttpServer())
        .post(`${base}/chatwoot/instances`)
        .set('X-API-Key', scopedKey)
        .send({ instanceId: 'x1', sessionScope: 'sess-2' })
        .expect(403);
      await request(app.getHttpServer())
        .post(`${base}/chatwoot/instances`)
        .set('X-API-Key', scopedKey)
        .send({ instanceId: 'x2' })
        .expect(403);
    });

    it('lists only instances bound inside the fence', async () => {
      const res = await request(app.getHttpServer())
        .get(`${base}/chatwoot/instances`)
        .set('X-API-Key', scopedKey)
        .expect(200);
      const ids = (res.body as Array<{ instanceId: string }>).map(i => i.instanceId);
      expect(ids).toContain('own1');
      expect(ids).toContain('own2');
      expect(ids).not.toContain('other1');
      expect(ids).not.toContain('global1');
    });

    it('answers 404 on getOne/regenerate/delete for instances outside the fence', async () => {
      await request(app.getHttpServer())
        .get(`${base}/chatwoot/instances/other1`)
        .set('X-API-Key', scopedKey)
        .expect(404);
      await request(app.getHttpServer())
        .get(`${base}/chatwoot/instances/global1`)
        .set('X-API-Key', scopedKey)
        .expect(404);
      await request(app.getHttpServer())
        .post(`${base}/chatwoot/instances/other1/regenerate-secret`)
        .set('X-API-Key', scopedKey)
        .expect(404);
      await request(app.getHttpServer())
        .delete(`${base}/chatwoot/instances/other1`)
        .set('X-API-Key', scopedKey)
        .expect(404);
    });

    it('answers 404 when patching an out-of-scope instance, 403 when moving an in-scope one out', async () => {
      await request(app.getHttpServer())
        .patch(`${base}/chatwoot/instances/other1`)
        .set('X-API-Key', scopedKey)
        .send({ enabled: false })
        .expect(404);
      await request(app.getHttpServer())
        .patch(`${base}/chatwoot/instances/own1`)
        .set('X-API-Key', scopedKey)
        .send({ sessionScope: 'sess-2' })
        .expect(403);
      // …while an in-scope patch that leaves sessionScope alone still works.
      await request(app.getHttpServer())
        .patch(`${base}/chatwoot/instances/own1`)
        .set('X-API-Key', scopedKey)
        .send({ enabled: false })
        .expect(200);
    });

    it('answers 404 when redriving an out-of-scope instance, but redrives its own', async () => {
      await request(app.getHttpServer())
        .post('/api/integration/instances/chatwoot/other1/redrive')
        .set('X-API-Key', scopedKey)
        .expect(404);
      // own1 was disabled above; dispatch refuses a disabled instance, so the redrive is refused too.
      await request(app.getHttpServer())
        .post('/api/integration/instances/chatwoot/own1/redrive')
        .set('X-API-Key', scopedKey)
        .expect(409);
      await request(app.getHttpServer())
        .patch(`${base}/chatwoot/instances/own1`)
        .set('X-API-Key', scopedKey)
        .send({ enabled: true })
        .expect(200);
      await request(app.getHttpServer())
        .post('/api/integration/instances/chatwoot/own1/redrive')
        .set('X-API-Key', scopedKey)
        .expect(201);
    });
  });

  /**
   * redrive session-provenance regression: the controller authorizes a scoped key against the
   * instance's CURRENT sessionScope, but the DLQ also retains rows written under PRIOR bindings.
   * After a rebind sess-old -> sess-current, a key scoped to sess-current would otherwise replay
   * the historical sess-old row. The redrive must filter the DLQ by the authorized current binding
   * (provenance), not just by {pluginId, instanceId}.
   */
  describe('redrive session provenance (rebind replay fence)', () => {
    let scopedCurrentKey: string; // ADMIN, allowedSessions: ['sess-current']
    let failures: Repository<IntegrationDeliveryFailure>;
    let oldRowId: string;
    let currentRowId: string;

    beforeAll(async () => {
      const authService = app.get(AuthService);
      scopedCurrentKey = (
        await authService.createApiKey({
          name: 'e2e-redrive-sess-current',
          role: ApiKeyRole.ADMIN,
          allowedSessions: ['sess-current'],
        })
      ).rawKey;
      failures = app.get(getRepositoryToken(IntegrationDeliveryFailure, 'data'));

      // 1. Create the instance bound to sess-old with the unrestricted key.
      await request(app.getHttpServer())
        .post(`${base}/chatwoot/instances`)
        .set('X-API-Key', key)
        .send({ instanceId: 'rebound-redrive', sessionScope: 'sess-old' })
        .expect(201);

      // 2. Seed a non-redriven inbound DLQ row carrying the OLD binding's sessionId (the historical
      //    payload that must NOT be replayable by a sess-current key after the rebind).
      const oldRow = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'chatwoot',
          instanceId: 'rebound-redrive',
          sessionId: 'sess-old',
          deliveryId: 'dlv-old',
          attempts: 1,
          lastError: 'inline dispatch failed',
          payload: {
            route: 'chatwoot',
            method: 'POST',
            ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
          },
          redriven: false,
        }),
      );
      oldRowId = oldRow.id;

      // 3. Rebind the instance to sess-current (the new authorized binding).
      await request(app.getHttpServer())
        .patch(`${base}/chatwoot/instances/rebound-redrive`)
        .set('X-API-Key', key)
        .send({ sessionScope: 'sess-current' })
        .expect(200);

      // 4. Seed a second non-redriven inbound DLQ row carrying the CURRENT binding's sessionId —
      //    this is the only row a sess-current key should be able to replay.
      const currentRow = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'chatwoot',
          instanceId: 'rebound-redrive',
          sessionId: 'sess-current',
          deliveryId: 'dlv-current',
          attempts: 0,
          lastError: 'inline dispatch failed',
          payload: {
            route: 'chatwoot',
            method: 'POST',
            ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
          },
          redriven: false,
        }),
      );
      currentRowId = currentRow.id;
    });

    it('redrives only the current-binding DLQ row, never the historical sess-old one', async () => {
      // 5. POST redrive as a key scoped to sess-current (the instance's current binding).
      dispatchWebhookForInstance.mockClear();
      const res = await request(app.getHttpServer())
        .post('/api/integration/instances/chatwoot/rebound-redrive/redrive')
        .set('X-API-Key', scopedCurrentKey)
        // 6. Exactly one row (the sess-current one) is redriven; the sess-old row neither consumes
        //    the batch nor leaks through `remaining`.
        .expect(201)
        .then(r => r.body as { redriven: number; remaining: number; batchSize: number });

      expect(res).toEqual({ redriven: 1, remaining: 0, batchSize: 100 });

      // 7. Only the current delivery was dispatched inline; the historical sess-old row was not.
      expect(dispatchWebhookForInstance).toHaveBeenCalledTimes(1);
      expect(dispatchWebhookForInstance).toHaveBeenCalledWith(expect.objectContaining({ deliveryId: 'dlv-current' }));
      expect(dispatchWebhookForInstance).not.toHaveBeenCalledWith(expect.objectContaining({ deliveryId: 'dlv-old' }));

      // Re-read both rows: the current one is retired, the sess-old one stays redrivable (unchanged).
      const [currentAfter, oldAfter] = await Promise.all([
        failures.findOneByOrFail({ id: currentRowId }),
        failures.findOneByOrFail({ id: oldRowId }),
      ]);
      expect(currentAfter.redriven).toBe(true);
      expect(oldAfter.redriven).toBe(false);
    });
  });

  // Whatever write fails once a redrive has dispatched a row, neither a second redrive nor the reconciler sends it
  // again.
  it('dispatches a redriven row once though every write after its dispatch fails', async () => {
    const failures = app.get<Repository<IntegrationDeliveryFailure>>(
      getRepositoryToken(IntegrationDeliveryFailure, 'data'),
    );
    const events = app.get<Repository<IngressEvent>>(getRepositoryToken(IngressEvent, 'data'));
    await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances`)
      .set('X-API-Key', key)
      .send({ instanceId: 'retire-refused' })
      .expect(201);
    const deliveryId = 'dlv-retire-refused';
    const ingress = { headers: {}, query: {}, body: '{}', rawBody: '{}' };
    // A live-path inline failure leaves its event pending, with the payload the reconciler replays, beside the dead letter.
    await events.save(
      events.create({
        id: randomUUID(),
        pluginId: 'chatwoot',
        instanceId: 'retire-refused',
        providerDeliveryId: deliveryId,
        route: 'chatwoot',
        payload: { ...ingress, method: 'POST' },
        payloadHash: null,
        sessionId: null,
        dispatchState: 'pending',
        dispatchAttempts: 1,
        lastDispatchAt: null,
      }),
    );
    await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'chatwoot',
        instanceId: 'retire-refused',
        deliveryId,
        attempts: 0,
        lastError: 'inline dispatch failed',
        payload: { route: 'chatwoot', method: 'POST', ingress },
        redriven: false,
      }),
    );

    // The database stops answering writes the moment the row goes out.
    let away = false;
    const refused = () =>
      Object.assign(new DatabaseError('database "openwa" is not currently accepting connections', 118, 'error'), {
        severity: 'FATAL',
        code: '55000',
      });
    const writeFailure = failures.update.bind(failures);
    const writeEvent = events.update.bind(events);
    const failureUpdate = jest
      .spyOn(failures, 'update')
      .mockImplementation((criteria, partial) => (away ? Promise.reject(refused()) : writeFailure(criteria, partial)));
    const eventUpdate = jest
      .spyOn(events, 'update')
      .mockImplementation((criteria, partial) => (away ? Promise.reject(refused()) : writeEvent(criteria, partial)));
    dispatchWebhookForInstance.mockReset();
    dispatchWebhookForInstance.mockImplementationOnce(() => {
      away = true;
      return Promise.resolve();
    });
    const dispatches = () =>
      (dispatchWebhookForInstance.mock.calls as IngressJobData[][]).filter(([job]) => job.deliveryId === deliveryId)
        .length;
    try {
      await request(app.getHttpServer())
        .post('/api/integration/instances/chatwoot/retire-refused/redrive')
        .set('X-API-Key', key);
      away = false;
      await app
        .get(IngressReconcilerService)
        .sweep({ intervalMs: 60_000, graceMs: 0, batchSize: 50, maxAttempts: 5 }, new Date(Date.now() + 1000));
      await request(app.getHttpServer())
        .post('/api/integration/instances/chatwoot/retire-refused/redrive')
        .set('X-API-Key', key)
        .expect(201);

      expect(dispatches()).toBe(1);
    } finally {
      failureUpdate.mockRestore();
      eventUpdate.mockRestore();
      dispatchWebhookForInstance.mockReset();
    }
  });

  // Rows of the batch may already have gone out, so a refused put-back is no database to simply retry against.
  it('answers 500, not 503, to a redrive whose failed replay the database would not put back', async () => {
    const failures = app.get<Repository<IntegrationDeliveryFailure>>(
      getRepositoryToken(IntegrationDeliveryFailure, 'data'),
    );
    await request(app.getHttpServer())
      .post(`${base}/chatwoot/instances`)
      .set('X-API-Key', key)
      .send({ instanceId: 'put-back-refused' })
      .expect(201);
    await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'chatwoot',
        instanceId: 'put-back-refused',
        deliveryId: null,
        attempts: 0,
        lastError: 'inline dispatch failed',
        payload: { route: 'chatwoot', method: 'POST', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
        redriven: false,
      }),
    );
    const refused = () =>
      Object.assign(new DatabaseError('database "openwa" is not currently accepting connections', 118, 'error'), {
        severity: 'FATAL',
        code: '55000',
      });
    const write = failures.update.bind(failures);
    // The put-back of a failed replay carries its error; every other write goes through.
    const putBack = jest
      .spyOn(failures, 'update')
      .mockImplementation((criteria, partial) =>
        'lastError' in (partial as object) ? Promise.reject(refused()) : write(criteria, partial),
      );
    dispatchWebhookForInstance.mockReset();
    dispatchWebhookForInstance.mockRejectedValueOnce(new Error('plugin unavailable'));
    try {
      const res = await request(app.getHttpServer())
        .post('/api/integration/instances/chatwoot/put-back-refused/redrive')
        .set('X-API-Key', key);

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
      expect(putBack).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ lastError: 'plugin unavailable' }),
      );
    } finally {
      putBack.mockRestore();
      dispatchWebhookForInstance.mockReset();
    }
  });
});
