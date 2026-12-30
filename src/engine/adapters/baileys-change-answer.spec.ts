import { HttpException } from '@nestjs/common';
import { Boom } from '@hapi/boom';
import type { BinaryNode, WAMessage, WASocket } from '@whiskeysockets/baileys';
import { BaileysGroups, type BaileysGroupsHost } from './baileys-groups';
import { GroupMetadataCache } from './baileys-group-metadata-cache';
import {
  BaileysMessaging,
  type BaileysMessagingHost,
  CONNECTION_LOST_DURING_MESSAGE_CHANGE,
  CONNECTION_LOST_DURING_STATUS_REVOKE,
} from './baileys-messaging';
import { BaileysResendGuard } from './baileys-resend-guard';
import { BaileysStatus, type BaileysStatusHost } from './baileys-status';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { hasUnknownOutcome } from '../../common/errors/engine-not-sent.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

/**
 * WhatsApp answers every message stanza with an acknowledgement of its id, and refuses one with the `error` of that
 * acknowledgement: in a group the account had left, a reaction, a pin and a delete were each answered `error="401"`.
 * Baileys resolves `sendMessage` once the stanza is written and reads that answer for changes of a channel post only, so
 * a refused change answered 200, was applied to the stored copy and was announced to webhooks.
 */
