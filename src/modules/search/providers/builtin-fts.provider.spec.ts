import 'reflect-metadata';
import { NotImplementedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { HttpAdapterHost } from '@nestjs/core';
import { Subject } from 'rxjs';
import { DataSource, type QueryDeepPartialEntity } from 'typeorm';
import { LoggerService } from '../../../common/services/logger.service';
import { Message, MessageDirection } from '../../../modules/message/entities/message.entity';
import { Session } from '../../../modules/session/entities/session.entity';
import { BuiltInFtsProvider } from './builtin-fts.provider';
import type { SearchQuery } from '../search.types';
import { AddMessagesFts1782400000000 } from '../../../database/migrations/1782400000000-AddMessagesFts';
import { mainThreadStatements, openWalDataSource } from '../../../../test/helpers/main-thread-statements';

// A search reads rows whose later columns cost the whole inline payload stored before them, for seconds on a slow disk.
describe('the thread the SQLite search reads on', () => {
  let ds: DataSource;
  let close: () => Promise<void>;
  let provider: BuiltInFtsProvider;

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([Session, Message]));
    await new AddMessagesFts1782400000000().up(ds.createQueryRunner());
    provider = new BuiltInFtsProvider(ds, new ConfigService({ search: { containsEnabled: true } }));
    await provider.buildContainsIndex();
    await ds.getRepository(Message).insert(
      [1, 2].map(timestamp => ({
        sessionId: 's1',
        chatId: 'c1',
        from: 'a@c.us',
        to: 'dest@c.us',
        body: `hello ${timestamp}`,
        type: 'text',
        direction: MessageDirection.INCOMING,
        timestamp,
      })),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await close();
  });

  it.each(['word', 'contains'] as const)('is not the main one (%s)', async match => {
    // The first search builds what the index lacks, which is not what is checked here.
    await provider.search({ q: 'hello', match });

    // A page past the first also counts every match.
    const { result: found, statements } = await mainThreadStatements(ds, () =>
      provider.search({ q: 'hello', match, limit: 1, offset: 1 }),
    );

    expect(found.hits).toHaveLength(1);
    expect(found.total).toBe(2);
    expect(statements.filter(sql => /JOIN messages m\b/.test(sql))).toEqual([]);
  });

  it('keeps websearch_to_tsquery and guards against empty-tsvector matches in postgres search and count queries', async () => {
    const query = jest.fn((sql: string) => {
      if (/to_regclass\('messages'\)/.test(sql)) return Promise.resolve([{ attname: 'body_ts' }]);
      if (/AS n\b/.test(sql)) return Promise.resolve([{ n: 0 }]);
      return Promise.resolve([]);
    });
    const pgDs = { options: { type: 'postgres' }, query } as unknown as DataSource;
    const pgProvider = new BuiltInFtsProvider(pgDs);

    await pgProvider.search({ q: '-zzzzzz', limit: 10, offset: 5 });

    const ftsQueries = query.mock.calls
      .map(call => String((call as unknown[])[0]))
      .filter(sql => /websearch_to_tsquery/.test(sql));
    expect(ftsQueries).toHaveLength(2);
    for (const sql of ftsQueries) {
      expect(sql).toContain("websearch_to_tsquery('simple',");
      expect(sql).toContain("NOT (''::tsvector @@ fts_query.query)");
    }
  });

  it('still refuses a query FTS5 cannot read', async () => {
    await expect(provider.search({ q: 'hello', match: 'word' })).resolves.toMatchObject({ total: 2 });
    const statics = BuiltInFtsProvider as unknown as { toFts5Query: (raw: string) => string };
    jest.spyOn(statics, 'toFts5Query').mockReturnValue('(');

    await expect(provider.search({ q: 'x', match: 'word' })).rejects.toThrow('Malformed search query');
  });
});

