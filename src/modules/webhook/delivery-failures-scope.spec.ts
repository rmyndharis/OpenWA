// GET /webhooks/delivery-failures takes sessionId as a QUERY param, which the ApiKeyGuard fence
// (route-params only) does not scope. A session-restricted ADMIN key must not read another session's
// failed-delivery rows — which carry the webhook URL, event, idempotencyKey and lastError. Exercised
// end-to-end against a real in-memory DB, mirroring webhook-session-scope.spec.ts.
import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { Server } from 'http';
import { DataSource } from 'typeorm';
import { WebhookService } from './webhook.service';
import { WebhookRedriveService } from './webhook-redrive.service';
import { WebhooksListController } from './webhooks-list.controller';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { Webhook } from './entities/webhook.entity';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { AuditService } from '../audit/audit.service';
import { applyGlobalValidation } from '../../config/app-validation';

describe('WebhookService.listDeliveryFailures session scoping', () => {
  let ds: DataSource;
  let service: WebhookService;

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [WebhookDeliveryFailure],
      synchronize: true,
    });
    await ds.initialize();
    const failureRepo = ds.getRepository(WebhookDeliveryFailure);
    const cfg = { get: () => false };
    // 2nd arg is the delivery-failure repo; the webhook/session repos and the delivery service
    // (5th arg) are never touched by the scoping paths under test.
    service = new WebhookService({} as never, failureRepo, {} as never, cfg as never, {} as never);
    for (const sessionId of ['sessA', 'sessB']) {
      await failureRepo.save(
        failureRepo.create({
          webhookId: `wh-${sessionId}`,
          sessionId,
          event: 'message.received',
          url: `https://${sessionId}.example/hook`,
          attempts: 3,
          lastError: 'ECONNREFUSED',
        }),
      );
    }
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('a key scoped to sessA sees only sessA failures, never sessB', async () => {
    const rows = await service.listDeliveryFailures({}, ['sessA']);
    expect(rows.map(r => r.sessionId)).toEqual(['sessA']);
  });

  it('a scoped key requesting sessB (outside its scope) gets nothing', async () => {
    const rows = await service.listDeliveryFailures({ sessionId: 'sessB' }, ['sessA']);
    expect(rows).toEqual([]);
  });

  it('an unrestricted key (null allowlist) sees all sessions', async () => {
    const rows = await service.listDeliveryFailures({}, null);
    expect(rows.map(r => r.sessionId).sort()).toEqual(['sessA', 'sessB']);
  });

  it('an unrestricted key can narrow to a single session via the query param', async () => {
    const rows = await service.listDeliveryFailures({ sessionId: 'sessB' }, null);
    expect(rows.map(r => r.sessionId)).toEqual(['sessB']);
  });

  it('rejects repeated, non-string, or NUL sessionId filters with 400 in both controller and service', async () => {
    const controller = new WebhooksListController(service, {} as never, {} as never);
    for (const bad of [['sessA', 'sessB'], { nested: 'sessA' }, 'sessA\0bad']) {
      await expect(controller.deliveryFailures(undefined, bad as unknown as string)).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.listDeliveryFailures({ sessionId: bad as unknown as string }, null)).rejects.toThrow(
        BadRequestException,
      );
    }
  });

  it('rejects repeated and NUL sessionId over HTTP with global validation enabled', async () => {
    const listDeliveryFailures = jest.fn().mockResolvedValue([]);
    const moduleRef = await Test.createTestingModule({
      controllers: [WebhooksListController],
      providers: [
        { provide: WebhookService, useValue: { listDeliveryFailures } },
        { provide: WebhookRedriveService, useValue: {} },
        { provide: AuditService, useValue: {} },
      ],
    }).compile();
    const app = moduleRef.createNestApplication();
    applyGlobalValidation(app);
    await app.init();
    try {
      for (const query of ['sessionId=sessA&sessionId=sessB', 'sessionId=sessA%00bad']) {
        await request(app.getHttpServer() as Server)
          .get(`/api/webhooks/delivery-failures?${query}`)
          .expect(400);
      }
      expect(listDeliveryFailures).not.toHaveBeenCalled();

      await request(app.getHttpServer() as Server)
        .get('/api/webhooks/delivery-failures?sessionId=sessA')
        .expect(200);
      expect(listDeliveryFailures).toHaveBeenCalledWith(
        { sessionId: 'sessA', limit: undefined, offset: undefined },
        undefined,
      );
    } finally {
      await app.close();
    }
  });
});

// With payload retention on, a failure row keeps the whole event it was built from, which can be a message
// body. The route serializes the rows it gets as they are, so the column staying out of the read is what
// keeps that text from every key that may list failures.
describe('WebhookService.listDeliveryFailures retained event body', () => {
  let ds: DataSource;
  let service: WebhookService;

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Webhook, WebhookDeliveryFailure],
      synchronize: true,
    });
    await ds.initialize();
    const failureRepo = ds.getRepository(WebhookDeliveryFailure);
    const webhookRepo = ds.getRepository(Webhook);
    const cfg = {
      get: (key: string, fallback?: unknown) => (key === 'webhook.failurePayloadRetentionHours' ? 24 : fallback),
    };
    service = new WebhookService(webhookRepo, failureRepo, {} as never, cfg as never, {} as never);
    await ds.getRepository(Session).save({ id: 'sessA', name: 'sessA', status: SessionStatus.READY, config: {} });
    // The row is replayable only while its webhook exists.
    const webhook = await webhookRepo.save({ sessionId: 'sessA', url: 'https://sessA.example/hook' });
    await failureRepo.save(
      failureRepo.create({
        webhookId: webhook.id,
        sessionId: 'sessA',
        event: 'message.received',
        url: 'https://sessA.example/hook',
        idempotencyKey: 'key-1',
        attempts: 3,
        lastError: 'ECONNREFUSED',
        payload: { body: 'private message text' },
      }),
    );
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('flags a row as replayable without returning the event body it retains', async () => {
    const rows = await service.listDeliveryFailures({}, null);

    expect(rows.map(r => r.replayable)).toEqual([true]);
    expect(JSON.stringify(rows)).not.toContain('private message text');
  });
});
