import 'reflect-metadata';
import { DataSource, IsNull, Repository } from 'typeorm';
import { Message, MessageDirection } from '../message/entities/message.entity';
import { Session } from './entities/session.entity';
import type { LoggerService } from '../../common/services/logger.service';
import type { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import { persistHistoryMessages } from './message-history-projector';

// A revoke tombstone from a history sync names the chat in the neutral dialect, while a row a REST send
// wrote keeps the chat id as the caller wrote it.
describe('persistHistoryMessages revokes', () => {
  let ds: DataSource;
  let repo: Repository<Message>;
  const logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } as unknown as LoggerService;

  const stored = (chatId: string, waMessageId = 'W1') =>
    repo.insert({
      sessionId: 's1',
      waMessageId,
      chatId,
      from: 'me@c.us',
      to: chatId,
      body: 'secret text',
      type: 'text',
      direction: MessageDirection.OUTGOING,
      timestamp: 10,
    });

  const tombstone = (chatId: string): IncomingMessage => ({
    id: 'W1',
    chatId,
    from: 'me@c.us',
    to: chatId,
    body: '',
    type: 'revoked',
    timestamp: 5,
    fromMe: true,
    isGroup: false,
    kind: 'individual',
  });

  const run = (messages: IncomingMessage[]) =>
    persistHistoryMessages(repo, undefined, 's1', messages, logger, () => true);

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    });
    await ds.initialize();
    repo = ds.getRepository(Message);
  });
  afterEach(() => ds.destroy());

  it('clears a row stored under the other dialect of the same chat', async () => {
    await stored('628111@s.whatsapp.net');

    const cleared = await run([tombstone('628111@c.us')]);

    const row = await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'W1' });
    expect(row).toMatchObject({ type: 'revoked', body: '', chatId: '628111@s.whatsapp.net' });
    expect(cleared.map(m => m.id)).toEqual(['W1']);
  });

  it.each([false, true])('retimes a tombstone only while its engine stays live (retired=%s)', async retired => {
    await stored('628111@c.us');
    await repo.update({ sessionId: 's1', waMessageId: 'W1' }, { type: 'revoked', body: '' });
    const before = await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'W1' });
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => (entered = resolve));
    let answer!: (phone: string) => void;
    const phone = new Promise<string>(resolve => (answer = resolve));
    const lookup = jest.fn(() => {
      entered();
      return phone;
    });
    let live = true;
    const notify = jest.fn();
    const pending = persistHistoryMessages(
      repo,
      undefined,
      's1',
      [{ ...tombstone('484848@lid'), type: 'text', body: 'earlier original' }],
      logger,
      () => live,
      notify,
      lookup,
    );
    try {
      await waiting;
      live = !retired;
      answer('628111');
      const cleared = await pending;
      expect(cleared.map(message => message.id)).toEqual(retired ? [] : ['W1']);
      const after = await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'W1' });
      expect(after.timestamp).toBe(retired ? before.timestamp : 5);
      expect(after.createdAt).toEqual(retired ? before.createdAt : new Date(5_000));
      expect(after).toMatchObject({ type: 'revoked', body: '' });
      expect(notify).not.toHaveBeenCalled();
    } finally {
      answer('628111');
      await pending;
    }
  });

  it('stores how far the delivery of an own message had come', async () => {
    const own = { ...tombstone('628111@c.us'), type: 'text' as const, body: 'sent earlier' };
    await run([
      { ...own, id: 'FAILED', deliveryStatus: 'failed' },
      { ...own, id: 'PENDING', deliveryStatus: 'pending' },
      { ...own, id: 'SENT', deliveryStatus: 'sent' },
      { ...own, id: 'DELIVERED', deliveryStatus: 'delivered' },
      { ...own, id: 'READ', deliveryStatus: 'read' },
      { ...own, id: 'UNTOLD' },
    ]);

    const rows = await repo.find();
    expect(Object.fromEntries(rows.map(row => [row.waMessageId, row.status]))).toEqual({
      FAILED: 'failed',
      PENDING: 'sent',
      SENT: 'sent',
      DELIVERED: 'delivered',
      READ: 'read',
      UNTOLD: 'sent',
    });
  });

  // The note says that the message's own delivery is still to come, and be announced.
  it('stores its rows without the note of a request for a file', async () => {
    await run([{ ...tombstone('628111@c.us'), type: 'text', body: 'sent earlier' }]);

    expect(await repo.countBy({ waMessageId: 'W1', engineRef: IsNull() })).toBe(1);
  });

  it('leaves a row of another chat alone', async () => {
    await stored('120363000000000001@g.us');

    const cleared = await run([tombstone('628111@c.us')]);

    const row = await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'W1' });
    expect(row).toMatchObject({ type: 'text', body: 'secret text' });
    expect(cleared).toEqual([]);
  });
});
