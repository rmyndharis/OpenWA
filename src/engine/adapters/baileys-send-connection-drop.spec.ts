import { Boom } from '@hapi/boom';
import type { WASocket } from '@whiskeysockets/baileys';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { BaileysMessaging, type BaileysMessagingHost } from './baileys-messaging';
import { BaileysStatus } from './baileys-status';
import { countsTowardSendBreaker, sentNothing } from '../../modules/message/send-pacing.service';
import { sendFailureProvesNothingSent } from '../../modules/message/idempotency/send-idempotency.interceptor';

/**
 * A send in flight when the WhatsApp connection drops. The lifecycle keeps the dropped socket as `sock`
 * through the reconnect backoff (it drops the status to INITIALIZING and waits up to a minute before it
 * opens the next one), so the send's own socket is still the one in place when its failure arrives.
 *
 * Baileys writes the message stanza last: every query a send awaits (devices, sessions, group roster)
 * comes before it, and nothing after it is awaited. A failure of the closed connection therefore means
 * the stanza was never written: `sendRawMessage` refuses a socket that is not open with
 * `Boom('Connection Closed', 428)`, and a query cut off by the close rejects with that Boom or with the
 * bare close code the WebSocket emitted (Socket/socket.js, sendRawMessage and waitForMessage).
 */
