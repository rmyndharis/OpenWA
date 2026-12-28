import { BufferJSON, type WAMessage, type WASocket } from '@whiskeysockets/baileys';
import { BaileysHistory, type BaileysHistoryHost, toUnixSeconds } from './baileys-history';
import { toEditUnixSeconds } from './baileys-event-types';
import { BaileysSessionStore } from './baileys-session-store';

describe('history chat previews', () => {
  it.each([false, true])('clears the revoked target in either batch order (reversed=%s)', async reversed => {
    const store = new BaileysSessionStore(undefined, 's1');
    store.addLidMappings([{ lid: '99@lid', pn: '100@s.whatsapp.net' }]);
    store.upsertChats([{ id: '100@s.whatsapp.net' }]);
    const messages = [
      {
        key: { id: 'M1', remoteJid: '100@s.whatsapp.net', fromMe: false },
        message: { conversation: 'secret' },
        messageTimestamp: 100,
      },
      {
        key: { id: 'REVOKE', remoteJid: '99@lid', fromMe: false },
        message: { protocolMessage: { type: 0, key: { id: 'M1', remoteJid: '100@s.whatsapp.net' } } },
        messageTimestamp: 200,
      },
    ] as WAMessage[];
    const host = {
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (m: unknown) => m,
          getContentType: (m: object) => Object.keys(m)[0],
          proto: { Message: { ProtocolMessage: { Type: { REVOKE: 0 } } } },
        }),
      normalizedSelfJid: () => 'me@s.whatsapp.net',
      toNeutralJid: (id: string) => store.toNeutralJid(id),
      extractEphemeralDuration: (msg: WAMessage) => store.extractEphemeralDuration(msg),
      recordMessage: (msg: WAMessage, type: Parameters<typeof store.recordMessage>[1]) =>
        store.recordMessage(msg, type),
      recordMessageEdit: (...args: Parameters<typeof store.recordMessageEdit>) => store.recordMessageEdit(...args),
      upsertContacts: () => undefined,
      getOnHistoryMessages: () => () => undefined,
      applyHistoryRevoke: (key: WAMessage['key']) => Promise.resolve(key),
      wasDeletedForEveryone: () => false,
    } as unknown as BaileysHistoryHost;
    const history = new BaileysHistory(host);
    await history.captureHistoryMessages(reversed ? [...messages].reverse() : messages);
    expect(store.listChats()[0]).toMatchObject({ lastMessage: '', lastMessageType: 'revoked' });

    // A revoke of an older message cannot replace a newer preview or its timestamp.
    await history.captureHistoryMessages([
      { key: { id: 'M2', remoteJid: '100@s.whatsapp.net' }, message: { conversation: 'newer' }, messageTimestamp: 300 },
      messages[1],
      {
        key: { id: 'REACTION', remoteJid: '100@s.whatsapp.net' },
        message: { reactionMessage: { text: 'ok', key: { id: 'M2' } } },
        messageTimestamp: 400,
      },
      {
        key: { id: 'PROTOCOL', remoteJid: '100@s.whatsapp.net' },
        message: { protocolMessage: { type: 3 } },
        messageTimestamp: 500,
      },
    ] as WAMessage[]);
    expect(store.listChats()[0]).toMatchObject({ lastMessage: 'newer', lastMessageType: 'text' });
  });
});

