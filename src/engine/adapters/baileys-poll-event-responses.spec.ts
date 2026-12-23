import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { createLogger } from '../../common/services/logger.service';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { BaileysChangeGuard } from './baileys-change-guard';
import { type BaileysEventsHost, type Redelivery } from './baileys-event-types';
import { BaileysPollEventResponses } from './baileys-poll-event-responses';

describe('BaileysPollEventResponses.readKeptEventResponse accountClears unlink fence', () => {
  const unavailable = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' });
  const group = '120363000000000001@g.us';
  const sender = '628111@s.whatsapp.net';

  const makeRsvp = (fromMe = true): WAMessage => ({
    key: { id: 'RSVP-1', remoteJid: group, participant: sender, fromMe: false },
    messageTimestamp: 1_786_000_300,
    message: {
      encEventResponseMessage: {
        eventCreationMessageKey: { id: 'EVENT-1', remoteJid: group, participant: sender, fromMe },
        encPayload: Buffer.alloc(16, 1),
        encIv: Buffer.alloc(12, 2),
      },
    },
  });

  function setup() {
    let clears = 0;
    const keepUnreadInbound = jest.fn();
    const getStoredMessage = jest.fn();
    const logger = createLogger('baileys-poll-event-responses.spec');
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const host = {
      getSocket: () => ({}) as WASocket,
      getSocketOrNull: () => null,
      logger,
      toNeutralJid: (jid: string) => jid,
      normalizedSelfJid: () => '628000@s.whatsapp.net',
      loadLib: () => Promise.resolve({} as typeof BaileysLib),
      getFetchDispatcher: () => undefined,
      inboundLimiter: new ConcurrencyLimiter(2),
      recordKeyLidMappings: () => undefined,
      recordMessage: () => undefined,
      recordMessageEdit: () => undefined,
      putStoredMessage: () => undefined,
      updateStoredMessage: () => undefined,
      consumeOwnSend: () => false,
      removeStoredMessage: () => undefined,
      getStoredMessage,
      keepUnreadInbound,
      isChangeKept: () => false,
      isStoredCopyKept: () => false,
      accountClears: () => clears,
      getOnMessage: () => undefined,
      getOnMessageCreate: () => undefined,
      getOnMessageRevoked: () => undefined,
      getOnMessageEdited: () => undefined,
      getOnMessageReaction: () => undefined,
      getOnMessageAck: () => undefined,
      getOnMessageReceipt: () => undefined,
      getOnGroupEvent: () => undefined,
      getOnEventResponse: () => undefined,
      getOnPollVote: () => undefined,
      findContact: () => null,
      getOnCall: () => undefined,
      getOnPresenceUpdate: () => undefined,
      getOnCallOutcome: () => undefined,
    } as unknown as BaileysEventsHost;

    const guard = new BaileysChangeGuard(host);
    const responses = new BaileysPollEventResponses(host, guard);
    return {
      responses,
      getStoredMessage,
      keepUnreadInbound,
      unlink: () => {
        clears++;
      },
    };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps an unreadable live fromMe RSVP while accountClears is unchanged, and drops it if an unlink lands mid-read', async () => {
    const { responses, getStoredMessage, keepUnreadInbound, unlink } = setup();
    const lib = {} as typeof BaileysLib;

    // Control: store fails with no unlink -> RSVP is kept for recovery.
    getStoredMessage.mockRejectedValueOnce(unavailable());
    const first = makeRsvp(true);
    await responses.handleEncEventResponse(lib, first, first.message, { generation: 0 });
    expect(keepUnreadInbound).toHaveBeenCalledTimes(1);

    // Unlink lands while getStoredMessage is in flight and then fails -> must NOT enqueue into recovery.
    let rejectRead!: () => void;
    getStoredMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = () => reject(unavailable());
        }),
    );
    const second = makeRsvp(true);
    const handling = responses.handleEncEventResponse(lib, second, second.message, { generation: 0 });
    for (let i = 0; i < 10 && !rejectRead; i++) await new Promise(resolve => setImmediate(resolve));
    unlink();
    rejectRead();
    await handling;

    expect(keepUnreadInbound).toHaveBeenCalledTimes(1);
  });

  it('does not mark redelivery.unread when an unlink lands while redelivering a kept RSVP', async () => {
    const { responses, getStoredMessage, keepUnreadInbound, unlink } = setup();
    const lib = {} as typeof BaileysLib;

    let rejectRead!: () => void;
    getStoredMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = () => reject(unavailable());
        }),
    );
    const msg = makeRsvp(false);
    const redelivery: Redelivery = {};
    const handling = responses.handleEncEventResponse(lib, msg, msg.message, { generation: 0, redelivery });
    for (let i = 0; i < 10 && !rejectRead; i++) await new Promise(resolve => setImmediate(resolve));
    unlink();
    rejectRead();
    await handling;

    expect(redelivery.unread).toBeUndefined();
    expect(keepUnreadInbound).not.toHaveBeenCalled();
  });
});