describe('BuiltInFtsProvider (sqlite)', () => {
  let ds: DataSource;
  let provider: BuiltInFtsProvider;

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    });
    await ds.initialize();
    await new AddMessagesFts1782400000000().up(ds.createQueryRunner());
    provider = new BuiltInFtsProvider(ds);
    const repo = ds.getRepository(Message);
    await repo.insert([
      {
        sessionId: 's1',
        chatId: 'c1',
        from: 'a@c.us',
        to: 'dest@c.us',
        body: 'hello world',
        type: 'text',
        direction: MessageDirection.OUTGOING,
        timestamp: 1,
      },
      {
        sessionId: 's1',
        chatId: 'c1',
        from: 'a@c.us',
        to: 'dest@c.us',
        body: 'goodbye world',
        type: 'text',
        direction: MessageDirection.OUTGOING,
        timestamp: 2,
      },
      {
        sessionId: 's2',
        chatId: 'c2',
        from: 'b@c.us',
        to: 'dest@c.us',
        body: 'hello again',
        type: 'text',
        direction: MessageDirection.INCOMING,
        timestamp: 3,
      },
    ]);
  });
  afterEach(() => ds.destroy());

  it('matches by keyword with a highlighted snippet', async () => {
    const res = await provider.search({ q: 'hello', limit: 10 });
    expect(res.provider).toBe('builtin-fts');
    expect(res.hits.length).toBe(2);
    expect(res.hits.every(h => /hello/i.test(h.snippet))).toBe(true);
    expect(res.total).toBe(2);
  });

  it('pages one hit at a time in rank, timestamp DESC, id DESC order with the full total', async () => {
    // Same length as the other two hello rows, so every hit ranks alike, and the same timestamp as
    // 'hello again', so only the id tiebreak orders that pair. limit 1 with offset > 0 makes the
    // provider count instead of taking rows.length as the total.
    await ds.getRepository(Message).insert({
      sessionId: 's2',
      chatId: 'c2',
      from: 'b@c.us',
      to: 'dest@c.us',
      body: 'hello there',
      type: 'text',
      direction: MessageDirection.INCOMING,
      timestamp: 3,
    });
    const all = await ds.getRepository(Message).find();
    const expected = all
      .filter(m => m.body?.startsWith('hello'))
      .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : -1))
      .map(m => m.id);

    const paged: string[] = [];
    for (let offset = 0; offset < 3; offset++) {
      const res = await provider.search({ q: 'hello', limit: 1, offset });
      expect(res.total).toBe(3);
      paged.push(...res.hits.map(h => h.messageId));
    }
    expect(paged).toEqual(expected);
    expect((await provider.search({ q: 'hello', limit: 1, offset: 3 })).hits).toEqual([]);
  });

  it('applies the chatId, from, direction, type and dateTo filters', async () => {
    await ds.getRepository(Message).insert({
      sessionId: 's1',
      chatId: 'c1',
      from: 'a@c.us',
      to: 'dest@c.us',
      body: 'hello picture',
      type: 'image',
      direction: MessageDirection.OUTGOING,
      timestamp: 2,
    });
    const bodies = async (filter: Omit<SearchQuery, 'q'>): Promise<string[]> =>
      (await provider.search({ q: 'hello', ...filter })).hits.map(h => h.body).sort();

    expect(await bodies({ chatId: 'c2' })).toEqual(['hello again']);
    expect(await bodies({ from: 'a@c.us' })).toEqual(['hello picture', 'hello world']);
    expect(await bodies({ direction: MessageDirection.INCOMING })).toEqual(['hello again']);
    expect(await bodies({ type: 'image' })).toEqual(['hello picture']);
    expect(await bodies({ type: ['text', 'image'] })).toEqual(['hello again', 'hello picture', 'hello world']);
    expect(await bodies({ dateTo: 2000 })).toEqual(['hello picture', 'hello world']);
    // Epoch 0 is a bound like any other, not "no bound": nothing is that old.
    expect(await bodies({ dateTo: 0 })).toEqual([]);

    const combined = { chatId: 'c1', from: 'a@c.us', direction: MessageDirection.OUTGOING, type: 'text' as const };
    expect(await bodies({ ...combined, dateTo: 1000 })).toEqual(['hello world']);
    // Counted rather than taken from rows.length, with every filter bound in the count query too.
    const page = await provider.search({ q: 'hello', ...combined, dateTo: 3000, limit: 1, offset: 1 });
    expect(page.hits).toEqual([]);
    expect(page.total).toBe(1);
  });

  describe('chat and sender filters expanded by the host', () => {
    // One person, three stored forms: the same chat was first stored under a lid, later under each phone
    // dialect, and a group message keeps the group in `from` and the person in `author`.
    beforeEach(async () => {
      const insert = (row: QueryDeepPartialEntity<Message>): Promise<unknown> =>
        ds.getRepository(Message).insert({
          sessionId: 's1',
          to: 'me@c.us',
          type: 'text',
          direction: MessageDirection.INCOMING,
          timestamp: 10,
          ...row,
        });
      await insert({ chatId: '628123@c.us', from: '628123@c.us', body: 'invoice via phone' });
      await insert({
        chatId: '628123@s.whatsapp.net',
        from: '628123@s.whatsapp.net',
        body: 'invoice via other dialect',
      });
      await insert({ chatId: '999@lid', from: '999@lid', body: 'invoice via lid' });
      await insert({ chatId: '120363@g.us', from: '120363@g.us', author: '628123@c.us', body: 'invoice in a group' });
      await insert({ chatId: '628555@c.us', from: '628555@c.us', body: 'invoice from someone else' });
    });

    const bodies = async (filter: Omit<SearchQuery, 'q'>): Promise<string[]> =>
      (await provider.search({ q: 'invoice', ...filter })).hits.map(h => h.body).sort();

    it('finds a chat under every stored form of its id', async () => {
      const chatIdAliases = ['628123@c.us', '628123@s.whatsapp.net', '999@lid'];

      expect(await bodies({ chatId: '628123@c.us' })).toEqual(['invoice via phone']);
      expect(await bodies({ chatId: '628123@c.us', chatIdAliases })).toEqual([
        'invoice via lid',
        'invoice via other dialect',
        'invoice via phone',
      ]);
    });

    it('matches a sender by its from column or, in a group, by its author', async () => {
      const fromAliases = ['628123@c.us', '628123@s.whatsapp.net', '999@lid'];

      expect(await bodies({ from: '628123@c.us', fromAliases })).toEqual([
        'invoice in a group',
        'invoice via lid',
        'invoice via other dialect',
        'invoice via phone',
      ]);
    });

    it('still honours the key allowlist beside an expanded chat filter, in the page and in the total', async () => {
      const res = await provider.search({
        q: 'invoice',
        chatId: '628123@c.us',
        chatIdAliases: ['628123@c.us', '628123@s.whatsapp.net', '999@lid'],
        chatIds: ['628123@s.whatsapp.net'],
        limit: 1,
        offset: 0,
      });

      expect(res.hits.map(h => h.body)).toEqual(['invoice via other dialect']);
      expect(res.total).toBe(1);
    });

    it('counts the expanded filters too', async () => {
      const page = await provider.search({
        q: 'invoice',
        from: '628123@c.us',
        fromAliases: ['628123@c.us', '628123@s.whatsapp.net', '999@lid'],
        limit: 1,
        offset: 1,
      });

      expect(page.hits).toHaveLength(1);
      expect(page.total).toBe(4);
    });
  });

  it('scopes by sessionIds (auth) and by sessionId filter', async () => {
    const scoped = await provider.search({ q: 'hello', sessionIds: ['s1'] });
    expect(scoped.hits.every(h => h.sessionId === 's1')).toBe(true);
    const one = await provider.search({ q: 'hello', sessionId: 's2' });
    expect(one.hits.map(h => h.sessionId)).toEqual(['s2']);
  });

  it('scopes by chatIds (auth allowlist) before limit/offset/total', async () => {
    // The chat fence arrives as the stored-dialect forms of the key's allowlist (lid expansion is
    // ChatScopeService's job); hits in any other chat disappear from the page AND from the count,
    // so pagination windows stay honest.
    const scoped = await provider.search({ q: 'hello', chatIds: ['c2'] });
    expect(scoped.hits.map(h => h.chatId)).toEqual(['c2']);
    expect(scoped.total).toBe(1);
    const none = await provider.search({ q: 'hello', chatIds: ['cX'] });
    expect(none.hits).toEqual([]);
    expect(none.total).toBe(0);
    await ds.getRepository(Message).insert({
      sessionId: 's2',
      chatId: 'c2',
      from: 'b@c.us',
      to: 'dest@c.us',
      body: 'hello there',
      type: 'text',
      direction: MessageDirection.INCOMING,
      timestamp: 4,
    });
    const pages = await Promise.all(
      [0, 1, 2].map(offset => provider.search({ q: 'hello', chatIds: ['c2'], limit: 1, offset })),
    );
    expect(pages.map(page => page.total)).toEqual([2, 2, 2]);
    expect(pages.flatMap(page => page.hits).map(hit => hit.chatId)).toEqual(['c2', 'c2']);
    expect(new Set(pages.flatMap(page => page.hits).map(hit => hit.messageId)).size).toBe(2);
    expect((await provider.search({ q: 'hello', chatIds: ['c2'], chatId: 'c1' })).total).toBe(0);
    expect((await provider.search({ q: 'hello', chatIds: ['c2'], sessionIds: ['s1'] })).total).toBe(0);
  });

  // The documented direction of the match=word score on SQLite: FTS5's bm25 rank, negative, lower for the
  // more relevant hit, which comes first. PostgreSQL's ts_rank runs the other way.
  it('reports the word score as the FTS5 rank: negative, lowest for the most relevant hit', async () => {
    await ds.getRepository(Message).insert({
      sessionId: 's1',
      chatId: 'c1',
      from: 'a@c.us',
      to: 'dest@c.us',
      body: 'hello hello hello',
      type: 'text',
      direction: MessageDirection.OUTGOING,
      timestamp: 1,
    });

    const { hits } = await provider.search({ q: 'hello' });
    const scores = hits.map(hit => hit.score as number);
    expect(hits[0].body).toBe('hello hello hello');
    expect(scores.every(score => score < 0)).toBe(true);
    expect([...scores].sort((a, b) => a - b)).toEqual(scores);
  });

  // bm25 weighs a term by how many messages the whole index holds, so the rank of a hit a session- or
  // chat-scoped caller may read still reflects sessions and chats it may not. The hits stay ordered by it;
  // the value is withheld.
  it('returns no score to a session- or chat-scoped caller, and still returns one to an unscoped key', async () => {
    const unscoped = await provider.search({ q: 'hello' });
    expect(unscoped.hits.map(hit => typeof hit.score)).toEqual(['number', 'number']);

    const chats = await provider.search({ q: 'hello', chatIds: ['c2'] });
    expect(chats.hits.map(hit => hit.chatId)).toEqual(['c2']);
    expect(chats.hits[0].score).toBeUndefined();

    const sessions = await provider.search({ q: 'hello', sessionIds: ['s1'] });
    expect(sessions.hits.map(hit => hit.sessionId)).toEqual(['s1']);
    expect(sessions.hits[0].score).toBeUndefined();

    // A key stored with an empty session list is unrestricted: it searches every session and keeps its score.
    const everySession = await provider.search({ q: 'hello', sessionIds: [] });
    expect(everySession.hits.map(hit => typeof hit.score)).toEqual(['number', 'number']);

    // An unrestricted caller filtering by ?sessionId=s1 (callerScoped: false) keeps its score.
    const unrestrictedSessionFilter = await provider.search({ q: 'hello', sessionIds: ['s1'], callerScoped: false });
    expect(unrestrictedSessionFilter.hits.map(hit => hit.sessionId)).toEqual(['s1']);
    expect(typeof unrestrictedSessionFilter.hits[0].score).toBe('number');
  });

  it.each([0, 1])('returns no hits or count for an empty compiled chat scope at offset %s', async offset => {
    const result = await provider.search({ q: 'hello', chatIds: [], limit: 1, offset });
    expect(result.hits).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('returns empty (not error) for no matches', async () => {
    const res = await provider.search({ q: 'zzzznomatch' });
    expect(res.hits).toEqual([]);
    expect(res.total).toBe(0);
  });

  it('reports healthy', async () => {
    expect((await provider.health()).ok).toBe(true);
  });

  it('sanitizes FTS5 grammar characters instead of 400ing (chatIds, quotes, parens stay searchable)', async () => {
    // User input is quoted per-token (toFts5Query), so `"`, `(`, `*`, `@` match literally — a chatId
    // like 262813461250071@lid is a normal search term here, not a grammar error. Verified against
    // live FTS5: `a b` and `"a" "b"` are identical (implicit AND), so multi-token semantics hold.
    for (const q of ['"unbalanced', '*foo', '(test', '262813461250071@lid', 'a@c.us']) {
      await expect(provider.search({ q })).resolves.toMatchObject({ provider: 'builtin-fts' });
    }
  });

  it('runs a repeated word once, since a repeat adds nothing under AND but costs a pass per match', async () => {
    const query = jest.spyOn(ds, 'query');
    const repeated = await provider.search({ q: Array.from({ length: 200 }, () => 'hello').join(' ') });
    const single = await provider.search({ q: 'hello' });

    const matched = query.mock.calls.filter(([sql]) => String(sql).includes('MATCH')).map(([, params]) => params);
    expect((matched[0] as unknown[])[0]).toBe('"hello"');
    expect((matched[1] as unknown[])[0]).toBe('"hello"');
    expect(repeated.hits.map(h => h.messageId)).toEqual(single.hits.map(h => h.messageId));
  });

  it('keeps multi-token AND semantics after quoting', async () => {
    // Both rows carry 'hello' AND 'world'... exactly one does ('goodbye world' lacks 'hello').
    const res = await provider.search({ q: 'hello world' });
    expect(res.hits.length).toBe(1);
    expect(res.hits[0].body).toBe('hello world');
  });

  it('treats dateFrom/dateTo as epoch-ms against a seconds timestamp column', async () => {
    // Contract (DTO + docs) is epoch-ms, but messages.timestamp stores epoch-seconds (WhatsApp
    // messageTimestamp). Seed a row at a known seconds value and assert: a dateFrom in ms that
    // covers it includes the hit, while a dateFrom one second later (also in ms) excludes it. This
    // pins the ms→seconds conversion at the bind boundary — without it `seconds >= ms` is false for
    // every modern row and dateFrom silently excludes all results.
    const repo = ds.getRepository(Message);
    const tsSeconds = 1_700_000_000;
    await repo.insert({
      sessionId: 's1',
      chatId: 'c1',
      from: 'a@c.us',
      to: 'dest@c.us',
      body: 'datefilter probe term',
      type: 'text',
      direction: MessageDirection.OUTGOING,
      timestamp: tsSeconds,
    });

    const included = await provider.search({ q: 'datefilter', dateFrom: tsSeconds * 1000 });
    expect(included.hits.map(h => h.body)).toContain('datefilter probe term');

    const excluded = await provider.search({ q: 'datefilter', dateFrom: (tsSeconds + 1) * 1000 });
    expect(excluded.hits).toEqual([]);
  });

  it('applies inclusive millisecond windows to rows and paginated totals', async () => {
    await ds.getRepository(Message).insert(
      [-2, -1, 0, 1, 2, 1_700_000_000, 1_700_000_001].map(timestamp => ({
        sessionId: 's1',
        chatId: 'c1',
        from: 'a@c.us',
        to: 'dest@c.us',
        body: 'boundarywindow',
        type: 'text',
        direction: MessageDirection.OUTGOING,
        timestamp,
      })),
    );
    const windows = [
      { dateFrom: 1000, dateTo: 2000, want: [2, 1] },
      { dateFrom: 1001, dateTo: 1999, want: [] },
      { dateFrom: 0, dateTo: 0, want: [0] },
      { dateFrom: -1999, dateTo: -1, want: [-1] },
      { dateFrom: -2000, dateTo: -1001, want: [-2] },
      { dateFrom: 0.5, dateTo: 1999.5, want: [1] },
      { dateFrom: 1000, dateTo: 1000, want: [1] },
      { dateFrom: 2000, dateTo: 1000, want: [] },
      { dateFrom: 1_700_000_000_001, dateTo: 1_700_000_001_000, want: [1_700_000_001] },
    ];
    for (const { want, ...bounds } of windows) {
      const result = await provider.search({ q: 'boundarywindow', ...bounds });
      expect(result.hits.map(hit => hit.timestamp)).toEqual(want);
      expect(result.total).toBe(want.length);
      const page = await provider.search({ q: 'boundarywindow', ...bounds, limit: 1, offset: 1 });
      expect(page.hits.map(hit => hit.timestamp)).toEqual(want.slice(1, 2));
      expect(page.total).toBe(want.length);
    }
  });

  it('the FTS UPDATE trigger carries a WHEN body-change guard (not fire on ack-only updates)', async () => {
    // The messages_fts_au trigger must be guarded so it only re-indexes when body actually changes.
    // Without the WHEN clause every ack (SENT→DELIVERED→READ) and reaction does a redundant FTS
    // delete+insert on the busiest message path. Assert the definition in sqlite_master includes the
    // WHEN guard so a future regression that drops it is caught here, not just in production write
    // amplification. The body-change re-index path itself is covered by the revoke test below.
    const rows: unknown[] = await ds.query(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='messages_fts_au'`,
    );
    expect(String((rows[0] as { sql?: string })?.sql ?? '')).toMatch(/WHEN\s+OLD\.body\s+IS\s+NOT\s+NEW\.body/i);
  });

  it('re-indexes on a body UPDATE (revoke path: body changes, FTS reflects the new value)', async () => {
    // A body UPDATE must still re-index — the WHEN guard must not suppress legitimate body changes.
    // The revoke flow sets body to empty; assert the FTS index reflects the new body and no longer
    // matches the old term, while a new search for a freshly-written body still hits.
    const repo = ds.getRepository(Message);
    await repo.update({ body: 'hello world' }, { body: 'goodbye updated' });
    const oldTerm = await provider.search({ q: 'hello' });
    expect(oldTerm.hits.map(h => h.body)).not.toContain('hello world');
    const newTerm = await provider.search({ q: 'goodbye' });
    expect(newTerm.hits.map(h => h.body)).toContain('goodbye updated');
  });

  it('rebuilds a corrupted messages_fts index inside ensureSqliteIndex when triggers already match after gap repair', async () => {
    // Establish matching triggers first so triggersMatch is true on the next ensureSqliteIndex run.
    await provider.onModuleInit();
    await expect(provider.search({ q: 'hello' })).resolves.toMatchObject({ total: 2 });

    const target = await ds.query<Array<{ rowid: number; body: string }>>(
      `SELECT rowid, body FROM messages WHERE body = 'hello world'`,
    );
    const { rowid, body } = target[0];

    const origQuery = ds.query.bind(ds);
    let injectedCorruption = false;
    const querySpy = jest
      .spyOn(ds, 'query')
      .mockImplementation(async (sql: string, params?: Parameters<DataSource['query']>[1]) => {
        if (/AS missing/.test(sql)) {
          return [{ missing: 1 }];
        }
        const result: unknown = await origQuery(sql, params);
        // Inject corruption right after the trigger-definition query (so repairSqliteMessageFts already passed
        // and ensureSqliteIndex's post-gap triggersMatch && integrity-check sees triggersMatch=true, indexHealthy=false).
        if (!injectedCorruption && /SELECT name, sql FROM sqlite_master WHERE type = 'trigger'/.test(sql)) {
          injectedCorruption = true;
          await origQuery(`INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', ?, ?)`, [rowid, body]);
          await origQuery(`INSERT INTO messages_fts(rowid, body) VALUES (?, ?)`, [rowid, 'corrupted stale token']);
        }
        return result;
      });

    try {
      const repaired = new BuiltInFtsProvider(ds);
      await repaired.onModuleInit();

      expect(injectedCorruption).toBe(true);
      expect((await repaired.search({ q: 'hello' })).total).toBe(2);
      expect((await repaired.search({ q: 'corrupted' })).total).toBe(0);
      await expect(
        origQuery(`INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)`),
      ).resolves.toBeDefined();
    } finally {
      querySpy.mockRestore();
    }
  });

  it('skips the redundant second integrity-check on a healthy messages_fts boot when gap repair inserts no rows', async () => {
    await provider.onModuleInit();

    const origQuery = ds.query.bind(ds);
    const integrityChecks: string[] = [];
    const querySpy = jest
      .spyOn(ds, 'query')
      .mockImplementation(async (sql: string, params?: Parameters<DataSource['query']>[1]) => {
        if (/VALUES\s*\('integrity-check',\s*1\)/i.test(sql)) {
          integrityChecks.push(sql);
        }
        return origQuery(sql, params);
      });

    try {
      const secondBoot = new BuiltInFtsProvider(ds);
      await secondBoot.onModuleInit();

      expect(integrityChecks).toHaveLength(1);
    } finally {
      querySpy.mockRestore();
    }
  });

  it.each(['SQLITE_IOERR', 'SQLITE_BUSY', 'SQLITE_NOMEM'] as const)(
    'rethrows %s from the integrity-check without triggering a full rebuild',
    async errorCode => {
      await provider.onModuleInit();
      const runner = ds.createQueryRunner();
      const origRunnerQuery = runner.query.bind(runner);
      let integrityCount = 0;
      const rebuildQueries: string[] = [];
      const runnerQuerySpy = jest
        .spyOn(runner, 'query')
        .mockImplementation(async (sql: string, params?: Parameters<typeof origRunnerQuery>[1]) => {
          if (/AS missing/.test(sql)) {
            return [{ missing: 1 }];
          }
          if (/VALUES\s*\('rebuild'\)/i.test(sql)) {
            rebuildQueries.push(sql);
          }
          if (/VALUES\s*\('integrity-check',\s*1\)/i.test(sql)) {
            integrityCount += 1;
            if (integrityCount === 2) {
              throw Object.assign(new Error(`simulated ${errorCode}`), { driverError: { code: errorCode } });
            }
          }
          const result: unknown = await origRunnerQuery(sql, params);
          return result;
        });

      try {
        const nextBoot = new BuiltInFtsProvider(ds);
        await nextBoot.onModuleInit();

        expect(integrityCount).toBe(2);
        expect(rebuildQueries).toEqual([]);
      } finally {
        runnerQuerySpy.mockRestore();
      }
    },
  );

  describe('cooperative shutdown during trigram index build', () => {
    const containsOn = new ConfigService({ search: { containsEnabled: true } });

    it('stops trigram backfill between batches on destroy, keeps contains unavailable, and awaits the active batch', async () => {
      const repo = ds.getRepository(Message);
      const bulk = Array.from({ length: 2500 }, (_, i) => ({
        sessionId: 's1',
        chatId: 'c1',
        from: 'a@c.us',
        to: 'dest@c.us',
        body: `bulk message ${i}`,
        type: 'text' as const,
        direction: MessageDirection.INCOMING,
        timestamp: 100 + i,
      }));
      for (let i = 0; i < bulk.length; i += 200) await repo.insert(bulk.slice(i, i + 200));

      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);
      const query = ds.query.bind(ds);
      let backfillBatches = 0;
      let releaseFirstBatch!: () => void;
      const firstBatchGate = new Promise<void>(resolve => (releaseFirstBatch = resolve));
      let enteredFirstBatch!: () => void;
      const onFirstBatch = new Promise<void>(resolve => (enteredFirstBatch = resolve));

      const querySpy = jest
        .spyOn(ds, 'query')
        .mockImplementation(async (sql: string, params?: Parameters<DataSource['query']>[1]) => {
          if (/m\."rowid" > \?/.test(sql)) {
            backfillBatches += 1;
            if (backfillBatches === 1) {
              enteredFirstBatch();
              await firstBatchGate;
            }
          }
          return query(sql, params);
        });

      const buildP = trigramProvider.buildContainsIndex();
      await onFirstBatch;

      let destroyed = false;
      const destroyP = Promise.resolve(trigramProvider.onModuleDestroy()).then(() => {
        destroyed = true;
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(destroyed).toBe(false);

      releaseFirstBatch();
      await destroyP;
      await buildP;
      querySpy.mockRestore();

      expect(destroyed).toBe(true);
      expect(backfillBatches).toBe(1);
      await expect(trigramProvider.search({ q: 'bulk', match: 'contains' })).rejects.toBeInstanceOf(
        NotImplementedException,
      );
      await expect(trigramProvider.search({ q: 'bulk', match: 'contains' })).rejects.toThrow(/still being built/);
    });

    it('does not start a trigram build when adapterHost.listen$ emits after onModuleDestroy', async () => {
      const listen$ = new Subject<void>();
      const adapterHost = { listening: false, listen$ } as unknown as HttpAdapterHost;
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn, adapterHost);
      const buildSpy = jest.spyOn(trigramProvider, 'buildContainsIndex');

      trigramProvider.onApplicationBootstrap();
      await trigramProvider.onModuleDestroy();
      listen$.next();
      await new Promise(resolve => setImmediate(resolve));

      expect(buildSpy).not.toHaveBeenCalled();
    });

    it('bounds onModuleDestroy when a trigram build query hangs', async () => {
      jest.useFakeTimers();
      try {
        const hungDs = {
          options: { type: 'better-sqlite3' },
          query: jest.fn(() => new Promise(() => undefined)),
        } as unknown as DataSource;
        const trigramProvider = new BuiltInFtsProvider(hungDs, containsOn);

        void trigramProvider.buildContainsIndex();
        let destroyed = false;
        const destroyP = Promise.resolve(trigramProvider.onModuleDestroy()).then(() => {
          destroyed = true;
        });

        await jest.advanceTimersByTimeAsync(999);
        expect(destroyed).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(destroyed).toBe(true);
        await destroyP;
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('trigram index build retries on database errors', () => {
    const containsOn = new ConfigService({ search: { containsEnabled: true } });
    const isTrigramIntegrityCheck = (sql: string) =>
      /messages_trgm/.test(sql) && /VALUES\s*\('integrity-check',\s*1\)/i.test(sql);

    const buildExistingTrigramIndex = async () => {
      const seedProvider = new BuiltInFtsProvider(ds, containsOn);
      await seedProvider.buildContainsIndex();
      await seedProvider.onModuleDestroy();
    };

    const spyIntegrityErrors = (errors: Array<Error | null>) => {
      const origQuery = ds.query.bind(ds);
      const rebuildQueries: string[] = [];
      let checkCount = 0;
      jest.spyOn(ds, 'query').mockImplementation(async (sql: string, params?: Parameters<DataSource['query']>[1]) => {
        if (/VALUES\s*\('rebuild'\)/i.test(sql)) {
          rebuildQueries.push(sql);
        }
        if (isTrigramIntegrityCheck(sql)) {
          checkCount += 1;
          const next = errors.shift();
          if (next) throw next;
        }
        return origQuery(sql, params);
      });
      return { rebuildQueries, getCheckCount: () => checkCount };
    };

    const advanceRetry = async (trigramProvider: BuiltInFtsProvider) => {
      await jest.advanceTimersByTimeAsync(30_000);
      const pending = [...(trigramProvider as unknown as { inFlightBuilds: Set<Promise<unknown>> }).inFlightBuilds];
      if (pending.length) await Promise.all(pending);
    };

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('postpones the trigram build on SQLITE_BUSY at its integrity check and finishes on the retry', async () => {
      await buildExistingTrigramIndex();
      jest.useFakeTimers();
      const { rebuildQueries } = spyIntegrityErrors([
        Object.assign(new Error('database is locked'), { driverError: { code: 'SQLITE_BUSY' } }),
      ]);
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);

        await advanceRetry(trigramProvider);

        const res = await trigramProvider.search({ q: 'hello', match: 'contains' });
        expect(res.total).toBe(2);
        expect(rebuildQueries).toEqual([]);
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('retries SQLITE_BUSY repeatedly for 10 minutes before finishing', async () => {
      await buildExistingTrigramIndex();
      jest.useFakeTimers();
      const busyErrors = Array.from({ length: 20 }, () =>
        Object.assign(new Error('database is locked'), { driverError: { code: 'SQLITE_BUSY' } }),
      );
      spyIntegrityErrors(busyErrors);
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        for (let i = 0; i < 19; i++) {
          await advanceRetry(trigramProvider);
          await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);
        }
        await advanceRetry(trigramProvider);
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).resolves.toMatchObject({ total: 2 });
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('retries a single SQLITE_IOERR at the trigram check and finishes', async () => {
      await buildExistingTrigramIndex();
      jest.useFakeTimers();
      const { rebuildQueries } = spyIntegrityErrors([
        Object.assign(new Error('disk I/O error'), { driverError: { code: 'SQLITE_IOERR' } }),
      ]);
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);

        await advanceRetry(trigramProvider);

        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).resolves.toMatchObject({ total: 2 });
        expect(rebuildQueries).toEqual([]);
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('gives up after three retries of a persistent SQLITE_IOERR', async () => {
      await buildExistingTrigramIndex();
      jest.useFakeTimers();
      const errorLogSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
      const origQuery = ds.query.bind(ds);
      jest.spyOn(ds, 'query').mockImplementation(async (sql: string, params?: Parameters<DataSource['query']>[1]) => {
        if (isTrigramIntegrityCheck(sql)) {
          throw Object.assign(new Error('disk I/O error'), { driverError: { code: 'SQLITE_IOERR' } });
        }
        return origQuery(sql, params);
      });
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        for (let i = 0; i < 3; i++) {
          await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);
          await advanceRetry(trigramProvider);
        }

        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(
          /building its index failed/,
        );
        expect(jest.getTimerCount()).toBe(0);
        expect(errorLogSpy).toHaveBeenCalledWith(expect.stringMatching(/4 attempts.*disk I\/O error/));
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('resets the error budget after a successful build', async () => {
      await buildExistingTrigramIndex();
      jest.useFakeTimers();
      const nomem = () => Object.assign(new Error('out of memory'), { driverError: { code: 'SQLITE_NOMEM' } });
      spyIntegrityErrors([nomem(), nomem(), null, nomem(), nomem(), nomem(), nomem()]);
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        await advanceRetry(trigramProvider);
        await advanceRetry(trigramProvider);
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).resolves.toMatchObject({ total: 2 });

        // A later build gets the full budget of 3 retries again.
        await trigramProvider.buildContainsIndex();
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);
        await advanceRetry(trigramProvider);
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);
        await advanceRetry(trigramProvider);
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);
        await advanceRetry(trigramProvider);
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(
          /building its index failed/,
        );
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('does not spend the error budget on busy errors', async () => {
      await buildExistingTrigramIndex();
      jest.useFakeTimers();
      const busy = () => Object.assign(new Error('database is locked'), { driverError: { code: 'SQLITE_BUSY' } });
      const ioerr = () => Object.assign(new Error('disk I/O error'), { driverError: { code: 'SQLITE_IOERR' } });
      spyIntegrityErrors([busy(), busy(), busy(), busy(), busy(), ioerr()]);
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        for (let i = 0; i < 6; i++) {
          await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);
          await advanceRetry(trigramProvider);
        }
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).resolves.toMatchObject({ total: 2 });
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('rebuilds the trigram index on SQLITE_CORRUPT_VTAB at its integrity check', async () => {
      await buildExistingTrigramIndex();
      const origQuery = ds.query.bind(ds);
      const backfillQueries: string[] = [];
      let corrupted = false;
      jest.spyOn(ds, 'query').mockImplementation(async (sql: string, params?: Parameters<DataSource['query']>[1]) => {
        if (/m\."rowid" > \?/.test(sql)) {
          backfillQueries.push(sql);
        }
        if (!corrupted && isTrigramIntegrityCheck(sql)) {
          corrupted = true;
          throw Object.assign(new Error('vtab corrupt'), { driverError: { code: 'SQLITE_CORRUPT_VTAB' } });
        }
        return origQuery(sql, params);
      });
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        expect(corrupted).toBe(true);
        expect(backfillQueries.length).toBeGreaterThanOrEqual(1);
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).resolves.toMatchObject({ total: 2 });
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('retries a PostgreSQL trigram build after 57P01 during CREATE INDEX CONCURRENTLY and drops the invalid index', async () => {
      jest.useFakeTimers();
      let attempt = 0;
      const runnerQueries: string[] = [];
      const runner = {
        connect: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(undefined),
        query: jest.fn((sql: string) => {
          runnerQueries.push(sql);
          if (/CREATE INDEX CONCURRENTLY/.test(sql) && attempt === 1) {
            return Promise.reject(Object.assign(new Error('admin shutdown'), { driverError: { code: '57P01' } }));
          }
          return Promise.resolve([]);
        }),
        manager: {
          query: jest.fn((sql: string) => {
            if (/pg_extension/.test(sql)) {
              return Promise.resolve([
                attempt === 1
                  ? { trgm: 'public', unaccent: 'public', fn: false, idx: null, ctype: 'en_US.UTF-8' }
                  : { trgm: 'public', unaccent: 'public', fn: true, idx: false, ctype: 'en_US.UTF-8' },
              ]);
            }
            if (/datctype/.test(sql)) return Promise.resolve([{ ctype: 'en_US.UTF-8' }]);
            if (/pg_try_advisory_lock/.test(sql)) {
              attempt += 1;
              return Promise.resolve([{ locked: true }]);
            }
            if (/SHOW statement_timeout/.test(sql)) return Promise.resolve([{ statement_timeout: '30s' }]);
            return Promise.resolve([]);
          }),
        },
      };
      let ready = false;
      const pgDs = {
        options: { type: 'postgres' },
        createQueryRunner: () => runner,
        query: jest.fn().mockResolvedValue([]),
        manager: {
          query: jest.fn(() =>
            Promise.resolve([{ trgm: 'public', unaccent: 'public', fn: true, idx: ready, ctype: 'en_US.UTF-8' }]),
          ),
        },
      } as unknown as DataSource;
      const trigramProvider = new BuiltInFtsProvider(pgDs, containsOn);

      try {
        await trigramProvider.buildContainsIndex();
        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).rejects.toThrow(/still being built/);

        ready = true;
        await jest.advanceTimersByTimeAsync(30_000);

        await expect(trigramProvider.search({ q: 'hello', match: 'contains' })).resolves.toMatchObject({ total: 0 });
        expect(runnerQueries.some(sql => /DROP INDEX CONCURRENTLY IF EXISTS "idx_messages_body_trgm"/.test(sql))).toBe(
          true,
        );
      } finally {
        await trigramProvider.onModuleDestroy();
      }
    });

    it('clears a pending retry timer when destroyed while waiting to retry', async () => {
      await buildExistingTrigramIndex();
      jest.useFakeTimers();
      const { getCheckCount } = spyIntegrityErrors([
        Object.assign(new Error('database is locked'), { driverError: { code: 'SQLITE_BUSY' } }),
      ]);
      const trigramProvider = new BuiltInFtsProvider(ds, containsOn);

      await trigramProvider.buildContainsIndex();
      expect(getCheckCount()).toBe(1);
      expect(jest.getTimerCount()).toBeGreaterThan(0);

      await trigramProvider.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(getCheckCount()).toBe(1);
    });
  });
});