describe('files of the imported history', () => {
  const bill = { mimetype: 'application/pdf', filename: 'bill.pdf', omitted: true, sizeBytes: 9 };
  it.each<[string, Record<string, unknown>, string, object | undefined]>([
    [
      'a document',
      { documentMessage: { mimetype: 'application/pdf', fileName: 'bill.pdf', fileLength: 9 } },
      'document',
      bill,
    ],
    [
      'a business message with one above its text',
      {
        templateMessage: {
          hydratedTemplate: {
            hydratedContentText: 'Your bill',
            documentMessage: { mimetype: 'application/pdf', fileName: 'bill.pdf', fileLength: 9 },
          },
        },
      },
      'text',
      bill,
    ],
    ['a text, which has none', { conversation: 'hi' }, 'text', undefined],
  ])(
    'says the kind, the name and the size of the file of %s, and does not fetch it',
    async (_what, message, type, media) => {
      const handed: unknown[] = [];
      const host = {
        loadLib: () =>
          Promise.resolve({
            normalizeMessageContent: (m: unknown) => m,
            getContentType: (m: object) => Object.keys(m)[0],
            proto: { Message: { ProtocolMessage: { Type: { REVOKE: 0 } } } },
          }),
        normalizedSelfJid: () => 'me@s.whatsapp.net',
        toNeutralJid: (id: string) => id,
        extractEphemeralDuration: () => undefined,
        recordMessage: jest.fn(),
        upsertContacts: jest.fn(),
        getOnHistoryMessages: () => (messages: unknown[]) => void handed.push(...messages),
        wasDeletedForEveryone: () => false,
      } as unknown as BaileysHistoryHost;

      await new BaileysHistory(host).captureHistoryMessages([
        {
          key: { id: 'H1', remoteJid: '100@s.whatsapp.net', fromMe: false },
          message,
          messageTimestamp: 100,
        },
      ]);

      expect(handed).toEqual([expect.objectContaining({ type })]);
      expect((handed[0] as { media?: unknown }).media).toEqual(media);
    },
  );
});

describe('history messages made of protocol noise', () => {
  /** Baileys 7.1.1 `getContentType`: the first key that is `conversation` or contains `Message`, but the plain sender-key distribution. */
  const libraryContentType = (content: Record<string, unknown>): string | undefined =>
    Object.keys(content).find(
      key => (key === 'conversation' || key.includes('Message')) && key !== 'senderKeyDistributionMessage',
    );
  const FAST_RATCHET = 'fastRatchetKeySenderKeyDistributionMessage';

  /** The messages the capture hands over for one history chunk of these message contents. */
  const handedOver = async (contents: Array<Record<string, unknown>>): Promise<Array<[string, string, string]>> => {
    const handed: Array<[string, string, string]> = [];
    const host = {
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (m: unknown) => m,
          getContentType: libraryContentType,
          proto: { Message: { ProtocolMessage: { Type: { REVOKE: 0 } } } },
        }),
      normalizedSelfJid: () => 'me@s.whatsapp.net',
      toNeutralJid: (id: string) => id,
      extractEphemeralDuration: () => undefined,
      recordMessage: jest.fn(),
      recordMessageEdit: jest.fn(),
      upsertContacts: jest.fn(),
      getOnHistoryMessages: () => (messages: Array<{ id: string; type: string; body: string }>) => {
        handed.push(...messages.map((m): [string, string, string] => [m.id, m.type, m.body]));
      },
      applyHistoryRevoke: (key: WAMessage['key']) => Promise.resolve(key),
      wasDeletedForEveryone: () => false,
    } as unknown as BaileysHistoryHost;
    await new BaileysHistory(host).captureHistoryMessages(
      contents.map((message, i) => ({
        key: { id: `H${i}`, remoteJid: '100@s.whatsapp.net', fromMe: false },
        message,
        messageTimestamp: 100 + i,
      })),
    );
    return handed;
  };

  it.each<[string, Record<string, unknown>]>([
    ['a sender-key distribution', { senderKeyDistributionMessage: {} }],
    ['a fast-ratchet sender-key distribution', { [FAST_RATCHET]: {} }],
    ['a fast-ratchet distribution with its context info', { messageContextInfo: {}, [FAST_RATCHET]: {} }],
  ])('hands over nothing for %s', async (_what, content) => {
    expect(await handedOver([content])).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['before', { [FAST_RATCHET]: {}, conversation: 'hi' }],
    ['after', { conversation: 'hi', [FAST_RATCHET]: {} }],
  ])(
    'hands over a text that merged with a fast-ratchet distribution %s it as the text it is',
    async (_where, content) => {
      expect(await handedOver([content])).toEqual([['H0', 'text', 'hi']]);
    },
  );

  it('drops a pin that merged after a fast-ratchet distribution, as it drops a pin', async () => {
    expect(await handedOver([{ pinInChatMessage: {} }, { [FAST_RATCHET]: {}, pinInChatMessage: {} }])).toEqual([]);
  });
});

