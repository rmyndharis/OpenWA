import { Boom } from '@hapi/boom';
import type { HttpException } from '@nestjs/common';
import type { WASocket } from '@whiskeysockets/baileys';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineNotSentError, hasUnknownOutcome, markNothingSent } from '../../common/errors/engine-not-sent.error';
import { markEngineSendFailure } from '../../common/errors/engine-send-failure';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import {
  BaileysMessaging,
  CONNECTION_LOST_DURING_MESSAGE_CHANGE,
  CONNECTION_LOST_DURING_SEND_MESSAGE,
  CONNECTION_LOST_DURING_STATUS_POST,
  CONNECTION_LOST_DURING_STATUS_REVOKE,
  type BaileysMessagingHost,
} from './baileys-messaging';
import { BaileysStatus, type BaileysStatusHost } from './baileys-status';
import { sentNothing } from '../../modules/message/send-pacing.service';
import { sendFailureProvesNothingSent } from '../../modules/message/idempotency/send-idempotency.interceptor';

/**
 * A send whose failure arrives after the session replaced its socket (a reconnect) or dropped it (a stop or a
 * logout). Baileys `end()` removes the WebSocket close listeners before it closes the socket, so a recipient lookup
 * still pending is not cut off by the close: it rejects only at the library's own 60 s query timeout, by when the
 * session can hold another socket or none. The failure proves what it proves on a socket still in place: a lookup
 * WhatsApp never answered, a write refused on a closed socket and a query cut off by the close code all come before
 * the message stanza, so nothing was sent. Only a failure that may follow the write leaves the outcome unknown.
 */
