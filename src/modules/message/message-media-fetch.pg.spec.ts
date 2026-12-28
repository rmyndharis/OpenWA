/* istanbul ignore file -- PG-gated: only runs under DATABASE_TYPE=postgres (test-postgres CI job);
   skipped in the default test job, so its lines would be unread and skew the global coverage gate. */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'crypto';
import { DataSource, type Repository } from 'typeorm';
import { closeSessionWrites } from '../../common/utils/session-write-scope';
import { LoggerService } from '../../common/services/logger.service';
import { holdRestoreLock } from '../../database/postgres-restore-lock';
import { postgresUtcExtra } from '../../database/postgres-utc';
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
  mediaFetch,
  react,
  redact,
  revoke,
} from '../../../test/helpers/message-media-fetch';
import type { MessagePersistOutbox } from '../session/message-persist-outbox';
import { Message } from './entities/message.entity';

const describePostgres = process.env.DATABASE_TYPE === 'postgres' ? describe : describe.skip;

/** The writes behind POST .../media on PostgreSQL; the rules themselves are held in message-media-fetch.spec.ts. */
describePostgres('fetching the file of one message (PostgreSQL)', () => {
  const schema = `message_media_${randomBytes(4).toString('hex')}`;
  const options = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
  let admin: DataSource;
  let ds: DataSource;

  beforeAll(async () => {
    admin = await new DataSource(options).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    ds = await new DataSource({
      ...options,
      schema,
      extra: { ...postgresUtcExtra(), options: `-c search_path=${schema},public`, max: 4 },
      entities: [Message],
      synchronize: true,
    }).initialize();
  });

  afterAll(async () => {
    await ds?.destroy();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.destroy();
  });

  beforeEach(async () => {
    for (const level of ['debug', 'log', 'warn', 'error'] as const) {
      jest.spyOn(LoggerService.prototype, level).mockImplementation(() => undefined);
    }
    await ds.getRepository(Message).clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores a message with its own time and its file beside a reaction written at the same moment', async () => {
    const to = mediaFetch(ds);
    const sentAt = daysAgo(200);
    to.findMessageMedia.mockResolvedValue({
      message: described({ timestamp: sentAt.getTime() / 1000 }),
      download: to.download,
    });
    const update = to.messages.update.bind(to.messages);
    let raced = false;
    jest.spyOn(to.messages, 'update').mockImplementation(async (...args: Parameters<Repository<Message>['update']>) => {
      if (!raced && 'metadata' in (args[0] as object)) {
        raced = true;
        await react(to, 'heart');
      }
      return update(...args);
    });

    await expect(to.fetch()).resolves.toMatchObject({ sizeBytes: BYTES.length, fetched: true });
    expect(raced).toBe(true);
    expect(await to.row()).toMatchObject({
      createdAt: sentAt,
      metadata: { media: { mimetype: FILE.mimetype, data: FILE.data }, reactions: { [CHAT]: 'heart' } },
    });
    expect(await to.served()).toEqual(BYTES);
    await expect(to.fetch()).resolves.toMatchObject({ sizeBytes: BYTES.length, fetched: false });
  });

  it.each([
    ['received', false],
    ['sent from the phone', true],
  ])('gives its row to the live delivery that comes after it (%s)', async (_which, fromMe) => {
    const to = mediaFetch(ds);
    const persisted = jest.fn().mockResolvedValue({ continue: true });
    to.hooks.register('plugin', 'message:persisted', persisted);
    redact(to);
    const message = described(fromMe ? { fromMe, from: SELF, to: CHAT } : { contact: { pushName: 'Ana' } });
    to.findMessageMedia.mockResolvedValue({ message, download: to.download });
    // Known to the session from its arrival, while its file is downloaded and its turn comes.
    const ticket = to.projector.admitInbound(SESSION, to.engine, {
      id: ID,
      chatId: CHAT,
      fromMe,
      needsRoom: false,
      status: false,
    });

    await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
    expect(await to.row()).toMatchObject({ body: 'a caption' });
    if (fromMe) to.projector.handleOwnSendEcho(SESSION, to.engine, message, ticket);
    else to.projector.handleInboundMessage(SESSION, to.engine, message, ticket);
    await to.projector.drainInboundCommits(SESSION, 5_000);

    const row = (await to.row())!;
    expect(row).toMatchObject({ body: 'redacted', chatName: fromMe ? null : 'Ana' });
    expect(await to.served()).toEqual(BYTES);
    expect(persisted).toHaveBeenCalledTimes(1);
    expect(persisted).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { sessionId: SESSION, message: expect.objectContaining({ id: row.id, body: 'redacted' }) as Message },
      }),
    );
    expect(announced(to)).toEqual([fromMe ? 'message.sent' : 'message.received']);
    expect(await to.messages.count()).toBe(1);
  });

  it('announces a live delivery once after requests by both names of its chat', async () => {
    const to = mediaFetch(ds);
    to.findMessageMedia.mockImplementation(asked =>
      Promise.resolve({ message: described({ chatId: asked, from: asked }), download: to.download }),
    );
    await expect(to.fetch(ID, '777@lid')).resolves.toMatchObject({ fetched: true });
    await expect(to.fetch()).rejects.toMatchObject({ status: 404 });

    for (let delivery = 0; delivery < 2; delivery++)
      await arrive(to, described({ chatId: '777@lid', from: '777@lid' }));
    expect(announced(to)).toEqual(['message.received']);
    expect(await to.messages.count()).toBe(1);
  });

  it('stores nothing of a message deleted while WhatsApp is asked for it', async () => {
    const to = mediaFetch(ds);
    to.findMessageMedia.mockImplementation(async () => {
      void revoke(to, CHAT, { fromMe: false });
      await new Promise(resolve => setTimeout(resolve, 50));
      return { message: described(), download: to.download };
    });

    await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
    expect(to.download).not.toHaveBeenCalled();
    expect(await to.row()).toMatchObject({ type: 'revoked', body: '', metadata: null });
    expect(announced(to)).toEqual(['message.revoked']);
  });

  it('leaves the bytes in the archive alone under MESSAGE_INLINE_MEDIA=archive', async () => {
    const to = mediaFetch(ds, { 'chatMedia.archiveEnabled': true, 'chatMedia.inlineMode': 'archive' });
    await to.store();

    await expect(to.fetch()).resolves.toMatchObject({ sizeBytes: BYTES.length, fetched: true });
    const row = await to.row();
    expect(to.files.get(row!.mediaPath!)).toEqual(BYTES);
    expect(row?.metadata).toMatchObject({ media: { omitted: true, archived: true }, isForwarded: true });
    expect(await to.served()).toEqual(BYTES);
  });

  it('writes a live delivery onto its row only together with the webhook deliveries of the message', async () => {
    const to = mediaFetch(ds);
    await to.fetch();
    const before = (await to.row())!;
    const { persistOutbox } = to.projector as unknown as { persistOutbox: MessagePersistOutbox };
    // The webhook service of `mediaFetch` opens no deliveries, so the transaction fails at its last step.
    const outcome = await persistOutbox.takeOverRequestedRow(
      SESSION,
      to.messages.create({ ...before, id: randomUUID(), chatName: 'Ana' }),
      { kind: 'edit', chatId: CHAT, fromMe: false },
      false,
      undefined,
      [{} as never],
    );
    expect(outcome).toMatchObject({ landed: 'failed' });
    expect(await to.row()).toEqual(before);
  });

  it('writes nothing while a restore of the database runs, and asks for a retry', async () => {
    const to = mediaFetch(ds);
    await ds.transaction(async manager => {
      await holdRestoreLock((sql, parameters) => manager.query(sql, parameters), ds.options);
      await expect(to.fetch()).rejects.toMatchObject({
        status: 503,
        message: expect.stringMatching(/restore/) as string,
      });
    });
    expect(to.download).not.toHaveBeenCalled();
    expect(await to.messages.count()).toBe(0);

    await expect(to.fetch()).resolves.toMatchObject({ fetched: true });
  });

  it('writes nothing over a message deleted for everyone, or of a session deleted, meanwhile', async () => {
    const to = mediaFetch(ds);
    await to.store();
    to.download.mockImplementationOnce(async () => {
      await revoke(to);
      return FILE;
    });
    await expect(to.fetch()).rejects.toMatchObject({ status: 404 });
    expect(await to.row()).toMatchObject({ type: 'revoked', body: '', metadata: null });

    await to.messages.clear();
    to.download.mockImplementationOnce(async () => {
      const closing = closeSessionWrites(ds, SESSION);
      await closing.drain();
      to.engines.delete(SESSION);
      await to.messages.delete({ sessionId: SESSION });
      closing.release();
      return FILE;
    });
    await expect(to.fetch()).rejects.toThrow('is no longer available');
    expect(await to.messages.count()).toBe(0);
  });
});