describe('history sender names', () => {
  it('files the push name of a 1:1 message whose key names an empty participant under the chat', async () => {
    const upsertContacts = jest.fn();
    const host = {
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (m: unknown) => m,
          getContentType: (m: object) => Object.keys(m)[0],
          proto: { Message: { ProtocolMessage: { Type: { REVOKE: 0 } } } },
        }),
      normalizedSelfJid: () => 'me@s.whatsapp.net',
      toNeutralJid: (id: string) => id,
      extractEphemeralDuration: () => undefined,
      recordMessage: jest.fn(),
      recordMessageEdit: jest.fn(),
      upsertContacts,
      getOnHistoryMessages: () => () => undefined,
      applyHistoryRevoke: (key: WAMessage['key']) => Promise.resolve(key),
      wasDeletedForEveryone: () => false,
    } as unknown as BaileysHistoryHost;
    await new BaileysHistory(host).captureHistoryMessages([
      {
        key: { id: 'M1', remoteJid: '100@s.whatsapp.net', fromMe: false, participant: '' },
        pushName: 'Rina',
        message: { conversation: 'hi' },
        messageTimestamp: 100,
      },
    ] as WAMessage[]);
    expect(upsertContacts).toHaveBeenCalledWith([{ id: '100@s.whatsapp.net', notify: 'Rina' }]);
  });
});

/**
 * `groupFetchAllParticipating` yields `{}` for BOTH an unanswered query and an account with no groups —
 * the same ambiguity `getGroups` is bounded against in baileys-groups.ts. Nothing in the VALUE separates
 * them, so only a clock we own can.
 *
 * That makes the stub shape load-bearing: a stub resolving `{}` immediately models the BENIGN case, and
 * a test built on it passes with or without a deadline. The unanswered case has to be modelled as a
 * promise that does not settle, with the clock advanced past the budget.
 */

// The real ALL_WA_PATCH_NAMES, so the snapshot pull below is asserted against the collection the
// code actually names rather than against a list contrived to exclude it.
const PATCH_NAMES = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'] as const;

function history(sock: Record<string, unknown> = {}, opts: { contactCount?: number } = {}) {
  const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() };
  const upsertChats = jest.fn();
  const socket = {
    authState: {
      creds: { accountSyncCounter: 0 },
      keys: { set: jest.fn().mockResolvedValue(undefined) },
    },
    resyncAppState: jest.fn().mockResolvedValue(undefined),
    ...sock,
  };
  const host = {
    getSocket: () => socket as unknown as WASocket,
    logger,
    upsertChats,
    contactCount: () => opts.contactCount ?? 0,
    loadLib: () => Promise.resolve({ ALL_WA_PATCH_NAMES: [...PATCH_NAMES] }),
  } as unknown as BaileysHistoryHost;
  return { history: new BaileysHistory(host), logger, upsertChats, socket };
}

const groupWarnCount = (logger: { warn: jest.Mock }): number =>
  (logger.warn.mock.calls as unknown[][]).filter(call => String(call[0]).includes('Group name hydration')).length;

