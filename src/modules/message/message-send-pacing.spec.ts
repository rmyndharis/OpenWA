import { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { type IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { HookManager, type HookContext } from '../../core/hooks';
import { Session } from '../session/entities/session.entity';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { PacingChatSpelling } from './entities/pacing-chat-spelling.entity';
import { MessageSendService } from './message-send.service';
import { SEND_PACING_LIMITED, SendPacingService } from './send-pacing.service';
import { computeSendPacingConfig } from './send-pacing.config';
import { closeSessionWrites } from '../../common/utils/session-write-scope';
import { markNeverWritten } from '../../common/errors/engine-not-sent.error';
import { runClaimedSend } from './idempotency/run-idempotent-send';
import type { SendIdempotencyService } from './idempotency/send-idempotency.service';

const NOW = new Date('2026-06-01T12:00:00Z');
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(res => (resolve = res));
  return { promise, resolve };
};

describe('MessageSendService preparation pacing', () => {
  let ds: DataSource;
  let messages: Repository<Message>;
  let sender: MessageSendService;
  let hooks: HookManager;
  let engines: EngineRegistry;
  let engine: Record<string, jest.Mock>;
  let pacingConfig: ReturnType<typeof computeSendPacingConfig>;
  let pacing: SendPacingService;

  const send = () => sender.sendText('s1', { chatId: 'first@c.us', text: 'hello' });
  const replaceSession = async () => {
    const deletion = closeSessionWrites(ds, 's1');
    await deletion.drain();
    engines.delete('s1');
    await ds.transaction(async manager => {
      await manager.delete(Message, { sessionId: 's1' });
      await manager.delete(Session, { id: 's1' });
    });
    deletion.release();
    await ds.getRepository(Session).save({ id: 's1', name: 'replacement', createdAt: new Date() });
    engines.set('s1', engine as unknown as IWhatsAppEngine);
  };
  const expectLimited = async () => {
    try {
      await sender.sendText('s1', { chatId: 'second@c.us', text: 'second' });
      throw new Error('Expected the send to be paced');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      const response = (error as HttpException).getResponse() as { code: string; retryAfterSeconds: number };
      expect(response.code).toBe(SEND_PACING_LIMITED);
      expect(Number.isFinite(response.retryAfterSeconds)).toBe(true);
      expect(response.retryAfterSeconds).toBeGreaterThan(0);
    }
  };

  beforeEach(async () => {
    process.env.SIMULATE_TYPING = 'false';
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }).setSystemTime(NOW);
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message, PacingChatSpelling],
      synchronize: true,
    });
    await ds.initialize();
    const sessions = ds.getRepository(Session);
    await sessions.save({ id: 's1', name: 'sender', createdAt: NOW });
    messages = ds.getRepository(Message);
    pacingConfig = { ...computeSendPacingConfig({}), enabled: true, warmupSchedule: [1], coldSchedule: [] };
    const config = { get: (key: string) => (key === 'sendPacing' ? pacingConfig : undefined) } as ConfigService;
    pacing = new SendPacingService(messages, sessions, config);
    hooks = new HookManager();
    engines = new EngineRegistry();
    engine = {};
    let sent = 0;
    for (const method of [
      'sendTextMessage',
      'sendImageMessage',
      'sendVideoMessage',
      'sendAudioMessage',
      'sendDocumentMessage',
      'sendStickerMessage',
      'sendLocationMessage',
      'sendContactMessage',
      'sendPollMessage',
      'replyToMessage',
      'clickButton',
      'forwardMessage',
    ])
      engine[method] = jest
        .fn()
        .mockImplementation(() => Promise.resolve({ id: `sent-${++sent}`, timestamp: Date.now() / 1000 }));
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    sender = new MessageSendService(
      messages,
      { findOne: (id: string) => sessions.findOneByOrFail({ id }) } as never,
      engines,
      hooks,
      {} as never,
      pacing,
      config,
    );
  });

  afterEach(async () => {
    jest.useRealTimers();
    delete process.env.SIMULATE_TYPING;
    jest.restoreAllMocks();
    await ds.destroy();
  });

  describe('with a minimum gap or an hourly cap', () => {
    const text = (body: string) => sender.sendText('s1', { chatId: 'first@c.us', text: body });
    const refusal = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => undefined,
        (e: unknown) => e,
      );
      return error instanceof HttpException ? (error.getResponse() as { reason?: string }).reason : error;
    };
    beforeEach(() => {
      pacingConfig.enabled = false;
      pacingConfig.minGapMs = 4_000;
    });

    it('keeps two texts that far apart at the engine, whatever their typing pauses are', async () => {
      delete process.env.SIMULATE_TYPING;
      engine.sendChatState = jest.fn().mockResolvedValue(undefined);
      const reached: number[] = [];
      engine.sendTextMessage.mockImplementation(() => {
        reached.push(Date.now());
        return Promise.resolve({ id: `sent-${reached.length}`, timestamp: 1 });
      });
      // The longest pause for the first text, a short one for the second, which is tried every 500 ms.
      const first = text('x'.repeat(1_000));
      let second: Promise<unknown> | undefined;
      for (let i = 0; i < 40 && reached.length < 2; i++) {
        await jest.advanceTimersByTimeAsync(500);
        if (second) continue;
        const attempt = text('ok');
        const settled = await Promise.race([
          refusal(attempt),
          new Promise(resolve => setImmediate(() => setImmediate(() => resolve('passed')))),
        ]);
        if (settled !== 'min_gap') second = attempt;
      }
      await Promise.all([first, second]);

      expect(reached).toHaveLength(2);
      expect(reached[1] - reached[0]).toBeGreaterThanOrEqual(4_000);
    });

    it('does not count a send that never went out', async () => {
      hooks.register('moderation', 'message:sending', () => Promise.resolve({ continue: false }));
      await expect(text('blocked')).rejects.toThrow('blocked by plugin');
      hooks.unregisterPlugin('moderation');
      await expect(sender.sendImage('s1', { chatId: 'first@c.us' })).rejects.toThrow(HttpException);
      engines.delete('s1');
      await expect(text('stopped')).rejects.toThrow('not active');
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      engine.sendTextMessage.mockRejectedValueOnce(new HttpException('no such chat', 400));
      await expect(text('nobody')).rejects.toThrow('no such chat');

      await text('goes out');
      expect(await refusal(text('too soon'))).toBe('min_gap');
    });

    it.each([false, true])(
      'counts one toward the hourly cap unless it proves not to go out (caps on: %p)',
      async on => {
        pacingConfig = { ...pacingConfig, enabled: on, warmupSchedule: [100], minGapMs: null, maxPerHour: 2 };
        hooks.register('moderation', 'message:sending', () => Promise.resolve({ continue: false }));
        await expect(text('blocked')).rejects.toThrow('blocked by plugin');
        hooks.unregisterPlugin('moderation');
        await expect(sender.sendImage('s1', { chatId: 'first@c.us' })).rejects.toThrow(HttpException);
        // Tried again and again while the session is not connected, which leaves a FAILED row each time.
        for (let i = 0; i < 3; i++) {
          engine.sendTextMessage.mockRejectedValueOnce(new EngineNotReadyError());
          await expect(text('too early')).rejects.toThrow(EngineNotReadyError);
        }
        // To a group the account has left, which WhatsApp refuses before the message is written.
        engine.sendTextMessage.mockRejectedValueOnce(markNeverWritten(new Error('forbidden')));
        await expect(text('left')).rejects.toThrow('forbidden');
        // Under an Idempotency-Key whose claim is not its own any more.
        const store = { handOver: jest.fn().mockRejectedValue(new Error('claim taken over')), release: jest.fn() };
        const claimed = runClaimedSend(store as unknown as SendIdempotencyService, 'claim', () => text('keyed'));
        await expect(claimed).rejects.toThrow('claim taken over');
        await expect(messages.countBy({ status: MessageStatus.FAILED })).resolves.toBe(5);

        engine.sendTextMessage.mockRejectedValueOnce(new Error('timeout'));
        await expect(text('perhaps')).rejects.toThrow('timeout');
        await text('goes out');
        expect(await refusal(text('one too many'))).toBe('hourly_cap');
      },
    );
  });

  it.each(['daily', 'cold'])('holds the %s allowance while a hook takes more than five minutes', async cap => {
    if (cap === 'cold') {
      pacingConfig.warmupSchedule = [100];
      pacingConfig.coldSchedule = [1];
    }
    const entered = deferred();
    const finish = deferred();
    let calls = 0;
    hooks.register('moderation', 'message:sending', async context => {
      if (++calls === 1) {
        entered.resolve();
        await finish.promise;
      }
      return { continue: true, data: context.data };
    });
    const pending = send();
    await entered.promise;
    expect(await messages.count()).toBe(0);
    jest.setSystemTime(NOW.getTime() + 5 * 60_000 + 1);
    try {
      await expectLimited();
      expect(calls).toBe(1);
    } finally {
      finish.resolve();
      await pending;
    }
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(await messages.count()).toBe(1);
    await expectLimited();
  });

  it.each(['reply', 'clickButton', 'save'])('holds the allowance through delayed %s preparation', async stage => {
    const entered = deferred();
    const finish = deferred();
    if (stage === 'save') {
      const save = messages.save.bind(messages);
      jest.spyOn(messages, 'save').mockImplementationOnce(async message => {
        entered.resolve();
        await finish.promise;
        return save(message);
      });
    } else {
      jest
        .spyOn(sender as unknown as { resolveQuotedBody: () => Promise<string> }, 'resolveQuotedBody')
        .mockImplementationOnce(async () => {
          entered.resolve();
          await finish.promise;
          return 'prompt';
        });
    }
    const pending =
      stage === 'reply'
        ? sender.reply('s1', { chatId: 'first@c.us', quotedMessageId: 'prompt', text: 'reply' })
        : stage === 'clickButton'
          ? sender.clickButton('s1', { chatId: 'first@c.us', messageId: 'prompt', buttonId: 'yes' })
          : send();
    await entered.promise;
    jest.setSystemTime(NOW.getTime() + 5 * 60_000 + 1);
    try {
      await expectLimited();
    } finally {
      finish.resolve();
      await pending;
    }
    expect(await messages.count()).toBe(1);
  });

  it.each(['veto', 'missing engine', 'invalid media', 'quote lookup', 'initial save'])(
    'refunds a no-row send after %s',
    async reason => {
      if (reason === 'veto')
        hooks.register('moderation', 'message:sending', () => Promise.resolve({ continue: false }));
      if (reason === 'missing engine') engines.delete('s1');
      if (reason === 'initial save') jest.spyOn(messages, 'save').mockRejectedValueOnce(new Error('write failed'));
      if (reason === 'quote lookup') {
        jest
          .spyOn(sender as unknown as { resolveQuotedBody: () => Promise<string> }, 'resolveQuotedBody')
          .mockRejectedValueOnce(new Error('quote lookup failed'));
      }

      const pending =
        reason === 'invalid media'
          ? sender.sendImage('s1', { chatId: 'first@c.us' })
          : reason === 'quote lookup'
            ? sender.reply('s1', { chatId: 'first@c.us', quotedMessageId: 'prompt', text: 'reply' })
            : send();
      await expect(pending).rejects.toThrow();

      expect(await messages.count()).toBe(0);
      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      hooks.unregisterPlugin('moderation');
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      await expect(send()).resolves.toMatchObject({ messageId: 'sent-1' });
      expect(await messages.count()).toBe(1);
    },
  );

  it('counts the durable row once after handing off its admission', async () => {
    pacingConfig.warmupSchedule = [2];

    await send();
    await send();

    expect(await messages.count()).toBe(2);
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(2);
    await expectLimited();
  });

  it('keeps pacing optional', async () => {
    pacingConfig.enabled = false;

    await send();
    await send();

    expect(await messages.count()).toBe(2);
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(2);
  });

  it.each(['daily', 'cold'])('carries a preparing %s admission across UTC midnight', async cap => {
    if (cap === 'cold') {
      pacingConfig.warmupSchedule = [100];
      pacingConfig.coldSchedule = [1];
    }
    const entered = deferred();
    const finish = deferred();
    let calls = 0;
    hooks.register('moderation', 'message:sending', async context => {
      if (++calls === 1) {
        entered.resolve();
        await finish.promise;
      }
      return { continue: true, data: context.data };
    });
    const pending = send();
    await entered.promise;
    jest.setSystemTime(new Date('2026-06-02T00:00:01Z'));
    try {
      await expectLimited();
    } finally {
      finish.resolve();
      await pending;
    }
    expect(await messages.count()).toBe(1);
  });

  it.each(['daily', 'cold'])('includes current-day rows when carrying a preparing %s admission', async cap => {
    pacingConfig.warmupSchedule = cap === 'daily' ? [2] : [100];
    pacingConfig.coldSchedule = cap === 'cold' ? [2] : [];
    const entered = deferred();
    const finish = deferred();
    let calls = 0;
    hooks.register('moderation', 'message:sending', async context => {
      if (++calls === 1) {
        entered.resolve();
        await finish.promise;
      }
      return { continue: true, data: context.data };
    });
    const pending = send();
    await entered.promise;
    jest.setSystemTime(new Date('2026-06-02T00:00:01Z'));
    await messages.save({
      sessionId: 's1',
      chatId: 'existing@c.us',
      from: 'a',
      to: 'b',
      type: 'text',
      direction: MessageDirection.OUTGOING,
    });
    try {
      await expectLimited();
    } finally {
      finish.resolve();
      await pending;
    }
    expect(await messages.count()).toBe(2);
  });

  it('keeps the current-day admission when an older preparation is refunded', async () => {
    pacingConfig.warmupSchedule = [2];
    const older = await pacing.assertSendAllowed('s1', 'old@c.us', { whilePreparing: true });
    jest.setSystemTime(new Date('2026-06-02T00:00:01Z'));
    const current = await pacing.assertSendAllowed('s1', 'current@c.us', { whilePreparing: true });

    older?.();
    pacingConfig.warmupSchedule = [1];
    await expectLimited();
    current?.();

    await expect(send()).resolves.toMatchObject({ messageId: 'sent-1' });
  });

  it('refunds a retired preparation before its sending hook completes', async () => {
    const entered = deferred();
    const finish = deferred();
    hooks.register('moderation', 'message:sending', async context => {
      entered.resolve();
      await finish.promise;
      return { continue: true, data: context.data };
    });
    const old = send().catch((error: unknown) => error);
    await entered.promise;
    await replaceSession();
    hooks.unregisterPlugin('moderation');
    expect(await messages.count()).toBe(0);

    try {
      await expect(send()).resolves.toMatchObject({ messageId: 'sent-1' });
      expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
      await old;
    }
    expect(await old).toMatchObject({ status: 404 });
    expect(await messages.count()).toBe(1);
    await expectLimited();
  });

  it('refunds an admission whose lifetime retires during the pacing lookup', async () => {
    const entered = deferred();
    const finish = deferred();
    const count = messages.count.bind(messages);
    jest.spyOn(messages, 'count').mockImplementationOnce(async options => {
      entered.resolve();
      await finish.promise;
      return count(options);
    });
    const hook = jest.fn((context: HookContext) => Promise.resolve({ continue: true, data: context.data }));
    hooks.register('moderation', 'message:sending', hook);
    const old = send().catch((error: unknown) => error);
    await entered.promise;
    await replaceSession();

    finish.resolve();
    expect(await old).toMatchObject({ status: 404 });
    expect(hook).not.toHaveBeenCalled();
    expect(await messages.count()).toBe(0);
    await expect(send()).resolves.toMatchObject({ messageId: 'sent-1' });
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  // The delete transaction must not start while the insert of a pending row is in flight: the row would
  // land after the delete, for a session that no longer exists and with nothing left to settle it.
  it('drains its pending insert before the session content is deleted', async () => {
    const entered = deferred();
    const finish = deferred();
    const save = messages.save.bind(messages);
    jest.spyOn(messages, 'save').mockImplementationOnce(async message => {
      entered.resolve();
      await finish.promise;
      return save(message);
    });
    const old = send().catch((error: unknown) => error);
    await entered.promise;
    let deleted = false;
    const deletion = replaceSession().then(() => {
      deleted = true;
    });
    await new Promise<void>(setImmediate);
    const deletedBeforeInsert = deleted;
    finish.resolve();
    await Promise.all([deletion, old]);

    expect(deletedBeforeInsert).toBe(false);
    expect(await old).toMatchObject({ status: 404 });
    expect(await messages.count()).toBe(0);
  });

  // Told apart by the status the caller gets: a deleted session is a 404, where continuing to the engine
  // lookup would answer a 400 telling them to start a session that is gone.
  it('answers 404, not a missing engine, when its session is deleted during the sending hook', async () => {
    const entered = deferred();
    const finish = deferred();
    hooks.register('moderation', 'message:sending', async context => {
      entered.resolve();
      await finish.promise;
      return { continue: true, data: context.data };
    });
    const old = send().catch((error: unknown) => error);
    await entered.promise;
    const deletion = closeSessionWrites(ds, 's1');
    engines.delete('s1');
    await deletion.drain();
    deletion.release();
    finish.resolve();

    expect(await old).toMatchObject({ status: 404 });
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('cannot dispatch or settle successfully after its pending write lifetime retires', async () => {
    const entered = deferred();
    const finish = deferred();
    const save = sender.saveOutgoingMessage.bind(sender);
    jest.spyOn(sender, 'saveOutgoingMessage').mockImplementationOnce(async (sessionId, data, lifetime) => {
      const message = await save(sessionId, data, lifetime);
      entered.resolve();
      await finish.promise;
      return message;
    });
    const old = send().catch((error: unknown) => error);
    await entered.promise;
    expect(await messages.count()).toBe(1);
    await replaceSession();

    try {
      await expect(send()).resolves.toMatchObject({ messageId: 'sent-1' });
    } finally {
      finish.resolve();
      await old;
    }
    expect(await old).toMatchObject({ status: 404 });
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(await messages.count()).toBe(1);
  });

  describe('a send WhatsApp files under another chat', () => {
    /** As a caller writes the number, and as WhatsApp answered a send to it: no spelling rule folds the two. */
    const WROTE = '6281234567890@c.us';
    const RESOLVED = '628123456789@c.us';
    const pairings = () => ds.getRepository(PacingChatSpelling);
    const sendTo = (chatId: string) => sender.sendText('s1', { chatId, text: 'hi' });
    /** Whether `promise` settles within some turns of the event loop, with no timer let run. */
    const settles = async (promise: Promise<unknown>): Promise<boolean> => {
      let settled = false;
      promise.then(
        () => (settled = true),
        () => (settled = true),
      );
      for (let turn = 0; turn < 100 && !settled; turn++) await new Promise(resolve => setImmediate(resolve));
      return settled;
    };
    const stored = async (): Promise<number> => {
      for (let turn = 0; turn < 100 && (await pairings().count()) === 0; turn++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      return pairings().count();
    };
    /** The services a restart builds again: nothing they held in memory is left. */
    const restart = () => {
      const sessions = ds.getRepository(Session);
      const config = { get: (key: string) => (key === 'sendPacing' ? pacingConfig : undefined) } as ConfigService;
      pacing = new SendPacingService(messages, sessions, config);
      sender = new MessageSendService(
        messages,
        { findOne: (id: string) => sessions.findOneByOrFail({ id }) } as never,
        engines,
        hooks,
        {} as never,
        pacing,
        config,
      );
    };

    beforeEach(() => {
      pacingConfig.warmupSchedule = [100];
      pacingConfig.coldSchedule = [1];
      let sent = 0;
      engine.sendTextMessage.mockImplementation(() =>
        Promise.resolve({ id: `resolved-${++sent}`, timestamp: Date.now() / 1000, resolvedChatId: RESOLVED }),
      );
    });

    it('keeps the written number a known contact after a restart', async () => {
      await sendTo(WROTE);
      expect(await stored()).toBe(1);
      expect(await messages.findOneByOrFail({ waMessageId: 'resolved-1' })).toMatchObject({ chatId: RESOLVED });

      restart();

      await expect(sendTo(WROTE)).resolves.toMatchObject({ messageId: 'resolved-2' });
    });

    it('charges the written number as a new contact after a restart that finds no pairing stored', async () => {
      await sendTo(WROTE);
      expect(await stored()).toBe(1);
      await pairings().clear();

      restart();

      await expect(sendTo(WROTE)).rejects.toMatchObject({ response: { code: SEND_PACING_LIMITED } });
    });

    it('stores the send as sent while the pairing waits to be written', async () => {
      const held = deferred();
      jest
        .spyOn(pacing as unknown as { upsertSpelling: () => Promise<void> }, 'upsertSpelling')
        .mockImplementation(() => held.promise);

      const pending = sendTo(WROTE);

      try {
        expect(await settles(pending)).toBe(true);
        expect(await messages.findOneByOrFail({ waMessageId: 'resolved-1' })).toMatchObject({
          chatId: RESOLVED,
          status: MessageStatus.SENT,
        });
        expect(await pairings().count()).toBe(0);
      } finally {
        held.resolve();
        await pending.catch(() => undefined);
      }
    });
  });
});
