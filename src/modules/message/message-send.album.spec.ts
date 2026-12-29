import { BadRequestException, HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, Repository } from 'typeorm';
import { markNeverWritten, markNothingSent } from '../../common/errors/engine-not-sent.error';
import { closeSessionWrites } from '../../common/utils/session-write-scope';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { HookManager, type HookContext } from '../../core/hooks';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type {
  AlbumProgress,
  IWhatsAppEngine,
  MediaInput,
  MessageResult,
} from '../../engine/interfaces/whatsapp-engine.interface';
import { Session } from '../session/entities/session.entity';
import { Message, MessageStatus } from './entities/message.entity';
import { runClaimedSend, sendFailureProvesNothingSent } from './idempotency/run-idempotent-send';
import type { SendIdempotencyService } from './idempotency/send-idempotency.service';
import { MessageSendService } from './message-send.service';
import { SEND_PACING_LIMITED, SendPacingService, type SettleAdmission } from './send-pacing.service';
import { computeSendPacingConfig } from './send-pacing.config';
import type { SendAlbumMessageDto } from './dto';

/**
 * An album is one request and many messages: each photo passes the pacing governor and the `message:sending` gate,
 * and gets its own row, written just before it goes out. Every admission and hook run happens before the header, so
 * a refusal sends nothing. A failure once the header is out is answered `409 ALBUM_PARTIALLY_SENT` naming what went
 * out, and keeps a keyed send's key taken, so a retry cannot send those photos twice.
 */
const NOW = new Date('2026-06-01T12:00:00Z');
const CHAT = '628111@c.us';
const PHOTO = Buffer.from('a photo').toString('base64');

const album = (count: number, over: Partial<SendAlbumMessageDto> = {}): SendAlbumMessageDto => ({
  chatId: CHAT,
  items: Array.from({ length: count }, (_, n) => ({ base64: PHOTO, mimetype: 'image/jpeg', caption: `photo ${n}` })),
  ...over,
});

interface FakeEngine {
  sendAlbumMessage: jest.Mock<Promise<{ albumId: string }>, [string, MediaInput[], AlbumProgress]>;
}