describe('a Baileys change WhatsApp has to accept', () => {
  const CHAT = '39900313309999@lid';
  const CHANNEL = '120363000000000001@newsletter';
  const GROUP = '120363000000000002@g.us';
  const CHAT_OF: Record<string, string> = { TARGET: CHAT, POLL: CHAT, POST: CHANNEL, 'IN-GROUP': GROUP };
  const POLL: WAMessage['message'] = {
    pollCreationMessage: { name: 'Lunch?', options: [{ optionName: 'Yes' }, { optionName: 'No' }] },
    messageContextInfo: { messageSecret: Buffer.alloc(32) },
  };
  const secondsAgo = (seconds: number): number => Math.floor(Date.now() / 1000) - seconds;
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
  const ack = (error?: string): BinaryNode => ({
    tag: 'ack',
    attrs: { class: 'message', ...(error ? { error } : {}) },
  });

  /** A session whose changes WhatsApp answers with `answer`. */
  function open(answer: () => Promise<BinaryNode> = () => Promise.resolve(ack()), budgetMs = 1_000) {
    const wire: string[] = [];
    const write = (_to: string, content: object, options: { messageId?: string }) => {
      wire.push(`write ${options.messageId}`);
      return Promise.resolve({ key: { id: options.messageId, fromMe: true }, message: content });
    };
    const sock = {
      sendMessage: jest.fn(write),
      relayMessage: jest.fn(write),
      chatModify: jest.fn(() => Promise.resolve()),
      groupMetadata: jest.fn((id: string) =>
        Promise.resolve({ id, participants: [{ id: '15550100001@s.whatsapp.net', admin: 'admin' }] }),
      ),
      waitForMessage: jest.fn((id: string) => {
        wire.push(`listen ${id}`);
        return answer();
      }),
      registerConnectionEndHandler: jest.fn<void, [() => void]>(),
    };
    const session: { current: unknown } = { current: sock };
    // Everything a change does to this session's own state once it is through.
    const applied = {
      recordMessageEdit: jest.fn(),
      markDeletedForEveryone: jest.fn(),
      updateStoredMessage: jest.fn(() => Promise.resolve()),
      announceOwnChange: jest.fn(),
    };
    // The message every change is made to, but for its id and its chat.
    const target = {
      fromMe: true,
      message: { conversation: 'as sent' } as WAMessage['message'],
      messageTimestamp: secondsAgo(60) as number | undefined,
    };
    const newChangeId = jest.fn(() => Promise.resolve('3EB0CHANGE'));
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const guard = new BaileysResendGuard(
      { logger, toNeutralJid: (jid: string) => jid } as unknown as ConstructorParameters<typeof BaileysResendGuard>[0],
      new GroupMetadataCache(0),
    );
    const host = {
      ...applied,
      withdraw: guard.withdraw.bind(guard),
      ensureReady: () => undefined,
      sessionProxyUrl: () => undefined,
      getSocket: () => {
        if (!session.current) throw new EngineNotReadyError();
        return session.current as WASocket;
      },
      getSocketOrNull: () => session.current,
      logger,
      toNeutralJid: (jid: string) => jid,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '15550100001@s.whatsapp.net',
      toUnixSeconds: (ts: unknown) => Number(ts ?? 0),
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (content: unknown) => content,
          proto: {
            PinInChat: { Type: { PIN_FOR_ALL: 1, UNPIN_FOR_ALL: 2 } },
            Message: {
              fromObject: (content: unknown) => content,
              ProtocolMessage: { Type: { GROUP_MEMBER_LABEL_CHANGE: 30 } },
            },
          },
        }),
      rememberOwnSend: () => undefined,
      getEphemeralExpiration: () => undefined,
      getOnMessageCreate: () => undefined,
      putStoredMessage: () => undefined,
      recordMessage: () => undefined,
      newChangeId,
      recordKeyLidMappings: () => undefined,
      getStoredMessage: (id: string) =>
        Promise.resolve({
          key: { id, remoteJid: CHAT_OF[id], fromMe: target.fromMe },
          message: id === 'POLL' ? POLL : target.message,
          messageTimestamp: target.messageTimestamp,
        }),
      wasDeletedForEveryone: () => false,
      pendingEditOf: () => undefined,
    };
    const status = new BaileysStatus(host as unknown as BaileysStatusHost, budgetMs);
    (status as unknown as { audiences: Map<string, unknown> }).audiences.set('STATUS', {
      jids: ['15550100002@s.whatsapp.net'],
      expiresAt: Date.now() + 60_000,
    });
    return {
      sock,
      session,
      target,
      newChangeId,
      wire,
      applied,
      /** Whether nobody is given this message or status who asks for it again. */
      isWithdrawn: guard.isWithdrawn.bind(guard),
      messaging: new BaileysMessaging(host as unknown as BaileysMessagingHost, budgetMs),
      status,
      groups: new BaileysGroups(host as unknown as BaileysGroupsHost, budgetMs),
    };
  }
  type World = ReturnType<typeof open>;
  const failureOf = (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => 'resolved',
      (error: unknown) => error,
    );

  const messageChanges: Array<[string, (w: World) => Promise<unknown>]> = [
    ['a reaction', w => w.messaging.reactToMessage(CHAT, 'TARGET', '+')],
    ['an edit', w => w.messaging.editMessage(CHAT, 'TARGET', 'as edited')],
    ['a delete for everyone', w => w.messaging.deleteMessage(CHAT, 'TARGET', true)],
    ['a pin', w => w.messaging.pinMessage(CHAT, 'TARGET', 86_400)],
    ['an unpin', w => w.messaging.unpinMessage(CHAT, 'TARGET')],
    ['a vote', w => w.messaging.votePoll(CHAT, 'POLL', ['Yes'])],
  ];
  const changes: Array<[string, string, (w: World) => Promise<unknown>]> = [
    ...messageChanges.map(([name, run]): [string, string, (w: World) => Promise<unknown>] => [
      name,
      'the message change',
      run,
    ]),
    ['a status deletion', 'the status deletion', w => w.status.deleteStatus('STATUS')],
    ['a member label', 'the member label change', w => w.groups.setGroupMemberLabel(GROUP, 'Site A')],
  ];

  describe.each(changes)('%s', (_name, what, run) => {
    it('listens for the answer under the id it goes out with, before it goes out', async () => {
      const w = open();

      await run(w);

      expect(w.wire).toEqual(['listen 3EB0CHANGE', 'write 3EB0CHANGE']);
    });

    it('waits for the answer', async () => {
      let answer!: (stanza: BinaryNode) => void;
      const w = open(() => new Promise(resolve => (answer = resolve)));
      let done = false;
      const running = run(w).then(() => (done = true));
      await new Promise(resolve => setImmediate(resolve));

      expect(w.wire).toHaveLength(2);
      expect(done).toBe(false);
      answer(ack());
      await running;
    });

    it.each([
      ['401', 403, EngineRefusedError, `WhatsApp refused ${what} (code 401)`],
      ['421', 403, EngineRefusedError, `WhatsApp refused ${what} (code 421)`],
      ['429', 503, EngineThrottledError, `WhatsApp rate-limited ${what} (code 429)`],
      ['408', 503, EngineTransportError, `WhatsApp could not process ${what} (code 408)`],
      ['503', 503, EngineTransportError, `WhatsApp could not process ${what} (code 503)`],
    ])('says so when WhatsApp answers code %s', async (code, status, type, text) => {
      const w = open(() => Promise.resolve(ack(code)));

      const error = await failureOf(run(w));

      expect(error).toBeInstanceOf(type);
      expect((error as HttpException).getStatus()).toBe(status);
      expect((error as Error).message).toBe(text);
      for (const step of Object.values(w.applied)) expect(step).not.toHaveBeenCalled();
    });

    // A receipt comes from a device that got the change, so WhatsApp passed it on.
    it('takes a receipt that comes first as an acceptance', async () => {
      const w = open(() => Promise.resolve({ tag: 'receipt', attrs: { type: 'retry', error: '401' } }));

      await expect(run(w)).resolves.not.toThrow();
    });

    it.each<[string, () => Promise<BinaryNode>]>([
      ['no answer comes', never],
      ['the connection closes first', () => Promise.reject(new Boom('Connection Closed', { statusCode: 428 }))],
    ])('says that it may have been applied when %s', async (_when, answer) => {
      const w = open(answer, 15);

      const error = await failureOf(run(w));

      expect(error).toBeInstanceOf(EngineTransportError);
      expect(hasUnknownOutcome(error)).toBe(true);
      expect((error as Error).message).toBe(`WhatsApp did not confirm ${what}, which may have been applied`);
      for (const step of Object.values(w.applied)) expect(step).not.toHaveBeenCalled();
    });
  });

  // Whoever cannot read a message or a status asks for it by its id, and is given what the session holds of it.
  describe.each<[string, string, (w: World) => Promise<unknown>]>([
    ['a message', 'TARGET', messageChanges[2][1]],
    ['a status', 'STATUS', w => w.status.deleteStatus('STATUS')],
  ])('%s being deleted for everyone', (_what, id, run) => {
    it('waits for the answer to the deletion with whoever asks, and is given to nobody once WhatsApp accepted it', async () => {
      let answer!: (stanza: BinaryNode) => void;
      const w = open(() => new Promise(resolve => (answer = resolve)));
      const deletion = run(w);
      await new Promise(resolve => setImmediate(resolve));
      expect(w.wire).toHaveLength(2);

      let withdrawn: boolean | undefined;
      const request = w.isWithdrawn(id).then(gone => (withdrawn = gone));
      await new Promise(resolve => setImmediate(resolve));
      expect(withdrawn).toBeUndefined();
      answer(ack());
      await Promise.all([deletion, request]);
      expect(withdrawn).toBe(true);
    });

    it.each(['401', '408', '429', '503'])('is given again once WhatsApp answered code %s', async code => {
      const w = open(() => Promise.resolve(ack(code)));

      await failureOf(run(w));

      expect(await w.isWithdrawn(id)).toBe(false);
    });

    it.each<[boolean, string, Error]>([
      [false, 'could not be sent', new Error('not written')],
      [true, 'may have left when its write failed', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })],
    ])('stays withheld (%p) when the deletion %s', async (withheld, _when, error) => {
      const w = open();
      w.sock.sendMessage.mockRejectedValueOnce(error);

      await failureOf(run(w));

      expect(await w.isWithdrawn(id)).toBe(withheld);
    });

    it('stays withheld when no answer comes, or the connection is replaced before it', async () => {
      const w = open(never, 15);
      await failureOf(run(w));
      expect(await w.isWithdrawn(id)).toBe(true);

      const replaced = open(never, 15);
      replaced.sock.sendMessage.mockImplementationOnce(() => {
        replaced.session.current = {};
        return Promise.resolve({ key: { id: '3EB0CHANGE', fromMe: true }, message: {} });
      });
      await failureOf(run(replaced));
      expect(await replaced.isWithdrawn(id)).toBe(true);
    });

    it('stays withheld and waits no longer once the connection ended, which a session learns of once', async () => {
      const w = open(never, 60_000);
      const failures = [failureOf(run(w)), failureOf(run(w))];
      await new Promise(resolve => setImmediate(resolve));

      expect(w.sock.registerConnectionEndHandler).toHaveBeenCalledTimes(1);
      w.sock.registerConnectionEndHandler.mock.calls[0][0]();

      for (const failure of await Promise.all(failures)) expect(hasUnknownOutcome(failure)).toBe(true);
      expect(await w.isWithdrawn(id)).toBe(true);
    });
  });

  it.each([
    ...messageChanges.map(([name, run]) => [name, CONNECTION_LOST_DURING_MESSAGE_CHANGE, run] as const),
    ['a status deletion', CONNECTION_LOST_DURING_STATUS_REVOKE, (w: World) => w.status.deleteStatus('STATUS')] as const,
  ])('answers the not-ready 409 for %s whose connection is replaced before the answer', async (_name, lost, run) => {
    const w = open(never, 15);
    w.sock.sendMessage.mockImplementationOnce(() => {
      w.session.current = {};
      return Promise.resolve({ key: { id: '3EB0CHANGE', fromMe: true }, message: {} });
    });

    const error = await failureOf(run(w));

    expect(error).toBeInstanceOf(EngineNotReadyError);
    expect((error as Error).message).toBe(lost);
    expect(hasUnknownOutcome(error)).toBe(true);
  });

  it('writes nothing once the connection was replaced while the change got its id', async () => {
    const w = open();
    w.newChangeId.mockImplementationOnce(() => {
      w.session.current = {};
      return Promise.resolve('3EB0CHANGE');
    });

    const error = await failureOf(w.messaging.reactToMessage(CHAT, 'TARGET', '+'));

    expect(error).toBeInstanceOf(EngineNotReadyError);
    expect(hasUnknownOutcome(error)).toBe(false);
    expect(w.wire).toEqual([]);
  });

  it('drops the answer to a change that failed to go out', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const w = open(() => Promise.reject(new Boom('Timed Out', { statusCode: 408 })));
      w.sock.sendMessage.mockRejectedValueOnce(new Error('not written'));

      expect(await failureOf(w.messaging.reactToMessage(CHAT, 'TARGET', '+'))).toEqual(new Error('not written'));
      await new Promise(resolve => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('keeps a refusal that came in before the connection was replaced', async () => {
    const w = open(() => Promise.resolve(ack('401')));
    w.sock.sendMessage.mockImplementationOnce(() => {
      w.session.current = null;
      return Promise.resolve({ key: { id: '3EB0CHANGE', fromMe: true }, message: {} });
    });

    expect(await failureOf(w.messaging.reactToMessage(CHAT, 'TARGET', '+'))).toBeInstanceOf(EngineRefusedError);
  });

  it.each([
    ['a reaction', messageChanges[0][1]],
    ['an edit', messageChanges[1][1]],
    ['a delete for everyone', messageChanges[2][1]],
    ['a vote', messageChanges[5][1]],
  ])('applies and then announces %s WhatsApp accepted', async (name, run) => {
    const w = open();

    await run(w);

    expect(w.applied.announceOwnChange).toHaveBeenCalledTimes(1);
    expect(w.applied.announceOwnChange).toHaveBeenCalledWith(
      expect.objectContaining({ key: { id: '3EB0CHANGE', fromMe: true } }),
    );
    if (name === 'a reaction' || name === 'a vote') return;
    expect(w.applied.recordMessageEdit).toHaveBeenCalledTimes(1);
    expect(w.applied.updateStoredMessage).toHaveBeenCalledTimes(1);
    expect(w.applied.updateStoredMessage.mock.invocationCallOrder[0]).toBeLessThan(
      w.applied.announceOwnChange.mock.invocationCallOrder[0],
    );
  });

  it('announces no pin, which no event stands for', async () => {
    const w = open();

    await w.messaging.pinMessage(CHAT, 'TARGET', 86_400);

    expect(w.applied.announceOwnChange).not.toHaveBeenCalled();
  });

  describe('of a channel post', () => {
    // The library waits for that answer itself, under the id of the post, and throws a refusal.
    it.each<[string, (w: World) => Promise<unknown>]>([
      ['a reaction', w => w.messaging.reactToMessage(CHANNEL, 'POST', '+')],
      ['an edit', w => w.messaging.editMessage(CHANNEL, 'POST', 'as edited')],
      ['a delete', w => w.messaging.deleteMessage(CHANNEL, 'POST', true)],
    ])('leaves the answer to %s to the library', async (_name, run) => {
      const w = open(never);

      await run(w);

      expect(w.wire).toEqual(['write 3EB0CHANGE']);
      expect(w.applied.announceOwnChange).toHaveBeenCalledTimes(1);
    });

    it('reads the answer to a pin, which the library does not wait for', async () => {
      const w = open(() => Promise.resolve(ack('405')));

      expect(await failureOf(w.messaging.pinMessage(CHANNEL, 'POST', 86_400))).toBeInstanceOf(EngineRefusedError);
    });
  });

  // The server acknowledges these like any other, so its answer does not tell that no recipient applies them.
  describe('that recipients drop although WhatsApp accepts it', () => {
    const DAY = 24 * 60 * 60;
    const forwarded = { contextInfo: { isForwarded: true, forwardingScore: 1 } };

    it.each<[string, Partial<World['target']>, string]>([
      ['a text sent 20 minutes ago', { messageTimestamp: secondsAgo(20 * 60 + 1) }, 'for 20 minutes after it was sent'],
      ['a forwarded text', { message: { extendedTextMessage: { text: 'x', ...forwarded } } }, 'a forwarded message'],
      ['a forwarded photo', { message: { imageMessage: { caption: 'x', ...forwarded } } }, 'a forwarded message'],
    ])('refuses the edit of %s, and sends nothing', async (_what, target, reason) => {
      const w = open();
      Object.assign(w.target, target);

      const error = await failureOf(w.messaging.editMessage(CHAT, 'TARGET', 'as edited'));

      expect(error).toBeInstanceOf(EngineRefusedError);
      expect((error as Error).message).toContain(reason);
      expect(w.wire).toEqual([]);
    });

    it.each<[string, string, Partial<World['target']>]>([
      ['a text sent just under 20 minutes ago', 'TARGET', { messageTimestamp: secondsAgo(20 * 60 - 5) }],
      ['a text stored without its time', 'TARGET', { messageTimestamp: undefined }],
      ['a text stored with no time in it', 'TARGET', { messageTimestamp: 0 }],
      ['a channel post of last week', 'POST', { messageTimestamp: secondsAgo(7 * DAY) }],
      [
        'a text the account forwarded from its own messages',
        'TARGET',
        { message: { extendedTextMessage: { text: 'x', contextInfo: {} } } },
      ],
    ])('sends the edit of %s', async (_what, id, target) => {
      const w = open();
      Object.assign(w.target, target);

      await w.messaging.editMessage(CHAT_OF[id], id, 'as edited');

      expect(w.wire).toContain('write 3EB0CHANGE');
    });

    it.each<[string, string, Partial<World['target']>]>([
      ['an own message', 'TARGET', {}],
      ["a member's message, as admin,", 'IN-GROUP', { fromMe: false }],
    ])('deletes %s of three days ago for this account alone', async (_what, id, target) => {
      const w = open();
      Object.assign(w.target, target, { messageTimestamp: secondsAgo(2.5 * DAY + 1) });

      await w.messaging.deleteMessage(CHAT_OF[id], id, true);

      expect(w.wire).toEqual([]);
      expect(w.sock.chatModify).toHaveBeenCalledTimes(1);
      expect(w.applied.markDeletedForEveryone).not.toHaveBeenCalled();
    });

    it.each<[string, string, Partial<World['target']>]>([
      ['an own message of just under 2.5 days ago', 'TARGET', { messageTimestamp: secondsAgo(2.5 * DAY - 5) }],
      ['an own message stored without its time', 'TARGET', { messageTimestamp: undefined }],
      ["a member's message of yesterday, as admin,", 'IN-GROUP', { fromMe: false, messageTimestamp: secondsAgo(DAY) }],
      ['a channel post of last week', 'POST', { messageTimestamp: secondsAgo(7 * DAY) }],
    ])('deletes %s for everyone', async (_what, id, target) => {
      const w = open();
      Object.assign(w.target, target);

      await w.messaging.deleteMessage(CHAT_OF[id], id, true);

      expect(w.wire).toContain('write 3EB0CHANGE');
      expect(w.sock.chatModify).not.toHaveBeenCalled();
    });
  });

  it('waits for no answer to an ordinary message', async () => {
    const w = open(never);

    await expect(w.messaging.sendTextMessage(CHAT, 'hello')).resolves.toBeDefined();

    expect(w.sock.waitForMessage).not.toHaveBeenCalled();
  });
});
