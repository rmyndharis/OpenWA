import { SessionEngineEventWiring, SessionEngineWiringHost } from './session-engine-event-wiring';
import { SessionOwnershipService, nodeOwnsSession } from './session-ownership.service';
import { SessionStatus } from './entities/session.entity';
import { EngineStatus, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';

/**
 * A lease can lapse while this process is perfectly healthy — a slow query is enough — and the
 * heartbeat only tears the local engine down at its next tick. In that window `isLiveEngine` is
 * still true, so an engine callback could persist a status onto a row a peer already owns.
 *
 * FAILED is the expensive one and the reason this fence exists: it is excluded from the boot reset
 * (session.service's activeStatuses) AND from the takeover sweep (TAKEOVER_STATUSES), both by
 * design, so a session pushed into it leaves every automatic recovery path on every node until an
 * operator restarts it by hand. A node that no longer owns the session must not be able to do that.
 */
describe('engine status writes are fenced by ownership', () => {
  const ENGINE = { destroy: jest.fn() } as unknown as IWhatsAppEngine;

  /** A host that is live by every OTHER measure, so the ownership gate is the only variable. */
  const buildHost = (owns: boolean): { host: SessionEngineWiringHost; updateStatus: jest.Mock } => {
    const updateStatus = jest.fn().mockResolvedValue(undefined);
    const host = {
      isLiveEngine: () => true,
      ownsSession: () => owns,
      updateStatus,
      handleEngineReady: jest.fn(),
      handleEngineDisconnected: jest.fn().mockResolvedValue(undefined),
      cancelReconnect: jest.fn(),
      endReadyStretch: jest.fn(),
      parkReconnectInitFailure: () => false,
      evictAndForceDestroy: jest.fn(),
      trackPendingCredentialTeardown: jest.fn(),
      reportRestrictionLifted: jest.fn(),
      claimStuckAuthRecovery: () => false,
      sessionErrors: { set: jest.fn(), clear: jest.fn(), get: jest.fn() },
      sessionRestrictions: { set: jest.fn(), clear: jest.fn(), get: jest.fn() },
      presence: { set: jest.fn(), clear: jest.fn() },
      messages: { handleInboundMessage: jest.fn(), handleHistoryMessages: jest.fn() },
      statusStore: { record: jest.fn() },
      webhookService: { dispatch: jest.fn() },
      eventsGateway: { emitQRCode: jest.fn(), emitSessionStatus: jest.fn() },
      hookManager: { execute: jest.fn().mockResolvedValue(undefined) },
    } as unknown as SessionEngineWiringHost;
    return { host, updateStatus };
  };

  const callbacks = (owns: boolean) => {
    const { host, updateStatus } = buildHost(owns);
    const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
    return { cb: wiring.buildCallbacks('sess-1', ENGINE, 'sess-1-name', host), updateStatus };
  };

  it('persists engine-driven statuses while this node owns the session', () => {
    const { cb, updateStatus } = callbacks(true);

    cb.onQRCode?.('qr-data');
    cb.onStateChanged?.(EngineStatus.READY);
    cb.onError?.('engine blew up');

    expect(updateStatus.mock.calls.map((call: [string, SessionStatus]) => call[1])).toEqual([
      SessionStatus.QR_READY,
      SessionStatus.READY,
      SessionStatus.FAILED,
    ]);
  });

  it('writes NOTHING once the lease is gone — above all not FAILED, which nothing resets', () => {
    const { cb, updateStatus } = callbacks(false);

    cb.onQRCode?.('qr-data');
    cb.onStateChanged?.(EngineStatus.READY);
    cb.onStateChanged?.(EngineStatus.FAILED);
    cb.onError?.('engine blew up');

    expect(updateStatus).not.toHaveBeenCalled();
  });
});

describe('onReady account-binding guard (rejects a different number rescanning a bound session)', () => {
  const ENGINE = { logout: jest.fn() } as unknown as IWhatsAppEngine;

  const build = (previousPhone: string | null) => {
    const handleEngineReady = jest.fn();
    const rejectRebind = jest.fn().mockResolvedValue(undefined);
    const host = {
      isLiveEngine: () => true,
      ownsSession: () => true,
      handleEngineReady,
      rejectRebind,
      updateStatus: jest.fn().mockResolvedValue(undefined),
      cancelReconnect: jest.fn(),
      sessionErrors: { set: jest.fn(), clear: jest.fn(), get: jest.fn() },
      sessionRestrictions: { set: jest.fn(), clear: jest.fn(), get: jest.fn() },
      presence: { set: jest.fn(), clear: jest.fn() },
      messages: { handleInboundMessage: jest.fn(), handleHistoryMessages: jest.fn() },
      webhookService: { dispatch: jest.fn() },
      eventsGateway: { emitQRCode: jest.fn(), emitSessionStatus: jest.fn() },
      hookManager: { execute: jest.fn().mockResolvedValue(undefined) },
    } as unknown as SessionEngineWiringHost;
    const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
    const cb = wiring.buildCallbacks('sess-1', ENGINE, 'sess-1-name', host, previousPhone);
    return { cb, handleEngineReady, rejectRebind };
  };

  it('rejects a ready link whose number differs from the stored binding', () => {
    const { cb, handleEngineReady, rejectRebind } = build('628111');
    cb.onReady?.('628999', 'Stranger');
    expect(rejectRebind).toHaveBeenCalledWith('sess-1', ENGINE, 'sess-1-name', '628111', '628999');
    expect(handleEngineReady).not.toHaveBeenCalled();
  });

  it('accepts a re-link from the SAME number (no reject)', () => {
    const { cb, handleEngineReady, rejectRebind } = build('628111');
    cb.onReady?.('628111', 'Owner');
    expect(handleEngineReady).toHaveBeenCalledWith('sess-1', ENGINE, '628111', 'Owner');
    expect(rejectRebind).not.toHaveBeenCalled();
  });

  it('accepts the first link on a fresh session (no stored phone)', () => {
    const { cb, handleEngineReady, rejectRebind } = build(null);
    cb.onReady?.('628111', 'Owner');
    expect(handleEngineReady).toHaveBeenCalledWith('sess-1', ENGINE, '628111', 'Owner');
    expect(rejectRebind).not.toHaveBeenCalled();
  });

  it('treats a device-suffixed id as the same number (userPart compare, not raw)', () => {
    const { cb, handleEngineReady, rejectRebind } = build('628111');
    cb.onReady?.('628111:3', 'Owner');
    expect(handleEngineReady).toHaveBeenCalled();
    expect(rejectRebind).not.toHaveBeenCalled();
  });

  it('never rejects on an empty incoming phone (an account it could not identify)', () => {
    const { cb, handleEngineReady, rejectRebind } = build('628111');
    cb.onReady?.('', '');
    expect(handleEngineReady).toHaveBeenCalledWith('sess-1', ENGINE, '', '');
    expect(rejectRebind).not.toHaveBeenCalled();
  });
});

describe('SessionOwnershipService.owns', () => {
  /**
   * Populated through the REAL claim()/release() path, not by poking the Set.
   *
   * An earlier version of this suite asserted only against a freshly built service, whose `owned`
   * is empty — so `owns()` hardcoded to `return false` passed every assertion. That is the
   * catastrophic direction (it silences every engine-driven status write on every node), so the
   * test has to drive a claim before it can claim to pin anything.
   */
  const build = (affected: number): SessionOwnershipService => {
    const execute = jest.fn().mockResolvedValue({ affected });
    const qb = {
      update: () => qb,
      set: () => qb,
      where: () => qb,
      andWhere: () => qb,
      execute,
    };
    return new SessionOwnershipService({ createQueryBuilder: () => qb } as never, undefined);
  };

  it('is false for a session this process never claimed', () => {
    expect(build(1).owns('never-claimed')).toBe(false);
  });

  it('is true only after a claim actually succeeds', async () => {
    const svc = build(1);
    expect(svc.owns('sess-1')).toBe(false);

    await svc.claim('sess-1');

    expect(svc.owns('sess-1')).toBe(true);
    expect(svc.ownedIds()).toContain('sess-1');
    // A claim is per-session, never a blanket "this node owns everything".
    expect(svc.owns('sess-2')).toBe(false);
  });

  it('stays false when the conditional claim matches no row (a peer holds it)', async () => {
    const svc = build(0);

    await svc.claim('sess-1');

    expect(svc.owns('sess-1')).toBe(false);
  });

  it('goes back to false once the session is released', async () => {
    const svc = build(1);
    await svc.claim('sess-1');

    await svc.release('sess-1');

    expect(svc.owns('sess-1')).toBe(false);
    expect(svc.ownedIds()).not.toContain('sess-1');
  });
});

describe('nodeOwnsSession default', () => {
  // The single most dangerous way to get this wrong: defaulting to false. Every single-process
  // deployment and every direct-construction spec has no ownership service, so a false default would
  // stop persisting engine statuses entirely rather than fencing a rare cross-node write.
  it('is TRUE when no ownership service is wired', () => {
    expect(nodeOwnsSession(undefined, 'any-session')).toBe(true);
  });

  it('delegates to the service when one is wired', () => {
    const owns = jest.fn().mockReturnValue(false);
    expect(nodeOwnsSession({ owns }, 'sess-1')).toBe(false);
    expect(owns).toHaveBeenCalledWith('sess-1');

    expect(nodeOwnsSession({ owns: jest.fn().mockReturnValue(true) }, 'sess-1')).toBe(true);
  });
});

describe('engine data-path callbacks are fenced by ownership', () => {
  it('suppresses inbound messages, acks, receipts, revokes, reactions, edits, and call auto-reject when ownership is lost', () => {
    const engine = { destroy: jest.fn(), rejectCall: jest.fn() } as unknown as IWhatsAppEngine;
    const messages = {
      handleInboundMessage: jest.fn(),
      handleOwnSendEcho: jest.fn(),
      handleMessageAck: jest.fn(),
      handleMessageReceipt: jest.fn(),
      handleMessageRevoked: jest.fn(),
      applyReactionQueued: jest.fn(),
      applyMessageEditQueued: jest.fn(),
    };
    const maybeAutoRejectCall = jest.fn();
    const emitCallReceived = jest.fn();
    const dispatch = jest.fn();
    const host = {
      isLiveEngine: () => true,
      ownsSession: () => false,
      messages,
      leafEvents: {
        dispatchGroupEvent: jest.fn(),
        maybeAutoRejectCall,
      },
      eventsGateway: {
        emitCallReceived,
        emitEventResponse: jest.fn(),
        emitPollVote: jest.fn(),
        emitPresenceUpdate: jest.fn(),
      },
      webhookService: { dispatch },
      presence: { record: jest.fn().mockReturnValue(true) },
    } as unknown as SessionEngineWiringHost;

    const cb = new SessionEngineEventWiring({ logger: createLogger('test') }).buildCallbacks(
      'sess-1',
      engine,
      'sess-1-name',
      host,
    );

    cb.onMessage?.({ id: 'm1' } as never);
    cb.onMessageCreate?.({ id: 'm2' } as never);
    cb.onMessageAck?.('m1', 'read', '6281@c.us');
    cb.onMessageReceipt?.({
      chatId: '6281@c.us',
      messageIds: ['m1'],
      status: 'read',
      participant: '6281@c.us',
    } as never);
    cb.onMessageRevoked?.({ id: 'm1', chatId: '6281@c.us' } as never);
    cb.onMessageReaction?.({
      messageId: 'm1',
      chatId: '6281@c.us',
      reaction: '👍',
      senderId: '6281@c.us',
      timestamp: 1,
    } as never);
    cb.onMessageEdited?.({ messageId: 'm1', chatId: '6281@c.us', body: 'edited', timestamp: 1 } as never);
    cb.onCall?.({ callId: 'c1', from: '6281@c.us', isVideo: false, isGroup: false, timestamp: 1 });

    expect(messages.handleInboundMessage).not.toHaveBeenCalled();
    expect(messages.handleOwnSendEcho).not.toHaveBeenCalled();
    expect(messages.handleMessageAck).not.toHaveBeenCalled();
    expect(messages.handleMessageReceipt).not.toHaveBeenCalled();
    expect(messages.handleMessageRevoked).not.toHaveBeenCalled();
    expect(messages.applyReactionQueued).not.toHaveBeenCalled();
    expect(messages.applyMessageEditQueued).not.toHaveBeenCalled();
    expect(emitCallReceived).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(maybeAutoRejectCall).not.toHaveBeenCalled();
  });

  describe('history, event response, poll vote, group event, call outcome, and presence ownership gates', () => {
    const buildDataPath = (owns: boolean) => {
      const engine = { destroy: jest.fn() } as unknown as IWhatsAppEngine;
      const messages = {
        persistHistoryMessages: jest.fn().mockResolvedValue(undefined),
      };
      const leafEvents = {
        dispatchGroupEvent: jest.fn(),
        maybeAutoRejectCall: jest.fn(),
      };
      const eventsGateway = {
        emitEventResponse: jest.fn(),
        emitPollVote: jest.fn(),
        emitCallAccepted: jest.fn(),
        emitCallRejected: jest.fn(),
        emitCallMissed: jest.fn(),
        emitPresenceUpdate: jest.fn(),
      };
      const webhookService = { dispatch: jest.fn().mockResolvedValue(undefined) };
      const presence = { record: jest.fn().mockReturnValue(true) };
      const host = {
        isLiveEngine: () => true,
        ownsSession: () => owns,
        messages,
        leafEvents,
        eventsGateway,
        webhookService,
        presence,
      } as unknown as SessionEngineWiringHost;
      const cb = new SessionEngineEventWiring({ logger: createLogger('test') }).buildCallbacks(
        'sess-1',
        engine,
        'sess-1-name',
        host,
      );
      return { cb, engine, messages, leafEvents, eventsGateway, webhookService, presence };
    };

    const triggerAll = (cb: ReturnType<SessionEngineEventWiring['buildCallbacks']>): void => {
      void cb.onHistoryMessages?.([{ id: 'h1', chatId: '6281@c.us' } as never]);
      cb.onEventResponse?.({
        eventMessageId: 'evt-1',
        chatId: '120363000@g.us',
        senderId: '6281@c.us',
        response: 'going',
        timestamp: 100,
      } as never);
      cb.onPollVote?.({
        pollMessageId: 'poll-1',
        chatId: '120363000@g.us',
        voter: '6281@c.us',
        selectedOptions: ['Yes'],
        timestamp: 101,
      } as never);
      cb.onGroupEvent?.({
        kind: 'join',
        groupId: '120363000@g.us',
        participants: ['6281@c.us'],
        timestamp: 102,
      } as never);
      cb.onCallOutcome?.({
        callId: 'call-acc',
        from: '6281@c.us',
        isVideo: false,
        isGroup: false,
        outcome: 'accepted',
        timestamp: 103,
      });
      cb.onCallOutcome?.({
        callId: 'call-rej',
        from: '6281@c.us',
        isVideo: false,
        isGroup: false,
        outcome: 'rejected',
        timestamp: 104,
      });
      cb.onCallOutcome?.({
        callId: 'call-miss',
        from: '6281@c.us',
        isVideo: true,
        isGroup: false,
        outcome: 'missed',
        timestamp: 105,
      });
      cb.onPresenceUpdate?.({
        chatId: '6281@c.us',
        participantId: '6281@c.us',
        state: 'composing',
        timestamp: 106,
      } as never);
    };

    it('drops history, event response, poll vote, group event, call outcomes, and presence when ownership is lost', () => {
      const { cb, messages, leafEvents, eventsGateway, webhookService, presence } = buildDataPath(false);

      triggerAll(cb);

      expect(messages.persistHistoryMessages).not.toHaveBeenCalled();
      expect(eventsGateway.emitEventResponse).not.toHaveBeenCalled();
      expect(eventsGateway.emitPollVote).not.toHaveBeenCalled();
      expect(leafEvents.dispatchGroupEvent).not.toHaveBeenCalled();
      expect(eventsGateway.emitCallAccepted).not.toHaveBeenCalled();
      expect(eventsGateway.emitCallRejected).not.toHaveBeenCalled();
      expect(eventsGateway.emitCallMissed).not.toHaveBeenCalled();
      expect(presence.record).not.toHaveBeenCalled();
      expect(eventsGateway.emitPresenceUpdate).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });

    it('forwards history, event response, poll vote, group event, call outcomes, and presence while ownership is held', () => {
      const { cb, messages, leafEvents, eventsGateway, webhookService, presence } = buildDataPath(true);

      triggerAll(cb);

      expect(messages.persistHistoryMessages).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitEventResponse).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitPollVote).toHaveBeenCalledTimes(1);
      expect(leafEvents.dispatchGroupEvent).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitCallAccepted).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitCallRejected).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitCallMissed).toHaveBeenCalledTimes(1);
      expect(presence.record).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitPresenceUpdate).toHaveBeenCalledTimes(1);
      expect(webhookService.dispatch.mock.calls.map((c: unknown[]) => c[1])).toEqual([
        'event.response',
        'poll.vote',
        'call.accepted',
        'call.rejected',
        'call.missed',
        'presence.update',
      ]);
    });
  });
});