describe('hydrateNames', () => {
  it('keeps other app state in sync without pulling the address book when disabled', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, BAILEYS_SYNC_CONTACTS: 'false' });
    try {
      const set = jest.fn();
      const resyncAppState = jest.fn();
      const { history: h } = history({
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 3 }, keys: { set } },
      });
      await h.hydrateNames();
      expect(set).not.toHaveBeenCalled();
      expect(resyncAppState.mock.calls).toEqual([[PATCH_NAMES.filter(n => n !== 'critical_unblock_low'), false]]);
    } finally {
      env.restore();
    }
  });

  afterEach(() => jest.useRealTimers());

  it('reports a group query WhatsApp never answered instead of finishing silently', async () => {
    jest.useFakeTimers();
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn(() => new Promise<never>(() => undefined)),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    const settled = h.hydrateNames();
    await jest.advanceTimersByTimeAsync(120_000);
    await settled;

    expect(upsertChats).not.toHaveBeenCalled();
    expect(groupWarnCount(logger)).toBe(1);
  });

  it('stays quiet when WhatsApp answers that the account has no groups', async () => {
    // The benign twin of the case above, and the reason the deadline must not simply warn on an empty
    // result: this answer ARRIVED, so it is not a failure and must not be reported as one.
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    await h.hydrateNames();

    expect(upsertChats).not.toHaveBeenCalled();
    expect(groupWarnCount(logger)).toBe(0);
  });

  it('hydrates the names an answered query returns', async () => {
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn().mockResolvedValue({
        '1@g.us': { id: '1@g.us', subject: 'Engineering' },
        '2@g.us': { id: '2@g.us' },
      }),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    await h.hydrateNames();

    // The subject-less group is skipped: a chat row with no name is worse than no row.
    expect(upsertChats).toHaveBeenCalledWith([{ id: '1@g.us', name: 'Engineering' }]);
    expect(groupWarnCount(logger)).toBe(0);
  });

  it('still runs the app-state resync after an unanswered group query', async () => {
    // The two steps are independent best-effort work. Bounding the first exists partly so the second is
    // reached on the repo's own budget rather than the library's much longer default.
    jest.useFakeTimers();
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history({
      groupFetchAllParticipating: jest.fn(() => new Promise<never>(() => undefined)),
      resyncAppState,
    });

    const settled = h.hydrateNames();
    await jest.advanceTimersByTimeAsync(120_000);
    await settled;

    expect(resyncAppState).toHaveBeenCalledTimes(1);
    expect(resyncAppState).toHaveBeenCalledWith([...PATCH_NAMES], false);
  });

  it('re-pulls the address-book snapshot on the first reconnect of a process', async () => {
    // Baileys skips history + app-state snapshot once accountSyncCounter > 0. The gateway store is
    // in-memory, so a process restart would otherwise leave GET /contacts empty forever.
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 1 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames();

    // Only the contact collection is snapshotted; the others keep their versions and the ordinary
    // incremental resync still runs afterwards.
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ 'app-state-sync-version': { critical_unblock_low: null } });
    expect(resyncAppState.mock.calls).toEqual([
      [['critical_unblock_low'], true],
      [[...PATCH_NAMES], false],
    ]);
  });

  it('pulls the snapshot even when contacts are already held, since a partial address book cannot be counted', async () => {
    // The initial sync's buffer folds an app-state contacts.upsert into the history record of the
    // same id, and a history name is stripped as a chat title, so saved names go missing while the
    // store still holds plenty of contacts. A count-based gate reads that as "nothing to repair".
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 3 }, keys: { set } },
      },
      { contactCount: 12 },
    );

    await h.hydrateNames();

    expect(set).toHaveBeenCalledWith({ 'app-state-sync-version': { critical_unblock_low: null } });
    expect(resyncAppState).toHaveBeenCalledWith(['critical_unblock_low'], true);
  });

  it('pulls the snapshot once per process, not on every reconnect', async () => {
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 3 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames();
    await h.hydrateNames();

    expect(set).toHaveBeenCalledTimes(1);
    expect(resyncAppState.mock.calls.filter(([, initial]) => initial === true)).toHaveLength(1);
  });

  it('retries the snapshot on the next reconnect when the pull itself failed', async () => {
    // The once-per-instance flag is set BEFORE the await so two connects cannot pull concurrently,
    // which means a failed pull would otherwise spend the one attempt this instance gets and leave
    // the address book empty until a process restart.
    const set = jest.fn().mockRejectedValueOnce(new Error('socket closed')).mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 1 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames(); // the pull throws and is swallowed by the outer catch
    expect(set).toHaveBeenCalledTimes(1);
    expect(resyncAppState.mock.calls.filter(([, initial]) => initial === true)).toHaveLength(0);

    await h.hydrateNames();
    expect(set).toHaveBeenCalledTimes(2);
    expect(resyncAppState).toHaveBeenCalledWith(['critical_unblock_low'], true);
  });

  it('uses the incremental resync on a first link (accountSyncCounter is still 0)', async () => {
    // First connect still has Baileys' own snapshot path in flight; forcing another snapshot would
    // race it. The lifecycle pulls the address book once that initial sync has gone quiet instead.
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 0 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames();

    expect(set).not.toHaveBeenCalled();
    expect(resyncAppState).toHaveBeenCalledWith([...PATCH_NAMES], false);
  });
});