describe('BaileysPollEventResponses.emitEventResponse generation fence', () => {
  const group = '120363000000000001@g.us';
  const sender = '628111@s.whatsapp.net';

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('exits before recordKeyLidMappings or readStoredMessage when generation is stale', async () => {
    const recordKeyLidMappings = jest.fn();
    const getStoredMessage = jest.fn();
    const onEventResponse = jest.fn();
    const logger = createLogger('baileys-poll-event-responses.spec');
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const host = {
      getSocket: () => ({ user: { id: '628000:1@s.whatsapp.net' } }) as unknown as WASocket,
      getSocketOrNull: () => ({ user: { id: '628000:1@s.whatsapp.net' } }) as unknown as WASocket,
      logger,
      toNeutralJid: (jid: string) => jid,
      normalizedSelfJid: () => '628000@s.whatsapp.net',
      loadLib: () => Promise.resolve({} as typeof BaileysLib),
      getFetchDispatcher: () => undefined,
      inboundLimiter: new ConcurrencyLimiter(2),
      recordKeyLidMappings,
      recordMessage: () => undefined,
      recordMessageEdit: () => undefined,
      putStoredMessage: () => undefined,
      updateStoredMessage: () => undefined,
      consumeOwnSend: () => false,
      removeStoredMessage: () => undefined,
      getStoredMessage,
      keepUnreadInbound: () => undefined,
      isChangeKept: () => false,
      isStoredCopyKept: () => false,
      accountClears: () => 0,
      getOnMessage: () => undefined,
      getOnMessageCreate: () => undefined,
      getOnMessageRevoked: () => undefined,
      getOnMessageEdited: () => undefined,
      getOnMessageReaction: () => undefined,
      getOnMessageAck: () => undefined,
      getOnMessageReceipt: () => undefined,
      getOnGroupEvent: () => undefined,
      getOnEventResponse: () => onEventResponse,
      getOnPollVote: () => undefined,
      findContact: () => null,
      getOnCall: () => undefined,
      getOnPresenceUpdate: () => undefined,
      getOnCallOutcome: () => undefined,
    } as unknown as BaileysEventsHost;

    const guard = new BaileysChangeGuard(host);
    const responses = new BaileysPollEventResponses(host, guard);
    const staleGeneration = guard.getStoredWriteGeneration();

    // Bump generation (e.g. teardown/unlink) before emitting a redelivered RSVP.
    guard.fenceStoredWrites();

    const eventKey = { id: 'EVENT-1', remoteJid: group, participant: sender, fromMe: false };
    const rsvp = {
      eventResponseMessageKey: { id: 'RSVP-1', remoteJid: group, participant: sender, fromMe: false },
      senderTimestampMs: 1_786_000_300_000,
      response: { response: 1 },
    };

    await (
      responses as unknown as {
        emitEventResponse: (
          key: typeof eventKey,
          item: typeof rsvp,
          redelivered?: { generation: number; redelivery?: Redelivery },
        ) => Promise<void>;
      }
    ).emitEventResponse(eventKey, rsvp, { generation: staleGeneration });

    expect(recordKeyLidMappings).not.toHaveBeenCalled();
    expect(getStoredMessage).not.toHaveBeenCalled();
    expect(onEventResponse).not.toHaveBeenCalled();
  });

  it('skips recordKeyLidMappings and second readStoredMessage when teardown lands during readKeptEventResponse', async () => {
    const recordKeyLidMappings = jest.fn();
    const onEventResponse = jest.fn();
    const logger = createLogger('baileys-poll-event-responses.spec');
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    let resolveEventRead!: (msg: WAMessage) => void;
    const getStoredMessage = jest.fn().mockImplementationOnce(
      () =>
        new Promise<WAMessage>(resolve => {
          resolveEventRead = resolve;
        }),
    );

    const host = {
      getSocket: () => ({ user: { id: '628000:1@s.whatsapp.net' } }) as unknown as WASocket,
      getSocketOrNull: () => ({ user: { id: '628000:1@s.whatsapp.net' } }) as unknown as WASocket,
      logger,
      toNeutralJid: (jid: string) => jid,
      normalizedSelfJid: () => '628000@s.whatsapp.net',
      loadLib: () => Promise.resolve({} as typeof BaileysLib),
      getFetchDispatcher: () => undefined,
      inboundLimiter: new ConcurrencyLimiter(2),
      recordKeyLidMappings,
      recordMessage: () => undefined,
      recordMessageEdit: () => undefined,
      putStoredMessage: () => undefined,
      updateStoredMessage: () => undefined,
      consumeOwnSend: () => false,
      removeStoredMessage: () => undefined,
      getStoredMessage,
      keepUnreadInbound: () => undefined,
      isChangeKept: () => false,
      isStoredCopyKept: () => false,
      accountClears: () => 0,
      getOnMessage: () => undefined,
      getOnMessageCreate: () => undefined,
      getOnMessageRevoked: () => undefined,
      getOnMessageEdited: () => undefined,
      getOnMessageReaction: () => undefined,
      getOnMessageAck: () => undefined,
      getOnMessageReceipt: () => undefined,
      getOnGroupEvent: () => undefined,
      getOnEventResponse: () => onEventResponse,
      getOnPollVote: () => undefined,
      findContact: () => null,
      getOnCall: () => undefined,
      getOnPresenceUpdate: () => undefined,
      getOnCallOutcome: () => undefined,
    } as unknown as BaileysEventsHost;

    const guard = new BaileysChangeGuard(host);
    const responses = new BaileysPollEventResponses(host, guard);
    const lib = {
      jidNormalizedUser: (jid: string) => jid.replace(/:\d+@/, '@'),
      isLidUser: () => false,
      getKeyAuthor: (key: { participant?: string; remoteJid?: string }) => key.participant ?? key.remoteJid ?? '',
      decryptEventResponse: () => ({ response: 1, timestampMs: 1_786_000_300_000 }),
    } as unknown as typeof BaileysLib;

    const msg: WAMessage = {
      key: { id: 'RSVP-2', remoteJid: group, participant: sender, fromMe: false },
      messageTimestamp: 1_786_000_300,
      message: {
        encEventResponseMessage: {
          eventCreationMessageKey: { id: 'EVENT-2', remoteJid: group, participant: sender, fromMe: true },
          encPayload: Buffer.alloc(16, 1),
          encIv: Buffer.alloc(12, 2),
        },
      },
    };
    const storedEvent: WAMessage = {
      key: { id: 'EVENT-2', remoteJid: group, participant: sender, fromMe: false },
      message: {
        messageContextInfo: { messageSecret: Buffer.alloc(32, 7) },
        eventMessage: { name: 'Team Sync' },
      },
    };

    const startGen = guard.getStoredWriteGeneration();
    const handling = responses.handleEncEventResponse(lib, msg, msg.message, { generation: startGen });
    for (let i = 0; i < 10 && !resolveEventRead; i++) await new Promise(resolve => setImmediate(resolve));

    guard.fenceStoredWrites();
    resolveEventRead(storedEvent);
    await handling;

    expect(getStoredMessage).toHaveBeenCalledTimes(1);
    expect(recordKeyLidMappings).not.toHaveBeenCalled();
    expect(onEventResponse).not.toHaveBeenCalled();
  });

  it('decodes plain Long senderTimestampMs and survives throwing toNumber() in toPollVoteTimestampMs', () => {
    const responses = new BaileysPollEventResponses({} as unknown as BaileysEventsHost, {} as BaileysChangeGuard);
    const toTs = (
      responses as unknown as {
        toPollVoteTimestampMs: (senderTimestampMs: unknown, fallbackSeconds: unknown) => number;
      }
    ).toPollVoteTimestampMs.bind(responses);

    const expectedMs = 1_786_000_300_123;
    const plainLong = {
      low: expectedMs >>> 0,
      high: Math.floor(expectedMs / 0x100000000),
      unsigned: true,
    };
    expect(toTs(plainLong, 1_700_000_000)).toBe(expectedMs);

    const throwingLong = {
      toNumber: () => {
        throw new Error('corrupt Long');
      },
    };
    expect(toTs(throwingLong, 1_700_000_000)).toBe(1_700_000_000_000);
  });
});
