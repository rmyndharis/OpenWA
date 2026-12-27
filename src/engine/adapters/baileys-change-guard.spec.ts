import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessageKey, WASocket } from '@whiskeysockets/baileys';
import { createLogger } from '../../common/services/logger.service';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { BaileysChangeGuard } from './baileys-change-guard';
import { type BaileysEventsHost } from './baileys-event-types';

describe('BaileysChangeGuard and the change of a channel post', () => {
  const guard = new BaileysChangeGuard({ toNeutralJid: (jid: string) => jid } as unknown as BaileysEventsHost);
  const keyIn = (remoteJid: string, fromMe: boolean): WAMessageKey => ({ id: 'POST', remoteJid, fromMe });
  const channel = '120363000000000002@newsletter';

  it.each([true, false])('takes one whoever made the post, from its own channel only (own post: %s)', own => {
    const post = keyIn(channel, own);
    for (const change of [keyIn(channel, own), keyIn(channel, !own)]) {
      expect(guard.readsAsForeign(post, change, true)).toBe(false);
      expect(guard.mayChange(post, change, false)).toBe(true);
      expect(guard.mayChange(post, change, true)).toBe(true);
    }
    for (const elsewhere of ['120363000000000003@newsletter', '628111@s.whatsapp.net', '120363000000000002@g.us']) {
      for (const [target, change] of [
        [post, keyIn(elsewhere, own)],
        [keyIn(elsewhere, own), post],
      ]) {
        expect(guard.readsAsForeign(target, change, true)).toBe(true);
        expect(guard.mayChange(target, change, true)).toBe(false);
      }
    }
  });
});

describe('BaileysChangeGuard.dropConflictingCopy accountClears unlink fence', () => {
  const unavailable = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' });
  const conflictKey: WAMessageKey = {
    id: 'CONFLICT-1',
    remoteJid: '120363000000000001@g.us',
    participant: '628111@s.whatsapp.net',
    fromMe: false,
  };

  function setup() {
    let clears = 0;
    const removeStoredMessage = jest.fn();
    const keepStoredChange = jest.fn();
    const logger = createLogger('baileys-change-guard.spec');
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
      removeStoredMessage,
      getStoredMessage: () => undefined,
      keepStoredChange,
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
    return {
      guard,
      removeStoredMessage,
      keepStoredChange,
      unlink: () => {
        clears++;
      },
    };
  }

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps a failed conflicting-copy removal when accountClears is unchanged, and skips keepStoredChange if an unlink lands mid-removal', async () => {
    const { guard, removeStoredMessage, keepStoredChange, unlink } = setup();

    // Control: database unavailable with no unlink -> removal is kept.
    removeStoredMessage.mockRejectedValueOnce(unavailable());
    guard.watchOutcome(conflictKey, { settled: Promise.resolve({ conflict: true }) }, guard.getStoredWriteGeneration());
    await flush();
    expect(keepStoredChange).toHaveBeenCalledTimes(1);
    expect(keepStoredChange).toHaveBeenCalledWith(
      'CONFLICT-1',
      'remove:628111@s.whatsapp.net',
      expect.objectContaining({ kind: 'remove', envelope: conflictKey, anyAuthor: false }),
    );

    // Unlink lands while removeStoredMessage is awaiting the DB and then fails -> keepStoredChange is NOT called.
    let rejectRemove!: () => void;
    removeStoredMessage.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRemove = () => reject(unavailable());
        }),
    );
    guard.watchOutcome(conflictKey, { settled: Promise.resolve({ conflict: true }) }, guard.getStoredWriteGeneration());
    for (let i = 0; i < 10 && !rejectRemove; i++) await new Promise(resolve => setImmediate(resolve));
    unlink();
    rejectRemove();
    await flush();

    expect(keepStoredChange).toHaveBeenCalledTimes(1);
  });

  it('skips dropConflictingCopy altogether when an unlink lands before receipt.settled resolves', async () => {
    const { guard, removeStoredMessage, keepStoredChange, unlink } = setup();
    let resolveSettled!: (result: { conflict: boolean }) => void;
    const settled = new Promise<{ conflict: boolean }>(resolve => {
      resolveSettled = resolve;
    });

    guard.watchOutcome(conflictKey, { settled }, guard.getStoredWriteGeneration());
    unlink();
    resolveSettled({ conflict: true });
    await flush();

    expect(removeStoredMessage).not.toHaveBeenCalled();
    expect(keepStoredChange).not.toHaveBeenCalled();
  });
});