describe('Baileys send on a connection that closed before the message was written', () => {
  function messaging(failure: unknown, hostOverrides: Partial<BaileysMessagingHost> = {}) {
    const sock = {
      ws: { isOpen: false },
      sendMessage: jest.fn().mockRejectedValue(failure),
    } as unknown as WASocket;
    const host = {
      sessionProxyUrl: () => undefined,
      ensureReady: () => undefined,
      getSocket: () => sock,
      // Still the dropped socket: the reconnect has not opened the next one yet.
      getSocketOrNull: () => sock,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      toNeutralJid: (jid: string) => jid,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '628999@s.whatsapp.net',
      getEphemeralExpiration: () => undefined,
      toUnixSeconds: (ts: unknown) => Number(ts ?? 0),
      loadLib: () => Promise.reject(new Error('the library is not needed before the send')),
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
      ...hostOverrides,
    } as unknown as BaileysMessagingHost;
    return { delegate: new BaileysMessaging(host), sock };
  }

  it.each([
    ['the closed-socket refusal', new Boom('Connection Closed', { statusCode: 428 })],
    ['the WebSocket close code a pending query rejects with', 1006],
  ])('reports %s as a send that handed nothing to WhatsApp', async (_label, failure) => {
    const { delegate, sock } = messaging(failure);

    const error: unknown = await delegate.sendTextMessage('39900313309999@lid', 'hello').then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    // The idempotency key is freed and the pacing admission handed back only for a send that provably
    // sent nothing, and a dropped connection is not the account standing the send breaker measures.
    expect(sendFailureProvesNothingSent(error)).toBe(true);
    expect(sentNothing(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(false);
  });

  // Baileys 7.1 rejects a query WhatsApp never answered with a 408 naming it. Every query a send makes comes before the
  // stanza, so that lookup failing sent nothing; on 7.0.2 the device lookup fell through and the send went ahead.
  const unanswered = () =>
    new Boom('Timed out waiting for response to query 1.2-3', {
      statusCode: 408,
      data: { msgId: '1.2-3', timeoutMs: 60_000 },
    });

  it('reports a recipient lookup WhatsApp never answered as a send that handed nothing to WhatsApp', async () => {
    const { delegate } = messaging(unanswered());

    const error: unknown = await delegate.sendTextMessage('39900313309999@lid', 'hello').then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(error).toBeInstanceOf(EngineNotSentError);
    expect(sendFailureProvesNothingSent(error)).toBe(true);
    expect(sentNothing(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(false);
  });

  // A write the socket itself failed, or one that timed out, may have left: those keep an unknown outcome.
  it.each([
    ['a write the WebSocket failed', new Error('WebSocket is not open: readyState 2 (CLOSING)')],
    ['a write that timed out', new Boom('Timed Out', { statusCode: 408, data: { stack: 'at sendRawMessage' } })],
    ['a plain error that only names the closed connection', new Error('Connection Closed')],
  ])('leaves %s with its unknown outcome', async (_label, failure) => {
    const { delegate } = messaging(failure);

    const error: unknown = await delegate.sendTextMessage('39900313309999@lid', 'hello').then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(error).toBe(failure);
    expect(sendFailureProvesNothingSent(error)).toBe(false);
  });

  it.each([
    ['cut off by the closed connection', new Boom('Connection Closed', { statusCode: 428 })],
    ['whose recipient lookup WhatsApp never answered', unanswered()],
  ])('reports a status post %s as one that posted nothing', async (_label, failure) => {
    const sock = {
      sendMessage: jest.fn().mockRejectedValue(failure),
    } as unknown as WASocket;
    const status = new BaileysStatus({
      sessionProxyUrl: () => undefined,
      ensureReady: () => undefined,
      getSocket: () => sock,
      getSocketOrNull: () => sock,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '628999@s.whatsapp.net',
      toUnixSeconds: (ts: unknown) => Number(ts ?? 0),
      rememberOwnSend: jest.fn(),
      newChangeId: () => Promise.resolve('3EB0CHANGE'),
    });

    const error: unknown = await status.postTextStatus('hello', { recipients: ['628111@c.us'] }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(sentNothing(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(false);
  });

  it('does not claim nothing was sent when a channel edit or delete drops on 428 after sendNode', async () => {
    const failure = new Boom('Connection Closed', { statusCode: 428 });
    const { delegate } = messaging(failure, {
      loadLib: () => Promise.resolve({ normalizeMessageContent: (m: unknown) => m }) as never,
    });
    jest.spyOn(delegate as unknown as { requireStored: () => Promise<unknown> }, 'requireStored').mockResolvedValue({
      key: { id: 'M1', remoteJid: '120363@newsletter', fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: 1,
    });
    jest
      .spyOn(delegate as unknown as { assertStoredInChat: () => Promise<void> }, 'assertStoredInChat')
      .mockResolvedValue(undefined);

    const editErr: unknown = await delegate.editMessage('120363@newsletter', 'M1', 'updated').then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    expect(editErr).toBeInstanceOf(EngineTransportError);
    expect(sentNothing(editErr)).toBe(false);

    const delErr: unknown = await delegate.deleteMessage('120363@newsletter', 'M1', true).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    expect(delErr).toBeInstanceOf(EngineTransportError);
    expect(sentNothing(delErr)).toBe(false);
  });

  // Since Baileys 7.1 a channel edit or delete waits for WhatsApp's acknowledgement after the write.
  const rejected = (code: number) => new Boom('Server rejected the message', { statusCode: code });
  it.each<[string, unknown, new (...args: never[]) => Error, boolean]>([
    ['a lookup WhatsApp never answered', unanswered(), EngineNotSentError, true],
    [
      'Baileys turning it away while an earlier change awaits its acknowledgement',
      new Boom('A channel operation is already awaiting acknowledgement for this message', { statusCode: 409 }),
      EngineNotSentError,
      true,
    ],
    ['an acknowledgement refusing it', rejected(479), EngineRefusedError, true],
    ['an acknowledgement refusing it with a 409 of WhatsApp', rejected(409), EngineRefusedError, true],
    ['an acknowledgement with an error code that is not a number', rejected(502), EngineRefusedError, true],
    ['an acknowledgement carrying an error node', new Boom('not-acceptable', { data: 406 }), EngineRefusedError, true],
    ['an acknowledgement rate-limiting it', rejected(429), EngineThrottledError, true],
    [
      'an acknowledgement that never came',
      new Boom('Timed Out', { statusCode: 408, data: { stack: 'at x' } }),
      EngineTransportError,
      false,
    ],
    [
      'an acknowledgement given up on',
      new Boom('Timed out waiting for a channel acknowledgement', { statusCode: 408 }),
      EngineTransportError,
      false,
    ],
  ])('maps a channel message change failing on %s', async (_label, failure, expected, nothingSent) => {
    const { delegate } = messaging(failure, {
      loadLib: () => Promise.resolve({ normalizeMessageContent: (m: unknown) => m }) as never,
    });
    jest.spyOn(delegate as unknown as { requireStored: () => Promise<unknown> }, 'requireStored').mockResolvedValue({
      key: { id: 'M1', remoteJid: '120363@newsletter', fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: 1,
    });
    jest
      .spyOn(delegate as unknown as { assertStoredInChat: () => Promise<void> }, 'assertStoredInChat')
      .mockResolvedValue(undefined);

    for (const change of [
      () => delegate.editMessage('120363@newsletter', 'M1', 'updated'),
      () => delegate.deleteMessage('120363@newsletter', 'M1', true),
      () => delegate.reactToMessage('120363@newsletter', 'M1', '👍'),
    ]) {
      const error: unknown = await change().then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(error).toBeInstanceOf(expected);
      expect(sentNothing(error)).toBe(nothingSent);
    }
  });

  it.each([
    [
      'delete',
      'Channel deletes require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
      (d: BaileysMessaging) => d.deleteMessage('120363@newsletter', 'M1', true),
    ],
    [
      'reaction',
      'Channel reactions require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
      (d: BaileysMessaging) => d.reactToMessage('120363@newsletter', 'M1', '👍'),
    ],
  ])('turns a channel %s away unsent when the library lacks the id of the post', async (_label, text, change) => {
    const failure = new Boom(text, { statusCode: 400 });
    const { delegate } = messaging(failure, {
      loadLib: () => Promise.resolve({ normalizeMessageContent: (m: unknown) => m }) as never,
    });
    jest.spyOn(delegate as unknown as { requireStored: () => Promise<unknown> }, 'requireStored').mockResolvedValue({
      key: { id: 'M1', remoteJid: '120363@newsletter', fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: 1,
    });
    jest
      .spyOn(delegate as unknown as { assertStoredInChat: () => Promise<void> }, 'assertStoredInChat')
      .mockResolvedValue(undefined);

    const error: unknown = await change(delegate).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(error).toBeInstanceOf(EngineNotSentError);
    expect(sentNothing(error)).toBe(true);
    expect((error as Error).message).toMatch(/server id/i);
  });

  it('leaves a channel message change failure it cannot read as it is', async () => {
    const failure = new Error('something else');
    const { delegate } = messaging(failure, {
      loadLib: () => Promise.resolve({ normalizeMessageContent: (m: unknown) => m }) as never,
    });
    jest.spyOn(delegate as unknown as { requireStored: () => Promise<unknown> }, 'requireStored').mockResolvedValue({
      key: { id: 'M1', remoteJid: '120363@newsletter', fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: 1,
    });
    jest
      .spyOn(delegate as unknown as { assertStoredInChat: () => Promise<void> }, 'assertStoredInChat')
      .mockResolvedValue(undefined);

    await expect(delegate.editMessage('120363@newsletter', 'M1', 'updated')).rejects.toBe(failure);
  });
});
