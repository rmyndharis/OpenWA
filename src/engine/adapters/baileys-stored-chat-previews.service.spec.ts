import { randomUUID } from 'crypto';
import { DataSource, type Repository } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from '../../modules/message/entities/message.entity';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';
import { queryOffThread } from '../../database/off-thread-reads';
import {
  ownAccountIds,
  StoredChatPreviewService,
  type StoredChatPreview,
} from './baileys-stored-chat-previews.service';

// The newest stored message per chat, read by a Baileys engine that starts with no chats. Runs on SQLite,
// and on the postgres:16 service when DATABASE_TYPE=postgres (the test-postgres job), where the bigint
// timestamp reads back as a string and identifiers are case-sensitive.
describe('StoredChatPreviewService', () => {
  const SESSION = 's1';
  const OWN = ['628999@c.us', '628999@s.whatsapp.net', '628999'];
  const T = 1_762_000_000;
  let db: DataSource;
  let repository: Repository<Message>;
  let service: StoredChatPreviewService;
  let stored = 0;

  /** The previews with each WhatsApp id checked for presence and left out, since the rows draw them at random. */
  const withoutIds = (previews: StoredChatPreview[]): Omit<StoredChatPreview, 'id'>[] =>
    previews.map(({ id, ...rest }) => {
      expect(id).toHaveLength(36);
      return rest;
    });

  async function row(over: Partial<Message> & { chatId: string }): Promise<void> {
    const incoming = (over.direction ?? MessageDirection.INCOMING) === MessageDirection.INCOMING;
    await repository.save(
      repository.create({
        sessionId: SESSION,
        waMessageId: randomUUID(),
        from: incoming ? over.chatId : '628999@c.us',
        to: incoming ? '628999@c.us' : over.chatId,
        body: 'text',
        type: 'text',
        direction: MessageDirection.INCOMING,
        status: MessageStatus.SENT,
        timestamp: T,
        // Stored in order, a second apart: SQLite keeps createdAt to the second.
        createdAt: new Date(Date.UTC(2026, 10, 1) + ++stored * 1000),
        ...over,
      }),
    );
  }

  beforeEach(async () => {
    db = new DataSource(
      process.env.DATABASE_TYPE === 'postgres'
        ? {
            type: 'postgres',
            host: process.env.DATABASE_HOST || 'localhost',
            port: Number(process.env.DATABASE_PORT || 5432),
            username: process.env.DATABASE_USERNAME || 'openwa',
            password: process.env.DATABASE_PASSWORD || 'openwa',
            database: process.env.DATABASE_NAME || 'openwa',
            schema: `stored_previews_${randomUUID().replace(/-/g, '')}`,
            entities: [Message],
            synchronize: false,
          }
        : { type: 'better-sqlite3', database: ':memory:', entities: [Message], synchronize: true },
    );
    await db.initialize();
    if (db.options.type === 'postgres') {
      await db.query(`CREATE SCHEMA "${db.options.schema}"`);
      await db.synchronize();
    }
    repository = db.getRepository(Message);
    service = new StoredChatPreviewService(repository);
  });

  afterEach(async () => {
    if (db.options.type === 'postgres') await db.query(`DROP SCHEMA "${db.options.schema}" CASCADE`);
    await db.destroy();
  });

  it('answers the newest message of each chat, newest chat first, for this session only', async () => {
    await row({ chatId: '628111@c.us', body: 'older', timestamp: T - 50 });
    await row({ chatId: '628111@c.us', body: 'newest', timestamp: T - 10 });
    await row({ chatId: '120363001@g.us', body: 'standup', timestamp: T, author: '628333@c.us' });
    await row({ chatId: '9001@lid', body: 'sent', timestamp: T - 20, direction: MessageDirection.OUTGOING });
    await row({ chatId: '628777@c.us', sessionId: 'other', timestamp: T + 99 });

    const previews = await service.latestPerChat(SESSION, OWN, 0);

    expect(withoutIds(previews)).toEqual([
      {
        chatId: '120363001@g.us',
        fromMe: false,
        author: '628333@c.us',
        timestamp: T,
        body: 'standup',
        type: 'text',
      },
      { chatId: '628111@c.us', fromMe: false, timestamp: T - 10, body: 'newest', type: 'text' },
      { chatId: '9001@lid', fromMe: true, timestamp: T - 20, body: 'sent', type: 'text' },
    ]);
  });

  it('skips a row without a WhatsApp id or a time, and a chat that has nothing else', async () => {
    await row({ chatId: '628111@c.us', body: 'delivered', timestamp: T - 10 });
    await row({ chatId: '628111@c.us', body: 'failed send', timestamp: T, waMessageId: null as never });
    await row({ chatId: '628111@c.us', body: 'pending send', timestamp: null as never, waMessageId: null as never });
    await row({ chatId: '628222@c.us', body: 'never sent', timestamp: T, waMessageId: null as never });

    const previews = await service.latestPerChat(SESSION, OWN, 0);

    expect(previews.map(p => [p.chatId, p.body])).toEqual([['628111@c.us', 'delivered']]);
  });

  it('counts only the rows of this account, in every spelling it was stored under', async () => {
    // The account this session was linked to before: its rows survive the unlink.
    await row({ chatId: '628111@c.us', body: 'to the old number', timestamp: T, to: '628000@c.us' });
    await row({ chatId: '628111@c.us', body: 'mine', timestamp: T - 5 });
    await row({ chatId: '628222@c.us', timestamp: T, direction: MessageDirection.OUTGOING, from: '628000@c.us' });
    // A send an earlier version stored with the bare digits.
    await row({ chatId: '628333@c.us', body: 'bare', direction: MessageDirection.OUTGOING, from: '628999' });
    // A send made before the number was known names no account, whichever one it was made from.
    await row({ chatId: '628444@c.us', body: 'no number yet', direction: MessageDirection.OUTGOING, from: 'me' });
    await row({ chatId: '628555@c.us', body: 'no number yet', direction: MessageDirection.OUTGOING, from: 'me' });
    await row({ chatId: '628555@c.us', body: 'mine too', timestamp: T - 60 });

    const previews = await service.latestPerChat(SESSION, OWN, 0);

    expect(previews.map(p => [p.chatId, p.body]).sort()).toEqual([
      ['628111@c.us', 'mine'],
      ['628333@c.us', 'bare'],
      ['628555@c.us', 'mine too'],
    ]);
  });

  it('names a chat after the newest message it received with a name, not after a reply', async () => {
    await row({ chatId: '628111@c.us', chatName: 'Old name', timestamp: T - 30 });
    await row({ chatId: '628111@c.us', chatName: 'Rina', timestamp: T - 20 });
    await row({ chatId: '628111@c.us', chatName: 'Desk', direction: MessageDirection.OUTGOING, timestamp: T });
    // Received by the account this session was linked to before.
    await row({ chatId: '628111@c.us', chatName: 'Someone else', timestamp: T - 10, to: '628000@c.us' });
    await row({ chatId: '628222@c.us', direction: MessageDirection.OUTGOING, chatName: 'Desk' });
    await row({ chatId: '628333@c.us' });

    const previews = await service.latestPerChat(SESSION, OWN, 0);

    expect(Object.fromEntries(previews.map(p => [p.chatId, p.name]))).toEqual({
      '628111@c.us': 'Rina',
      '628222@c.us': undefined,
      '628333@c.us': undefined,
    });
  });

  it('answers nothing without an account to match', async () => {
    await row({ chatId: '628111@c.us' });

    await expect(service.latestPerChat(SESSION, [], 0)).resolves.toEqual([]);
  });

  it('keeps the newest chats up to the limit', async () => {
    await row({ chatId: '628111@c.us', timestamp: T - 30 });
    await row({ chatId: '628222@c.us', timestamp: T - 20 });
    await row({ chatId: '628333@c.us', timestamp: T - 10 });

    const previews = await service.latestPerChat(SESSION, OWN, 2);

    expect(previews.map(p => p.chatId)).toEqual(['628333@c.us', '628222@c.us']);
  });

  it('counts a chat of another account against the limit, which is applied before the account check', async () => {
    await row({ chatId: '628111@c.us', timestamp: T - 30 });
    await row({ chatId: '628222@c.us', timestamp: T - 20, to: '628000@c.us' });
    await row({ chatId: '628333@c.us', timestamp: T - 10, to: '628000@c.us' });

    await expect(service.latestPerChat(SESSION, OWN, 2)).resolves.toEqual([]);
    expect((await service.latestPerChat(SESSION, OWN, 3)).map(p => p.chatId)).toEqual(['628111@c.us']);
  });

  describe('latestOf', () => {
    it('answers the newest message of each chat asked for, and of no other, for this session only', async () => {
      await row({ chatId: '628111@c.us', body: 'older', timestamp: T - 50 });
      await row({ chatId: '628111@c.us', body: 'newest', timestamp: T - 10 });
      await row({ chatId: '9001@lid', body: 'sent', timestamp: T - 20, direction: MessageDirection.OUTGOING });
      await row({ chatId: '628222@c.us', body: 'not asked for', timestamp: T });
      await row({ chatId: '628111@c.us', sessionId: 'other', body: 'another session', timestamp: T + 99 });

      const previews = await service.latestOf(SESSION, OWN, ['628111@c.us', '9001@lid', '628777@c.us']);

      expect(withoutIds(previews)).toEqual([
        { chatId: '628111@c.us', fromMe: false, timestamp: T - 10, body: 'newest', type: 'text' },
        { chatId: '9001@lid', fromMe: true, timestamp: T - 20, body: 'sent', type: 'text' },
      ]);
    });

    it('applies the rules of the listing: this account only, a WhatsApp id and a time, the row stored last of a second', async () => {
      await row({ chatId: '628111@c.us', body: 'to the old number', timestamp: T, to: '628000@c.us' });
      await row({ chatId: '628111@c.us', body: 'mine', timestamp: T - 5 });
      await row({ chatId: '628111@c.us', body: 'failed send', timestamp: T, waMessageId: null as never });
      await row({ chatId: '628222@c.us', body: 'first', timestamp: T });
      await row({ chatId: '628222@c.us', body: null as never, type: 'revoked', timestamp: T });
      await row({ chatId: '628333@c.us', body: 'never sent', timestamp: T, waMessageId: null as never });

      const previews = await service.latestOf(SESSION, OWN, ['628111@c.us', '628222@c.us', '628333@c.us']);

      expect(previews.map(p => [p.chatId, p.body ?? null, p.type])).toEqual([
        ['628222@c.us', null, 'revoked'],
        ['628111@c.us', 'mine', 'text'],
      ]);
      // The same row the listing seeds for each of those chats.
      const listed = (await service.latestPerChat(SESSION, OWN, 0)).filter(p => p.chatId !== '628333@c.us');
      expect(withoutIds(previews)).toEqual(withoutIds(listed));
    });

    it('answers no name for a chat, which only the listing has use for', async () => {
      await row({ chatId: '628111@c.us', chatName: 'Alice' });

      const [asked] = await service.latestOf(SESSION, OWN, ['628111@c.us']);
      const [listed] = await service.latestPerChat(SESSION, OWN, 0);

      expect(listed.name).toBe('Alice');
      expect(asked.name).toBeUndefined();
    });

    it('answers nothing without a chat or an account to match', async () => {
      await row({ chatId: '628111@c.us' });

      await expect(service.latestOf(SESSION, OWN, [])).resolves.toEqual([]);
      await expect(service.latestOf(SESSION, [], ['628111@c.us'])).resolves.toEqual([]);
    });

    it('answers a list longer than one statement can carry, one chat from each end', async () => {
      await row({ chatId: '628000001@c.us', body: 'first', timestamp: T - 1 });
      await row({ chatId: '628002500@c.us', body: 'last', timestamp: T });
      const chatIds = Array.from({ length: 2500 }, (_, i) => `6280${String(i + 1).padStart(5, '0')}@c.us`);
      const statements = jest.spyOn(repository.manager, 'query');

      const previews = await service.latestOf(SESSION, OWN, chatIds);

      expect(statements).toHaveBeenCalledTimes(5);

      // Newest first across the statements, though the chats came from the two ends of the list.
      expect(previews.map(p => [p.chatId, p.body])).toEqual([
        ['628002500@c.us', 'last'],
        ['628000001@c.us', 'first'],
      ]);
    });

    it('stops before the next statement once it is told the read is abandoned, answering what it read', async () => {
      await row({ chatId: '628000001@c.us', body: 'first', timestamp: T - 1 });
      await row({ chatId: '628001001@c.us', body: 'second', timestamp: T });
      const chatIds = Array.from({ length: 1500 }, (_, i) => `6280${String(i + 1).padStart(5, '0')}@c.us`);
      const statements = jest.spyOn(repository.manager, 'query');
      let asked = 0;

      const previews = await service.latestOf(SESSION, OWN, chatIds, () => ++asked > 1);

      expect(statements).toHaveBeenCalledTimes(1);
      expect(asked).toBe(2);
      expect(previews.map(p => p.body)).toEqual(['first']);
    });

    it('matches the ids as written, so a phone chat is found under each dialect it is filed in', async () => {
      await row({ chatId: '628111@c.us', body: 'received', timestamp: T - 20 });
      await row({
        chatId: '628111@s.whatsapp.net',
        body: 'sent',
        timestamp: T - 10,
        direction: MessageDirection.OUTGOING,
      });

      const neutral = await service.latestOf(SESSION, OWN, ['628111@c.us']);
      const both = await service.latestOf(SESSION, OWN, ['628111@c.us', '628111@s.whatsapp.net']);

      expect(neutral.map(p => p.chatId)).toEqual(['628111@c.us']);
      expect(both.map(p => [p.chatId, p.body])).toEqual([
        ['628111@s.whatsapp.net', 'sent'],
        ['628111@c.us', 'received'],
      ]);
    });

    // PostgreSQL reads the newest row of each chat through a lateral subquery. Joined on the subquery instead, it hashes
    // the candidates against the whole table as soon as one chat asked for holds a few thousand rows.
    (process.env.DATABASE_TYPE === 'postgres' ? it : it.skip)(
      'looks each chat up through the index of its own on PostgreSQL, though a chat asked for holds thousands of rows',
      async () => {
        const options = db.options;
        if (options.type !== 'postgres') throw new Error('PostgreSQL only');
        const table = `"${options.schema}"."messages"`;
        const columns = `("sessionId", "waMessageId", "chatId", "from", "to", "body", "type", "direction", "status", "timestamp", "createdAt")`;
        await db.query(
          `INSERT INTO ${table} ${columns}
           SELECT '${SESSION}', 'n' || c || '-' || i, '62800' || c || '@c.us', '62800' || c || '@c.us', '628999@c.us', 'hi', 'text',
                  'incoming', 'sent', ${T - 1_000_000} + c * 50 + i, to_timestamp(${T - 1_000_000} + c * 50 + i)
           FROM generate_series(1, 500) c, generate_series(1, 20) i`,
        );
        await db.query(
          `INSERT INTO ${table} ${columns}
           SELECT '${SESSION}', 'hot' || i, '628555@c.us', '628555@c.us', '628999@c.us', 'busy', 'text',
                  'incoming', 'sent', ${T - 5000} + i, to_timestamp(${T - 5000} + i)
           FROM generate_series(1, 5000) i`,
        );
        await db.query(`ANALYZE ${table}`);
        const logged: Parameters<typeof query>[] = [];
        const query = repository.manager.query.bind(repository.manager);
        jest.spyOn(repository.manager, 'query').mockImplementation((...args: Parameters<typeof query>) => {
          logged.push(args);
          return query<unknown>(...args);
        });

        const previews = await service.latestOf(SESSION, OWN, ['628555@c.us', '628555@s.whatsapp.net', '628001@c.us']);
        const [[sql, params]] = logged;
        const plan: Array<{ 'QUERY PLAN': string }> = await query(`EXPLAIN ${sql}`, params);
        const steps = plan.map(step => step['QUERY PLAN']).join('\n');

        expect(previews.map(p => p.chatId).sort()).toEqual(['628001@c.us', '628555@c.us']);
        expect(steps).toMatch(
          /Index Scan( Backward)? using "?IDX_messages_session_chat_timestamp_id"? on (\S+\.)?messages w\b/,
        );
        expect(steps).not.toMatch(/Seq Scan on (\S+\.)?messages [mw]\b/);
      },
    );

    // The SQLite statement keeps the correlated join, so its own plan is held here; PostgreSQL's is held above.
    (process.env.DATABASE_TYPE === 'postgres' ? it.skip : it)(
      'looks each chat up by the session-chat-time index on SQLite, scanning none of the session',
      async () => {
        const logged: Parameters<typeof query>[] = [];
        const query = repository.manager.query.bind(repository.manager);
        jest.spyOn(repository.manager, 'query').mockImplementation((...args: Parameters<typeof query>) => {
          logged.push(args);
          return query<unknown>(...args);
        });
        await service.latestOf(SESSION, OWN, ['628111@c.us', '628222@c.us']);
        const [[sql, params]] = logged;
        const plan: Array<{ detail: string }> = await query(`EXPLAIN QUERY PLAN ${sql}`, params);

        const steps = plan.map(step => step.detail);

        expect(steps).toEqual(
          expect.arrayContaining([
            'SEARCH l USING COVERING INDEX IDX_messages_session_chat_timestamp_id (sessionId=? AND chatId=? AND timestamp>?)',
            'SEARCH w USING INDEX IDX_messages_session_chat_timestamp_id (sessionId=? AND chatId=? AND timestamp>?)',
            'SEARCH x USING INDEX IDX_messages_session_chat_timestamp_id (sessionId=? AND chatId=? AND timestamp>?)',
          ]),
        );
        // The only scan is of the few candidate chats the first step selected.
        expect(steps.filter(step => step.startsWith('SCAN '))).toEqual(['SCAN c']);
      },
    );
  });

  it('takes the row stored last of a second, and reads a deleted one as revoked with no text', async () => {
    await row({ chatId: '628111@c.us', body: 'first', timestamp: T });
    await row({ chatId: '628111@c.us', body: null as never, type: 'revoked', timestamp: T });

    const previews = await service.latestPerChat(SESSION, OWN, 0);

    expect(withoutIds(previews)).toEqual([
      {
        chatId: '628111@c.us',
        fromMe: false,
        timestamp: T,
        type: 'revoked',
      },
    ]);
  });

  // A message of a type the gateway cannot read that carries no text, which is how an envelope it cannot open is stored.
  describe('a chat whose newest message shows nothing', () => {
    const stub = { type: 'unknown', body: null as never };
    const idsOf = (previews: StoredChatPreview[]) => previews.map(p => [p.chatId, p.id, p.shown]);

    it('is answered with the newest message that shows something as well, in the listing and for a chat asked for', async () => {
      await row({ chatId: '628111@c.us', waMessageId: 'TEXT1', body: 'older', timestamp: T - 50 });
      await row({ chatId: '628111@c.us', waMessageId: 'TEXT2', body: 'real', timestamp: T - 20 });
      await row({ chatId: '628111@c.us', waMessageId: 'TEXT3', body: 'real, stored after', timestamp: T - 20 });
      await row({ chatId: '628111@c.us', waMessageId: 'STUB1', ...stub, timestamp: T });

      const listed = await service.latestPerChat(SESSION, OWN, 0);
      const asked = await service.latestOf(SESSION, OWN, ['628111@c.us']);

      for (const previews of [listed, asked]) {
        expect(previews).toHaveLength(1);
        expect(previews[0]).toMatchObject({
          id: 'STUB1',
          type: 'unknown',
          timestamp: T,
          shown: { id: 'TEXT3', timestamp: T - 20 },
        });
      }
    });

    it('takes a message of type unknown with an empty body for one that shows nothing, as it does one with no body', async () => {
      await row({ chatId: '628111@c.us', waMessageId: 'TEXT', body: 'real', timestamp: T - 20 });
      await row({ chatId: '628111@c.us', waMessageId: 'STUB', ...stub, body: '', timestamp: T });

      const asked = await service.latestOf(SESSION, OWN, ['628111@c.us']);

      expect(idsOf(asked)).toEqual([['628111@c.us', 'STUB', { id: 'TEXT', timestamp: T - 20 }]]);
    });

    it('is answered with none when the newest message shows something, or no message of the chat does', async () => {
      await row({ chatId: '628111@c.us', waMessageId: 'TEXT', body: 'hi', timestamp: T - 5 });
      await row({ chatId: '628222@c.us', waMessageId: 'STUB1', ...stub, timestamp: T - 10 });
      await row({ chatId: '628222@c.us', waMessageId: 'STUB2', ...stub, body: '', timestamp: T });

      const previews = await service.latestPerChat(SESSION, OWN, 0);

      expect(idsOf(previews)).toEqual([
        ['628222@c.us', 'STUB2', undefined],
        ['628111@c.us', 'TEXT', undefined],
      ]);
    });

    it('counts a media message with no text, a deleted one and a send of the account as messages that show something', async () => {
      await row({ chatId: '628111@c.us', waMessageId: 'IMAGE', type: 'image', body: null as never, timestamp: T - 30 });
      await row({ chatId: '628111@c.us', waMessageId: 'STUB1', ...stub, timestamp: T });
      await row({
        chatId: '628222@c.us',
        waMessageId: 'GONE',
        type: 'revoked',
        body: null as never,
        timestamp: T - 30,
      });
      await row({ chatId: '628222@c.us', waMessageId: 'STUB2', ...stub, timestamp: T });
      await row({
        chatId: '628333@c.us',
        waMessageId: 'SENT',
        direction: MessageDirection.OUTGOING,
        timestamp: T - 30,
      });
      await row({ chatId: '628333@c.us', waMessageId: 'STUB3', ...stub, timestamp: T });

      const previews = await service.latestPerChat(SESSION, OWN, 0);

      expect(Object.fromEntries(previews.map(p => [p.chatId, p.shown?.id]))).toEqual({
        '628111@c.us': 'IMAGE',
        '628222@c.us': 'GONE',
        '628333@c.us': 'SENT',
      });
    });

    it('leaves out of that what the listing leaves out: another account or session, no WhatsApp id, no time', async () => {
      await row({ chatId: '628111@c.us', waMessageId: 'OLDER', body: 'from before', timestamp: T - 60 });
      await row({
        chatId: '628111@c.us',
        waMessageId: 'OLDACCOUNT',
        body: 'to it',
        timestamp: T - 50,
        to: '628000@c.us',
      });
      await row({ chatId: '628111@c.us', waMessageId: null as never, body: 'failed send', timestamp: T - 40 });
      await row({ chatId: '628111@c.us', waMessageId: 'NOTIME', body: 'pending', timestamp: null as never });
      await row({
        chatId: '628111@c.us',
        waMessageId: 'ELSE',
        body: 'elsewhere',
        timestamp: T - 20,
        sessionId: 'other',
      });
      await row({ chatId: '628111@c.us', waMessageId: 'STUB', ...stub, timestamp: T });

      const [preview] = await service.latestOf(SESSION, OWN, ['628111@c.us']);

      expect(preview.shown).toEqual({ id: 'OLDER', timestamp: T - 60 });
    });
  });

  // PostgreSQL keeps createdAt to the microsecond, so only SQLite has rows that tie on every column but the id.
  (process.env.DATABASE_TYPE === 'postgres' ? it.skip : it)(
    'takes the row inserted last of one second on SQLite, not the one with the larger id',
    async () => {
      const sameSecond = { timestamp: T, createdAt: new Date(Date.UTC(2026, 10, 2)) };
      await row({ chatId: '628111@c.us', body: 'question', id: 'ffffffff-0000-4000-8000-000000000000', ...sameSecond });
      await row({
        chatId: '628111@c.us',
        body: 'reply',
        direction: MessageDirection.OUTGOING,
        id: '00000000-0000-4000-8000-000000000000',
        ...sameSecond,
      });

      const previews = await service.latestPerChat(SESSION, OWN, 0);

      expect(previews.map(p => [p.body, p.fromMe])).toEqual([['reply', true]]);
    },
  );

  (process.env.DATABASE_TYPE === 'postgres' ? it.skip : it)(
    'reads the candidate chats from the session-chat-time index alone on SQLite',
    async () => {
      const logged: Parameters<typeof query>[] = [];
      const query = repository.manager.query.bind(repository.manager);
      jest.spyOn(repository.manager, 'query').mockImplementation((...args: Parameters<typeof query>) => {
        logged.push(args);
        return query<unknown>(...args);
      });
      await service.latestPerChat(SESSION, OWN, 0);
      const [[sql, params]] = logged;
      const plan: Array<{ detail: string }> = await query(`EXPLAIN QUERY PLAN ${sql}`, params);

      expect(plan.map(step => step.detail)).toEqual(
        expect.arrayContaining([
          'SEARCH l USING COVERING INDEX IDX_messages_session_chat_timestamp_id (sessionId=?)',
          'SEARCH w USING INDEX IDX_messages_session_chat_timestamp_id (sessionId=? AND chatId=? AND timestamp>?)',
          'SEARCH n USING INDEX IDX_messages_session_chat_timestamp_id (sessionId=? AND chatId=? AND timestamp>?)',
        ]),
      );
    },
  );
});