describe('a Baileys send failing after its socket was replaced or stopped', () => {
  const LID = '39900313309999@lid';
  const CHANNEL = '120363000000000001@newsletter';

  const unanswered = () =>
    new Boom('Timed out waiting for response to query 1.2-3', {
      statusCode: 408,
      data: { msgId: '1.2-3', timeoutMs: 60_000 },
    });
  const closedSocket = () => new Boom('Connection Closed', { statusCode: 428 });
  const throttled = () => new Boom('rate-overlimit', { data: 429 });
  const writeFailed = () => new Error('WebSocket is not open: readyState 2 (CLOSING)');
  const writeTimedOut = () => new Boom('Timed Out', { statusCode: 408, data: { stack: 'at sendRawMessage' } });

  /** The keyed send's decision on the error the send service throws: true frees the Idempotency-Key. */
  const freesKey = (error: unknown): boolean => sendFailureProvesNothingSent(markEngineSendFailure(error));
  const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => {
        throw new Error('expected the send to fail');
      },
      (error: unknown) => error,
    );

  /** A socket whose sendMessage leaves the session holding `next` before it rejects with `failure`. */
  function socketSwappedTo(next: () => WASocket | null, failure: unknown) {
    const state: { current: WASocket | null } = { current: null };
    const sock = {
      sendMessage: jest.fn(() =>
        Promise.resolve().then(() => {
          state.current = next();
          throw failure;
        }),
      ),
      waitForMessage: () => new Promise(() => undefined),
    } as unknown as WASocket;
    state.current = sock;
    return { sock, state };
  }

  function messaging(next: () => WASocket | null, failure: unknown) {
    const { sock, state } = socketSwappedTo(next, failure);
    const host = {
      sessionProxyUrl: () => undefined,
      ensureReady: () => undefined,
      getSocket: () => sock,
      getSocketOrNull: () => state.current,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      toNeutralJid: (jid: string) => jid,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '15550100001@s.whatsapp.net',
      getEphemeralExpiration: () => undefined,
      toUnixSeconds: (ts: unknown) => Number(ts ?? 0),
      loadLib: () => Promise.resolve({ normalizeMessageContent: (m: unknown) => m }) as never,
      putStoredMessage: () => undefined,
      recordMessage: jest.fn(),
      recordMessageEdit: jest.fn(),
      rememberOwnSend: jest.fn(),
      newChangeId: () => Promise.resolve('3EB0CHANGE'),
      announceOwnChange: () => undefined,
      getStoredMessage: () => undefined,
      updateStoredMessage: () => undefined,
      wasDeletedForEveryone: () => false,
      markDeletedForEveryone: jest.fn(),
      pendingEditOf: () => undefined,
      recordLidMapping: jest.fn(),
      getOnMessageCreate: () => undefined,
      mapMessage: jest.fn(),
    } as unknown as BaileysMessagingHost;
    const delegate = new BaileysMessaging(host);
    return { delegate, sock };
  }

  /** A delegate whose stored copy of `chatId`'s message 3EB0TESTMESSAGE0001 is the account's own. */
  function withStoredMessage(delegate: BaileysMessaging, chatId: string): BaileysMessaging {
    jest.spyOn(delegate as unknown as { requireStored: () => Promise<unknown> }, 'requireStored').mockResolvedValue({
      key: { id: '3EB0TESTMESSAGE0001', remoteJid: chatId, fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: 1,
    });
    jest
      .spyOn(delegate as unknown as { assertStoredInChat: () => Promise<void> }, 'assertStoredInChat')
      .mockResolvedValue(undefined);
    return delegate;
  }

  function status(next: () => WASocket | null, failure: unknown): BaileysStatus {
    const { sock, state } = socketSwappedTo(next, failure);
    const host: BaileysStatusHost = {
      sessionProxyUrl: () => undefined,
      ensureReady: () => undefined,
      getSocket: () => sock,
      getSocketOrNull: () => state.current,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '15550100001@s.whatsapp.net',
      toUnixSeconds: (ts: unknown) => Number(ts ?? 0),
      rememberOwnSend: jest.fn(),
      newChangeId: () => Promise.resolve('3EB0CHANGE'),
    };
    return new BaileysStatus(host);
  }

  const revokeOf = (target: BaileysStatus): Promise<void> => {
    const audiences = (target as unknown as { audiences: Map<string, { jids: string[]; expiresAt: number }> })
      .audiences;
    audiences.set('3EB0TESTSTATUS0001', { jids: ['15550100002@s.whatsapp.net'], expiresAt: Date.now() + 60_000 });
    return target.deleteStatus('3EB0TESTSTATUS0001');
  };

  const expectNothingSent = (error: unknown, expected: new (...args: never[]) => HttpException): void => {
    expect(error).toBeInstanceOf(expected);
    expect((error as HttpException).getStatus()).toBe(503);
    expect(hasUnknownOutcome(error)).toBe(false);
    expect(freesKey(error)).toBe(true);
    expect(sentNothing(error)).toBe(true);
  };

  const expectOutcomeUnknown = (error: unknown, message: string): void => {
    expect(error).toBeInstanceOf(EngineNotReadyError);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as Error).message).toBe(message);
    expect(hasUnknownOutcome(error)).toBe(true);
    expect(freesKey(error)).toBe(false);
    expect(sentNothing(error)).toBe(false);
  };

  describe.each<[string, () => WASocket | null]>([
    ['replaced by another socket', () => ({ sendMessage: jest.fn() }) as unknown as WASocket],
    ['stopped', () => null],
  ])('when the session %s', (_state, next) => {
    it.each<[string, () => unknown, new (...args: never[]) => HttpException]>([
      ['a recipient lookup WhatsApp never answered', unanswered, EngineNotSentError],
      ['the closed-socket refusal', closedSocket, EngineNotSentError],
      ['the WebSocket close code a pending query rejects with', () => 1006, EngineNotSentError],
      ['a rate limit WhatsApp answered a lookup with', throttled, EngineThrottledError],
    ])('reports %s on a message as one that sent nothing', async (_label, failure, expected) => {
      const { delegate, sock } = messaging(next, failure());

      const error = await failureOf(delegate.sendTextMessage(LID, 'hello'));

      expect(sock.sendMessage).toHaveBeenCalledTimes(1);
      expectNothingSent(error, expected);
    });

    it.each<[string, () => unknown]>([
      ['a write the WebSocket failed', writeFailed],
      ['a write that timed out', writeTimedOut],
      ['a plain error that only names the closed connection', () => new Error('Connection Closed')],
    ])('keeps %s on a message an unknown outcome', async (_label, failure) => {
      const { delegate } = messaging(next, failure());

      expectOutcomeUnknown(
        await failureOf(delegate.sendTextMessage(LID, 'hello')),
        CONNECTION_LOST_DURING_SEND_MESSAGE,
      );
    });

    // uploadBeforeRelay marks a media upload that failed: it answers the not-ready 409, nothing sent, as before.
    it('keeps a failed media upload the not-ready answer that frees the key', async () => {
      const { delegate } = messaging(next, markNothingSent(unanswered()));

      const error = await failureOf(delegate.sendTextMessage(LID, 'hello'));

      expect(error).toBeInstanceOf(EngineNotReadyError);
      expect(hasUnknownOutcome(error)).toBe(false);
      expect(freesKey(error)).toBe(true);
      expect(sentNothing(error)).toBe(true);
    });

    it('reports a reaction cut off before its write as one that sent nothing', async () => {
      const { delegate } = messaging(next, closedSocket());

      expectNothingSent(
        await failureOf(withStoredMessage(delegate, LID).reactToMessage(LID, '3EB0TESTMESSAGE0001', 'x')),
        EngineNotSentError,
      );
    });

    it('keeps a reaction whose write failed an unknown outcome', async () => {
      const { delegate } = messaging(next, writeFailed());

      expectOutcomeUnknown(
        await failureOf(withStoredMessage(delegate, LID).reactToMessage(LID, '3EB0TESTMESSAGE0001', 'x')),
        CONNECTION_LOST_DURING_MESSAGE_CHANGE,
      );
    });

    it.each<[string, () => unknown]>([
      ['a lookup WhatsApp never answered', unanswered],
      [
        'Baileys turning it away while an earlier change awaits its acknowledgement',
        () => new Boom('A channel operation is already awaiting acknowledgement for this message', { statusCode: 409 }),
      ],
    ])('reports a channel edit and delete refused on %s as changes that sent nothing', async (_label, failure) => {
      for (const change of [
        (d: BaileysMessaging) => d.editMessage(CHANNEL, '3EB0TESTMESSAGE0001', 'updated'),
        (d: BaileysMessaging) => d.deleteMessage(CHANNEL, '3EB0TESTMESSAGE0001', true),
      ]) {
        const { delegate } = messaging(next, failure());

        expectNothingSent(await failureOf(change(withStoredMessage(delegate, CHANNEL))), EngineNotSentError);
      }
    });

    // A channel change waits for WhatsApp's acknowledgement after its write, so a closed connection proves nothing.
    it.each<[string, () => unknown]>([
      ['a connection closed while the acknowledgement was awaited', closedSocket],
      ['an acknowledgement that never came', writeTimedOut],
    ])('keeps a channel edit and delete failing on %s an unknown outcome', async (_label, failure) => {
      for (const change of [
        (d: BaileysMessaging) => d.editMessage(CHANNEL, '3EB0TESTMESSAGE0001', 'updated'),
        (d: BaileysMessaging) => d.deleteMessage(CHANNEL, '3EB0TESTMESSAGE0001', true),
      ]) {
        const { delegate } = messaging(next, failure());

        expectOutcomeUnknown(
          await failureOf(change(withStoredMessage(delegate, CHANNEL))),
          CONNECTION_LOST_DURING_MESSAGE_CHANGE,
        );
      }
    });

    it.each<[string, () => unknown]>([
      ['a recipient lookup WhatsApp never answered', unanswered],
      ['the closed-socket refusal', closedSocket],
      ['the WebSocket close code a pending query rejects with', () => 1006],
    ])('reports %s on a status post and revoke as one that sent nothing', async (_label, failure) => {
      expectNothingSent(
        await failureOf(status(next, failure()).postTextStatus('hello', { recipients: ['15550100002@c.us'] })),
        EngineNotSentError,
      );
      expectNothingSent(await failureOf(revokeOf(status(next, failure()))), EngineNotSentError);
    });

    it('keeps a status post and revoke whose write failed an unknown outcome', async () => {
      expectOutcomeUnknown(
        await failureOf(status(next, writeFailed()).postTextStatus('hello', { recipients: ['15550100002@c.us'] })),
        CONNECTION_LOST_DURING_STATUS_POST,
      );
      expectOutcomeUnknown(
        await failureOf(revokeOf(status(next, writeFailed()))),
        CONNECTION_LOST_DURING_STATUS_REVOKE,
      );
    });
  });
});
