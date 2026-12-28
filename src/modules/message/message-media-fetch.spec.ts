import 'reflect-metadata';
import { Readable } from 'stream';
import { DataSource, type Repository } from 'typeorm';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { MessageMediaGoneError } from '../../common/errors/message-media-gone.error';
import { closeSessionWrites } from '../../common/utils/session-write-scope';
import { LoggerService } from '../../common/services/logger.service';
import {
  BYTES,
  CHAT,
  FILE,
  ID,
  SELF,
  SESSION,
  daysAgo,
  described,
  edit,
  mediaFetch,
  react,
  revoke,
  type MediaFetch,
} from '../../../test/helpers/message-media-fetch';
import { Message, MessageDirection } from './entities/message.entity';

const MEDIA = { mimetype: FILE.mimetype, sizeBytes: BYTES.length };
const ARCHIVE = { 'chatMedia.archiveEnabled': true };
/** The media stored on a row. */
const mediaOf = (row: Message | null) => (row?.metadata as { media?: Record<string, unknown> } | null)?.media;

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
      entities: [Message],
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
      const message = described({ timestamp: daysAgo(200).getTime() / 1000 });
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
        createdAt: daysAgo(200),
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

    const arrive = async (to: MediaFetch, message = described()): Promise<void> => {
      await to.projector.handleInboundMessage(SESSION, to.engine, message)?.settled;
    };
    const announced = (to: MediaFetch): string[] => to.dispatch.mock.calls.map(([, event]: [string, string]) => event);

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

  describe('a pointer to a file that is gone', () => {
    it('is replaced by the archive', async () => {
      const to = mediaFetch(ds, ARCHIVE);
      await to.store({ mediaPath: 'chat-media/gone.jpg', mediaMimetype: 'image/jpeg' });

      await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
      const row = await to.row();
      expect(row?.mediaPath).not.toBe('chat-media/gone.jpg');
      expect(to.files.get(row!.mediaPath!)).toEqual(BYTES);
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
