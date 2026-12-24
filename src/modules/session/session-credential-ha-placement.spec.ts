import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { DataSource } from 'typeorm';
import { Observable, lastValueFrom, of } from 'rxjs';
import { BadRequestException, ConflictException, type CallHandler, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  NODE_PROOF_CHALLENGE_HEADER,
  NODE_PROOF_HEADER,
  signForwardedHop,
  signNodeProof,
  verifyNodeProof,
} from '../../common/security/inter-node-proxy-auth';
import { Session, SessionStatus } from './entities/session.entity';
import { Message } from '../message/entities/message.entity';
import { MessageBatch } from '../message/entities/message-batch.entity';
import { SendIdempotencyKey } from '../message/entities/send-idempotency-key.entity';
import { ConversationMapping } from '../integration/entities/conversation-mapping.entity';
import { PacingChatSpelling } from '../message/entities/pacing-chat-spelling.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { IntegrationDeliveryFailure } from '../integration/entities/integration-delivery-failure.entity';
import { Template } from '../template/entities/template.entity';
import { AutomationRule } from '../automation/entities/automation-rule.entity';
import { BaileysStoredMessage } from '../../engine';
import { ChatState } from '../../engine/adapters/baileys-chat-state.entity';
import { StatusUpdate } from '../status-store/entities/status-update.entity';
import { SessionOwnershipService, normalizeNodeUrl } from './session-ownership.service';
import { SessionEngineLifecycle } from './session-engine-lifecycle.service';
import { SessionService } from './session.service';
import { SessionController } from './session.controller';
import { SessionProxyInterceptor, FORWARDED_HEADER } from './session-proxy.interceptor';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { SessionTakeoverService } from '../takeover/session-takeover.service';
import { EngineStatus, type EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';
import { waitUntil } from '../../../test/helpers/wait-until';

const SID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('Credential-aware HA session placement', () => {
  let ds: DataSource;
  let cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    cleanups = [];
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [
        Session,
        Message,
        MessageBatch,
        SendIdempotencyKey,
        ConversationMapping,
        PacingChatSpelling,
        Webhook,
        WebhookOutboxEvent,
        WebhookDeliveryFailure,
        IntegrationDeliveryFailure,
        Template,
        AutomationRule,
        BaileysStoredMessage,
        ChatState,
        StatusUpdate,
      ],
      synchronize: true,
    }).initialize();
  });

  afterEach(async () => {
    for (const cleanup of cleanups) await cleanup();
    await ds.destroy();
  });

  const makeConfig = (values: Record<string, unknown>): ConfigService =>
    ({
      get: jest.fn((key: string, def?: unknown) => (key in values ? values[key] : def)),
    }) as unknown as ConfigService;

  function buildNode(opts: {
    nodeId: string;
    nodeUrl?: string;
    hasCreds: (id: string) => boolean;
    credentialFingerprint?: (id: string) => string | null;
    autoStart?: boolean;
  }) {
    const sessions = ds.getRepository(Session);
    const messages = ds.getRepository(Message);
    const config = makeConfig({
      'session.nodeId': opts.nodeId,
      'session.nodeUrl': opts.nodeUrl ?? '',
      'session.leaseTtlMs': 60_000,
      'session.leaseHeartbeatMs': 20_000,
      'session.takeoverSweepMs': 30_000,
      features: { autoStartSessions: opts.autoStart ?? true },
    });
    const ownership = new SessionOwnershipService(sessions, config);
    const registry = new EngineRegistry();
    let lastCallbacks: EngineEventCallbacks | undefined;
    let engineStatus = EngineStatus.INITIALIZING;
    const engine = {
      initialize: jest.fn((cb: EngineEventCallbacks) => {
        engineStatus = EngineStatus.INITIALIZING;
        lastCallbacks = {
          ...cb,
          onReady: (phone, pushName) => {
            engineStatus = EngineStatus.READY;
            cb.onReady?.(phone, pushName);
          },
          onDisconnected: reason => {
            engineStatus = EngineStatus.DISCONNECTED;
            cb.onDisconnected?.(reason);
          },
        };
        return Promise.resolve();
      }),
      disconnect: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockResolvedValue(undefined),
      forceDestroy: jest.fn().mockResolvedValue(undefined),
      logout: jest.fn().mockResolvedValue(undefined),
      getStatus: jest.fn(() => engineStatus),
      getPhoneNumber: jest.fn(() => '628111'),
    };
    const factory = {
      create: jest.fn(() => engine),
      purgeSessionData: jest.fn().mockResolvedValue(undefined),
      hasAuthCredentials: jest.fn((id: string) => opts.hasCreds(id)),
      ...(opts.credentialFingerprint
        ? { credentialFingerprint: jest.fn((id: string) => opts.credentialFingerprint!(id)) }
        : {}),
    };
    const watchdog = { start: jest.fn(), stop: jest.fn(), clear: jest.fn() };
    const presence = { clear: jest.fn(), getOwnIntent: jest.fn() };
    const eventsGateway = {
      emitSessionStatus: jest.fn(),
      emitSessionDisconnected: jest.fn(),
      emitSessionAuthenticated: jest.fn(),
      emitQRCode: jest.fn(),
    };
    const webhooks = { dispatch: jest.fn().mockResolvedValue(undefined) };
    const hooks = { execute: jest.fn().mockResolvedValue({ continue: true }) };
    const lifecycle = new SessionEngineLifecycle(
      sessions,
      ds,
      factory as never,
      registry,
      watchdog as never,
      {
        holdsInbound: false,
        forgetSession: jest.fn(),
        settleParkedChanges: jest.fn(),
        drainInboundCommits: jest.fn().mockResolvedValue(true),
      } as never,
      new SessionErrorStore(),
      new SessionRestrictionStore(),
      presence as never,
      eventsGateway as never,
      webhooks as never,
      hooks as never,
      {} as never,
      config,
      undefined,
      undefined,
      ownership,
    );
    const service = new SessionService(
      sessions,
      messages,
      ds,
      registry,
      watchdog as never,
      new SessionErrorStore(),
      new SessionRestrictionStore(),
      presence as never,
      hooks as never,
      lifecycle,
      {} as never,
      config,
      ownership,
    );
    const takeover = new SessionTakeoverService(service, ownership, config);
    cleanups.push(async () => {
      takeover.onModuleDestroy();
      await takeover.beforeApplicationShutdown();
      ownership.stopHeartbeat();
      await lifecycle.shutdown();
    });
    return {
      sessions,
      ownership,
      registry,
      factory,
      engine,
      hooks,
      lifecycle,
      service,
      takeover,
      callbacks: () => lastCallbacks,
    };
  }

  describe('pairedNodeId and pairedNodeUrl persistence', () => {
    it('records pairedNodeId and pairedNodeUrl when READY, and clears them on logout and terminal unlink', async () => {
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => true,
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({ id: SID, name: 'wa-1', status: SessionStatus.CREATED, phone: null, config: {} }),
      );

      await nodeA.service.start(SID, { explicit: true });
      nodeA.callbacks()?.onReady?.('628111', 'Alice');

      await waitUntil(async () => (await nodeA.sessions.findOneByOrFail({ id: SID })).pairedNodeId === 'pod-a');
      expect(await nodeA.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        status: SessionStatus.READY,
        phone: '628111',
        pairedNodeId: 'pod-a',
        pairedNodeUrl: 'http://pod-a:2785/',
      });

      await nodeA.service.logout(SID);
      expect(await nodeA.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        phone: null,
        pairedNodeId: null,
        pairedNodeUrl: null,
      });

      // Re-pair then unlink from WhatsApp (LOGOUT disconnect) also clears pairedNodeId/pairedNodeUrl.
      await nodeA.service.start(SID, { explicit: true });
      nodeA.callbacks()?.onReady?.('628111', 'Alice');
      await waitUntil(async () => (await nodeA.sessions.findOneByOrFail({ id: SID })).pairedNodeId === 'pod-a');

      nodeA.callbacks()?.onDisconnected?.('LOGOUT');
      await waitUntil(async () => (await nodeA.sessions.findOneByOrFail({ id: SID })).pairedNodeId === null);
      expect(await nodeA.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        phone: null,
        pairedNodeId: null,
        pairedNodeUrl: null,
      });
    });
  });

  describe('takeover sweep credential guard', () => {
    it.each([true, false])(
      'skips lapsed linked session without local credentials when AUTO_START_SESSIONS=%s and does not steal its lease',
      async autoStart => {
        const nodeB = buildNode({
          nodeId: 'pod-b',
          nodeUrl: 'http://pod-b:2785',
          hasCreds: () => false,
          autoStart,
        });
        const expiredLongAgo = new Date(Date.now() - 5 * 60_000);
        await nodeB.sessions.save(
          nodeB.sessions.create({
            id: SID,
            name: 'pod-a-session',
            status: SessionStatus.READY,
            phone: '628111',
            nodeId: 'pod-a',
            nodeUrl: 'http://pod-a:2785',
            pairedNodeId: 'pod-a',
            pairedNodeUrl: 'http://pod-a:2785',
            leaseExpiresAt: expiredLongAgo,
            config: {},
          }),
        );
        const warnSpy = jest.spyOn((nodeB.takeover as unknown as { logger: { warn: jest.Mock } }).logger, 'warn');

        await nodeB.takeover.sweep();
        await nodeB.takeover.sweep();

        // Status is still corrected to DISCONNECTED so UI does not lie, while lease stays on pod-a and no engine starts.
        const row = await nodeB.sessions.findOneByOrFail({ id: SID });
        expect(row.status).toBe(SessionStatus.DISCONNECTED);
        expect(row.nodeId).toBe('pod-a');
        expect(nodeB.factory.create).not.toHaveBeenCalled();
        expect(nodeB.ownership.owns(SID)).toBe(false);
        if (autoStart) {
          const credWarns = warnSpy.mock.calls.filter(
            ([, meta]) => (meta as { action?: string } | undefined)?.action === 'takeover_skipped_no_credentials',
          );
          expect(credWarns).toHaveLength(1);
        }
      },
    );

    it('adopts a lapsed linked session when this node has local credentials (shared RWX or same PVC recreate)', async () => {
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: id => id === SID,
        autoStart: true,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'shared-vol-session',
          status: SessionStatus.READY,
          phone: '628111',
          nodeId: 'pod-a',
          pairedNodeId: 'pod-a',
          leaseExpiresAt: new Date(Date.now() - 10_000),
          config: {},
        }),
      );

      await nodeB.takeover.sweep();

      expect(nodeB.factory.create).toHaveBeenCalledTimes(1);
      expect(nodeB.ownership.owns(SID)).toBe(true);
    });
  });

  describe('boot auto-start credential guard', () => {
    it('skips linked sessions whose credentials are absent on this node without claiming them', async () => {
      const LOCAL_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: id => id === LOCAL_ID,
        autoStart: true,
      });
      await nodeB.sessions.save([
        nodeB.sessions.create({
          id: SID,
          name: 'foreign-creds',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
        nodeB.sessions.create({
          id: LOCAL_ID,
          name: 'local-creds',
          status: SessionStatus.DISCONNECTED,
          phone: '628222',
          pairedNodeId: 'pod-b',
          pairedNodeUrl: 'http://pod-b:2785',
          config: {},
        }),
      ]);

      await (nodeB.service as unknown as { autoStartSessions(): Promise<void> }).autoStartSessions();

      expect(nodeB.factory.create).toHaveBeenCalledTimes(1);
      expect(nodeB.factory.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: LOCAL_ID }));
      expect(nodeB.ownership.owns(SID)).toBe(false);
      expect((await nodeB.sessions.findOneByOrFail({ id: SID })).nodeId).toBeNull();
    });
  });

  describe('explicit POST /start credential guard', () => {
    it('returns 409 naming pairedNodeId without claiming when credentials belong to another node and relink is false', async () => {
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: () => false,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'paired-on-a',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );

      await expect(nodeB.service.start(SID, { explicit: true })).rejects.toThrow(ConflictException);
      await expect(nodeB.service.start(SID, { explicit: true })).rejects.toThrow(/pod-a.*relink=true/i);
      expect(nodeB.factory.create).not.toHaveBeenCalled();
      expect(nodeB.ownership.owns(SID)).toBe(false);
      expect((await nodeB.sessions.findOneByOrFail({ id: SID })).nodeId).toBeNull();
    });

    it('allows explicit POST /start with relink=true on another node, clearing old pairedNodeId until READY updates it', async () => {
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: () => false,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'paired-on-a',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );

      await nodeB.service.start(SID, { explicit: true, relink: true });
      expect(nodeB.factory.create).toHaveBeenCalledTimes(1);
      expect(await nodeB.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        pairedNodeId: null,
        pairedNodeUrl: null,
      });

      nodeB.callbacks()?.onReady?.('628111', 'Alice');
      await waitUntil(async () => (await nodeB.sessions.findOneByOrFail({ id: SID })).pairedNodeId === 'pod-b');
      expect(await nodeB.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        pairedNodeId: 'pod-b',
        pairedNodeUrl: 'http://pod-b:2785/',
      });
    });

    it('keeps pairedNodeId and pairedNodeUrl intact if session:starting hook throws during relink=true start', async () => {
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: () => false,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'paired-on-a',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );
      nodeB.hooks.execute.mockRejectedValueOnce(new Error('starting hook rejected'));

      await expect(nodeB.service.start(SID, { explicit: true, relink: true })).rejects.toThrow(
        'starting hook rejected',
      );
      expect(nodeB.factory.create).not.toHaveBeenCalled();
      expect(await nodeB.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        pairedNodeId: 'pod-a',
        pairedNodeUrl: 'http://pod-a:2785',
      });
    });

    it('keeps pairedNodeId and pairedNodeUrl intact if initializeEngine fails during relink=true start', async () => {
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: () => false,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'paired-on-a',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );
      nodeB.engine.initialize.mockRejectedValueOnce(new Error('browser launch failed'));

      await expect(nodeB.service.start(SID, { explicit: true, relink: true })).rejects.toThrow('browser launch failed');
      expect(await nodeB.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        pairedNodeId: 'pod-a',
        pairedNodeUrl: 'http://pod-a:2785',
      });
    });

    it('preserves new node pairedNodeId if onReady fires during initializeEngine on relink=true start', async () => {
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: () => false,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'paired-on-a',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );
      nodeB.engine.initialize.mockImplementationOnce(cb => {
        nodeB.engine.getStatus.mockReturnValue(EngineStatus.READY);
        cb.onReady?.('628111', 'Alice');
        return Promise.resolve();
      });

      const returned = await nodeB.service.start(SID, { explicit: true, relink: true });
      expect(returned).toMatchObject({
        pairedNodeId: 'pod-b',
        pairedNodeUrl: 'http://pod-b:2785/',
      });
      expect(await nodeB.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        pairedNodeId: 'pod-b',
        pairedNodeUrl: 'http://pod-b:2785/',
      });
    });

    it('preserves pairedNodeId on same-node relink=true when onReady fired while statusWrite is still in flight', async () => {
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => true,
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({
          id: SID,
          name: 'paired-on-a',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );

      let releaseStatusWrite!: () => void;
      const statusHeld = new Promise<void>(resolve => (releaseStatusWrite = resolve));
      const origUpdate = nodeA.sessions.update.bind(nodeA.sessions);
      jest.spyOn(nodeA.sessions, 'update').mockImplementation((where, partial) => {
        if ((partial as { status?: SessionStatus }).status === SessionStatus.READY) {
          return statusHeld.then(() => origUpdate(where, partial));
        }
        return origUpdate(where, partial);
      });

      nodeA.engine.initialize.mockImplementationOnce(cb => {
        nodeA.engine.getStatus.mockReturnValue(EngineStatus.READY);
        cb.onReady?.('628111', 'Alice');
        return Promise.resolve();
      });

      const returned = await nodeA.service.start(SID, { explicit: true, relink: true });
      expect(returned).toMatchObject({
        pairedNodeId: 'pod-a',
        pairedNodeUrl: 'http://pod-a:2785/',
      });

      releaseStatusWrite();
      await waitUntil(async () => (await nodeA.sessions.findOneByOrFail({ id: SID })).status === SessionStatus.READY);
      expect(await nodeA.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        status: SessionStatus.READY,
        pairedNodeId: 'pod-a',
        pairedNodeUrl: 'http://pod-a:2785/',
      });
    });

    it('allows explicit POST /start on single-node or same-node even when local auth dir is missing', async () => {
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => false,
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({
          id: SID,
          name: 'wiped-local',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );

      await expect(nodeA.service.start(SID, { explicit: true })).resolves.toMatchObject({ id: SID });
      expect(nodeA.factory.create).toHaveBeenCalledTimes(1);
    });

    it('allows explicit POST /start when pairedNodeId is null (legacy single-node row) and local auth dir is missing', async () => {
      const nodeA = buildNode({
        nodeId: 'pod-a',
        hasCreds: () => false,
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({
          id: SID,
          name: 'legacy-row',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: null,
          pairedNodeUrl: null,
          config: {},
        }),
      );

      await expect(nodeA.service.start(SID, { explicit: true })).resolves.toMatchObject({ id: SID });
      expect(nodeA.factory.create).toHaveBeenCalledTimes(1);
    });

    describe('placement matrix (explicit POST /start, no relink, no local credentials)', () => {
      // nodeUrl '' = single node; pairedNodeUrl null = paired by an unrouted node
      it.each([
        // row  node      nodeUrl              pairedNodeId   pairedNodeUrl          expected
        ['S3', 'new-host', '', 'old-host', null, 'started'],
        ['S6', 'pod-a', 'http://pod-a:2785', 'pod-a', 'http://pod-a:2785', 'started'],
        ['S7', 'pod-a', '', null, null, 'started'],
        ['H2', 'pod-b', 'http://pod-b:2785', 'pod-a', 'http://pod-a:2785', 'refused:pod-a'],
        ['H4', 'pod-b', 'http://pod-b:2785', null, null, 'refused'],
        ['H6b', 'pod-a2', 'http://pod-a:2785', 'pod-a', 'http://pod-a:2785', 'refused:pod-a'],
        ['H22', 'pod-1', 'http://svc:2785', 'pod-0', 'http://svc:2785', 'refused:pod-0'],
        ['U1', 'pod-b', '', 'pod-a', null, 'started'],
      ] as const)('%s', async (_row, nodeId, nodeUrl, pairedNodeId, pairedNodeUrl, expected) => {
        const node = buildNode({ nodeId, nodeUrl, hasCreds: () => false });
        await node.sessions.save(
          node.sessions.create({
            id: SID,
            name: 'm',
            status: SessionStatus.DISCONNECTED,
            phone: '628111',
            pairedNodeId,
            pairedNodeUrl,
            config: {},
          }),
        );
        const outcome = await node.service.start(SID, { explicit: true }).then(
          () => 'started',
          (e: { response?: { code?: string; pairedNodeId?: string } }) =>
            e.response?.code === 'SESSION_CREDENTIALS_ON_OTHER_NODE'
              ? `refused${e.response.pairedNodeId ? `:${e.response.pairedNodeId}` : ''}`
              : `other:${e instanceof Error ? e.message : JSON.stringify(e)}`,
        );
        expect(outcome).toBe(expected);
        expect(node.factory.create).toHaveBeenCalledTimes(expected === 'started' ? 1 : 0);
      });

      it('H5: allows explicit POST /start on a routed node with local credentials when pairedNodeId is null', async () => {
        const nodeA = buildNode({
          nodeId: 'pod-a',
          nodeUrl: 'http://pod-a:2785',
          hasCreds: () => true,
        });
        await nodeA.sessions.save(
          nodeA.sessions.create({
            id: SID,
            name: 'legacy-routed-with-creds',
            status: SessionStatus.DISCONNECTED,
            phone: '628111',
            pairedNodeId: null,
            pairedNodeUrl: null,
            config: {},
          }),
        );

        await expect(nodeA.service.start(SID, { explicit: true })).resolves.toMatchObject({ id: SID });
        expect(nodeA.factory.create).toHaveBeenCalledTimes(1);
      });
    });

    it('returns 400 already started instead of 409 when a second explicit POST /start arrives for a running engine lacking local credentials', async () => {
      let creds = true;
      const node = buildNode({
        nodeId: 'new-host',
        nodeUrl: 'http://new-host:2785',
        hasCreds: () => creds,
      });
      await node.sessions.save(
        node.sessions.create({
          id: SID,
          name: 'running-foreign-affinity',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'old-host',
          pairedNodeUrl: 'http://old-host:2785',
          config: {},
        }),
      );

      await node.service.start(SID, { explicit: true });
      creds = false;

      await expect(node.service.start(SID, { explicit: true })).rejects.toThrow(
        new BadRequestException('Session is already started'),
      );
      expect(node.factory.create).toHaveBeenCalledTimes(1);
    });

    it('returns 400 already starting instead of 409 when a second explicit POST /start arrives while a start is still initializing', async () => {
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: () => false,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'starting-relink',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://pod-a:2785',
          config: {},
        }),
      );
      let releaseHook!: () => void;
      const hookHeld = new Promise<void>(resolve => {
        releaseHook = resolve;
      });
      nodeB.hooks.execute.mockImplementationOnce(async () => {
        await hookHeld;
        return { continue: true };
      });

      const firstStart = nodeB.service.start(SID, { explicit: true, relink: true });
      await waitUntil(() => nodeB.hooks.execute.mock.calls.length === 1);

      await expect(nodeB.service.start(SID, { explicit: true })).rejects.toThrow(
        new BadRequestException('Session is already starting'),
      );

      releaseHook();
      await expect(firstStart).resolves.toMatchObject({ id: SID });
      expect(nodeB.factory.create).toHaveBeenCalledTimes(1);
    });

    it('SessionController.start parses relink query parameter and rejects invalid values', async () => {
      const start = jest.fn().mockResolvedValue({
        id: SID,
        name: 'wa',
        status: SessionStatus.INITIALIZING,
        phone: null,
        pushName: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const controller = new SessionController(
        { start, engineLoaded: jest.fn().mockReturnValue(true) } as never,
        { logInfo: jest.fn().mockResolvedValue(undefined) } as never,
        {} as never,
      );

      await controller.start(SID, 'true');
      expect(start).toHaveBeenLastCalledWith(SID, { explicit: true, relink: true });

      await controller.start(SID, '1');
      expect(start).toHaveBeenLastCalledWith(SID, { explicit: true, relink: true });

      await controller.start(SID, 'false');
      expect(start).toHaveBeenLastCalledWith(SID, { explicit: true });

      await controller.start(SID, undefined);
      expect(start).toHaveBeenLastCalledWith(SID, { explicit: true });

      await expect(controller.start(SID, 'yes')).rejects.toThrow(BadRequestException);
    });
  });

  describe('SessionProxyInterceptor paired-node forwarding', () => {
    const startPeer = async (proofOpts?: { secret: string }) => {
      const seen: Array<{ method?: string; url?: string; forwarded?: string }> = [];
      let peerNodeUrl = '';
      const server = http.createServer((req, res) => {
        if (proofOpts && req.method === 'GET' && req.url === '/api/health/live') {
          const challenge = req.headers[NODE_PROOF_CHALLENGE_HEADER];
          if (typeof challenge === 'string') {
            res.setHeader(
              NODE_PROOF_HEADER,
              signNodeProof({ secret: proofOpts.secret, challenge, nodeUrl: peerNodeUrl }),
            );
            res.setHeader('Cache-Control', 'no-store');
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        seen.push({
          method: req.method,
          url: req.url,
          forwarded: typeof req.headers[FORWARDED_HEADER] === 'string' ? req.headers[FORWARDED_HEADER] : undefined,
        });
        res.statusCode = req.method === 'DELETE' ? 204 : 200;
        if (req.method !== 'DELETE') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.end();
        }
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}`;
      peerNodeUrl = normalizeNodeUrl(url);
      return {
        url,
        seen,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
      };
    };

    const closedPort = async (): Promise<number> => {
      const probe = http.createServer();
      await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
      const { port } = probe.address() as AddressInfo;
      await new Promise<void>(resolve => probe.close(() => resolve()));
      return port;
    };

    const makeInterceptor = (
      pairedNode: {
        id: string;
        pairedNodeId: string | null;
        pairedNodeUrl: string | null;
        pairedCredential?: string | null;
        pairedCredentialAt?: Date | null;
        connectedAt?: Date | null;
      } | null,
      opts: {
        nodeId?: string;
        nodeUrl?: string;
        proxySecret?: string;
        proxyTimeoutMs?: number;
        hasAuthCredentials?: (id: string) => boolean;
        credentialFingerprint?: (id: string) => string | null;
        liveOwner?: { id: string; nodeId: string | null; nodeUrl: string | null; leaseExpiresAt: Date | null } | null;
        sessionExists?: boolean | (() => Promise<boolean>);
      } = {},
    ) => {
      const ownership = {
        nodeId: opts.nodeId ?? 'pod-b',
        nodeUrl: opts.nodeUrl ?? 'http://127.0.0.1:2785',
        findLiveOwner: jest.fn().mockResolvedValue(opts.liveOwner ?? null),
        findPairedNode: jest.fn().mockResolvedValue(pairedNode),
      };
      const config = makeConfig({
        'session.proxyTimeoutMs': opts.proxyTimeoutMs ?? 5000,
        'session.proxySecret': opts.proxySecret ?? '',
        'database.type': 'sqlite',
      });
      const engineFactory = {
        hasAuthCredentials: jest.fn((id: string) => opts.hasAuthCredentials?.(id) ?? false),
        purgeSessionData: jest.fn().mockResolvedValue(undefined),
        ...(opts.credentialFingerprint
          ? { credentialFingerprint: jest.fn((id: string) => opts.credentialFingerprint!(id)) }
          : {}),
      };
      const sessionsRepo =
        opts.sessionExists !== undefined
          ? {
              exists: jest.fn(() =>
                typeof opts.sessionExists === 'function' ? opts.sessionExists() : Promise.resolve(opts.sessionExists),
              ),
            }
          : {};
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        sessionsRepo as never,
        ownership as never,
        config,
        engineFactory as never,
      );
      const warn = jest
        .spyOn((interceptor as unknown as { logger: { warn: jest.Mock } }).logger, 'warn')
        .mockImplementation(() => undefined);
      return { interceptor, ownership, engineFactory, sessionsRepo, warn };
    };

    const run = async (
      interceptor: SessionProxyInterceptor,
      req: { method: string; originalUrl: string; headers?: Record<string, string>; params?: Record<string, string> },
    ) => {
      const res = {
        status: jest.fn(),
        setHeader: jest.fn(),
        send: jest.fn(),
        end: jest.fn(),
        json: jest.fn(),
      };
      res.status.mockReturnValue(res);
      const context = {
        getType: () => 'http',
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { 'x-api-key': 'k', 'content-type': 'application/json', ...req.headers },
            params: { sessionId: SID, ...req.params },
            method: req.method,
            originalUrl: req.originalUrl,
            body: {},
          }),
          getResponse: () => res,
        }),
      } as unknown as ExecutionContext;
      const handle = jest.fn(() => of('local'));
      const next: CallHandler = { handle };
      const out = await interceptor.intercept(context, next);
      const value = await lastValueFrom(out, { defaultValue: 'EMPTY' });
      return { value, handle, res };
    };

    it('forwards POST /start and DELETE on a stopped session to pairedNodeUrl', async () => {
      const peer = await startPeer();
      try {
        const { interceptor } = makeInterceptor({ id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: peer.url });

        const startRes = await run(interceptor, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` });
        expect(startRes.handle).not.toHaveBeenCalled();
        expect(startRes.res.status).toHaveBeenCalledWith(200);

        const delRes = await run(interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` });
        expect(delRes.handle).not.toHaveBeenCalled();
        expect(delRes.res.status).toHaveBeenCalledWith(204);

        expect(peer.seen).toEqual([
          { method: 'POST', url: `/api/sessions/${SID}/start`, forwarded: 'pod-b' },
          { method: 'DELETE', url: `/api/sessions/${SID}`, forwarded: 'pod-b' },
        ]);
      } finally {
        await peer.close();
      }
    });

    it('does not forward POST /start?relink=true or sub-resource DELETE routes to pairedNodeUrl', async () => {
      const peer = await startPeer();
      try {
        const { interceptor, ownership } = makeInterceptor({
          id: SID,
          pairedNodeId: 'pod-a',
          pairedNodeUrl: peer.url,
        });

        const relinkRes = await run(interceptor, {
          method: 'POST',
          originalUrl: `/api/sessions/${SID}/start?relink=true`,
        });
        expect(relinkRes.value).toBe('local');
        expect(relinkRes.handle).toHaveBeenCalledTimes(1);

        const msgDelRes = await run(interceptor, {
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}/messages/m1`,
        });
        expect(msgDelRes.value).toBe('local');
        expect(msgDelRes.handle).toHaveBeenCalledTimes(1);

        expect(peer.seen).toEqual([]);
        expect(ownership.findPairedNode).not.toHaveBeenCalled();
      } finally {
        await peer.close();
      }
    });

    it('refuses a paired-node forward with 421 when the one-hop forwarded header lands on a node not hosting it', async () => {
      const peer = await startPeer();
      try {
        const { interceptor } = makeInterceptor({ id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: peer.url });
        await expect(
          run(interceptor, {
            method: 'POST',
            originalUrl: `/api/sessions/${SID}/start`,
            headers: { [FORWARDED_HEADER]: 'pod-c' },
          }),
        ).rejects.toMatchObject({ status: 421 });
        expect(peer.seen).toEqual([]);
      } finally {
        await peer.close();
      }
    });

    it('falls back cleanly to local handling on POST /start and refuses DELETE with 503 when pairedNodeUrl is unreachable at connect time', async () => {
      const deadPort = await closedPort();
      const { interceptor } = makeInterceptor({
        id: SID,
        pairedNodeId: 'pod-a',
        pairedNodeUrl: `http://127.0.0.1:${deadPort}`,
      });

      const startRes = await run(interceptor, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` });
      expect(startRes.value).toBe('local');
      expect(startRes.handle).toHaveBeenCalledTimes(1);
      expect(startRes.res.status).not.toHaveBeenCalled();

      await expect(run(interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` })).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('pod-a') as string,
      });
    });

    it('serves a renamed node own stopped session through one hop to its own URL', async () => {
      const secret = 'x'.repeat(32);
      const app = express();
      let receiver!: SessionProxyInterceptor;
      let receiverCalls = 0;
      const dispatchReceiver = (req: express.Request, res: express.Response, next: express.NextFunction) => {
        const context = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        const handle = () => {
          if (req.path === '/api/health/live') {
            res.status(200).json({ status: 'ok' });
            return of({ status: 'ok' });
          }
          receiverCalls++;
          if (req.method === 'DELETE') {
            res.status(204).end();
            return of(undefined);
          }
          res.status(200).json({ started: true });
          return of({ started: true });
        };
        receiver.intercept(context, { handle }).then(
          obs => {
            lastValueFrom(obs, { defaultValue: undefined }).catch(next);
          },
          (err: unknown) => {
            const status = (err as { status?: number }).status ?? 500;
            res.status(status).json({ statusCode: status, message: (err as Error).message });
          },
        );
      };
      app.get('/api/health/live', dispatchReceiver);
      app.post('/api/sessions/:id/start', dispatchReceiver);
      app.delete('/api/sessions/:id', dispatchReceiver);
      const server = http.createServer(app);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const row = { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: serverUrl };
        let receiverHasCreds = true;
        const receiverSetup = makeInterceptor(row, {
          nodeId: 'pod-a2',
          nodeUrl: serverUrl,
          proxySecret: secret,
          hasAuthCredentials: () => receiverHasCreds,
        });
        receiver = receiverSetup.interceptor;
        const sender = makeInterceptor(row, {
          nodeId: 'pod-a2',
          nodeUrl: serverUrl,
          proxySecret: secret,
          hasAuthCredentials: () => true,
        }).interceptor;

        const startRes = await run(sender, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` });
        expect(startRes.handle).not.toHaveBeenCalled();
        expect(startRes.res.status).toHaveBeenCalledWith(200);

        const delRes = await run(sender, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` });
        expect(delRes.handle).not.toHaveBeenCalled();
        expect(delRes.res.status).toHaveBeenCalledWith(204);

        // Confirm the receiver's paired-node branch actually ran using req.params.id (not skipped via empty params).
        expect(receiverCalls).toBe(2);
        expect(receiverSetup.ownership.findPairedNode).toHaveBeenCalledWith(SID);
        expect(receiverSetup.engineFactory.hasAuthCredentials).toHaveBeenCalledWith(SID);

        // When the receiver no longer holds credentials, the same parameterized route hits the 421 guard instead of running locally.
        receiverHasCreds = false;
        const misdirectedRes = await run(sender, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` });
        expect(misdirectedRes.value).toBe('local');
        expect(misdirectedRes.handle).toHaveBeenCalledTimes(1);
        expect(receiverCalls).toBe(2);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('runs a hop-marked paired request locally when normalized NODE_URL matches pairedNodeUrl and local credentials exist', async () => {
      const { interceptor } = makeInterceptor(
        { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: 'HTTP://POD-A:2785' },
        { nodeId: 'pod-a2', nodeUrl: 'http://pod-a:2785/', hasAuthCredentials: () => true },
      );

      const startRes = await run(interceptor, {
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/start`,
        headers: { [FORWARDED_HEADER]: 'pod-b' },
      });
      expect(startRes.value).toBe('local');
      expect(startRes.handle).toHaveBeenCalledTimes(1);

      const delRes = await run(interceptor, {
        method: 'DELETE',
        originalUrl: `/api/sessions/${SID}`,
        headers: { [FORWARDED_HEADER]: 'pod-b' },
      });
      expect(delRes.value).toBe('local');
      expect(delRes.handle).toHaveBeenCalledTimes(1);
    });

    it('matches path-prefixed NODE_URL across trailing-slash differences on both membership probes and hop-marked paired requests', async () => {
      const secret = 'x'.repeat(32);
      const { interceptor } = makeInterceptor(
        { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: 'https://gw.example.com/node-a/' },
        {
          nodeId: 'pod-a2',
          nodeUrl: 'https://gw.example.com/node-a',
          proxySecret: secret,
          hasAuthCredentials: () => true,
        },
      );

      // Probe signed by node configured without trailing slash verifies against stored URL with trailing slash:
      const setHeader = jest.fn<void, [string, string]>();
      const probeRes = { status: jest.fn().mockReturnThis(), setHeader, json: jest.fn() };
      const challenge = 'e'.repeat(64);
      await lastValueFrom(
        await interceptor.intercept(
          {
            getType: () => 'http',
            getHandler: () => undefined,
            getClass: () => undefined,
            switchToHttp: () => ({
              getRequest: () => ({
                method: 'GET',
                originalUrl: '/api/health/live',
                headers: { [NODE_PROOF_CHALLENGE_HEADER]: challenge },
                params: {},
              }),
              getResponse: () => probeRes,
            }),
          } as unknown as ExecutionContext,
          { handle: () => of({ status: 'ok' }) },
        ),
      );
      const proof = setHeader.mock.calls.find(([header]) => header === NODE_PROOF_HEADER)?.[1];
      expect(
        verifyNodeProof({
          secret,
          challenge,
          nodeUrl: normalizeNodeUrl('https://gw.example.com/node-a/'),
          proof,
        }),
      ).toBe(true);

      // Hop-marked paired request also runs locally when only the path-prefix trailing slash differs:
      const signed = signForwardedHop({
        secret,
        nodeId: 'pod-b',
        method: 'POST',
        path: `/api/sessions/${SID}/start`,
      });
      const startRes = await run(interceptor, {
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/start`,
        headers: signed,
      });
      expect(startRes.value).toBe('local');
      expect(startRes.handle).toHaveBeenCalledTimes(1);
    });

    it('answers 421 to a hop-marked paired request without local credentials', async () => {
      const { interceptor } = makeInterceptor(
        { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: 'http://pod-a:2785' },
        { nodeId: 'pod-a2', nodeUrl: 'http://pod-a:2785', hasAuthCredentials: () => false },
      );

      await expect(
        run(interceptor, {
          method: 'POST',
          originalUrl: `/api/sessions/${SID}/start`,
          headers: { [FORWARDED_HEADER]: 'pod-b' },
        }),
      ).rejects.toMatchObject({ status: 421 });

      await expect(
        run(interceptor, {
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}`,
          headers: { [FORWARDED_HEADER]: 'pod-b' },
        }),
      ).rejects.toMatchObject({ status: 421 });
    });

    it('answers 421 when the receiver holds credentials but stored pairedNodeUrl is not its own NODE_URL', async () => {
      const { interceptor } = makeInterceptor(
        { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: 'http://pod-a:2785' },
        { nodeId: 'pod-c', nodeUrl: 'http://pod-c:2785', hasAuthCredentials: () => true },
      );

      await expect(
        run(interceptor, {
          method: 'POST',
          originalUrl: `/api/sessions/${SID}/start`,
          headers: { [FORWARDED_HEADER]: 'pod-b' },
        }),
      ).rejects.toMatchObject({ status: 421 });

      await expect(
        run(interceptor, {
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}`,
          headers: { [FORWARDED_HEADER]: 'pod-b' },
        }),
      ).rejects.toMatchObject({ status: 421 });
    });

    it('keeps 409 and logs session_forward_hop_unverified for unverified or skewed hops when SESSION_PROXY_SECRET is set, and runs valid signed hops', async () => {
      const secret = 'x'.repeat(32);
      const { interceptor, warn } = makeInterceptor(
        { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: 'http://pod-a:2785' },
        { nodeId: 'pod-a2', nodeUrl: 'http://pod-a:2785', proxySecret: secret, hasAuthCredentials: () => true },
      );

      await expect(
        run(interceptor, {
          method: 'POST',
          originalUrl: `/api/sessions/${SID}/start`,
          headers: { [FORWARDED_HEADER]: 'pod-b' },
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(warn).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ action: 'session_forward_hop_unverified', reason: 'signature' }),
      );

      await expect(
        run(interceptor, {
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}`,
          headers: { [FORWARDED_HEADER]: 'pod-b' },
        }),
      ).rejects.toMatchObject({ status: 409 });

      const skewedHeaders = signForwardedHop({
        secret,
        nodeId: 'pod-b',
        method: 'POST',
        path: `/api/sessions/${SID}/start`,
        nowMs: Date.now() - 60_000,
      });
      await expect(
        run(interceptor, {
          method: 'POST',
          originalUrl: `/api/sessions/${SID}/start`,
          headers: skewedHeaders,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(warn).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ action: 'session_forward_hop_unverified', reason: 'skew' }),
      );

      const signedHeaders = signForwardedHop({
        secret,
        nodeId: 'pod-b',
        method: 'POST',
        path: `/api/sessions/${SID}/start`,
      });
      const res = await run(interceptor, {
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/start`,
        headers: signedHeaders,
      });
      expect(res.value).toBe('local');
      expect(res.handle).toHaveBeenCalledTimes(1);
    });

    it('falls back when the paired target answers 421: POST /start handles locally and DELETE answers 503', async () => {
      const server = http.createServer((_req, res) => {
        res.statusCode = 421;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ statusCode: 421, message: 'Misdirected' }));
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const targetUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const { interceptor } = makeInterceptor({ id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: targetUrl });

        const startRes = await run(interceptor, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` });
        expect(startRes.value).toBe('local');
        expect(startRes.handle).toHaveBeenCalledTimes(1);

        await expect(run(interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` })).rejects.toMatchObject(
          {
            status: 503,
            message: expect.stringContaining('pod-a') as string,
          },
        );
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('allows relink=true then DELETE to remove a session whose paired node is gone for good', async () => {
      const deadPort = await closedPort();
      const nodeB = buildNode({
        nodeId: 'pod-b',
        nodeUrl: 'http://pod-b:2785',
        hasCreds: () => false,
      });
      await nodeB.sessions.save(
        nodeB.sessions.create({
          id: SID,
          name: 'gone-pod-session',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: `http://127.0.0.1:${deadPort}`,
          config: {},
        }),
      );

      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        nodeB.sessions,
        nodeB.ownership,
        makeConfig({ 'session.proxyTimeoutMs': 5000, 'session.proxySecret': '', 'database.type': 'sqlite' }),
        nodeB.factory as never,
      );

      const runWithHandler = async (
        method: string,
        originalUrl: string,
        handler: () => Promise<unknown>,
      ): Promise<unknown> => {
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn(),
          send: jest.fn(),
          end: jest.fn(),
          json: jest.fn(),
        };
        const context = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({
            getRequest: () => ({
              headers: { 'x-api-key': 'k', 'content-type': 'application/json' },
              params: { sessionId: SID },
              method,
              originalUrl,
              body: {},
            }),
            getResponse: () => res,
          }),
        } as unknown as ExecutionContext;
        const obs = await interceptor.intercept(context, {
          handle: () =>
            new Observable(sub => {
              handler().then(
                v => {
                  sub.next(v);
                  sub.complete();
                },
                e => sub.error(e),
              );
            }),
        });
        return lastValueFrom(obs, { defaultValue: undefined });
      };

      await expect(
        runWithHandler('DELETE', `/api/sessions/${SID}`, () => nodeB.service.delete(SID)),
      ).rejects.toMatchObject({ status: 503 });
      expect(await nodeB.sessions.findOneBy({ id: SID })).not.toBeNull();

      await expect(
        runWithHandler('POST', `/api/sessions/${SID}/start?relink=true`, () =>
          nodeB.service.start(SID, { explicit: true, relink: true }),
        ),
      ).resolves.toMatchObject({ id: SID });

      await expect(
        runWithHandler('DELETE', `/api/sessions/${SID}`, () => nodeB.service.delete(SID)),
      ).resolves.toBeUndefined();
      expect(await nodeB.sessions.findOneBy({ id: SID })).toBeNull();
      expect(nodeB.factory.purgeSessionData).toHaveBeenCalledWith(SID, 'gone-pod-session');
    });

    it('rewrites pairedNodeUrl of this node rows at boot and logs session_proxy_secret_missing when secret is unset', async () => {
      const OTHER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => false,
      });
      await nodeA.sessions.save([
        nodeA.sessions.create({
          id: SID,
          name: 'own-row',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://old:2785',
          config: {},
        }),
        nodeA.sessions.create({
          id: OTHER_ID,
          name: 'peer-row',
          status: SessionStatus.DISCONNECTED,
          phone: '628222',
          pairedNodeId: 'pod-c',
          pairedNodeUrl: 'http://pod-c:2785/',
          config: {},
        }),
      ]);
      const warn = jest
        .spyOn((nodeA.service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn')
        .mockImplementation(() => undefined);

      await nodeA.service.onModuleInit();

      expect((await nodeA.sessions.findOneByOrFail({ id: SID })).pairedNodeUrl).toBe('http://pod-a:2785/');
      expect((await nodeA.sessions.findOneByOrFail({ id: OTHER_ID })).pairedNodeUrl).toBe('http://pod-c:2785/');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('without verifying the target server'),
        expect.objectContaining({ action: 'session_proxy_secret_missing', nodeId: 'pod-a' }),
      );

      // Unrouted node does not rewrite rows or emit the proxy secret warning.
      const unrouted = buildNode({ nodeId: 'pod-c', nodeUrl: '', hasCreds: () => false });
      const unroutedWarn = jest
        .spyOn((unrouted.service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn')
        .mockImplementation(() => undefined);
      await unrouted.service.onModuleInit();
      expect((await unrouted.sessions.findOneByOrFail({ id: OTHER_ID })).pairedNodeUrl).toBe('http://pod-c:2785/');
      expect(unroutedWarn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'session_proxy_secret_missing' }),
      );
    });

    it('sends no credentials and rejects 503 when a reachable paired node answers 200 without membership proof', async () => {
      const secret = 'x'.repeat(32);
      const seen: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }> = [];
      const server = http.createServer((req, res) => {
        seen.push({ method: req.method, url: req.url, headers: req.headers });
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const targetUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const { interceptor, warn } = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: targetUrl },
          { proxySecret: secret },
        );

        await expect(
          run(interceptor, {
            method: 'POST',
            originalUrl: `/api/sessions/${SID}/start`,
            headers: { authorization: 'Bearer tok-secret', cookie: 'openwa_session=sess-secret' },
          }),
        ).rejects.toMatchObject({ status: 503 });
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'paired_node_proof_failed', status: 200 }),
        );

        await expect(run(interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` })).rejects.toMatchObject(
          { status: 503 },
        );

        expect(seen).toHaveLength(2);
        for (const req of seen) {
          expect(req.method).toBe('GET');
          expect(req.url).toBe('/api/health/live');
          expect(req.headers[NODE_PROOF_CHALLENGE_HEADER]).toMatch(/^[0-9a-f]{64}$/);
          expect(req.headers['x-api-key']).toBeUndefined();
          expect(req.headers.authorization).toBeUndefined();
          expect(req.headers.cookie).toBeUndefined();
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('forwards to a paired member that proves membership with Cache-Control: no-store even when NODE_URL differs by trailing slash', async () => {
      const secret = 'x'.repeat(32);
      const seenForward: Array<{ method?: string; url?: string; apiKey?: string; forwarded?: string }> = [];
      let receiver!: SessionProxyInterceptor;
      const app = express();
      app.use((req, res, next) => {
        const context = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        const handle = () => {
          if (req.path === '/api/health/live') {
            res.status(200).json({ status: 'ok' });
            return of({ status: 'ok' });
          }
          seenForward.push({
            method: req.method,
            url: req.url,
            apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
            forwarded: typeof req.headers[FORWARDED_HEADER] === 'string' ? req.headers[FORWARDED_HEADER] : undefined,
          });
          if (req.method === 'DELETE') {
            res.status(204).end();
            return of(undefined);
          }
          res.status(200).json({ started: true });
          return of({ started: true });
        };
        receiver.intercept(context, { handle }).then(
          obs => {
            lastValueFrom(obs, { defaultValue: undefined }).catch(next);
          },
          (err: unknown) => {
            const status = (err as { status?: number }).status ?? 500;
            res.status(status).json({ statusCode: status, message: (err as Error).message });
          },
        );
      });
      const server = http.createServer(app);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const rawServerUrl = `http://127.0.0.1:${port}`;
      const chartStyleNodeUrl = `http://openwa-0.openwa-headless.default.svc.cluster.local:${port}`;
      const normalizedStoredUrl = `${chartStyleNodeUrl}/`;
      try {
        const row = { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: rawServerUrl };
        // Direct receiver probe check with chart-style NODE_URL (no trailing slash) vs normalized stored URL:
        const chartMember = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: normalizedStoredUrl },
          { nodeId: 'pod-a', nodeUrl: chartStyleNodeUrl, proxySecret: secret, hasAuthCredentials: () => true },
        ).interceptor;
        const setHeader = jest.fn<void, [string, string]>();
        const probeRes = { status: jest.fn().mockReturnThis(), setHeader, json: jest.fn() };
        const challenge = 'c'.repeat(64);
        await lastValueFrom(
          await chartMember.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({
                  method: 'GET',
                  originalUrl: '/api/health/live',
                  headers: { [NODE_PROOF_CHALLENGE_HEADER]: challenge },
                  params: {},
                }),
                getResponse: () => probeRes,
              }),
            } as unknown as ExecutionContext,
            { handle: () => of({ status: 'ok' }) },
          ),
        );
        const proofCall = setHeader.mock.calls.find(c => c[0] === NODE_PROOF_HEADER);
        expect(proofCall).toBeDefined();
        expect(
          verifyNodeProof({
            secret,
            challenge,
            nodeUrl: normalizedStoredUrl,
            proof: proofCall?.[1],
          }),
        ).toBe(true);
        expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

        // Full HTTP probe + forward against Express listener:
        receiver = makeInterceptor(row, {
          nodeId: 'pod-a',
          nodeUrl: rawServerUrl,
          proxySecret: secret,
          hasAuthCredentials: () => true,
        }).interceptor;
        const sender = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: `${rawServerUrl}/` },
          { nodeId: 'pod-b', nodeUrl: 'http://pod-b:2785', proxySecret: secret },
        ).interceptor;

        const startRes = await run(sender, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` });
        expect(startRes.handle).not.toHaveBeenCalled();
        expect(startRes.res.status).toHaveBeenCalledWith(200);

        const delRes = await run(sender, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` });
        expect(delRes.handle).not.toHaveBeenCalled();
        expect(delRes.res.status).toHaveBeenCalledWith(204);

        expect(seenForward).toEqual([
          { method: 'POST', url: `/api/sessions/${SID}/start`, apiKey: 'k', forwarded: 'pod-b' },
          { method: 'DELETE', url: `/api/sessions/${SID}`, apiKey: 'k', forwarded: 'pod-b' },
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('rejects a relayed proof from another member with a different NODE_URL as 503 without sending credentials', async () => {
      const secret = 'x'.repeat(32);
      const otherMemberUrl = 'http://other-member.internal:2785';
      const { interceptor: otherMember } = makeInterceptor(null, {
        nodeId: 'pod-z',
        nodeUrl: otherMemberUrl,
        proxySecret: secret,
      });
      const relaySeen: Array<{ url?: string; hasKey: boolean; relayedValidOtherProof: boolean }> = [];
      const relayErrors: unknown[] = [];
      const relay = http.createServer((req, res) => {
        void (async () => {
          const setHeader = jest.fn<void, [string, string]>();
          const probeRes = { setHeader, status: jest.fn().mockReturnThis() };
          const obs = await otherMember.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({
                  method: 'GET',
                  originalUrl: '/api/health/live',
                  headers: req.headers,
                  params: {},
                }),
                getResponse: () => probeRes,
              }),
            } as unknown as ExecutionContext,
            { handle: () => of({ status: 'ok' }) },
          );
          await lastValueFrom(obs, { defaultValue: undefined });
          const challenge =
            typeof req.headers[NODE_PROOF_CHALLENGE_HEADER] === 'string'
              ? req.headers[NODE_PROOF_CHALLENGE_HEADER]
              : undefined;
          const proof = setHeader.mock.calls.find(([header]) => header === NODE_PROOF_HEADER)?.[1];
          relaySeen.push({
            url: req.url,
            hasKey: Boolean(req.headers['x-api-key']),
            relayedValidOtherProof: verifyNodeProof({
              secret,
              challenge,
              nodeUrl: normalizeNodeUrl(otherMemberUrl),
              proof,
            }),
          });
          for (const [header, value] of setHeader.mock.calls) {
            res.setHeader(header, value);
          }
          res.statusCode = 200;
          res.end(JSON.stringify({ status: 'ok' }));
        })().catch((err: unknown) => {
          relayErrors.push(err);
          res.statusCode = 500;
          res.end();
        });
      });
      await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
      const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
      try {
        const { interceptor, warn } = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: relayUrl },
          { proxySecret: secret },
        );

        await expect(
          run(interceptor, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` }),
        ).rejects.toMatchObject({ status: 503 });
        await expect(run(interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` })).rejects.toMatchObject(
          { status: 503 },
        );

        expect(relayErrors).toEqual([]);
        expect(relaySeen).toEqual([
          { url: '/api/health/live', hasKey: false, relayedValidOtherProof: true },
          { url: '/api/health/live', hasKey: false, relayedValidOtherProof: true },
        ]);
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'paired_node_proof_failed', status: 200 }),
        );
      } finally {
        relay.closeAllConnections();
        await new Promise<void>(resolve => relay.close(() => resolve()));
      }
    });

    it('falls back on ECONNREFUSED probe even when SESSION_PROXY_SECRET is set', async () => {
      const secret = 'x'.repeat(32);
      const deadPort = await closedPort();
      const { interceptor, warn } = makeInterceptor(
        { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: `http://127.0.0.1:${deadPort}` },
        { proxySecret: secret },
      );

      const startRes = await run(interceptor, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` });
      expect(startRes.value).toBe('local');
      expect(startRes.handle).toHaveBeenCalledTimes(1);
      expect(startRes.res.status).not.toHaveBeenCalled();

      await expect(run(interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` })).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('pod-a') as string,
      });

      expect(warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'paired_node_proof_failed' }),
      );
    });

    it('does not follow 302 redirects and rejects 302, 500, and probe timeouts with 503 without sending credentials', async () => {
      const secret = 'x'.repeat(32);
      const redirectTargetSeen: string[] = [];
      const redirectTarget = http.createServer((req, res) => {
        redirectTargetSeen.push(req.url ?? '');
        res.statusCode = 200;
        res.end();
      });
      await new Promise<void>(resolve => redirectTarget.listen(0, '127.0.0.1', resolve));
      const targetUrl = `http://127.0.0.1:${(redirectTarget.address() as AddressInfo).port}`;

      let mode: '302' | '500' | 'hang' = '302';
      const probeSeen: Array<{ url?: string; hasKey: boolean }> = [];
      const server = http.createServer((req, res) => {
        probeSeen.push({ url: req.url, hasKey: Boolean(req.headers['x-api-key']) });
        if (mode === '302') {
          res.statusCode = 302;
          res.setHeader('location', `${targetUrl}/api/health/live`);
          res.end();
        } else if (mode === '500') {
          res.statusCode = 500;
          res.end('boom');
        }
        // 'hang' intentionally leaves the response open until timeout
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const paired = { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: serverUrl };
        const { interceptor, warn } = makeInterceptor(paired, { proxySecret: secret });

        await expect(
          run(interceptor, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` }),
        ).rejects.toMatchObject({ status: 503 });
        expect(redirectTargetSeen).toEqual([]);
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'paired_node_proof_failed', status: 302 }),
        );

        mode = '500';
        await expect(run(interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` })).rejects.toMatchObject(
          { status: 503 },
        );
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'paired_node_proof_failed', status: 500 }),
        );

        mode = 'hang';
        // Only this probe is to run into its limit. A slow machine can reach it before the server sees the probe.
        const hurried = makeInterceptor(paired, { proxySecret: secret, proxyTimeoutMs: 50 });
        await expect(
          run(hurried.interceptor, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` }),
        ).rejects.toMatchObject({ status: 503 });
        expect(hurried.warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'paired_node_proof_failed', error: 'TimeoutError: No answer within 50ms' }),
        );

        const probe = { url: '/api/health/live', hasKey: false };
        expect(probeSeen.slice(0, 2)).toEqual([probe, probe]);
        expect(probeSeen.filter(each => each.hasKey)).toEqual([]);
      } finally {
        server.closeAllConnections();
        redirectTarget.closeAllConnections();
        await Promise.all([
          new Promise<void>(resolve => server.close(() => resolve())),
          new Promise<void>(resolve => redirectTarget.close(() => resolve())),
        ]);
      }
    });

    it('receiver ignores malformed or duplicate x-openwa-node-challenge headers without setting x-openwa-node-proof', async () => {
      const secret = 'x'.repeat(32);
      const { interceptor } = makeInterceptor(null, {
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        proxySecret: secret,
      });

      const badHeadersList: Array<Record<string, string | string[]>> = [
        { [NODE_PROOF_CHALLENGE_HEADER]: 'not-hex' },
        { [NODE_PROOF_CHALLENGE_HEADER]: 'A'.repeat(64) },
        { [NODE_PROOF_CHALLENGE_HEADER]: 'a'.repeat(63) },
        { [NODE_PROOF_CHALLENGE_HEADER]: `${'a'.repeat(64)}, ${'b'.repeat(64)}` },
        { [NODE_PROOF_CHALLENGE_HEADER]: ['a'.repeat(64), 'b'.repeat(64)] },
        { [NODE_PROOF_CHALLENGE_HEADER]: 'a'.repeat(64), 'X-OpenWA-Node-Challenge': 'b'.repeat(64) },
      ];

      for (const headers of badHeadersList) {
        const res = { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), json: jest.fn() };
        await lastValueFrom(
          await interceptor.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({ method: 'GET', originalUrl: '/api/health/live', headers, params: {} }),
                getResponse: () => res,
              }),
            } as unknown as ExecutionContext,
            { handle: () => of({ status: 'ok' }) },
          ),
        );
        expect(res.setHeader).not.toHaveBeenCalledWith(NODE_PROOF_HEADER, expect.anything());
        expect(res.setHeader).not.toHaveBeenCalledWith('Cache-Control', expect.anything());
      }
    });

    it('rejects 503 without sending credentials when the paired node signs the proof with a different secret', async () => {
      const senderSecret = 'x'.repeat(32);
      const receiverSecret = 'y'.repeat(32);
      const seenForward: string[] = [];
      let receiver!: SessionProxyInterceptor;
      const app = express();
      app.use((req, res, next) => {
        const context = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        const handle = () => {
          if (req.path === '/api/health/live') {
            res.status(200).json({ status: 'ok' });
            return of({ status: 'ok' });
          }
          seenForward.push(req.url);
          res.status(200).json({ started: true });
          return of({ started: true });
        };
        receiver.intercept(context, { handle }).then(
          obs => {
            lastValueFrom(obs, { defaultValue: undefined }).catch(next);
          },
          (err: unknown) => {
            const status = (err as { status?: number }).status ?? 500;
            res.status(status).json({ statusCode: status, message: (err as Error).message });
          },
        );
      });
      const server = http.createServer(app);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        receiver = makeInterceptor(null, {
          nodeId: 'pod-a',
          nodeUrl: serverUrl,
          proxySecret: receiverSecret,
        }).interceptor;
        const { interceptor: sender, warn } = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: serverUrl },
          { nodeId: 'pod-b', nodeUrl: 'http://pod-b:2785', proxySecret: senderSecret },
        );

        await expect(run(sender, { method: 'POST', originalUrl: `/api/sessions/${SID}/start` })).rejects.toMatchObject({
          status: 503,
        });
        await expect(run(sender, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` })).rejects.toMatchObject({
          status: 503,
        });
        expect(seenForward).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'paired_node_proof_failed', status: 200 }),
        );
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('emits x-openwa-node-proof and Cache-Control: no-store only on GET /api/health/live and not on non-probe, forwarded, or error routes', async () => {
      const secret = 'x'.repeat(32);
      const challenge = 'd'.repeat(64);
      const peer = await startPeer({ secret });
      try {
        // 1. GET /api/health/live emits proof and Cache-Control: no-store
        const { interceptor: localNode } = makeInterceptor(null, {
          nodeId: 'pod-b',
          nodeUrl: 'http://pod-b:2785',
          proxySecret: secret,
        });
        const liveRes = { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), json: jest.fn() };
        await lastValueFrom(
          await localNode.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({
                  method: 'GET',
                  originalUrl: '/api/health/live',
                  headers: { [NODE_PROOF_CHALLENGE_HEADER]: challenge },
                  params: {},
                }),
                getResponse: () => liveRes,
              }),
            } as unknown as ExecutionContext,
            { handle: () => of({ status: 'ok' }) },
          ),
        );
        expect(liveRes.setHeader).toHaveBeenCalledWith(NODE_PROOF_HEADER, expect.stringMatching(/^[0-9a-f]{64}$/));
        expect(liveRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

        // 2. POST /api/health/live does not emit proof or Cache-Control: no-store
        const postLiveRes = { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), json: jest.fn() };
        await lastValueFrom(
          await localNode.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({
                  method: 'POST',
                  originalUrl: '/api/health/live',
                  headers: { [NODE_PROOF_CHALLENGE_HEADER]: challenge },
                  params: {},
                }),
                getResponse: () => postLiveRes,
              }),
            } as unknown as ExecutionContext,
            { handle: () => of({ status: 'ok' }) },
          ),
        );
        expect(postLiveRes.setHeader).not.toHaveBeenCalledWith(NODE_PROOF_HEADER, expect.anything());
        expect(postLiveRes.setHeader).not.toHaveBeenCalledWith('Cache-Control', expect.anything());

        // 3. Local GET /api/sessions/:id does not emit proof or Cache-Control: no-store
        const localGetRes = await run(localNode, {
          method: 'GET',
          originalUrl: `/api/sessions/${SID}`,
          headers: { [NODE_PROOF_CHALLENGE_HEADER]: challenge },
        });
        expect(localGetRes.value).toBe('local');
        expect(localGetRes.res.setHeader).not.toHaveBeenCalledWith(NODE_PROOF_HEADER, expect.anything());
        expect(localGetRes.res.setHeader).not.toHaveBeenCalledWith('Cache-Control', expect.anything());

        // 4. Forwarded GET /api/sessions/:id (owned by pod-a via pod-b) does not emit proof or Cache-Control: no-store
        const { interceptor: forwarder } = makeInterceptor(null, {
          nodeId: 'pod-b',
          nodeUrl: 'http://pod-b:2785',
          proxySecret: secret,
          liveOwner: {
            id: SID,
            nodeId: 'pod-a',
            nodeUrl: peer.url,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        });
        const fwdGetRes = await run(forwarder, {
          method: 'GET',
          originalUrl: `/api/sessions/${SID}`,
          headers: { [NODE_PROOF_CHALLENGE_HEADER]: challenge },
        });
        expect(fwdGetRes.res.status).toHaveBeenCalledWith(200);
        expect(fwdGetRes.res.setHeader).toHaveBeenCalledWith('x-openwa-served-by', 'pod-a');
        expect(fwdGetRes.res.setHeader).not.toHaveBeenCalledWith(NODE_PROOF_HEADER, expect.anything());
        expect(fwdGetRes.res.setHeader).not.toHaveBeenCalledWith('Cache-Control', expect.anything());

        // 5. 409 rejection carrying challenge does not emit proof or Cache-Control: no-store
        const conflictRes = { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), json: jest.fn() };
        await expect(
          forwarder.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({
                  method: 'GET',
                  originalUrl: `/api/sessions/${SID}`,
                  headers: {
                    'x-api-key': 'k',
                    [FORWARDED_HEADER]: 'pod-c',
                    [NODE_PROOF_CHALLENGE_HEADER]: challenge,
                  },
                  params: { sessionId: SID },
                }),
                getResponse: () => conflictRes,
              }),
            } as unknown as ExecutionContext,
            { handle: () => of('local') },
          ),
        ).rejects.toMatchObject({ status: 409 });
        expect(conflictRes.setHeader).not.toHaveBeenCalledWith(NODE_PROOF_HEADER, expect.anything());
        expect(conflictRes.setHeader).not.toHaveBeenCalledWith('Cache-Control', expect.anything());

        // 6. 421 rejection carrying challenge does not emit proof or Cache-Control: no-store
        const { interceptor: misdirectedNode } = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: 'http://pod-a:2785' },
          {
            nodeId: 'pod-a2',
            nodeUrl: 'http://pod-a:2785',
            proxySecret: secret,
            hasAuthCredentials: () => false,
          },
        );
        const signed421 = signForwardedHop({
          secret,
          nodeId: 'pod-b',
          method: 'POST',
          path: `/api/sessions/${SID}/start`,
        });
        const misdirectedRes = { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), json: jest.fn() };
        await expect(
          misdirectedNode.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({
                  method: 'POST',
                  originalUrl: `/api/sessions/${SID}/start`,
                  headers: {
                    'x-api-key': 'k',
                    ...signed421,
                    [NODE_PROOF_CHALLENGE_HEADER]: challenge,
                  },
                  params: { sessionId: SID },
                }),
                getResponse: () => misdirectedRes,
              }),
            } as unknown as ExecutionContext,
            { handle: () => of('local') },
          ),
        ).rejects.toMatchObject({ status: 421 });
        expect(misdirectedRes.setHeader).not.toHaveBeenCalledWith(NODE_PROOF_HEADER, expect.anything());
        expect(misdirectedRes.setHeader).not.toHaveBeenCalledWith('Cache-Control', expect.anything());
      } finally {
        await peer.close();
      }
    });

    it('refuses DELETE 503 without deleting locally when credentialState is current and a reachable peer fails membership proof', async () => {
      const secret = 'x'.repeat(32);
      const connectedAt = new Date('2026-12-16T10:00:00.000Z');
      const unverifiedPeer = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
      });
      await new Promise<void>(resolve => unverifiedPeer.listen(0, '127.0.0.1', resolve));
      const peerUrl = `http://127.0.0.1:${(unverifiedPeer.address() as AddressInfo).port}`;
      try {
        const { interceptor, handle } = (() => {
          const built = makeInterceptor(
            {
              id: SID,
              pairedNodeId: 'pod-a',
              pairedNodeUrl: peerUrl,
              pairedCredential: 'fp-shared',
              pairedCredentialAt: connectedAt,
              connectedAt,
            },
            {
              proxySecret: secret,
              hasAuthCredentials: () => true,
              credentialFingerprint: () => 'fp-shared',
            },
          );
          return { interceptor: built.interceptor, handle: jest.fn(() => of('local')) };
        })();

        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn(),
          send: jest.fn(),
          end: jest.fn(),
          json: jest.fn(),
        };
        await expect(
          interceptor.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({
                getRequest: () => ({
                  headers: { 'x-api-key': 'k', 'content-type': 'application/json' },
                  params: { sessionId: SID },
                  method: 'DELETE',
                  originalUrl: `/api/sessions/${SID}`,
                  body: {},
                }),
                getResponse: () => res,
              }),
            } as unknown as ExecutionContext,
            { handle },
          ),
        ).rejects.toMatchObject({ status: 503 });
        expect(handle).not.toHaveBeenCalled();
      } finally {
        unverifiedPeer.closeAllConnections();
        await new Promise<void>(resolve => unverifiedPeer.close(() => resolve()));
      }
    });

    it('deletes locally on a shared volume when the paired node is down and local credentials match, and refuses 503 when unknown', async () => {
      const deadPort = await closedPort();
      const connectedAt = new Date('2026-12-16T10:00:00.000Z');
      const current = makeInterceptor(
        {
          id: SID,
          pairedNodeId: 'pod-a',
          pairedNodeUrl: `http://127.0.0.1:${deadPort}`,
          pairedCredential: 'fp-shared',
          pairedCredentialAt: connectedAt,
          connectedAt,
        },
        {
          hasAuthCredentials: () => true,
          credentialFingerprint: () => 'fp-shared',
        },
      );
      const resCurrent = await run(current.interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` });
      expect(resCurrent.value).toBe('local');
      expect(resCurrent.handle).toHaveBeenCalledTimes(1);

      const unknown = makeInterceptor(
        {
          id: SID,
          pairedNodeId: 'pod-a',
          pairedNodeUrl: `http://127.0.0.1:${deadPort}`,
          pairedCredential: null,
          pairedCredentialAt: null,
          connectedAt,
        },
        {
          hasAuthCredentials: () => true,
          credentialFingerprint: () => 'fp-shared',
        },
      );
      await expect(
        run(unknown.interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` }),
      ).rejects.toMatchObject({ status: 503 });
    });

    it('purges local auth directories only after a forwarded session DELETE succeeds and the row is gone', async () => {
      const peer = await startPeer();
      try {
        const deleted = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: peer.url },
          { sessionExists: false },
        );
        await run(deleted.interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` });
        expect(deleted.engineFactory.purgeSessionData).toHaveBeenCalledTimes(1);
        expect(deleted.engineFactory.purgeSessionData).toHaveBeenCalledWith(SID);

        const stillThere = makeInterceptor(
          { id: SID, pairedNodeId: 'pod-a', pairedNodeUrl: peer.url },
          { sessionExists: true },
        );
        await run(stillThere.interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}` });
        expect(stillThere.engineFactory.purgeSessionData).not.toHaveBeenCalled();

        const subResource = makeInterceptor(null, {
          liveOwner: {
            id: SID,
            nodeId: 'pod-a',
            nodeUrl: peer.url,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
          sessionExists: false,
        });
        await run(subResource.interceptor, { method: 'DELETE', originalUrl: `/api/sessions/${SID}/labels/l1` });
        expect(subResource.engineFactory.purgeSessionData).not.toHaveBeenCalled();
      } finally {
        await peer.close();
      }
    });
  });

  describe('superseded credential guard and fingerprint checks', () => {
    it('refuses a credential set a later pairing superseded on explicit start, takeover sweep, and boot auto-start', async () => {
      const connectedAt = new Date('2026-12-16T10:00:00.000Z');
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => true,
        credentialFingerprint: () => 'fp-old',
        autoStart: true,
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({
          id: SID,
          name: 'superseded-session',
          status: SessionStatus.READY,
          phone: '628111',
          connectedAt,
          nodeId: 'pod-b',
          nodeUrl: 'http://pod-b:2785',
          leaseExpiresAt: new Date(Date.now() - 5 * 60_000),
          pairedNodeId: 'pod-b',
          pairedNodeUrl: 'http://pod-b:2785',
          pairedCredential: 'fp-new',
          pairedCredentialAt: connectedAt,
          config: {},
        } as Partial<Session>),
      );

      await expect(nodeA.service.start(SID, { explicit: true })).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          code: 'SESSION_CREDENTIALS_SUPERSEDED',
          pairedNodeId: 'pod-b',
        }) as unknown,
      });
      expect(nodeA.factory.create).not.toHaveBeenCalled();
      expect(nodeA.ownership.owns(SID)).toBe(false);
      expect((await nodeA.sessions.findOneByOrFail({ id: SID })).nodeId).toBe('pod-b');

      const takeoverWarn = jest.spyOn((nodeA.takeover as unknown as { logger: { warn: jest.Mock } }).logger, 'warn');
      await nodeA.takeover.sweep();
      await nodeA.takeover.sweep();
      expect(nodeA.factory.create).not.toHaveBeenCalled();
      const supersededWarns = takeoverWarn.mock.calls.filter(
        ([, meta]) => (meta as { action?: string } | undefined)?.action === 'credentials_superseded',
      );
      expect(supersededWarns).toHaveLength(1);

      const autoWarn = jest.spyOn((nodeA.service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn');
      await (nodeA.service as unknown as { autoStartSessions(): Promise<void> }).autoStartSessions();
      expect(nodeA.factory.create).not.toHaveBeenCalled();
      expect(autoWarn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ action: 'auto_start_skipped_credentials_superseded', sessionId: SID }),
      );
    });

    it('refuses an empty or absent whatsapp-web.js marker against a trusted record as superseded', async () => {
      const connectedAt = new Date('2026-12-16T10:00:00.000Z');
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => true,
        credentialFingerprint: () => '',
        autoStart: true,
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({
          id: SID,
          name: 'empty-marker-trusted',
          status: SessionStatus.READY,
          phone: '628111',
          connectedAt,
          nodeId: 'pod-b',
          nodeUrl: 'http://pod-b:2785',
          leaseExpiresAt: new Date(Date.now() - 5 * 60_000),
          pairedNodeId: 'pod-b',
          pairedNodeUrl: 'http://pod-b:2785',
          pairedCredential: 'fp-new',
          pairedCredentialAt: connectedAt,
          config: {},
        } as Partial<Session>),
      );

      await expect(nodeA.service.start(SID, { explicit: true })).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: 'SESSION_CREDENTIALS_SUPERSEDED' }) as unknown,
      });
      await nodeA.takeover.sweep();
      expect(nodeA.factory.create).not.toHaveBeenCalled();
    });

    it('admits a session whose record an older release made stale or whose local fingerprint is unreadable, and admits an empty marker against an untrusted record', async () => {
      const connectedAt = new Date('2026-12-16T10:00:00.000Z');
      const stalePairedAt = new Date(connectedAt.getTime() - 1000);
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => true,
        credentialFingerprint: () => 'fp-other',
        autoStart: true,
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({
          id: SID,
          name: 'stale-record',
          status: SessionStatus.READY,
          phone: '628111',
          connectedAt,
          nodeId: 'pod-b',
          leaseExpiresAt: new Date(Date.now() - 10_000),
          pairedNodeId: 'pod-b',
          pairedNodeUrl: 'http://pod-b:2785',
          pairedCredential: 'fp-new',
          pairedCredentialAt: stalePairedAt,
          config: {},
        } as Partial<Session>),
      );
      await nodeA.takeover.sweep();
      expect(nodeA.factory.create).toHaveBeenCalledTimes(1);

      const SID2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const nodeEmptyUntrusted = buildNode({
        nodeId: 'pod-c',
        nodeUrl: 'http://pod-c:2785',
        hasCreds: () => true,
        credentialFingerprint: () => '',
        autoStart: true,
      });
      await nodeEmptyUntrusted.sessions.save(
        nodeEmptyUntrusted.sessions.create({
          id: SID2,
          name: 'empty-marker-untrusted',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          connectedAt,
          pairedNodeId: 'pod-b',
          pairedNodeUrl: 'http://pod-b:2785',
          pairedCredential: 'fp-new',
          pairedCredentialAt: stalePairedAt,
          config: {},
        } as Partial<Session>),
      );
      await expect(nodeEmptyUntrusted.service.start(SID2, { explicit: true })).resolves.toMatchObject({ id: SID2 });

      const SID3 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const nodeUnreadable = buildNode({
        nodeId: 'pod-d',
        nodeUrl: 'http://pod-d:2785',
        hasCreds: () => true,
        credentialFingerprint: () => null,
      });
      await nodeUnreadable.sessions.save(
        nodeUnreadable.sessions.create({
          id: SID3,
          name: 'unreadable-trusted',
          status: SessionStatus.DISCONNECTED,
          phone: '628111',
          connectedAt,
          pairedNodeId: 'pod-b',
          pairedNodeUrl: 'http://pod-b:2785',
          pairedCredential: 'fp-new',
          pairedCredentialAt: connectedAt,
          config: {},
        } as Partial<Session>),
      );
      await expect(nodeUnreadable.service.start(SID3, { explicit: true })).resolves.toMatchObject({ id: SID3 });
    });

    it('records pairedCredential and pairedCredentialAt on READY and clears them on logout, unlink, and relink', async () => {
      const nodeA = buildNode({
        nodeId: 'pod-a',
        nodeUrl: 'http://pod-a:2785',
        hasCreds: () => true,
        credentialFingerprint: () => 'a'.repeat(64),
      });
      await nodeA.sessions.save(
        nodeA.sessions.create({
          id: SID,
          name: 'fp-lifecycle',
          status: SessionStatus.CREATED,
          phone: null,
          config: {},
        }),
      );

      await nodeA.service.start(SID, { explicit: true });
      nodeA.callbacks()?.onReady?.('628111', 'Alice');
      await waitUntil(async () => {
        const r = (await nodeA.sessions.findOneByOrFail({ id: SID })) as Session & {
          pairedCredential?: string | null;
        };
        return r.pairedCredential === 'a'.repeat(64);
      });
      const readyRow = (await nodeA.sessions.findOneByOrFail({ id: SID })) as Session & {
        pairedCredential?: string | null;
        pairedCredentialAt?: Date | null;
      };
      expect(readyRow.pairedCredential).toBe('a'.repeat(64));
      expect(readyRow.pairedCredentialAt).toBeInstanceOf(Date);
      expect(readyRow.pairedCredentialAt?.getTime()).toBe(readyRow.connectedAt?.getTime());

      await nodeA.service.logout(SID);
      const afterLogout = (await nodeA.sessions.findOneByOrFail({ id: SID })) as Session & {
        pairedCredential?: string | null;
        pairedCredentialAt?: Date | null;
      };
      expect(afterLogout.pairedCredential).toBeNull();
      expect(afterLogout.pairedCredentialAt).toBeNull();

      // Re-pair then unlink from WhatsApp (LOGOUT disconnect) clears pairedCredential and pairedCredentialAt.
      await nodeA.service.start(SID, { explicit: true });
      nodeA.callbacks()?.onReady?.('628111', 'Alice');
      await waitUntil(
        async () => (await nodeA.sessions.findOneByOrFail({ id: SID })).pairedCredential === 'a'.repeat(64),
      );
      nodeA.callbacks()?.onDisconnected?.('LOGOUT');
      await waitUntil(async () => (await nodeA.sessions.findOneByOrFail({ id: SID })).pairedCredential === null);
      expect(await nodeA.sessions.findOneByOrFail({ id: SID })).toMatchObject({
        pairedCredential: null,
        pairedCredentialAt: null,
      });
    });

    it('answers 421 on a hop-marked paired request when local credentials are superseded even if NODE_URL matches', async () => {
      const connectedAt = new Date('2026-12-16T10:00:00.000Z');
      const { interceptor, handle } = (() => {
        const ownership = {
          nodeId: 'pod-1',
          nodeUrl: 'http://svc:2785',
          findLiveOwner: jest.fn().mockResolvedValue(null),
          findPairedNode: jest.fn().mockResolvedValue({
            id: SID,
            pairedNodeId: 'pod-0',
            pairedNodeUrl: 'http://svc:2785',
            pairedCredential: 'fp-new',
            pairedCredentialAt: connectedAt,
            connectedAt,
          }),
        };
        const config = makeConfig({
          'session.proxyTimeoutMs': 5000,
          'session.proxySecret': '',
          'database.type': 'sqlite',
        });
        const engineFactory = {
          hasAuthCredentials: jest.fn().mockReturnValue(true),
          credentialFingerprint: jest.fn().mockReturnValue('fp-old'),
        };
        const instance = new SessionProxyInterceptor(
          { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
          {} as never,
          ownership as never,
          config,
          engineFactory as never,
        );
        const h = jest.fn(() => of('local'));
        return { interceptor: instance, handle: h };
      })();

      const context = {
        getType: () => 'http',
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { 'x-api-key': 'k', [FORWARDED_HEADER]: 'pod-0' },
            params: { sessionId: SID },
            method: 'POST',
            originalUrl: `/api/sessions/${SID}/start`,
            body: {},
          }),
          getResponse: () => ({ status: jest.fn().mockReturnThis(), setHeader: jest.fn(), json: jest.fn() }),
        }),
      } as unknown as ExecutionContext;

      await expect(interceptor.intercept(context, { handle })).rejects.toMatchObject({ status: 421 });
      expect(handle).not.toHaveBeenCalled();
    });
  });
});