describe('toUnixSeconds shared timestamp normalization', () => {
  it('handles numbers, numeric strings, Long instances, and plain { low, high, unsigned } BufferJSON round-trips', () => {
    expect(toUnixSeconds(1_700_000_000)).toBe(1_700_000_000);
    expect(toUnixSeconds('1700000000')).toBe(1_700_000_000);
    expect(toUnixSeconds('-1')).toBe(-1);
    expect(toUnixSeconds({ toNumber: () => 1_700_000_123 })).toBe(1_700_000_123);

    // Plain Long shapes produced after JSON/BufferJSON round-trip (no .toNumber method).
    const roundTripped = JSON.parse(
      JSON.stringify({ low: 1_700_000_456, high: 0, unsigned: true }, BufferJSON.replacer),
      BufferJSON.reviver,
    ) as { low: number; high: number; unsigned: boolean };
    expect(toUnixSeconds(roundTripped)).toBe(1_700_000_456);
    // Unsigned value above 2^31 - 1 (negative low bits).
    expect(toUnixSeconds({ low: -1_294_967_296, high: 0, unsigned: true })).toBe(3_000_000_000);
    // Unsigned value above 2^32 (non-zero high bits): 395 * 2^32 + 3487918080 = 1_700_000_000_000.
    expect(toUnixSeconds({ low: -807_049_216, high: 395, unsigned: true })).toBe(1_700_000_000_000);
    // Signed -1 (permanent mute sentinel).
    expect(toUnixSeconds({ low: -1, high: -1, unsigned: false })).toBe(-1);

    // Absent or invalid inputs fall back to custom fallback (or current unix seconds when omitted).
    expect(toUnixSeconds(null, 0)).toBe(0);
    expect(toUnixSeconds(undefined, 0)).toBe(0);
    expect(toUnixSeconds('', 0)).toBe(0);
    expect(toUnixSeconds('not-a-number', 0)).toBe(0);
    expect(toUnixSeconds(NaN, 0)).toBe(0);
    expect(toUnixSeconds({ low: NaN, high: 0, unsigned: true }, 0)).toBe(0);
  });

  it('normalizes BufferJSON round-tripped { low, high, unsigned } timestamps in BaileysSessionStore', () => {
    const store = new BaileysSessionStore(undefined, 's1');
    const roundTrippedTs = JSON.parse(
      JSON.stringify({ low: 1_700_000_500, high: 0, unsigned: true }, BufferJSON.replacer),
      BufferJSON.reviver,
    ) as unknown as number;
    const roundTrippedMute = JSON.parse(
      JSON.stringify({ low: -1, high: -1, unsigned: false }, BufferJSON.replacer),
      BufferJSON.reviver,
    ) as unknown as number;

    store.upsertChats([
      {
        id: '628111@s.whatsapp.net',
        conversationTimestamp: roundTrippedTs,
        muteEndTime: roundTrippedMute,
      },
    ]);
    store.recordMessage(
      {
        key: { id: 'M-LONG-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
        message: { conversation: 'round-tripped' },
        messageTimestamp: roundTrippedTs,
      },
      'text',
    );

    const [chat] = store.listChats();
    expect(chat).toMatchObject({
      id: '628111@c.us',
      timestamp: 1_700_000_500,
      muted: true,
      lastMessage: 'round-tripped',
    });
  });

  it('normalizes plain { low, high, unsigned } Long timestamps in toEditUnixSeconds', () => {
    // 1_700_000_000_000 ms -> { low: -807_049_216, high: 395, unsigned: true } -> 1_700_000_000 s.
    const plainLongMs = { low: -807_049_216, high: 395, unsigned: true };
    expect(toEditUnixSeconds(plainLongMs, 1_600_000_000)).toBe(1_700_000_000);
    expect(toEditUnixSeconds('1700000123456', 1_600_000_000)).toBe(1_700_000_123);
    expect(
      toEditUnixSeconds({ low: NaN, high: 0, unsigned: true }, { low: 1_650_000_000, high: 0, unsigned: true }),
    ).toBe(1_650_000_000);
    expect(
      toEditUnixSeconds(
        {
          toNumber: () => {
            throw new Error('corrupt Long');
          },
        },
        1_650_000_000,
      ),
    ).toBe(1_650_000_000);
  });
});
