import 'reflect-metadata';
import { Readable } from 'stream';
import { ConfigService } from '@nestjs/config';
import { DataSource, type Repository } from 'typeorm';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { MessageMediaGoneError } from '../../common/errors/message-media-gone.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { closeSessionWrites } from '../../common/utils/session-write-scope';
import * as sharedConnection from '../../common/utils/shared-connection';
import type { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import { LoggerService } from '../../common/services/logger.service';
import {
  BYTES,
  CHAT,
  FILE,
  ID,
  SELF,
  SESSION,
  announced,
  arrive,
  daysAgo,
  described,
  edit,
  mediaFetch,
  react,
  redact,
  revoke,
  settled,
  type MediaFetch,
} from '../../../test/helpers/message-media-fetch';
import { waitUntil } from '../../../test/helpers/wait-until';
import { Session } from '../session/entities/session.entity';
import { PERSIST_RETRY_DELAY_MS } from '../session/message-projector-types';
import { Message, MessageDirection } from './entities/message.entity';
import { MessageSendService } from './message-send.service';
import { SendPacingService } from './send-pacing.service';

const MEDIA = { mimetype: FILE.mimetype, sizeBytes: BYTES.length };
const ARCHIVE = { 'chatMedia.archiveEnabled': true };
/** The media stored on a row. */
const mediaOf = (row: Message | null) => (row?.metadata as { media?: Record<string, unknown> } | null)?.media;
/** Has `work` done just ahead of the `nth` read of a row from now on. */
const aheadOfRead = (to: MediaFetch, nth: number, work: () => Promise<unknown>): void => {
  const read = to.messages.findOne.bind(to.messages);
  let reads = 0;
  jest.spyOn(to.messages, 'findOne').mockImplementation(async options => {
    if (++reads === nth) await work();
    return read(options);
  });
};

describe('fetching the file of one message', () => {
  const saved = { ...process.env };
  let ds: DataSource;

  beforeEach(async () => {
    for (const level of ['debug', 'log', 'warn', 'error'] as const) {
      jest.spyOn(LoggerService.prototype, level).mockImplementation(() => undefined);
    }
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Message, Session],
      synchronize: true,
    }).initialize();
  });

  afterEach(async () => {
    process.env = { ...saved };
    jest.restoreAllMocks();
    await ds.destroy();
  });

  describe('a stored message', () => {
    it('gets its file, which the media route serves from then on', async () => {
      const to = mediaFetch(ds);
      await to.store();

      await expect(to.fetch()).resolves.toEqual({ ...MEDIA, filename: 'photo.jpg', fetched: true });

      expect(to.findMessageMedia).toHaveBeenCalledWith(CHAT, ID);
      expect(await to.served()).toEqual(BYTES);
      // What else the row holds stays, and the marker of the missing file goes.
      expect((await to.row())?.metadata).toEqual({
        media: { mimetype: 'image/jpeg', filename: 'photo.jpg', data: FILE.data },
        isForwarded: true,
      });

      await expect(to.fetch()).resolves.toEqual({ ...MEDIA, filename: 'photo.jpg', fetched: false });
      expect(to.findMessageMedia).toHaveBeenCalledTimes(1);
      expect(to.dispatch).not.toHaveBeenCalled();
    });

    it('takes the name WhatsApp gives over the one on the row, and a type for a file that has none', async () => {
      const to = mediaFetch(ds);
      await to.store();
      to.download.mockResolvedValue({ mimetype: '', filename: 'report.bin', data: FILE.data });

      await expect(to.fetch()).resolves.toMatchObject({ mimetype: 'application/octet-stream', filename: 'report.bin' });
      expect(await to.served()).toEqual(BYTES);
    });

    it('is looked for in the chat it was sent to, when its row is filed under the number the caller named', async () => {
      const to = mediaFetch(ds);
      const direction = MessageDirection.OUTGOING;
      await to.store({ direction, engineRef: { chatId: '777@lid', direction, addressed: true } });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(to.findMessageMedia).toHaveBeenCalledWith('777@lid', ID);
    });

    it('replaces the address a send by URL left on the row', async () => {
      const to = mediaFetch(ds);
      await to.store({
        direction: MessageDirection.OUTGOING,
        metadata: { media: { mimetype: 'image/jpeg', data: 'https://example.com/cat.jpg' } },
      });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(await to.served()).toEqual(BYTES);
    });

    it.each([
      ['the row holds it', {}, false],
      ['the archive holds it', ARCHIVE, true],
    ])('is answered without WhatsApp, and without a running session, when %s', async (_where, settings, archived) => {
      const to = mediaFetch(ds, settings);
      const metadata = { media: { mimetype: 'image/jpeg', filename: 'photo.jpg', data: FILE.data } };
      const { id } = await to.store({ metadata });
      if (archived) {
        to.files.set('chat-media/a.jpg', BYTES);
        await to.messages.update({ id }, { mediaPath: 'chat-media/a.jpg', mediaMimetype: 'image/jpeg' });
      }
      to.engines.delete(SESSION);

      await expect(to.fetch()).resolves.toEqual({ ...MEDIA, filename: 'photo.jpg', fetched: false });
      expect(to.findMessageMedia).not.toHaveBeenCalled();
    });

    it('is answered with no size when the store of its file tells none, and the file is let go', async () => {
      const to = mediaFetch(ds, ARCHIVE);
      await to.store({ mediaPath: 'chat-media/a.jpg', mediaMimetype: 'image/jpeg' });
      const stream = Readable.from([BYTES]);
      to.storage.openFile.mockResolvedValue({ stream });

      const answer = await to.fetch();
      expect(answer).toMatchObject({ mimetype: 'image/jpeg', fetched: false });
      expect(answer.sizeBytes).toBeUndefined();
      expect(stream.destroyed).toBe(true);
    });

    it('is not found once deleted for everyone, and WhatsApp is not asked', async () => {
      const to = mediaFetch(ds);
      await to.store({ type: 'revoked', body: '', metadata: null as never });

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(to.findMessageMedia).not.toHaveBeenCalled();
    });

    // Another member of a group can send a message under the id of this one, and Baileys keeps messages by id alone.
    it.each([
      ['is not found', undefined, { status: 404 }],
      [
        'gets no file, where its row cannot be read to tell,',
        new Error('disk I/O error'),
        { message: 'disk I/O error' },
      ],
    ])('%s while the engine holds a message of somebody else under its id', async (_what, failure, answer) => {
      const to = mediaFetch(ds);
      const group = { chatId: '120363001@g.us', from: '120363001@g.us' };
      const held = (author: string) => ({
        message: described({ ...group, id: 'AAAA', author, isGroup: true, kind: 'group' }),
        download: to.download,
      });
      await to.store({ ...group, waMessageId: 'AAAA', author: CHAT });

      const findOne = to.messages.findOne.bind(to.messages);
      const reads = jest
        .spyOn(to.messages, 'findOne')
        .mockImplementation(options =>
          failure && options.select?.author ? Promise.reject(failure) : findOne(options),
        );

      to.findMessageMedia.mockResolvedValue(held('628333@c.us'));
      await expect(to.fetch('AAAA', group.chatId)).rejects.toMatchObject(answer);
      expect(to.download).not.toHaveBeenCalled();

      reads.mockRestore();
      to.findMessageMedia.mockResolvedValue(held(CHAT));
      await expect(to.fetch('AAAA', group.chatId)).resolves.toMatchObject({ fetched: true });
    });

    // Such as the chat with oneself, once the account has learned its own lid.
    it('is found by the chat its row has when the engine names that chat otherwise by now', async () => {
      const to = mediaFetch(ds);
      const lid = '777@lid';
      await to.store({ waMessageId: 'AAAA', chatId: lid, from: lid });
      to.findMessageMedia.mockResolvedValue({ message: described({ id: 'AAAA' }), download: to.download });

      await expect(to.fetch('AAAA', lid)).resolves.toMatchObject({ fetched: true });
    });

    // The id of whatsapp-web.js says who wrote it, and WhatsApp names an older author by a lid by now.
    it('is found when WhatsApp names its author by a lid the gateway has no number for', async () => {
      const to = mediaFetch(ds);
      const group = { chatId: '120363001@g.us', from: '120363001@g.us' };
      const id = `false_${group.chatId}_AAAA_${CHAT}`;
      await to.store({ ...group, waMessageId: id, author: CHAT });
      const message = described({ ...group, id, author: '777@lid', isGroup: true, kind: 'group' });
      to.findMessageMedia.mockResolvedValue({ message, download: to.download });

      await expect(to.fetch(id, group.chatId)).resolves.toMatchObject({ fetched: true });
    });

    it('is left as it was when WhatsApp no longer has the file', async () => {
      const to = mediaFetch(ds);
      const { metadata } = await to.store();
      to.download.mockRejectedValue(new MessageMediaGoneError(ID));

      await expect(to.fetch()).rejects.toMatchObject({ status: 404, response: { code: 'MEDIA_GONE' } });
      expect((await to.row())?.metadata).toEqual(metadata);
    });
  });

  describe('a message that was never stored', () => {
    it('is stored first, as the history sync stores one, and announced to nobody', async () => {
      const to = mediaFetch(ds);
      const persisted = jest.fn().mockReturnValue({ continue: true });
      to.hooks.register('plugin', 'message:persisted', persisted);
      const sentAt = daysAgo(200);
      const message = described({ timestamp: sentAt.getTime() / 1000 });
      let before: Message | null = null;
      to.download.mockImplementation(async () => {
        before = await to.row();
        return FILE;
      });
      to.findMessageMedia.mockResolvedValue({ message, download: to.download });

      await expect(to.fetch()).resolves.toEqual({ ...MEDIA, filename: undefined, fetched: true });

      expect(mediaOf(before)).toMatchObject({ omitted: true });
      expect(await to.row()).toMatchObject({
        chatId: CHAT,
        from: CHAT,
        to: SELF,
        body: 'a caption',
        type: 'image',
        direction: MessageDirection.INCOMING,
        createdAt: sentAt,
      });
      expect(await to.served()).toEqual(BYTES);
      expect(to.dispatch).not.toHaveBeenCalled();
      expect(persisted).not.toHaveBeenCalled();
    });

    it('stays stored when its download fails, and the next request asks again', async () => {
      const to = mediaFetch(ds);
      to.download.mockRejectedValueOnce(new Error('not now'));

      await expect(to.fetch()).rejects.toThrow('not now');
      expect(mediaOf(await to.row())).toMatchObject({ omitted: true });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(await to.messages.count()).toBe(1);
    });

    it.each([
      ['of another chat', { chatId: '628333@c.us' }],
      ['with another id', { id: 'false_628111@c.us_BBBB' }],
    ])('is not found, and not stored, when WhatsApp answers a message %s', async (_which, over) => {
      const to = mediaFetch(ds);
      to.findMessageMedia.mockResolvedValue({ message: described(over), download: to.download });

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(to.download).not.toHaveBeenCalled();
      expect(await to.messages.count()).toBe(0);
    });

    it('is not found when its id already belongs to a message of another chat', async () => {
      const to = mediaFetch(ds);
      await to.store({ chatId: '628333@c.us' });

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(to.download).not.toHaveBeenCalled();
      expect(mediaOf(await to.row())).toMatchObject({ omitted: true });
    });

    it('is not looked up before what the database refused of it is written, as the rest would wait for that', async () => {
      const to = mediaFetch(ds);
      const next = 'false_628111@c.us_BBBB';
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      const writes = [jest.spyOn(to.messages, 'insert'), jest.spyOn(to.messages, 'update')];
      for (const write of writes) write.mockRejectedValue(new Error('database or disk is full'));
      await arrive(to);
      await revoke(to);
      await arrive(to, described({ id: next }));
      for (const write of writes) write.mockRestore();

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(to.findMessageMedia).not.toHaveBeenCalled();
      expect(await to.row(next)).toMatchObject({ body: 'a caption' });
    });

    it('is found by the number once the lookup has taught the gateway the lid its chat is kept under', async () => {
      const to = mediaFetch(ds);
      to.findMessageMedia.mockImplementation(() => {
        to.lids.findLidsForPhone.mockResolvedValue(['777']);
        return Promise.resolve({ message: described({ chatId: '777@lid', from: '777@lid' }), download: to.download });
      });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect((await to.row())?.chatId).toBe('777@lid');
      expect(await to.served()).toEqual(BYTES);
    });

    it('is not found, and not downloaded, when it was deleted for everyone while WhatsApp looked', async () => {
      const to = mediaFetch(ds);
      to.findMessageMedia.mockImplementation(async () => {
        await to.store({ type: 'revoked', body: '', metadata: null as never });
        return { message: described(), download: to.download };
      });

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(to.download).not.toHaveBeenCalled();
    });

    it.each<[string, (to: MediaFetch) => unknown]>([
      ['the engine was replaced', to => to.engines.set(SESSION, {} as never)],
      ['another node took the session over', to => to.ownership.owns.mockReturnValue(false)],
    ])('is refused with a 409, and not stored, when %s', async (_what, happen) => {
      const to = mediaFetch(ds);
      const meanwhile = (looked: 'WhatsApp looked' | 'the row was looked for') => {
        to.engines.set(SESSION, to.engine);
        to.ownership.owns.mockReturnValue(true);
        to.findMessageMedia.mockImplementation(() => {
          if (looked === 'WhatsApp looked') happen(to);
          else {
            jest.spyOn(to.messages, 'existsBy').mockImplementationOnce(() => {
              happen(to);
              return Promise.resolve(false);
            });
          }
          return Promise.resolve({ message: described(), download: to.download });
        });
      };

      for (const looked of ['WhatsApp looked', 'the row was looked for'] as const) {
        meanwhile(looked);
        await expect(to.fetch()).rejects.toBeInstanceOf(EngineNotReadyError);
        expect(to.download).not.toHaveBeenCalled();
        expect(await to.messages.count()).toBe(0);
      }
    });
  });

  // WhatsApp Web renamed the chat in the ids of the messages it had, and left `from` and `to` as they were. A row keeps
  // the id it was stored under.
  describe('a message whose chat WhatsApp moved from the number to the lid', () => {
    const LID = '111222333@lid';
    const OLD = ID;
    const NEW = `false_${LID}_AAAA`;
    const NAMES: Array<[string, string, string, string]> = [
      ['the number', 'the id it has now', CHAT, NEW],
      ['the number', 'its older id', CHAT, OLD],
      ['the lid', 'the id it has now', LID, NEW],
      ['the lid', 'its older id', LID, OLD],
    ];
    /** WhatsApp has the message under its present id, and tells the lid of a number it is asked by. */
    const moved = (over: Partial<IncomingMessage> = {}, { paired = false, tells = true } = {}): MediaFetch => {
      const to = mediaFetch(ds, ARCHIVE);
      const learn = () => {
        to.lids.findPhoneForLid.mockResolvedValue('628111');
        to.lids.findLidsForPhone.mockResolvedValue(['111222333']);
      };
      if (paired) learn();
      to.findMessageMedia.mockImplementation(chatId => {
        if (chatId === CHAT && tells) learn();
        return Promise.resolve({ message: described({ id: NEW, chatId: LID, ...over }), download: to.download });
      });
      return to;
    };
    const rows = async (to: MediaFetch): Promise<string[]> =>
      (await to.messages.find()).map(({ waMessageId, metadata }) => {
        const { omitted } = (metadata as { media: { omitted?: boolean } }).media;
        return `${waMessageId}: ${omitted ? 'no file' : 'its file'}`;
      });

    it.each(NAMES)('gets its file into the row it was stored in, asked for in %s by %s', async (_c, _i, chat, id) => {
      const to = moved({}, { paired: true });
      await to.store();

      await expect(to.fetch(id, chat)).resolves.toEqual({ ...MEDIA, filename: 'photo.jpg', fetched: true });

      expect(await rows(to)).toEqual([`${OLD}: its file`]);
      expect(to.files.size).toBe(1);
      for (const [, , chatId, messageId] of NAMES) expect(await to.served(messageId, chatId)).toEqual(BYTES);
      await expect(to.fetch(id, chat)).resolves.toMatchObject({ fetched: false });
    });

    it.each(NAMES)('gets one row when it had none, asked for in %s by %s', async (_c, _i, chat, id) => {
      const to = moved();

      await expect(to.fetch(id, chat)).resolves.toMatchObject({ fetched: true });

      expect(await rows(to)).toEqual([`${NEW}: its file`]);
      expect(await to.served(id, chat)).toEqual(BYTES);
      expect(to.findMessageMedia.mock.calls).toEqual([[chat, id]]);
    });

    it('is fetched once for requests by both ids at the same time', async () => {
      const to = moved({}, { paired: true });
      await to.store();

      await Promise.all(NAMES.map(([, , chat, id]) => to.fetch(id, chat)));

      expect(to.findMessageMedia).toHaveBeenCalledTimes(1);
      expect(to.download).toHaveBeenCalledTimes(1);
    });

    describe('asked for by a lid whose number the gateway does not know', () => {
      it('is looked for by the number it came from too, and gets its file into the row under that', async () => {
        const to = moved();
        await to.store();

        await expect(to.fetch(NEW, LID)).resolves.toMatchObject({ fetched: true });

        expect(to.findMessageMedia.mock.calls).toEqual([
          [LID, NEW],
          [CHAT, NEW],
        ]);
        expect(await rows(to)).toEqual([`${OLD}: its file`]);
        expect(await to.served(NEW, LID)).toEqual(BYTES);
      });

      it('is not found, and not stored again, when the number is no longer that of the lid', async () => {
        const to = moved({}, { tells: false });
        await to.store();

        await expect(to.fetch(NEW, LID)).rejects.toMatchObject({ status: 404 });

        expect(await rows(to)).toEqual([`${OLD}: no file`]);
        expect(to.download).not.toHaveBeenCalled();
      });

      it('is not downloaded again when a request by the other name stored its file while this one waited', async () => {
        const to = moved();
        await to.store();
        const lookUp = to.findMessageMedia.getMockImplementation()!;
        let goOn: (() => void) | undefined;
        to.findMessageMedia.mockImplementation((chatId, messageId) => {
          if (chatId === CHAT && !goOn) {
            to.projector.enqueueMessageMutation(SESSION, ID, () => new Promise(resolve => (goOn = resolve)));
          }
          return lookUp(chatId, messageId);
        });
        const waiting = to.fetch(NEW, LID);
        await waitUntil(() => goOn !== undefined);

        await expect(to.fetch(NEW)).resolves.toMatchObject({ fetched: true });
        goOn!();

        await expect(waiting).resolves.toMatchObject({ fetched: false });
        expect(to.download).toHaveBeenCalledTimes(1);
        expect(to.files.size).toBe(1);
      });

      it('is not downloaded again when that request stored its file while this one was looked up', async () => {
        const to = moved();
        await to.store();
        const lookUp = to.findMessageMedia.getMockImplementation()!;
        to.findMessageMedia.mockImplementationOnce(async (chatId, messageId) => {
          await to.fetch(NEW, LID);
          return lookUp(chatId, messageId);
        });

        await expect(to.fetch(OLD)).resolves.toMatchObject({ fetched: false });
        expect(to.download).toHaveBeenCalledTimes(1);
      });

      it('keeps the file that request stored after this one looked for it and before it read the row', async () => {
        const to = moved();
        await to.store();
        // The archive and the row are asked for the file first.
        aheadOfRead(to, 3, () => to.fetch(NEW, LID));

        await expect(to.fetch(OLD)).resolves.toMatchObject({ fetched: false });
        expect(to.download).toHaveBeenCalledTimes(1);
        expect(to.files.size).toBe(1);
      });

      it.each([
        ['409', 'the page reloads', new EnginePageReloadingError(), { status: 409 }],
        ['409', 'the session stops', new EngineNotReadyError(), { status: 409 }],
        ['503', 'the page dies', new EngineTransportError('Transport died'), { status: 503 }],
        ['503', 'WhatsApp Web fails with no reason', new Error('r: r'), { status: 503 }],
        [
          '404 of its own chat',
          'the message is gone',
          new MessageNotFoundError(NEW, CHAT),
          { status: 404, message: `Message ${NEW} not found in chat ${LID}` },
        ],
      ])(
        'is answered %s when %s under the lookup by the number, and not stored again',
        async (_s, _w, error, answer) => {
          const to = moved();
          await to.store();
          to.findMessageMedia.mockImplementation(chatId =>
            chatId === CHAT
              ? Promise.reject(error)
              : Promise.resolve({ message: described({ id: NEW, chatId: LID }), download: to.download }),
          );

          await expect(to.fetch(NEW, LID)).rejects.toMatchObject(answer);

          expect(to.findMessageMedia).toHaveBeenCalledTimes(2);
          expect(await rows(to)).toEqual([`${OLD}: no file`]);
        },
      );

      it('is answered 503 once both lookups together took the time one may take', async () => {
        const to = moved();
        await to.store();
        const answers: Array<() => void> = [];
        to.findMessageMedia.mockImplementation(
          () =>
            new Promise(resolve =>
              answers.push(() => resolve({ message: described({ id: NEW, chatId: LID }), download: to.download })),
            ),
        );
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          let status: number | undefined;
          void to.fetch(NEW, LID).catch((error: { status: number }) => (status = error.status));
          await waitUntil(() => answers.length === 1);
          jest.advanceTimersByTime(20_000);
          answers[0]();
          await waitUntil(() => answers.length === 2);
          jest.advanceTimersByTime(10_000);
          await waitUntil(() => status !== undefined, 3_000);
          expect(status).toBe(503);
        } finally {
          jest.useRealTimers();
        }
        expect(await rows(to)).toEqual([`${OLD}: no file`]);
      });

      it('is judged by its arrival like any stored message, not by when it was sent', async () => {
        process.env.MESSAGE_RETENTION_DAYS = '30';
        const to = moved({ timestamp: daysAgo(31).getTime() / 1000 });
        await to.store({ createdAt: daysAgo(29) });

        await expect(to.fetch(NEW, LID)).resolves.toMatchObject({ fetched: true });
      });
    });

    it.each([
      ['known', true, 0],
      ['unknown', false, 2],
    ])(
      'is not found, and not stored again, once its row was deleted, the number %s',
      async (_which, paired, lookups) => {
        const to = moved({}, { paired });
        await to.store({ type: 'revoked', body: '', metadata: null as never });

        await expect(to.fetch(NEW, LID)).rejects.toMatchObject({ status: 404 });

        expect(await to.messages.count()).toBe(1);
        expect(to.findMessageMedia).toHaveBeenCalledTimes(lookups);
        expect(to.download).not.toHaveBeenCalled();
      },
    );

    it('is not found, and not stored again, when a plugin filed its row in another chat', async () => {
      const to = moved({}, { paired: true });
      const engineRef = { chatId: CHAT, direction: MessageDirection.INCOMING, author: null };
      await to.store({ chatId: '628444@c.us', engineRef });

      await expect(to.fetch(NEW)).rejects.toMatchObject({ status: 404 });

      expect(await rows(to)).toEqual([`${OLD}: no file`]);
    });

    // The copies of a message sent to a broadcast list have one key, each in the chat of its recipient.
    it('is not taken for the copy that another contact has of the same list message', async () => {
      const own = { fromMe: true, from: SELF, to: CHAT };
      const id = NEW.replace('false', 'true');
      const others = OLD.replace('false', 'true').replace(CHAT, '628333@c.us');
      const to = moved({ ...own, id });
      await to.store({ waMessageId: others, chatId: '628333@c.us', direction: MessageDirection.OUTGOING });

      await expect(to.fetch(id, CHAT)).resolves.toMatchObject({ fetched: true });

      expect(await rows(to)).toEqual([`${others}: no file`, `${id}: its file`]);
      await expect(to.served(others, '628333@c.us')).rejects.toMatchObject({ status: 404 });
    });

    it('is served from the row under the id asked for when there is one under each', async () => {
      const to = moved({}, { paired: true });
      const media = (text: string) => ({
        media: { mimetype: 'image/jpeg', data: Buffer.from(text).toString('base64') },
      });
      await to.store({ metadata: media('older') });
      await to.store({ waMessageId: NEW, chatId: LID, metadata: media('present') });

      expect((await to.served(OLD)).toString()).toBe('older');
      expect((await to.served(NEW)).toString()).toBe('present');
    });

    it('takes a deletion that names its older id while WhatsApp is asked for it by the one it has now', async () => {
      const to = moved({}, { paired: true });
      let deleted: Promise<void> | undefined;
      to.findMessageMedia.mockImplementation(() => {
        const source = { kind: 'revoke', chatId: LID, callerChatId: CHAT } as const;
        deleted = to.projector.recordRevoke(SESSION, OLD, source);
        return Promise.resolve({ message: described({ id: NEW, chatId: LID }), download: to.download });
      });

      await expect(to.fetch(NEW, LID)).rejects.toMatchObject({ status: 404 });

      await deleted;
      expect(await to.messages.find()).toMatchObject([{ waMessageId: NEW, type: 'revoked', body: '', metadata: null }]);
      expect(to.download).not.toHaveBeenCalled();
    });
  });

  describe('what the operator set', () => {
    const refusal = (setting: string) => ({ status: 422, response: { code: 'REFUSED_BY_SETTING', setting } });

    it('MEDIA_DOWNLOAD_ENABLED=false refuses before WhatsApp is asked', async () => {
      process.env.MEDIA_DOWNLOAD_ENABLED = 'false';
      const to = mediaFetch(ds);
      await to.store();

      await expect(to.fetch()).rejects.toMatchObject(refusal('MEDIA_DOWNLOAD_ENABLED'));
      expect(to.findMessageMedia).not.toHaveBeenCalled();
    });

    it('a message past MESSAGE_RETENTION_DAYS is refused before the download, stored or not', async () => {
      process.env.MESSAGE_RETENTION_DAYS = '30';
      const to = mediaFetch(ds);
      const message = described({ timestamp: daysAgo(31).getTime() / 1000 });
      to.findMessageMedia.mockResolvedValue({ message, download: to.download });

      await expect(to.fetch()).rejects.toMatchObject(refusal('MESSAGE_RETENTION_DAYS'));
      expect(await to.messages.count()).toBe(0);

      // One the daily prune has not reached yet.
      await to.store({ createdAt: daysAgo(31) });
      to.findMessageMedia.mockClear();
      await expect(to.fetch()).rejects.toMatchObject(refusal('MESSAGE_RETENTION_DAYS'));
      expect(to.findMessageMedia).not.toHaveBeenCalled();
      expect(to.download).not.toHaveBeenCalled();
    });

    it('a message younger than MESSAGE_RETENTION_DAYS is fetched', async () => {
      process.env.MESSAGE_RETENTION_DAYS = '30';
      const to = mediaFetch(ds);
      const message = described({ timestamp: daysAgo(29).getTime() / 1000 });
      to.findMessageMedia.mockResolvedValue({ message, download: to.download });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
    });

    it.each([
      ['received, not stored', { stored: false, fromMe: false }],
      ['received, stored before the setting', { stored: true, fromMe: false }],
      ['sent, not stored', { stored: false, fromMe: true }],
    ])('STORE_EPHEMERAL_MESSAGES=false refuses a disappearing message (%s)', async (_which, { stored, fromMe }) => {
      process.env.STORE_EPHEMERAL_MESSAGES = 'false';
      const to = mediaFetch(ds);
      if (stored) await to.store();
      to.findMessageMedia.mockResolvedValue({
        message: described({ ephemeralDuration: 86_400, fromMe }),
        download: to.download,
      });

      await expect(to.fetch()).rejects.toMatchObject(refusal('STORE_EPHEMERAL_MESSAGES'));
      expect(to.download).not.toHaveBeenCalled();
      expect(await to.messages.count()).toBe(stored ? 1 : 0);
    });

    it('keeps the file of a disappearing message by default, and of a stored one the account sent always', async () => {
      const to = mediaFetch(ds);
      const answer = (fromMe: boolean) =>
        to.findMessageMedia.mockResolvedValue({
          message: described({ ephemeralDuration: 86_400, fromMe }),
          download: to.download,
        });
      answer(false);
      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });

      await to.messages.clear();
      process.env.STORE_EPHEMERAL_MESSAGES = 'false';
      await to.store({ direction: MessageDirection.OUTGOING });
      answer(true);
      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
    });

    it.each([
      ['received', { ...ARCHIVE, 'chatMedia.ttlDays': 30 }, MessageDirection.INCOMING],
      [
        'sent, with the archive set to take those',
        { ...ARCHIVE, 'chatMedia.archiveOutbound': true },
        MessageDirection.OUTGOING,
      ],
    ])(
      'the archive takes the file of a message (%s), and its row keeps a copy',
      async (_which, settings, direction) => {
        const to = mediaFetch(ds, settings);
        await to.store({ direction });

        await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
        const row = await to.row();
        expect(to.files.get(row!.mediaPath!)).toEqual(BYTES);
        expect(mediaOf(row)).toMatchObject({ data: FILE.data });
      },
    );

    it('MESSAGE_INLINE_MEDIA=archive leaves the bytes in the archive alone', async () => {
      const to = mediaFetch(ds, { ...ARCHIVE, 'chatMedia.inlineMode': 'archive' });
      await to.store();

      await expect(to.fetch()).resolves.toEqual({ ...MEDIA, filename: 'photo.jpg', fetched: true });
      const row = await to.row();
      expect(to.files.get(row!.mediaPath!)).toEqual(BYTES);
      expect(mediaOf(row)).toEqual({
        mimetype: 'image/jpeg',
        filename: 'photo.jpg',
        omitted: true,
        sizeBytes: BYTES.length,
        archived: true,
      });
      await expect(to.fetch()).resolves.toEqual({ ...MEDIA, filename: 'photo.jpg', fetched: false });
    });

    it('with the archive off, or for what the account sent, the file stays with the row', async () => {
      const off = mediaFetch(ds);
      await off.store();
      await off.fetch();
      expect((await off.row())?.mediaPath).toBeNull();

      await off.messages.clear();
      const on = mediaFetch(ds, ARCHIVE);
      await on.store({ direction: MessageDirection.OUTGOING });
      await on.fetch();
      expect((await on.row())?.mediaPath).toBeNull();
      expect(await on.served()).toEqual(BYTES);
    });

    it('a message past CHAT_MEDIA_ARCHIVE_TTL_DAYS keeps its file in the row, which no purge takes', async () => {
      const to = mediaFetch(ds, { ...ARCHIVE, 'chatMedia.ttlDays': 30 });
      await to.store({ createdAt: daysAgo(31) });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect((await to.row())?.mediaPath).toBeNull();
      expect(to.files.size).toBe(0);
      await to.archive.purgeExpired(Date.now());
      expect(await to.served()).toEqual(BYTES);
    });

    it('a message past the TTL is refused before the download where the archive holds the only copy', async () => {
      const settings = { ...ARCHIVE, 'chatMedia.ttlDays': 30, 'chatMedia.inlineMode': 'archive' };
      const to = mediaFetch(ds, settings);
      const message = described({ timestamp: daysAgo(31).getTime() / 1000 });
      to.findMessageMedia.mockResolvedValue({ message, download: to.download });

      await expect(to.fetch()).rejects.toMatchObject(refusal('CHAT_MEDIA_ARCHIVE_TTL_DAYS'));
      expect(await to.messages.count()).toBe(0);

      await to.store({ createdAt: daysAgo(31) });
      to.findMessageMedia.mockClear();
      await expect(to.fetch()).rejects.toMatchObject(refusal('CHAT_MEDIA_ARCHIVE_TTL_DAYS'));
      expect(to.findMessageMedia).not.toHaveBeenCalled();
      expect(to.download).not.toHaveBeenCalled();
    });
  });

  describe('what lands while the file is on its way', () => {
    const during = (to: MediaFetch, work: () => Promise<unknown>) =>
      to.download.mockImplementation(async () => {
        await work();
        return FILE;
      });

    it('keeps a reaction and an edit', async () => {
      const to = mediaFetch(ds);
      await to.store();
      during(to, async () => {
        await react(to, 'heart');
        await edit(to, 'a new caption');
      });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      const row = await to.row();
      expect(row?.body).toBe('a new caption');
      expect(row?.metadata).toMatchObject({ reactions: { [CHAT]: 'heart' }, isForwarded: true });
      expect(await to.served()).toEqual(BYTES);
    });

    it('keeps a reaction written between the read and the write of the row', async () => {
      const to = mediaFetch(ds);
      await to.store();
      const update = to.messages.update.bind(to.messages);
      let raced = false;
      jest
        .spyOn(to.messages, 'update')
        .mockImplementation(async (...args: Parameters<Repository<Message>['update']>) => {
          if (!raced && 'metadata' in (args[0] as object)) {
            raced = true;
            await react(to, 'heart');
          }
          return update(...args);
        });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(raced).toBe(true);
      expect((await to.row())?.metadata).toMatchObject({ reactions: { [CHAT]: 'heart' } });
      expect(await to.served()).toEqual(BYTES);
    });

    it.each([
      ['stored', true],
      ['not stored', false],
    ])('leaves nothing of a message deleted for everyone (%s before)', async (_which, stored) => {
      const to = mediaFetch(ds, ARCHIVE);
      if (stored) await to.store();
      during(to, () => revoke(to));

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(await to.row()).toMatchObject({ type: 'revoked', body: '', metadata: null, mediaPath: null });
      expect(to.files.size).toBe(0);
    });

    it('leaves no row and no file of a session deleted meanwhile', async () => {
      const to = mediaFetch(ds, ARCHIVE);
      during(to, async () => {
        const closing = closeSessionWrites(ds, SESSION);
        await closing.drain();
        to.engines.delete(SESSION);
        await to.messages.delete({ sessionId: SESSION });
        closing.release();
      });

      await expect(to.fetch()).rejects.toThrow(`Session '${SESSION}' is no longer available`);
      expect(await to.messages.count()).toBe(0);
      expect(to.files.size).toBe(0);
    });

    it('answers the file its live delivery archived, and does not replace it', async () => {
      const to = mediaFetch(ds, ARCHIVE);
      const { id } = await to.store();
      const live = Buffer.from('from the live delivery');
      during(to, async () => {
        to.files.set('chat-media/live.jpg', live);
        await to.messages.update({ id }, { mediaPath: 'chat-media/live.jpg', mediaMimetype: 'image/jpeg' });
      });

      await expect(to.fetch()).resolves.toMatchObject({ sizeBytes: live.length, fetched: false });
      expect(await to.served()).toEqual(live);
      expect(to.files.size).toBe(1);
    });

    it('answers the file its live delivery stored before the request could, without a download', async () => {
      const to = mediaFetch(ds);
      const message = described({ media: { mimetype: 'image/jpeg', data: FILE.data } });
      to.findMessageMedia.mockImplementation(async () => {
        await arrive(to, message);
        return { message: described(), download: to.download };
      });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: false });
      expect(to.download).not.toHaveBeenCalled();
      await arrive(to, message);
      expect(announced(to)).toEqual(['message.received']);
    });

    it('announces a message once whose live delivery is stored just ahead of the request', async () => {
      const to = mediaFetch(ds);
      const existsBy = to.messages.existsBy.bind(to.messages);
      jest.spyOn(to.messages, 'existsBy').mockImplementationOnce(async where => {
        const exists = await existsBy(where);
        await arrive(to);
        return exists;
      });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      await arrive(to);
      expect(announced(to)).toEqual(['message.received']);
      expect(await to.messages.count()).toBe(1);
    });

    it.each<[string, (to: MediaFetch) => Promise<void>]>([
      [
        'the row of its delivery could not be read',
        async to => {
          await arrive(to);
          jest.spyOn(to.messages, 'existsBy').mockRejectedValueOnce(new Error('disk I/O error'));
          // Named by the lid, which nothing ties to the number yet, it is looked up as a message without a row.
          await expect(to.fetch(ID, '777@lid')).rejects.toThrow('disk I/O error');
        },
      ],
      [
        'the database had refused the row of its delivery',
        async to => {
          await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
          jest.spyOn(to.messages, 'insert').mockRejectedValueOnce(new Error('disk is full'));
          await arrive(to);
          jest.spyOn(to.messages, 'createQueryBuilder').mockImplementationOnce(() => {
            throw new Error('disk is full');
          });
          await expect(to.fetch()).rejects.toThrow('disk is full');
          await to.projector.retryParkedChanges();
        },
      ],
    ])('announces a message once when a request for it failed because %s', async (_why, fail) => {
      const to = mediaFetch(ds);
      to.findMessageMedia.mockImplementation(chatId =>
        Promise.resolve({ message: described({ chatId, from: chatId }), download: to.download }),
      );
      await fail(to);
      expect(await to.messages.count()).toBe(1);

      await arrive(to);
      expect(announced(to)).toEqual(['message.received']);
    });

    it('announces the live delivery that finds the row written for the request, once', async () => {
      const to = mediaFetch(ds);
      let goOn!: () => void;
      const hook = new Promise<void>(resolve => (goOn = resolve));
      to.hooks.register('plugin', 'message:received', async () => {
        await hook;
        return { continue: true };
      });
      const delivery = arrive(to);

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(announced(to)).toEqual([]);
      goOn();
      await delivery;
      await arrive(to);

      expect(announced(to)).toEqual(['message.received']);
      expect(await to.messages.count()).toBe(1);
      expect(await to.served()).toEqual(BYTES);
    });
  });

  describe('a message whose live delivery comes after the request wrote its row', () => {
    const LIVE = Buffer.from('from the live delivery');
    /** The message as its delivery brings it, its file downloaded. */
    const delivered = (over: Parameters<typeof described>[0] = {}) =>
      described({
        contact: { pushName: 'Ana' },
        quotedMessage: { id: 'quoted', body: 'a secret' },
        media: { mimetype: 'image/jpeg', data: LIVE.toString('base64') },
        ...over,
      });
    const persisted = (to: MediaFetch) => {
      const seen = jest.fn().mockResolvedValue({ continue: true });
      to.hooks.register('plugin', 'message:persisted', seen);
      return () => seen.mock.calls.map(([{ data }]: [{ data: { message: Message } }]) => data.message);
    };
    /** Deliver the message, and run `work` while a plugin holds it. */
    const held = async (to: MediaFetch, message: IncomingMessage, work: () => Promise<unknown>) => {
      let goOn!: () => void;
      const running = new Promise<void>(resolve => (goOn = resolve));
      to.hooks.register('slow', 'message:received', async () => {
        await running;
        return { continue: true };
      });
      const delivery = arrive(to, message);
      await work();
      goOn();
      await delivery;
      await settled(to);
    };
    /** Deliver the message, and run `work` once its insert lost to the row, while it waits for the message's turn. */
    const waiting = async (to: MediaFetch, message: IncomingMessage, work: () => unknown) => {
      let goOn!: () => void;
      to.projector.enqueueMessageMutation(SESSION, ID, () => new Promise(resolve => (goOn = resolve)));
      const insert = jest.spyOn(to.messages, 'insert');
      const delivery = arrive(to, message);
      await waitUntil(() => insert.mock.calls.length > 0);
      await expect(insert.mock.results[0].value).rejects.toThrow('UNIQUE');
      await new Promise(resolve => setImmediate(resolve));
      const done = work();
      goOn();
      await Promise.all([delivery, done]);
    };
    /** Have the database fail the next read of whether a request wrote the row, and any more within `ms` of it. */
    const failNoteRead = (to: MediaFetch, ms = 0) => {
      const findOne = to.messages.findOne.bind(to.messages);
      let until = Infinity;
      jest.spyOn(to.messages, 'findOne').mockImplementation(options => {
        if (Date.now() >= until || !('engineRef' in options.where!)) return findOne(options);
        until = Math.min(until, Date.now() + ms);
        return Promise.reject(new Error('disk I/O error'));
      });
    };

    it.each([
      ['received', false],
      ['sent from the phone', true],
    ])('takes that row over as its own (%s)', async (_which, fromMe) => {
      const to = mediaFetch(ds, { ...ARCHIVE, 'chatMedia.archiveOutbound': true });
      const ends = fromMe ? { fromMe, from: SELF, to: CHAT } : {};
      const seen = persisted(to);
      redact(to);
      to.findMessageMedia.mockResolvedValue({
        message: described({ quotedMessage: { id: 'quoted', body: 'a secret' }, ...ends }),
        download: to.download,
      });
      to.download.mockRejectedValue(new Error('not now'));

      await expect(to.fetch()).rejects.toThrow('not now');
      const { id, createdAt } = (await to.row())!;
      await arrive(to, delivered(ends));

      const row = (await to.row())!;
      expect(row).toMatchObject({ id, createdAt, body: 'redacted', chatName: fromMe ? null : 'Ana' });
      expect(row.metadata).not.toHaveProperty('quotedMessage');
      expect(seen()).toEqual([expect.objectContaining({ id, createdAt, body: 'redacted' })]);
      expect(to.dispatch).toHaveBeenCalledTimes(1);
      expect(to.dispatch).toHaveBeenCalledWith(
        SESSION,
        fromMe ? 'message.sent' : 'message.received',
        expect.objectContaining({ body: 'redacted' }),
      );
      expect(await to.served()).toEqual(LIVE);
      expect([...to.files.values()]).toEqual([LIVE]);
      expect(await to.messages.count()).toBe(1);
    });

    it.each<[string, Partial<IncomingMessage>, (message: IncomingMessage) => Partial<IncomingMessage>]>([
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      ['the text and the quote', {}, ({ quotedMessage, ...rest }) => ({ ...rest, body: 'redacted' })],
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      ['the file', {}, ({ media, ...rest }) => ({ ...rest, type: 'text' })],
      [
        'the name of a file left out',
        { media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 5, filename: 'secret.jpg' } },
        message => ({ ...message, media: { ...message.media!, filename: 'file.jpg' } }),
      ],
      [
        'the chat, the side and the author',
        {},
        message => ({
          ...message,
          chatId: '628333@c.us',
          from: '628444@c.us',
          to: '628555@c.us',
          author: '628666@c.us',
          fromMe: !message.fromMe,
        }),
      ],
    ])('is stored as without the request when a plugin changes %s', async (_what, over, change) => {
      // A row of its own has another key and time, and a column it leaves empty is read back as null.
      const bare = (row: Message) =>
        Object.entries({ ...row, id: null, createdAt: null }).map(([column, value]) => [column, value ?? null]);
      for (const ends of [{}, { fromMe: true, from: SELF, to: CHAT }]) {
        const message = delivered({ ...ends, ...over });
        const store = async (requested: boolean) => {
          const to = mediaFetch(ds);
          const seen = persisted(to);
          for (const event of ['message:received', 'message:sent'] as const) {
            to.hooks.register('plugin', event, ({ data }) =>
              Promise.resolve({ continue: true, data: change(data as IncomingMessage) }),
            );
          }
          const media = { ...message.media!, data: undefined, omitted: true };
          to.findMessageMedia.mockResolvedValue({ message: { ...message, media }, download: to.download });
          to.download.mockRejectedValue(new Error('not now'));
          if (requested) await expect(to.fetch()).rejects.toThrow('not now');
          await arrive(to, message);
          await settled(to);
          const columns = to.messages.metadata.columns.map(({ propertyName }) => [propertyName, true]);
          const rows = await to.messages.find({ select: Object.fromEntries(columns) as never });
          await to.messages.clear();
          return { rows: rows.map(bare), seen: seen().map(bare), dispatched: to.dispatch.mock.calls };
        };
        expect(await store(true)).toEqual(await store(false));
      }
    });

    it.each([
      ['before its echo comes', false],
      ['while its echo waits to be written onto it', true],
    ])('keeps what an API send stored of itself, merged onto the row %s', async (_when, raced) => {
      process.env.SIMULATE_TYPING = 'false';
      const to = mediaFetch(ds);
      const sessions = ds.getRepository(Session);
      const sender = new MessageSendService(
        to.messages,
        { findOne: () => Promise.resolve({ id: SESSION }) } as never,
        to.engines,
        to.hooks,
        {} as never,
        new SendPacingService(to.messages, sessions, new ConfigService({})),
        undefined,
        undefined,
        undefined,
        to.projector,
      );
      await to.store({ waMessageId: 'QUOTED', body: 'what it answers' });
      // The engine files it under the lid of the number the caller named, and is asked for its file before it answers.
      const lid = '777@lid';
      const ends = { fromMe: true, chatId: lid, from: SELF, to: lid };
      to.findMessageMedia.mockResolvedValue({ message: described(ends), download: to.download });
      let answer!: () => void;
      const answered = new Promise<void>(resolve => (answer = resolve));
      const sendImageMessage = jest.fn(async () => {
        await to.fetch(ID, lid);
        await answered;
        return { id: ID, timestamp: 1_798_000_000, engineChatId: lid };
      });
      Object.assign(to.engine, { sendImageMessage });
      const file = { base64: FILE.data, mimetype: 'image/jpeg' };
      const sent = sender.sendImage(SESSION, { chatId: CHAT, quotedMessageId: 'QUOTED', ...file });
      await waitUntil(async () => mediaOf(await to.row())?.data !== undefined);
      const finish = async (): Promise<void> => {
        answer();
        await sent;
      };
      if (raced) {
        // The delivery waits once ahead of its hooks, then ahead of the write.
        const wait = jest.spyOn(sharedConnection, 'awaitNoOpenTransaction').mockResolvedValueOnce(true);
        wait.mockImplementationOnce(() => finish().then(() => true));
      } else await finish();
      await arrive(to, delivered({ ...ends, quotedMessage: undefined }));

      expect(await to.row()).toMatchObject({
        chatId: CHAT,
        to: CHAT,
        metadata: { quotedMessage: { id: 'QUOTED', body: 'what it answers' } },
      });
      expect(announced(to)).toEqual(['message.sent']);
      expect(await to.messages.count()).toBe(2);
    });

    it.each([
      ['', {}, { data: FILE.data }],
      [
        ' the archive alone holds',
        { ...ARCHIVE, 'chatMedia.inlineMode': 'archive' },
        { omitted: true, archived: true },
      ],
    ])('leaves the row what came to it since: the file%s, a reaction and an edit', async (_where, settings, media) => {
      const to = mediaFetch(ds, settings);
      redact(to);
      await to.fetch();
      await react(to, 'heart');
      await edit(to, 'a new caption');
      await arrive(to, delivered({ media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 5 } }));

      expect(await to.row()).toMatchObject({
        body: 'a new caption',
        chatName: 'Ana',
        metadata: { edited: true, reactions: { [CHAT]: 'heart' }, media },
      });
      expect(await to.served()).toEqual(BYTES);
      expect(announced(to)).toEqual(['message.reaction', 'message.edited', 'message.received']);
    });

    it('takes the changes made while its hooks ran', async () => {
      const to = mediaFetch(ds);
      redact(to);
      await held(to, delivered(), async () => {
        await to.fetch();
        await edit(to, 'a new caption');
      });

      expect(await to.row()).toMatchObject({ body: 'a new caption', chatName: 'Ana', metadata: { edited: true } });
      expect(to.dispatch).toHaveBeenLastCalledWith(
        SESSION,
        'message.received',
        expect.objectContaining({ body: 'a new caption', edited: true }),
      );
    });

    it('is not handed to plugins with what it said when it was deleted while it waited for its turn', async () => {
      const to = mediaFetch(ds);
      const seen = persisted(to);
      await to.fetch();
      await waiting(to, delivered(), () => revoke(to));

      expect(await to.row()).toMatchObject({ type: 'revoked', body: '', metadata: null });
      expect(seen().map(({ type }) => type)).toEqual(['revoked']);
      expect(announced(to)).toEqual(['message.revoked']);
    });

    it('is not written onto the row once the deletion of its session began', async () => {
      const to = mediaFetch(ds);
      await to.fetch();
      const row = await to.row();
      await waiting(to, delivered(), () => closeSessionWrites(ds, SESSION));

      expect(await to.row()).toEqual(row);
      // As the deletion ends: the message is kept no longer.
      to.projector.forgetSession(SESSION);
    });

    it('clears the row when it comes deleted, and hands plugins no file of it', async () => {
      const to = mediaFetch(ds);
      const seen = persisted(to);
      await to.fetch();
      await arrive(to, delivered({ type: 'revoked', body: '' }));
      await settled(to);

      expect(await to.row()).toMatchObject({ type: 'revoked', body: '', metadata: null });
      expect(new Set(seen().map(({ metadata }) => metadata))).toEqual(new Set([null]));
      expect(announced(to)).toEqual(['message.received']);
      await arrive(to, delivered({ type: 'revoked', body: '' }));
      await settled(to);
      expect(announced(to)).toEqual(['message.received']);
    });

    it('is announced when its row is removed while it waits for its turn', async () => {
      const to = mediaFetch(ds);
      await to.fetch();
      await waiting(to, delivered(), () => to.messages.delete({ waMessageId: ID }));

      expect(announced(to)).toEqual(['message.received']);
    });

    it('is a repeat once an earlier delivery of it, refused by the database, has taken the row', async () => {
      const to = mediaFetch(ds);
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      jest.spyOn(to.messages, 'insert').mockRejectedValueOnce(new Error('database or disk is full'));
      await arrive(to, delivered());
      await to.fetch();
      const findOne = jest.spyOn(to.messages, 'findOne');
      const noteReads = () => findOne.mock.calls.filter(([options]) => 'engineRef' in options.where!).length;
      let goOn!: () => void;
      to.projector.enqueueMessageMutation(SESSION, ID, () => new Promise(resolve => (goOn = resolve)));
      const kept = to.projector.retryParkedChanges();
      await waitUntil(() => noteReads() === 1);
      const again = arrive(to, delivered());
      await waitUntil(() => noteReads() === 2);
      goOn();
      await Promise.all([kept, again]);

      expect(announced(to)).toEqual(['message.received']);
      expect(await to.row()).toMatchObject({ chatName: 'Ana' });
    });

    it('is kept no longer once its row proves stored, when it has no id', async () => {
      const to = mediaFetch(ds);
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      const insert = to.messages.insert.bind(to.messages);
      const inserts = jest.spyOn(to.messages, 'insert').mockImplementationOnce(async row => {
        await insert(row);
        throw new Error('disk I/O error');
      });
      await arrive(to, delivered({ id: '' }));
      await to.projector.retryParkedChanges();
      await to.projector.retryParkedChanges();

      expect(inserts).toHaveBeenCalledTimes(2);
    });

    it('is announced by the next engine when the one it came from stopped before it was stored', async () => {
      const to = mediaFetch(ds);
      await to.fetch();
      const next = { ...to.engine };
      const insert = to.messages.insert.bind(to.messages);
      jest.spyOn(to.messages, 'insert').mockImplementationOnce(row => {
        to.engines.set(SESSION, next);
        return insert(row);
      });
      await arrive(to, delivered());
      expect(announced(to)).toEqual([]);

      to.engine = next;
      await arrive(to, delivered());
      expect(announced(to)).toEqual(['message.received']);
      expect(await to.row()).toMatchObject({ chatName: 'Ana' });
    });

    it.each([
      ['received', false],
      ['sent from the phone', true],
    ])('takes the row over once the gateway has started again (%s)', async (_which, fromMe) => {
      const before = mediaFetch(ds);
      const ends = fromMe ? { fromMe, from: SELF, to: CHAT } : {};
      before.findMessageMedia.mockResolvedValue({ message: described(ends), download: before.download });
      await before.fetch();

      const to = mediaFetch(ds);
      const seen = persisted(to);
      const event = fromMe ? 'message.sent' : 'message.received';
      redact(to);
      await arrive(to, delivered(ends));
      expect(announced(to)).toEqual([event]);
      expect(await to.row()).toMatchObject({ body: 'redacted', chatName: fromMe ? null : 'Ana' });

      // The next delivery is a repeat, of which only an own message is announced again.
      await arrive(to, delivered(ends));
      expect(announced(to)).toEqual(fromMe ? [event, event] : [event]);
      expect(seen()).toHaveLength(1);
    });

    it('shows nothing of the note on its row', async () => {
      const to = mediaFetch(ds);
      const seen = persisted(to);
      await to.fetch();
      const listed = await to.service.getMessages(SESSION, { chatId: CHAT });
      await arrive(to, delivered());

      expect([listed.messages.length, seen().length, to.dispatch.mock.calls.length]).toEqual([1, 1, 1]);
      expect(JSON.stringify([listed, seen(), to.dispatch.mock.calls])).not.toContain('engineRef');
    });

    it.each([
      ['number', '628333@c.us'],
      ['lid', '777@lid'],
    ])('is not mistaken for one of another chat, known by its %s, under the same id', async (_name, chatId) => {
      const to = mediaFetch(ds);
      to.lids.findPhoneForLid.mockResolvedValue('628333');
      await to.fetch();
      await arrive(to, delivered({ chatId, from: chatId, body: 'of another chat' }));
      expect(announced(to)).toEqual([]);
      expect(await to.row()).toMatchObject({ chatId: CHAT, body: 'a caption' });

      await arrive(to, delivered());
      await arrive(to, delivered());
      expect(announced(to)).toEqual(['message.received']);
      expect(await to.row()).toMatchObject({ chatName: 'Ana' });
    });

    it.each([
      ['the lid', '777@lid', 'Ana'],
      ['the number', CHAT, null],
    ])('is announced, named by %s, after requests by both names of its chat', async (_name, chatId, chatName) => {
      const to = mediaFetch(ds);
      // Each lookup names the chat as the request did: that both names are one contact is not known yet.
      to.findMessageMedia.mockImplementation(asked =>
        Promise.resolve({ message: described({ chatId: asked, from: asked }), download: to.download }),
      );
      await held(to, delivered({ chatId, from: chatId }), async () => {
        await expect(to.fetch(ID, '777@lid')).resolves.toMatchObject({ fetched: true });
        await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      });

      expect(announced(to)).toEqual(['message.received']);
      expect(await to.row()).toMatchObject({ chatId: '777@lid', chatName, body: 'a caption' });
    });

    it('is announced when the lookup named its author by a lid and the delivery by a number', async () => {
      const to = mediaFetch(ds);
      const group = { chatId: '120363001@g.us', from: '120363001@g.us', isGroup: true, kind: 'group' } as const;
      to.findMessageMedia.mockResolvedValue({
        message: described({ ...group, author: '777@lid' }),
        download: to.download,
      });
      await to.fetch(ID, group.chatId);
      await arrive(to, delivered({ ...group, author: CHAT }));

      expect(announced(to)).toEqual(['message.received']);
      expect(await to.row()).toMatchObject({ author: '777@lid', body: 'a caption' });
    });

    it('is written onto the row when the database had refused it before', async () => {
      const to = mediaFetch(ds);
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      const seen = persisted(to);
      const filed = { chatId: '628333@c.us', body: 'redacted' };
      to.hooks.register('plugin', 'message:received', ({ data }) =>
        Promise.resolve({ continue: true, data: { ...(data as IncomingMessage), ...filed } }),
      );
      jest.spyOn(to.messages, 'insert').mockRejectedValueOnce(new Error('database or disk is full'));
      await arrive(to, delivered());
      expect(await to.row()).toBeNull();

      await to.fetch();
      expect(await to.row()).toMatchObject({ body: 'a caption' });
      await to.projector.retryParkedChanges();

      expect(await to.row()).toMatchObject({ ...filed, chatName: 'Ana' });
      expect(seen()).toEqual([expect.objectContaining(filed)]);
      expect(announced(to)).toEqual(['message.received']);
    });

    it('is written onto the row once the database can read that, and announced meanwhile', async () => {
      const to = mediaFetch(ds);
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      const seen = persisted(to);
      redact(to);
      await to.fetch();
      const findOne = to.messages.findOne.bind(to.messages);
      const reads = jest
        .spyOn(to.messages, 'findOne')
        .mockImplementation(options =>
          options.select?.author ? Promise.reject(new Error('disk I/O error')) : findOne(options),
        );
      await arrive(to, delivered());
      await to.projector.retryParkedChanges();
      expect(announced(to)).toEqual(['message.received']);
      expect(await to.row()).toMatchObject({ body: 'a caption' });

      reads.mockRestore();
      await to.projector.retryParkedChanges();
      expect(await to.row()).toMatchObject({ body: 'redacted', chatName: 'Ana' });
      expect(seen()).toEqual([expect.objectContaining({ body: 'redacted' })]);
      expect(announced(to)).toEqual(['message.received']);
    });

    it.each([
      ['the first read of the note on it fails', 0],
      ['the note on it cannot be read for a moment', PERSIST_RETRY_DELAY_MS / 2],
    ])('takes the row over although %s', async (_what, ms) => {
      const to = mediaFetch(ds);
      await to.fetch();
      failNoteRead(to, ms);
      await arrive(to, delivered());

      expect(announced(to)).toEqual(['message.received']);
      expect(await to.row()).toMatchObject({ chatName: 'Ana' });
    });

    it('is not announced again when it is a repeat and nothing can be read', async () => {
      const to = mediaFetch(ds);
      await arrive(to, delivered());
      jest.spyOn(to.messages, 'findOne').mockRejectedValue(new Error('disk I/O error'));
      const warn = jest.spyOn(LoggerService.prototype, 'warn');
      await arrive(to, delivered());

      expect(announced(to)).toEqual(['message.received']);
      expect(warn).toHaveBeenLastCalledWith(
        expect.stringContaining('repeat'),
        expect.objectContaining({ messageId: ID }),
      );
    });

    it('is kept, refused by the database before, until the note on the row can be read', async () => {
      const to = mediaFetch(ds);
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      jest.spyOn(to.messages, 'insert').mockRejectedValueOnce(new Error('database or disk is full'));
      await arrive(to, delivered());
      await to.fetch();
      failNoteRead(to);

      await to.projector.retryParkedChanges();
      expect(await to.row()).toMatchObject({ chatName: null });
      await to.projector.retryParkedChanges();
      expect(await to.row()).toMatchObject({ chatName: 'Ana' });
    });

    it('is announced with the edit its row took, though the database refuses it that row', async () => {
      const to = mediaFetch(ds);
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      redact(to);
      await to.fetch();
      await edit(to, 'a new caption');
      // The delivery waits once ahead of its hooks, then ahead of the write.
      jest.spyOn(sharedConnection, 'awaitNoOpenTransaction').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await arrive(to, delivered());

      expect(to.dispatch.mock.calls).toEqual([
        [SESSION, 'message.edited', expect.objectContaining({ body: 'a new caption' })],
        [SESSION, 'message.received', expect.objectContaining({ body: 'a new caption', edited: true })],
      ]);
      expect(await to.row()).toMatchObject({ chatName: null });
      await to.projector.retryParkedChanges();
      expect(await to.row()).toMatchObject({ body: 'a new caption', chatName: 'Ana', metadata: { edited: true } });
    });

    it.each<[string, (to: MediaFetch, message: IncomingMessage) => Promise<unknown>]>([
      ['a repeat of it', (to, message) => arrive(to, message)],
      ['a request, and is of another member', to => to.fetch(ID, '120363001@g.us')],
    ])('leaves the row alone, refused by the database before, that is by now of %s', async (_whose, store) => {
      const to = mediaFetch(ds);
      await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
      const seen = persisted(to);
      const group = { chatId: '120363001@g.us', from: '120363001@g.us', isGroup: true, kind: 'group' } as const;
      to.findMessageMedia.mockResolvedValue({
        message: described({ ...group, author: '628333@c.us' }),
        download: to.download,
      });
      const message = delivered({ ...group, author: CHAT });
      jest.spyOn(to.messages, 'insert').mockRejectedValueOnce(new Error('database or disk is full'));
      await arrive(to, message);
      await store(to, message);
      const [row, handed] = [await to.row(), seen().length];

      await to.projector.retryParkedChanges();
      expect(row).not.toBeNull();
      expect(await to.row()).toEqual(row);
      expect(seen()).toHaveLength(handed);
    });

    it.each([
      ['while WhatsApp is asked', true],
      ['after the answer', false],
    ])('keeps an edit WhatsApp had told the request, whose event comes %s', async (_when, meanwhile) => {
      const to = mediaFetch(ds);
      const seen = persisted(to);
      to.findMessageMedia.mockImplementation(() => {
        if (meanwhile) void edit(to, 'the last edit');
        return Promise.resolve({ message: described({ body: 'the last edit' }), download: to.download });
      });
      await to.fetch();
      if (!meanwhile) await edit(to, 'the last edit');
      await settled(to);
      await arrive(to, delivered());

      expect(await to.row()).toMatchObject({ body: 'the last edit', chatName: 'Ana', metadata: { edited: true } });
      expect(seen().at(-1)).toMatchObject({ body: 'the last edit', metadata: { edited: true } });
      expect(to.dispatch.mock.calls).toEqual([
        [SESSION, 'message.edited', expect.anything()],
        [SESSION, 'message.received', expect.objectContaining({ body: 'the last edit', edited: true })],
      ]);
    });

    it.each<[string, (to: MediaFetch) => unknown]>([
      [
        'its file is downloaded',
        to => to.projector.admitInbound(SESSION, to.engine, { id: ID, chatId: CHAT, needsRoom: false, status: false }),
      ],
      [
        'its hooks run',
        to => {
          to.hooks.register('slow', 'message:received', () => new Promise(() => undefined));
          to.projector.handleInboundMessage(SESSION, to.engine, delivered());
        },
      ],
    ])('keeps an edit made while %s when the gateway stops in that and starts again', async (_when, begin) => {
      const before = mediaFetch(ds);
      begin(before);
      await edit(before, 'the last edit');
      before.findMessageMedia.mockResolvedValue({
        message: described({ body: 'the last edit' }),
        download: before.download,
      });
      await before.fetch();

      const to = mediaFetch(ds);
      await arrive(to, delivered());

      expect(await to.row()).toMatchObject({ body: 'the last edit', chatName: 'Ana', metadata: { edited: true } });
      expect(to.dispatch.mock.calls).toEqual([
        [SESSION, 'message.received', expect.objectContaining({ body: 'the last edit', edited: true })],
      ]);
    });

    it.each([
      ['with no edit', undefined],
      ['with an edit event that repeats its text', 'a caption'],
    ])('is no edited message %s before the request wrote its row', async (_which, text) => {
      const to = mediaFetch(ds);
      await held(to, delivered(), async () => {
        if (text) await edit(to, text);
        await to.fetch();
      });

      expect((await to.row())!.metadata).not.toHaveProperty('edited');
      const received = to.dispatch.mock.calls.find(([, event]) => event === 'message.received') as unknown[];
      expect(received[2]).not.toHaveProperty('edited');
    });

    it('takes the text of a delivery that was edited on its way over an edit the lookup had', async () => {
      const to = mediaFetch(ds);
      to.findMessageMedia.mockResolvedValue({
        message: described({ body: 'the first edit', edited: true }),
        download: to.download,
      });
      await to.fetch();
      await arrive(to, delivered({ body: 'the last edit', originalBody: 'a caption' }));

      expect(await to.row()).toMatchObject({ body: 'the last edit', metadata: { edited: true } });
    });

    it.each([
      ['made after the request', 'the first edit', { body: 'the first edit', edited: true as const }, true],
      ['told to the request before its event', 'the first edit', { body: 'the last edit' }, true],
      ['refused with the message', 'the last edit', { body: 'the first edit', edited: true as const }, false],
    ])(
      'keeps the last edit when the database had refused the message before (%s)',
      async (_which, refused, told, later) => {
        const to = mediaFetch(ds);
        await ds.getRepository(Session).insert({ id: SESSION, name: 'kept' });
        to.findMessageMedia.mockResolvedValue({ message: described(told), download: to.download });
        jest.spyOn(to.messages, 'insert').mockRejectedValueOnce(new Error('database or disk is full'));
        await held(to, delivered(), () => edit(to, refused));
        expect(await to.row()).toBeNull();

        await to.fetch();
        if (later) await edit(to, 'the last edit');
        await to.projector.retryParkedChanges();
        await settled(to);

        expect(await to.row()).toMatchObject({ body: 'the last edit', chatName: 'Ana', metadata: { edited: true } });
      },
    );
  });

  describe('a change of a message without a row that comes while WhatsApp is asked for it', () => {
    /** What the lookup answers was read before `work` runs. */
    const during = (to: MediaFetch, work: () => unknown, message = described()) =>
      to.findMessageMedia.mockImplementation(async () => {
        work();
        await new Promise(resolve => setImmediate(resolve));
        return { message, download: to.download };
      });

    it.each([
      ['whatsapp-web.js', undefined],
      ['Baileys', { fromMe: false }],
    ])('is an edit and its deletion: only that is announced, and nothing downloaded (%s)', async (_engine, actor) => {
      const to = mediaFetch(ds);
      during(to, () => {
        void edit(to, 'a new caption');
        void revoke(to, CHAT, actor);
      });

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(to.download).not.toHaveBeenCalled();
      expect(await to.row()).toMatchObject({ type: 'revoked', body: '', metadata: null });
      expect(announced(to)).toEqual(['message.revoked']);
    });

    it('is its deletion, named by the lid the lookup teaches the gateway', async () => {
      const to = mediaFetch(ds);
      const named = { chatId: '777@lid', from: '777@lid' };
      during(
        to,
        () => {
          void revoke(to, '777@lid', { fromMe: false });
          to.lids.findLidsForPhone.mockResolvedValue(['777']);
        },
        described(named),
      );

      await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
      expect(await to.row()).toMatchObject({ type: 'revoked', body: '', metadata: null });
      expect(announced(to)).toEqual(['message.revoked']);
    });

    it('is an edit and a reaction: the row takes both', async () => {
      const to = mediaFetch(ds);
      during(to, () => {
        void edit(to, 'a new caption');
        void react(to, 'heart');
      });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(await to.row()).toMatchObject({
        body: 'a new caption',
        metadata: { edited: true, reactions: { [CHAT]: 'heart' }, media: { data: FILE.data } },
      });
      expect(announced(to)).toEqual(['message.edited', 'message.reaction']);
    });

    it('is an edit, announced though a message of another chat under the same id was deleted meanwhile', async () => {
      const to = mediaFetch(ds);
      during(to, () => {
        void edit(to, 'a new caption');
        void revoke(to, '628333@c.us', { fromMe: false });
      });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(await to.row()).toMatchObject({ type: 'image', body: 'a new caption' });
      expect(announced(to)).toEqual(['message.revoked', 'message.edited']);
    });
  });

  describe('a pointer to a file that is gone', () => {
    it('is replaced by the archive', async () => {
      const to = mediaFetch(ds, ARCHIVE);
      await to.store({ mediaPath: 'chat-media/gone.jpg', mediaMimetype: 'image/jpeg' });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      const row = await to.row();
      expect(row?.mediaPath).not.toBe('chat-media/gone.jpg');
      expect(to.files.get(row!.mediaPath!)).toEqual(BYTES);
    });

    it('is no obstacle when the purge clears it while the file is downloaded', async () => {
      const to = mediaFetch(ds, { ...ARCHIVE, 'chatMedia.ttlDays': 30 });
      await to.store({
        createdAt: daysAgo(31),
        mediaPath: 'chat-media/gone.jpg',
        mediaMimetype: 'image/jpeg',
        // As MESSAGE_INLINE_MEDIA=archive left it, before it was set back.
        metadata: { media: { mimetype: 'image/jpeg', filename: 'photo.jpg', omitted: true, archived: true } },
      });
      to.download.mockImplementation(async () => {
        await to.archive.purgeExpired(Date.now());
        expect(await to.row()).toMatchObject({ mediaPath: null });
        return FILE;
      });

      await expect(to.fetch()).resolves.toMatchObject({ filename: 'photo.jpg', fetched: true });
      expect(await to.served()).toEqual(BYTES);
      expect(mediaOf(await to.row())).toEqual({ mimetype: 'image/jpeg', filename: 'photo.jpg', data: FILE.data });
    });

    it('is not taken for the one to a file stored since the purge cleared it', async () => {
      const to = mediaFetch(ds, ARCHIVE);
      const { id } = await to.store({ mediaPath: 'chat-media/gone.jpg', mediaMimetype: 'image/jpeg' });
      const live = Buffer.from('from the live delivery');
      to.download.mockImplementation(async () => {
        await to.messages.update({ id }, { mediaPath: null as never, mediaMimetype: null as never });
        // Behind the write that the row does not take, and the first look after it.
        aheadOfRead(to, 3, async () => {
          to.files.set('chat-media/live.jpg', live);
          await to.messages.update({ id }, { mediaPath: 'chat-media/live.jpg', mediaMimetype: 'image/jpeg' });
        });
        return FILE;
      });

      await expect(to.fetch()).resolves.toMatchObject({ sizeBytes: live.length, fetched: false });
      expect(await to.served()).toEqual(live);
      expect(to.files.size).toBe(1);
    });

    it('is cleared where the row keeps the file', async () => {
      const to = mediaFetch(ds);
      await to.store({ mediaPath: 'chat-media/gone.jpg', mediaMimetype: 'image/jpeg' });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      expect(await to.row()).toMatchObject({ mediaPath: null, mediaMimetype: null });
      expect(await to.served()).toEqual(BYTES);
    });
  });

  describe('requests at once', () => {
    it('share one fetch, under every name of the chat, and the next one starts anew', async () => {
      const to = mediaFetch(ds);
      to.lids.findPhoneForLid.mockResolvedValue('628111');
      to.lids.findLidsForPhone.mockResolvedValue(['777']);
      await to.store();
      to.download.mockRejectedValueOnce(new Error('not now'));

      const answers = await Promise.allSettled([to.fetch(), to.fetch(), to.fetch(ID, '777@lid')]);
      expect(answers.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected']);
      expect(to.findMessageMedia).toHaveBeenCalledTimes(1);

      const [first, second] = await Promise.all([to.fetch(), to.fetch()]);
      expect(first).toEqual(second);
      expect(to.findMessageMedia).toHaveBeenCalledTimes(2);
      expect(to.download).toHaveBeenCalledTimes(2);
    });

    it('do not share the answer of another chat', async () => {
      const to = mediaFetch(ds);
      await to.store();
      const [own, foreign] = await Promise.allSettled([to.fetch(), to.fetch(ID, '628333@c.us')]);

      expect(own.status).toBe('fulfilled');
      expect(foreign).toMatchObject({ status: 'rejected', reason: { status: 404 } });
    });
  });

  it.each([
    ['with no row, whose changes go on then', false],
    ['with a row', true],
  ])('answers 503 for a message %s that WhatsApp does not find in time', async (_which, stored) => {
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '50';
    const to = mediaFetch(ds);
    if (stored) await to.store();
    to.findMessageMedia.mockReturnValue(new Promise(() => undefined));
    const answered = expect(to.fetch()).rejects.toMatchObject({ status: 503 });
    await waitUntil(() => to.findMessageMedia.mock.calls.length > 0);

    const changes = [react(to, 'heart'), edit(to, 'a new caption')];
    const deleted = to.projector.recordRevoke(SESSION, ID, { kind: 'revoke', chatId: CHAT });
    await Promise.all([answered, ...changes, deleted]);
    expect(announced(to)).toEqual(['message.reaction', 'message.edited']);
  });

  it.each([
    ['with no row', false],
    ['with a row', true],
  ])('answers 503 for a message %s when WhatsApp Web fails with no reason', async (_which, stored) => {
    const to = mediaFetch(ds);
    if (stored) await to.store();
    to.findMessageMedia.mockRejectedValue(new Error('r: r'));

    await expect(to.fetch()).rejects.toMatchObject({ status: 503 });
    expect(to.download).not.toHaveBeenCalled();
  });

  it('answers 400 for a status, whose file has a route of its own, and for a session that is not started', async () => {
    const to = mediaFetch(ds);
    await expect(to.fetch(ID, 'status@broadcast')).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('/status/{statusId}/media') as string,
    });
    to.engines.delete(SESSION);
    await expect(to.fetch()).rejects.toMatchObject({ status: 400 });
    expect(to.findMessageMedia).not.toHaveBeenCalled();
  });
});