describe('ownAccountIds', () => {
  it('names an account by its JID in both dialects and by its bare digits, never by the placeholder of an unnumbered send', () => {
    expect(ownAccountIds('628999')).toEqual(['628999@c.us', '628999@s.whatsapp.net', '628999']);
  });
});

// The columns of a preview come after the inline media of its message, so on SQLite reading them walks all of it.
describe('the thread StoredChatPreviewService reads on', () => {
  let dataSource: DataSource;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ dataSource, close } = await openWalDataSource([Message]));
    await dataSource.getRepository(Message).insert({
      sessionId: 's1',
      waMessageId: 'w1',
      chatId: '628111@c.us',
      from: '628111@c.us',
      to: '628999@c.us',
      body: 'hi',
      chatName: 'Name',
      type: 'text',
      direction: MessageDirection.INCOMING,
      status: MessageStatus.SENT,
      timestamp: 1_762_000_000,
    });
  });

  afterEach(() => close());

  it('is not the main one', async () => {
    const service = new StoredChatPreviewService(dataSource.getRepository(Message));

    const { result, statements } = await mainThreadStatements(dataSource, () =>
      service.latestPerChat('s1', ownAccountIds('628999'), 0),
    );

    const preview = { chatId: '628111@c.us', id: 'w1', fromMe: false, timestamp: 1_762_000_000, body: 'hi' };
    expect(result).toEqual([{ ...preview, type: 'text', name: 'Name' }]);
    expect(statements.filter(sql => /"messages"/.test(sql))).toEqual([]);
  });

  // A start gives the read ten seconds before it gives up on seeding the chats, so it must not wait behind a search or
  // a page of messages that another caller is reading.
  it('answers while a long read of the other answers is still being read', async () => {
    const service = new StoredChatPreviewService(dataSource.getRepository(Message));
    // Seconds on a loaded host and a few hundred milliseconds on an idle one: far longer than the previews, either way.
    const long =
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000) SELECT count(*) AS n FROM c';
    await queryOffThread(dataSource, 'SELECT 1');
    await service.latestPerChat('s1', ownAccountIds('628999'), 0);
    let longDone = false;
    const slow = queryOffThread(dataSource, long).then(rows => ((longDone = true), rows));

    await expect(service.latestPerChat('s1', ownAccountIds('628999'), 0)).resolves.toHaveLength(1);

    expect(longDone).toBe(false);
    await expect(slow).resolves.toEqual([{ n: 10_000_000 }]);
  }, 60_000);
});