describe('MessageSendService.sendAlbum', () => {
  let ds: DataSource;
  let messages: Repository<Message>;
  let sender: MessageSendService;
  let hooks: HookManager;
  let pacing: SendPacingService;
  let pacingConfig: ReturnType<typeof computeSendPacingConfig>;
  let engine: FakeEngine;
  /** The photo index at which the engine fails, with `failure`, after the row for it exists. */
  let failAt: number | undefined;
  let failure: unknown;
  /** Run inside the engine before photo `index` is reported sent. */
  let beforeSent: (index: number) => Promise<void>;
  let settled: boolean[];

  // By place in the album: under the fake clock every row has the same creation time.
  const indexOf = (row: Message) => (row.metadata as { album?: { index?: number } } | null)?.album?.index ?? -1;
  const rows = async () =>
    (await messages.find())
      .sort((a, b) => indexOf(a) - indexOf(b))
      .map(row => {
        const metadata = row.metadata as { media?: { data?: string }; album?: unknown } | null;
        return {
          waMessageId: row.waMessageId ?? null,
          chatId: row.chatId,
          body: row.body,
          type: row.type,
          status: row.status,
          album: metadata?.album ?? null,
          bytes: metadata?.media?.data === PHOTO,
        };
      });
  const onHook = (event: 'message:sending' | 'message:failed', handler: (ctx: HookContext) => unknown) =>
    hooks.register('test', event, ctx =>
      Promise.resolve((handler(ctx) ?? { continue: true, data: ctx.data }) as never),
    );
  const expectError = async (promise: Promise<unknown>): Promise<HttpException> => {
    const error = await promise.then(
      () => {
        throw new Error('expected the send to fail');
      },
      (caught: unknown) => caught,
    );
    return error as HttpException;
  };

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }).setSystemTime(NOW);
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    });
    await ds.initialize();
    const sessions = ds.getRepository(Session);
    await sessions.save({ id: 's1', name: 'sender', createdAt: NOW });
    messages = ds.getRepository(Message);
    pacingConfig = { ...computeSendPacingConfig({}), enabled: false, warmupSchedule: [4], coldSchedule: [] };
    const config = { get: (key: string) => (key === 'sendPacing' ? pacingConfig : undefined) } as ConfigService;
    pacing = new SendPacingService(messages, sessions, config);
    settled = [];
    const admit = pacing.assertSendAllowed.bind(pacing);
    jest.spyOn(pacing, 'assertSendAllowed').mockImplementation(async (...args) => {
      const release = await admit(...args);
      const recorded: SettleAdmission | undefined =
        release &&
        ((persisted?: boolean) => {
          settled.push(persisted === true);
          release(persisted);
        });
      return recorded;
    });
    hooks = new HookManager();
    failAt = undefined;
    failure = new Error('socket write failed');
    beforeSent = () => Promise.resolve();
    engine = {
      sendAlbumMessage: jest.fn(async (_chatId, media, progress) => {
        for (const index of media.keys()) {
          await progress.beforeTile(index, 'HEADER');
          if (failAt === index) throw failure;
          await beforeSent(index);
          const result: MessageResult = { id: `PHOTO-${index}`, timestamp: 1000 + index };
          await progress.tileSent(index, result);
        }
        return { albumId: 'HEADER' };
      }),
    };
    const engines = new EngineRegistry();
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    const sessionService = { findOne: jest.fn(() => sessions.findOneBy({ id: 's1' })) };
    sender = new MessageSendService(messages, sessionService as never, engines, hooks, {} as never, pacing);
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await ds.destroy();
  });

  it('sends one message per photo and answers them in order', async () => {
    await expect(sender.sendAlbum('s1', album(3))).resolves.toEqual({
      albumId: 'HEADER',
      messages: [0, 1, 2].map(n => ({ messageId: `PHOTO-${n}`, timestamp: 1000 + n })),
    });

    await expect(rows()).resolves.toEqual(
      [0, 1, 2].map(n => ({
        waMessageId: `PHOTO-${n}`,
        chatId: CHAT,
        body: `photo ${n}`,
        type: 'image',
        status: MessageStatus.SENT,
        album: { id: 'HEADER', index: n },
        bytes: true,
      })),
    );
    const [chatId, media] = engine.sendAlbumMessage.mock.calls[0];
    expect(chatId).toBe(CHAT);
    expect(media.map(item => item.caption)).toEqual(['photo 0', 'photo 1', 'photo 2']);
  });

  // WhatsApp writes a group in lower case, and Baileys reads one by its exact server.
  it('sends to a group written in upper case, and files each row, under the id WhatsApp writes', async () => {
    const paced = jest.spyOn(pacing, 'assertSendAllowed');

    await sender.sendAlbum('s1', album(2, { chatId: '120363401234567890@G.US' }));

    expect(engine.sendAlbumMessage.mock.calls[0][0]).toBe('120363401234567890@g.us');
    expect((await rows()).map(row => row.chatId)).toEqual(['120363401234567890@g.us', '120363401234567890@g.us']);
    // Pacing also reads the chat's history under the id as written, where an earlier version filed its sends.
    expect(paced.mock.calls.map(([, chatId, opts]) => [chatId, opts?.writtenAs])).toEqual([
      ['120363401234567890@g.us', '120363401234567890@G.US'],
      ['120363401234567890@g.us', '120363401234567890@G.US'],
    ]);
  });

  it('writes each row just before its photo, so no row waits behind another photo', async () => {
    const pending: number[] = [];
    beforeSent = async () => {
      pending.push(await messages.countBy({ status: MessageStatus.PENDING }));
    };

    await sender.sendAlbum('s1', album(3));

    expect(pending).toEqual([1, 1, 1]);
  });

  it('is one send to the minimum gap, which counts from its last photo, also when that one fails', async () => {
    pacingConfig.minGapMs = 4_000;
    const refused: string[] = [];
    // Each photo takes longer than the gap, and another send is tried while it uploads.
    beforeSent = async () => {
      jest.setSystemTime(Date.now() + 5_000);
      const error = await expectError(pacing.assertSendAllowed('s1', 'other@c.us'));
      refused.push((error.getResponse() as { reason: string }).reason);
    };
    await sender.sendAlbum('s1', album(3));
    expect(refused).toEqual(['min_gap', 'min_gap', 'min_gap']);
    expect(pacing.minGapWaitMs('s1')).toBe(4_000);

    // It waits for the gap itself, as any send does.
    const early = await expectError(sender.sendAlbum('s1', album(2)));
    expect((early.getResponse() as { reason: string }).reason).toBe('min_gap');
    expect(engine.sendAlbumMessage).toHaveBeenCalledTimes(1);

    // The header is out before the first photo fails, whatever that failure proves about the photo.
    jest.setSystemTime(Date.now() + 4_000);
    failAt = 0;
    failure = markNothingSent(new HttpException('the photo cannot be read', 400));
    await expectError(sender.sendAlbum('s1', album(2)));
    expect(pacing.minGapWaitMs('s1')).toBe(4_000);
  });

  it('leaves the minimum gap alone when it is refused before anything goes out', async () => {
    pacingConfig.minGapMs = 4_000;
    onHook('message:sending', () => ({ continue: false }));
    await expectError(sender.sendAlbum('s1', album(2)));
    expect(pacing.minGapWaitMs('s1')).toBe(0);
  });

  describe.each([false, true])('under an hourly cap (caps on: %p)', enabled => {
    beforeEach(() => {
      pacingConfig = { ...pacingConfig, enabled, warmupSchedule: [100], maxPerHour: 1 };
    });
    /** Whether the album before took the one place of the hour. */
    const counted = async (): Promise<boolean> => {
      failAt = undefined;
      const answer = await sender.sendAlbum('s1', album(2)).then(
        () => undefined,
        (error: HttpException) => (error.getResponse() as { reason?: string }).reason,
      );
      return answer === 'hourly_cap';
    };

    it('is one send, however many photos it has', async () => {
      await sender.sendAlbum('s1', album(4));
      await expect(counted()).resolves.toBe(true);
    });

    it.each([0, 1])('counts when photo %d fails, whatever the failure proves about the photo', async index => {
      failAt = index;
      failure = markNothingSent(new HttpException('the photo cannot be read', 400));
      await expectError(sender.sendAlbum('s1', album(3)));
      await expect(counted()).resolves.toBe(true);
    });

    it.each([
      ['may have gone out', new Error('timeout'), true],
      ['proves not to have', markNothingSent(new HttpException('not connected', 409)), false],
      ['was never written', markNeverWritten(new Error('forbidden')), false],
    ])('counts by its header, which %s', async (_label, error, isCounted) => {
      engine.sendAlbumMessage.mockRejectedValueOnce(error);
      await expectError(sender.sendAlbum('s1', album(2)));
      await expect(counted()).resolves.toBe(isCounted);
    });

    it('does not count when a hook refuses a photo', async () => {
      onHook('message:sending', () => ({ continue: false }));
      await expectError(sender.sendAlbum('s1', album(2)));
      hooks.unregisterPlugin('test');
      await expect(counted()).resolves.toBe(false);
    });

    it('counts when the database refuses the row of the first photo, as the header is out', async () => {
      jest.spyOn(messages, 'save').mockRejectedValueOnce(new Error('disk full'));
      await expectError(sender.sendAlbum('s1', album(2)));
      await expect(counted()).resolves.toBe(true);
    });

    describe('when the session is about to be deleted, and stays after all', () => {
      const almostDelete = () => closeSessionWrites(ds, 's1').release();

      it('counts once the row of the first photo is being written, for the gap too, as the header is out', async () => {
        const save = messages.save.bind(messages) as (...args: unknown[]) => Promise<unknown>;
        jest.spyOn(messages, 'save').mockImplementationOnce((async (...args: unknown[]) => {
          const saved = await save(...args);
          almostDelete();
          return saved;
        }) as never);
        pacingConfig.minGapMs = 4_000;
        await expectError(sender.sendAlbum('s1', album(2)));
        expect(pacing.minGapWaitMs('s1')).toBe(4_000);
        pacingConfig.minGapMs = null;
        await expect(counted()).resolves.toBe(true);
      });

      it('counts once a photo goes out', async () => {
        beforeSent = index => Promise.resolve(index === 0 ? almostDelete() : undefined);
        await expectError(sender.sendAlbum('s1', album(2)));
        beforeSent = () => Promise.resolve();
        await expect(counted()).resolves.toBe(true);
      });

      it('gives its place back at once while its photos are still with the hooks', async () => {
        const taken: boolean[] = [];
        onHook('message:sending', async () => {
          const isTaken = () =>
            pacing.assertSendAllowed('s1', CHAT).then(
              settle => settle?.(),
              () => true,
            );
          taken.push((await isTaken()) === true);
          almostDelete();
          taken.push((await isTaken()) === true);
          return { continue: true };
        });
        await expectError(sender.sendAlbum('s1', album(2)));
        expect(taken).toEqual([true, false]);
      });
    });
  });

  it('admits every photo with the pacing governor before any hook, and releases all when one is refused', async () => {
    pacingConfig.enabled = true;
    const sending = jest.fn();
    onHook('message:sending', () => void sending());

    const error = await expectError(sender.sendAlbum('s1', album(5)));

    expect((error.getResponse() as { code: string }).code).toBe(SEND_PACING_LIMITED);
    expect(sending).not.toHaveBeenCalled();
    expect(engine.sendAlbumMessage).not.toHaveBeenCalled();
    await expect(rows()).resolves.toEqual([]);
    // Nothing is held: the whole daily allowance of 4 is still there.
    await expect(sender.sendAlbum('s1', album(4))).resolves.toBeDefined();
  });

  it('runs message:sending once per photo, and a veto of one sends none', async () => {
    pacingConfig.enabled = true;
    const captions: unknown[] = [];
    onHook('message:sending', ctx => {
      const { input, type } = ctx.data as { input: { caption: string }; type: string };
      captions.push([type, input.caption]);
      return input.caption === 'photo 1' ? { continue: false, data: ctx.data } : undefined;
    });

    const error = await expectError(sender.sendAlbum('s1', album(3)));

    expect(error.getStatus()).toBe(400);
    expect(captions).toEqual([
      ['image', 'photo 0'],
      ['image', 'photo 1'],
    ]);
    expect(engine.sendAlbumMessage).not.toHaveBeenCalled();
    expect(sendFailureProvesNothingSent(error)).toBe(true);
    await expect(rows()).resolves.toEqual([]);
    expect(settled).toEqual([false, false, false]);
  });

  it('sends what each hook returned, to the chat of the request: a hook cannot move a photo', async () => {
    onHook('message:sending', ctx => {
      const { input, type } = ctx.data as { input: { caption: string; chatId: string }; type: string };
      const rewritten = { ...input, chatId: '628222@c.us', caption: `${input.caption} (checked)` };
      return { continue: true, data: { sessionId: 's1', type, input: rewritten } };
    });

    await sender.sendAlbum('s1', album(2));

    const [chatId, media] = engine.sendAlbumMessage.mock.calls[0];
    expect(chatId).toBe(CHAT);
    expect(media.map(item => item.caption)).toEqual(['photo 0 (checked)', 'photo 1 (checked)']);
    expect((await rows()).map(row => row.chatId)).toEqual([CHAT, CHAT]);
  });

  it('refuses a photo with neither url nor base64 before anything goes out', async () => {
    const dto = album(2);
    dto.items[1] = { mimetype: 'image/jpeg' };

    const error = await expectError(sender.sendAlbum('s1', dto));

    expect(error.getStatus()).toBe(400);
    expect(engine.sendAlbumMessage).not.toHaveBeenCalled();
    expect(sendFailureProvesNothingSent(error)).toBe(true);
  });

  it.each([
    ['a socket failure', new Error('socket write failed')],
    ['a refusal', markNothingSent(new BadRequestException('media refused'))],
    ['a rate limit', new EngineThrottledError('WhatsApp rate-limited the send (code 429)')],
  ])('answers 409 with what went out after %s past the header, and keeps the key', async (_label, cause) => {
    pacingConfig.enabled = true;
    failAt = 2;
    failure = cause;
    const failed = jest.fn();
    onHook('message:failed', ctx => void failed(ctx.data));
    const store = { handOver: jest.fn(), complete: jest.fn(), release: jest.fn(), markFailed: jest.fn() };

    const error = await expectError(
      runClaimedSend(store as unknown as SendIdempotencyService, 'claim', () => sender.sendAlbum('s1', album(4))),
    );

    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: expect.stringContaining('photo 3 of 4') as string,
      code: 'ALBUM_PARTIALLY_SENT',
      albumId: 'HEADER',
      sent: [
        { index: 0, messageId: 'PHOTO-0' },
        { index: 1, messageId: 'PHOTO-1' },
      ],
    });
    expect(sendFailureProvesNothingSent(error)).toBe(false);
    expect(store.handOver).toHaveBeenCalledTimes(1);
    expect(store.markFailed).toHaveBeenCalledWith('claim');
    expect(store.release).not.toHaveBeenCalled();
    expect((await rows()).map(row => row.status)).toEqual([
      MessageStatus.SENT,
      MessageStatus.SENT,
      MessageStatus.FAILED,
    ]);
    // The photo that failed had its row, so its admission is spent; the one never reached gives its back.
    expect(settled).toEqual([true, true, true, false]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0]).toEqual([expect.objectContaining({ type: 'image' })]);
  });

  it("keeps the engine's own answer and frees the key for a failure before the header", async () => {
    pacingConfig.enabled = true;
    engine.sendAlbumMessage.mockRejectedValue(
      markNothingSent(new BadRequestException('Album photo 2 is not an image (application/pdf)')),
    );
    const failed = jest.fn();
    onHook('message:failed', ctx => void failed(ctx.data));

    const error = await expectError(sender.sendAlbum('s1', album(2)));

    expect(error.getStatus()).toBe(400);
    expect(error.message).toBe('Album photo 2 is not an image (application/pdf)');
    expect(sendFailureProvesNothingSent(error)).toBe(true);
    await expect(rows()).resolves.toEqual([]);
    expect(settled).toEqual([false, false]);
    expect(failed.mock.calls).toEqual([[expect.objectContaining({ type: 'album' })]]);
  });

  it('treats a photo whose row cannot be written as no engine failure, and still answers 409', async () => {
    const failed = jest.fn();
    onHook('message:failed', ctx => void failed(ctx.data));
    const breaker = jest.spyOn(pacing, 'recordSendFailure');
    const save = sender.saveOutgoingMessage.bind(sender);
    jest
      .spyOn(sender, 'saveOutgoingMessage')
      .mockImplementation((sessionId, data, ...rest) =>
        (data.metadata as { album?: { index?: number } }).album?.index === 1
          ? Promise.reject(new Error('database is gone'))
          : save(sessionId, data, ...rest),
      );

    const error = await expectError(sender.sendAlbum('s1', album(3)));

    expect(error.getStatus()).toBe(409);
    expect((error.getResponse() as { sent: unknown }).sent).toEqual([{ index: 0, messageId: 'PHOTO-0' }]);
    expect(sendFailureProvesNothingSent(error)).toBe(false);
    expect(breaker).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect((await rows()).map(row => row.status)).toEqual([MessageStatus.SENT]);
  });

  // A delete closes the session's writes before it stops the engine, so a row being written then must not send.
  it('sends no photo whose row was written while the session was being retired', async () => {
    const save = messages.save.bind(messages) as (...args: unknown[]) => Promise<unknown>;
    let retired: ReturnType<typeof closeSessionWrites> | undefined;
    jest.spyOn(messages, 'save').mockImplementation((async (...args: unknown[]) => {
      const saved = await save(...args);
      const row = args[0] as Message;
      if ((row.metadata as { album?: { index?: number } }).album?.index === 1) {
        retired = closeSessionWrites(ds, 's1');
      }
      return saved;
    }) as never);
    const handedToEngine: number[] = [];
    beforeSent = index => Promise.resolve(void handedToEngine.push(index));

    const error = await expectError(sender.sendAlbum('s1', album(3)));

    retired?.release();
    expect(handedToEngine).toEqual([0]);
    expect(error.getStatus()).toBe(409);
    expect((error.getResponse() as { sent: unknown }).sent).toEqual([{ index: 0, messageId: 'PHOTO-0' }]);
  });

  it('keeps the key when the header itself may have gone out', async () => {
    engine.sendAlbumMessage.mockRejectedValue(new Error('socket write failed'));

    const error = await expectError(sender.sendAlbum('s1', album(2)));

    expect(sendFailureProvesNothingSent(error)).toBe(false);
  });

  it('keeps metadata.album when the echo stored the row first', async () => {
    beforeSent = async index => {
      if (index !== 0) return;
      await messages.insert({
        sessionId: 's1',
        waMessageId: 'PHOTO-0',
        chatId: CHAT,
        from: '628999@c.us',
        to: CHAT,
        body: 'photo 0',
        type: 'image',
        direction: 'outgoing' as never,
        status: MessageStatus.SENT,
        metadata: { media: { mimetype: 'image/jpeg', omitted: true }, album: { id: 'HEADER' } },
      });
    };

    await sender.sendAlbum('s1', album(2));

    await expect(rows()).resolves.toEqual([
      expect.objectContaining({ waMessageId: 'PHOTO-0', album: { id: 'HEADER', index: 0 }, bytes: true }),
      expect.objectContaining({ waMessageId: 'PHOTO-1', album: { id: 'HEADER', index: 1 }, bytes: true }),
    ]);
  });

  it('sends nothing when the claim of a keyed send refuses the hand-over', async () => {
    const failed = jest.fn();
    onHook('message:failed', ctx => void failed(ctx.data));
    const store = {
      handOver: jest.fn().mockRejectedValue(new Error('claim taken over')),
      complete: jest.fn(),
      release: jest.fn(),
      markFailed: jest.fn(),
    };

    await expect(
      runClaimedSend(store as unknown as SendIdempotencyService, 'claim', () => sender.sendAlbum('s1', album(2))),
    ).rejects.toThrow('claim taken over');

    expect(engine.sendAlbumMessage).not.toHaveBeenCalled();
    expect(store.release).toHaveBeenCalledWith('claim');
    expect(failed).not.toHaveBeenCalled();
    await expect(rows()).resolves.toEqual([]);
  });

  it('still answers 409 when the failed photo cannot be recorded', async () => {
    failAt = 1;
    const update = messages.update.bind(messages);
    jest
      .spyOn(messages, 'update')
      .mockImplementation((where, patch) =>
        patch.status === MessageStatus.FAILED ? Promise.reject(new Error('database is gone')) : update(where, patch),
      );

    const error = await expectError(sender.sendAlbum('s1', album(3)));

    expect(error.getStatus()).toBe(409);
    expect((error.getResponse() as { sent: unknown }).sent).toEqual([{ index: 0, messageId: 'PHOTO-0' }]);
    expect(sendFailureProvesNothingSent(error)).toBe(false);
  });

  it('marks every photo as a send of its own hook when a message:sent handler sends an album', async () => {
    const mark = jest.spyOn(hooks, 'markEchoOrigin');
    jest.spyOn(hooks, 'isEventInFlight').mockReturnValue(true);
    const barrier: string[] = [];
    const begin = hooks.beginEchoOriginSend.bind(hooks);
    jest.spyOn(hooks, 'beginEchoOriginSend').mockImplementation(sessionId => {
      barrier.push('held');
      const release = begin(sessionId);
      return () => {
        barrier.push('released');
        release();
      };
    });

    await sender.sendAlbum('s1', album(2));

    // One photo at a time, so no other send's echo waits behind the uploads of the rest.
    expect(barrier).toEqual(['held', 'released', 'held', 'released']);

    expect(mark.mock.calls).toEqual([
      ['s1', 'PHOTO-0'],
      ['s1', 'PHOTO-1'],
    ]);
  });
});
