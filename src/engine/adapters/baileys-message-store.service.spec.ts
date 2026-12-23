import type { WAMessage } from '@whiskeysockets/baileys';
import { DataSource, DeleteQueryBuilder, Repository } from 'typeorm';
import { BaileysStoredMessage } from './baileys-stored-message.entity';
import { BaileysMessageStoreService } from './baileys-message-store.service';
import { Session, SessionStatus } from '../../modules/session/entities/session.entity';

describe('BaileysMessageStoreService', () => {
  let ds: DataSource;
  let repo: Repository<BaileysStoredMessage>;
  let service: BaileysMessageStoreService;

  // Seed a sessions row so FK constraints (if SQLite enables them) resolve correctly.
  const seedSession = async (id: string): Promise<void> => {
    await ds.getRepository(Session).save(
      ds.getRepository(Session).create({
        id,
        name: `session-${id}`,
        status: SessionStatus.READY,
        phone: null,
        pushName: null,
        config: {},
        proxyUrl: null,
        proxyType: null,
        connectedAt: null,
        lastActiveAt: null,
      }),
    );
  };

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      // Session must be present so the @ManyToOne relation metadata resolves and synchronize
      // can emit the CASCADE FK on the baileys_stored_messages table.
      entities: [BaileysStoredMessage, Session],
      synchronize: true,
    });
    await ds.initialize();
    repo = ds.getRepository(BaileysStoredMessage);
    service = new BaileysMessageStoreService(repo);
  });

  afterEach(async () => {
    await ds.destroy();
    delete process.env.BAILEYS_MESSAGE_STORE_LIMIT;
  });

  // Partial WAMessage fixture — cast through unknown so strict checks don't fire on the incomplete shape.
  const msg = (id: string) =>
    ({
      key: { id, remoteJid: '1@s.whatsapp.net', fromMe: false },
      message: { conversation: id },
      // A real WAMessage carries binary fields, and they are the only reason the BufferJSON round-trip
      // exists. With a string-only fixture the assertions below held under any replacer/reviver pair,
      // including identity — the test named the codec without exercising it.
      mediaKey: Buffer.from([0x01, 0x02, 0x03, 0xff]),
    }) as unknown as Parameters<BaileysMessageStoreService['put']>[1];

  /** Hold the next upsert until released: the database round trip a reader can land inside. */
  const holdNextUpsert = (): { release: () => void; fail: (err: Error) => void } => {
    let release!: () => void;
    let fail!: (err: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    const real = repo.upsert.bind(repo);
    jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args: Parameters<typeof real>) => {
      await gate;
      return real(...args);
    });
    return { release, fail };
  };
  const ticks = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
  };

  it('round-trips a WAMessage through BufferJSON', async () => {
    await seedSession('s1');
    await service.put('s1', msg('M1'));
    const got = await service.getMessage('s1', 'M1');
    expect(got?.key?.id).toBe('M1');
    expect(got?.message?.conversation).toBe('M1');
    // The assertion that makes this a round-trip test rather than a string-copy test.
    const mediaKey = (got as unknown as { mediaKey?: unknown }).mediaKey;
    expect(Buffer.isBuffer(mediaKey)).toBe(true);
    expect(mediaKey).toEqual(Buffer.from([0x01, 0x02, 0x03, 0xff]));
  });

  it('returns null for an unknown id and is session-scoped', async () => {
    await seedSession('s1');
    await service.put('s1', msg('M1'));
    expect(await service.getMessage('s1', 'NOPE')).toBeNull();
    expect(await service.getMessage('s2', 'M1')).toBeNull();
  });

  it('is idempotent on (sessionId, waMessageId)', async () => {
    await seedSession('s1');
    await service.put('s1', msg('M1'));
    await service.put('s1', msg('M1'));
    expect(await repo.count({ where: { sessionId: 's1' } })).toBe(1);
  });

  /**
   * Regression test — drives eviction through the REAL put() path so the stored
   * createdAt value comes from the upsert payload (millisecond precision), not from
   * SQLite's datetime('now') (second precision). Without the `createdAt: new Date()`
   * fix in put(), the string comparison '…:XX' < '…:XX.000' evaluates TRUE for every
   * same-second row, and enforceLimit() deletes ALL rows instead of keeping the cap.
   *
   * This test MUST FAIL against the old code (no explicit createdAt in upsert) and
   * PASS with the fix.
   */
  it('eviction via put() keeps exactly the cap — never wipes the store', async () => {
    process.env.BAILEYS_MESSAGE_STORE_LIMIT = '3';
    await seedSession('s_c1');
    const s = new BaileysMessageStoreService(repo);

    // Insert 6 messages via put() — each call sets createdAt: new Date(), so even within the
    // same wall-clock second the stored values carry millisecond precision. A 2ms gap guarantees
    // each createdAt is a distinct millisecond, so the (createdAt, id) eviction order is
    // deterministic and the survivor assertions below don't race the random-UUID tiebreaker.
    for (let i = 1; i <= 6; i++) {
      await s.put('s_c1', msg(`C${i}`));
      await new Promise(r => setTimeout(r, 2));
    }

    const count = await repo.count({ where: { sessionId: 's_c1' } });
    // With the bug: count is 0 (all evicted). With the fix: count is exactly 3.
    expect(count).toBe(3);

    // The newest messages (C4, C5, C6) must survive — they have the latest createdAt.
    expect(await s.getMessage('s_c1', 'C4')).not.toBeNull();
    expect(await s.getMessage('s_c1', 'C5')).not.toBeNull();
    expect(await s.getMessage('s_c1', 'C6')).not.toBeNull();

    // The oldest messages must be evicted.
    expect(await s.getMessage('s_c1', 'C1')).toBeNull();
    expect(await s.getMessage('s_c1', 'C2')).toBeNull();
    expect(await s.getMessage('s_c1', 'C3')).toBeNull();
  });

  it('evicts oldest beyond the per-session cap (pre-seeded rows, distinct timestamps)', async () => {
    process.env.BAILEYS_MESSAGE_STORE_LIMIT = '2';
    await seedSession('s1');
    const s = new BaileysMessageStoreService(repo);
    // Use distinct createdAt values so ordering is deterministic regardless of UUID tiebreaker.
    const t0 = new Date('2024-01-01T00:00:00.000Z');
    const t1 = new Date('2024-01-01T00:00:01.000Z');
    const t2 = new Date('2024-01-01T00:00:02.000Z');
    for (const [waMessageId, createdAt] of [
      ['M1', t0],
      ['M2', t1],
      ['M3', t2],
    ] as [string, Date][]) {
      await repo.save(repo.create({ sessionId: 's1', waMessageId, serializedMessage: '{}', createdAt }));
    }
    // Trigger eviction: put M3 again (idempotent upsert) so enforceLimit runs with 3 rows and cap=2.
    await s.put('s1', msg('M3'));
    expect(await s.getMessage('s1', 'M1')).toBeNull(); // oldest (t0) evicted
    expect(await s.getMessage('s1', 'M2')).not.toBeNull();
    expect(await s.getMessage('s1', 'M3')).not.toBeNull();
    expect(await repo.count({ where: { sessionId: 's1' } })).toBe(2);
  });

  it('keeps exactly limit rows when multiple share the same createdAt (tiebreaker via id)', async () => {
    process.env.BAILEYS_MESSAGE_STORE_LIMIT = '2';
    await seedSession('s2');
    const s = new BaileysMessageStoreService(repo);
    // Insert 3 rows with identical createdAt to stress the (createdAt, id) tiebreaker.
    // With UUID primary keys, id ordering is lexicographic — we can only assert count, not which survive.
    const sharedTs = new Date('2024-01-01T00:00:00.000Z');
    for (const waMessageId of ['T1', 'T2', 'T3']) {
      await repo.save(repo.create({ sessionId: 's2', waMessageId, serializedMessage: '{}', createdAt: sharedTs }));
    }
    // Trigger eviction: put a 4th message (distinct, newer ts) through the service.
    await s.put('s2', msg('T4'));
    // Exactly limit rows must remain — no over- or under-deletion.
    expect(await repo.count({ where: { sessionId: 's2' } })).toBe(2);
    // T4 is the newest (distinct createdAt = now) and must survive.
    expect(await s.getMessage('s2', 'T4')).not.toBeNull();
  });

  it('evicts same-createdAt rows by id at the cap and bounds the trim delete by the index', async () => {
    process.env.BAILEYS_MESSAGE_STORE_LIMIT = '3';
    await seedSession('s3');
    const s = new BaileysMessageStoreService(repo);
    const sharedTs = new Date('2024-01-01T00:00:00.000Z');
    for (const id of ['a', 'b', 'c', 'd']) {
      await repo.save(
        repo.create({ id, sessionId: 's3', waMessageId: `W${id}`, serializedMessage: '{}', createdAt: sharedTs }),
      );
    }
    // Pass-through spy: records the SQL every delete builder runs.
    const spy = jest.spyOn(DeleteQueryBuilder.prototype, 'getQueryAndParameters');

    await s.put('s3', msg('NEW'));
    const deletes = spy.mock.results.map(r => r.value as [string, unknown[]]);
    spy.mockRestore();

    // The newest row and the two highest ids of the tied run survive.
    const left = await repo.find({ where: { sessionId: 's3' }, order: { id: 'ASC' } });
    expect(left.map(r => r.waMessageId).sort()).toEqual(['NEW', 'Wc', 'Wd']);
    // The range delete must be bounded by (createdAt, id) on the index, not walk the whole session.
    expect(deletes).toHaveLength(1);
    const [sql, params] = deletes[0];
    const detail = (await ds.query<{ detail: string }[]>(`EXPLAIN QUERY PLAN ${sql}`, params))
      .map(r => r.detail)
      .join(' | ');
    expect(detail).toMatch(/IDX_baileys_stored_messages_session_created_id \(sessionId=\? AND \(createdAt,id\)/);
  });

  // Issue #319 — an orphaned adapter (its session was deleted/recreated during reconnect
  // churn) keeps receiving messages.upsert and calls put() under a sessionId that no longer
  // has a parent row. The FK then fails (SQLITE_CONSTRAINT in prod) on EVERY message, the
  // store stays empty, and reply/forward/react/delete-by-id can never resolve the message.
  // put() must tolerate the absent parent — skip the write instead of throwing per message.
  it('skips persisting (no throw) when the parent session row is absent (orphaned adapter; #319)', async () => {
    await ds.query('PRAGMA foreign_keys = ON'); // faithfully reproduce production FK enforcement
    // No seedSession('orphan') — the parent is gone.
    await expect(service.put('orphan', msg('M1'))).resolves.toBeUndefined();
    expect(await repo.count({ where: { sessionId: 'orphan' } })).toBe(0);
  });

  it('still rethrows a non-FK persistence error (does not swallow real failures)', async () => {
    await seedSession('s1');
    const boom = Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' });
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(boom);
    await expect(service.put('s1', msg('M1'))).rejects.toThrow('disk full');
  });

  describe('getMessages', () => {
    it('returns the batch in one query, skipping ids it has never seen', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      await service.put('s1', msg('M2'));
      const found = await service.getMessages('s1', ['M1', 'MISSING', 'M2']);
      expect(found.map(m => m.key.id).sort()).toEqual(['M1', 'M2']);
    });

    it('stays scoped to its own session', async () => {
      await seedSession('s1');
      await seedSession('s2');
      await service.put('s2', msg('M1'));
      expect(await service.getMessages('s1', ['M1'])).toEqual([]);
    });

    it('short-circuits on an empty or all-falsy id list instead of querying', async () => {
      // An empty In() clause is a SQL syntax error on some drivers and matches everything on others.
      const find = jest.spyOn(repo, 'find');
      expect(await service.getMessages('s1', [])).toEqual([]);
      expect(await service.getMessages('s1', [''])).toEqual([]);
      expect(find).not.toHaveBeenCalled();
    });

    it('round-trips binary fields the same way getMessage does', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      const [found] = await service.getMessages('s1', ['M1']);
      // mediaKey is off the public WAMessage type, like the fixture that wrote it.
      expect(Buffer.isBuffer((found as unknown as { mediaKey: unknown }).mediaKey)).toBe(true);
    });
  });

  describe('a read issued while the write is in flight', () => {
    beforeEach(() => seedSession('s1'));

    it('getMessage waits for the write', async () => {
      const held = holdNextUpsert();
      const write = service.put('s1', msg('M1'));
      const read = service.getMessage('s1', 'M1');
      await ticks();
      held.release();
      await write;
      expect((await read)?.key?.id).toBe('M1');
    });

    it('getMessages waits for the write', async () => {
      const held = holdNextUpsert();
      const write = service.put('s1', msg('M1'));
      const read = service.getMessages('s1', ['M1', 'OTHER']);
      await ticks();
      held.release();
      await write;
      expect((await read).map(m => m.key.id)).toEqual(['M1']);
    });

    it('a failed write rejects put and leaves the read to report the message missing', async () => {
      const held = holdNextUpsert();
      const write = service.put('s1', msg('M1'));
      const read = service.getMessage('s1', 'M1');
      await ticks();
      held.fail(new Error('disk full'));
      await expect(write).rejects.toThrow('disk full');
      expect(await read).toBeNull();
    });

    it('a write that throws before it starts rejects put and releases the read', async () => {
      jest.spyOn(service as unknown as { write: () => Promise<void> }, 'write').mockImplementationOnce(() => {
        throw new Error('no library');
      });
      const write = service.put('s1', msg('M1'));
      const read = service.getMessage('s1', 'M1');
      await expect(write).rejects.toThrow('no library');
      expect(await read).toBeNull();
    }, 1_000);

    it('a read waits for the latest write of an id, not an earlier failed one', async () => {
      const first = holdNextUpsert();
      const firstWrite = service.put('s1', msg('M1'));
      await ticks();
      const second = holdNextUpsert();
      const secondWrite = service.put('s1', msg('M1'));
      first.fail(new Error('disk full'));
      await expect(firstWrite).rejects.toThrow('disk full');
      const read = service.getMessage('s1', 'M1');
      await ticks();
      second.release();
      await secondWrite;
      expect((await read)?.key?.id).toBe('M1');
    });
  });

  describe('update', () => {
    it('rewrites the stored message in place and keeps its eviction age', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      const before = await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'M1' });

      await service.update('s1', 'M1', stored => ({ ...stored, message: { conversation: 'edited' } }));

      expect((await service.getMessage('s1', 'M1'))?.message?.conversation).toBe('edited');
      const after = await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'M1' });
      // An edit is not a new message: refreshing createdAt would push it to the back of the eviction queue.
      expect(after.createdAt).toEqual(before.createdAt);
      expect(await repo.count({ where: { sessionId: 's1' } })).toBe(1);
    });

    it('keeps the binary fields through the rewrite', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      await service.update('s1', 'M1', stored => ({ ...stored, message: null }));
      const got = await service.getMessage('s1', 'M1');
      expect(got?.message).toBeNull();
      expect(Buffer.isBuffer((got as unknown as { mediaKey: unknown }).mediaKey)).toBe(true);
    });

    it('leaves an id the store does not hold absent, and a row the change declines untouched', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      const change = jest.fn(() => null);

      await service.update('s1', 'NOPE', change);
      await service.update('s1', 'M1', change);

      expect(change).toHaveBeenCalledTimes(1); // only for the row that exists
      expect(await service.getMessage('s1', 'NOPE')).toBeNull();
      expect((await service.getMessage('s1', 'M1'))?.message?.conversation).toBe('M1');
    });

    it('applies after a put of the same id that has not finished yet', async () => {
      await seedSession('s1');
      // The change is asked for while the original's write is still in flight (its first await is
      // the library import), which is how the inbound path and a delete for everyone meet.
      await Promise.all([
        service.put('s1', msg('M1')),
        Promise.resolve().then(() => service.update('s1', 'M1', stored => ({ ...stored, message: null }))),
      ]);
      expect((await service.getMessage('s1', 'M1'))?.message).toBeNull();
    });

    it('a read issued while an update is in flight sees the change', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const real = repo.update.bind(repo);
      jest.spyOn(repo, 'update').mockImplementationOnce(async (...args: Parameters<typeof real>) => {
        await gate;
        return real(...args);
      });

      const change = service.update('s1', 'M1', stored => ({ ...stored, message: { conversation: 'edited' } }));
      const read = service.getMessage('s1', 'M1');
      for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
      release();
      await change;

      expect((await read)?.message?.conversation).toBe('edited');
    });

    it('an update asked for before the put of the same id settles instead of waiting on it', async () => {
      await seedSession('s1');
      const change = jest.fn((stored: WAMessage) => ({ ...stored, message: null }));

      await Promise.all([service.update('s1', 'M1', change), service.put('s1', msg('M1'))]);

      // Queued first, the update found nothing to change; the put that followed it still landed.
      expect(change).not.toHaveBeenCalled();
      expect((await service.getMessage('s1', 'M1'))?.message?.conversation).toBe('M1');
    });
  });

  describe('remove', () => {
    it('deletes the accepted copy of that session only', async () => {
      await seedSession('s1');
      await seedSession('s2');
      await service.put('s1', msg('M1'));
      await service.put('s1', msg('M2'));
      await service.put('s2', msg('M1'));

      await service.remove('s1', 'M1', () => true);

      expect(await service.getMessage('s1', 'M1')).toBeNull();
      expect(await service.getMessage('s1', 'M2')).not.toBeNull();
      expect(await service.getMessage('s2', 'M1')).not.toBeNull();
    });

    it('keeps a copy the caller declines, and leaves an id the store does not hold absent', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      const accept = jest.fn(() => false);

      await service.remove('s1', 'M1', accept);
      await service.remove('s1', 'NOPE', accept);

      expect(accept).toHaveBeenCalledTimes(1); // only for the row that exists
      expect((accept.mock.calls as unknown as Array<[WAMessage]>)[0][0].key.id).toBe('M1');
      expect((await service.getMessage('s1', 'M1'))?.message?.conversation).toBe('M1');
    });

    it('judges the copy held when it runs, behind a put of the same id still in flight', async () => {
      await seedSession('s1');
      const seen: unknown[] = [];
      await Promise.all([
        service.put('s1', msg('M1')),
        Promise.resolve().then(() =>
          service.remove('s1', 'M1', stored => {
            seen.push(stored.message?.conversation);
            return true;
          }),
        ),
      ]);

      expect(seen).toEqual(['M1']);
      expect(await service.getMessage('s1', 'M1')).toBeNull();
    });

    it('a read issued while the delete is in flight sees the copy gone', async () => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const real = repo.delete.bind(repo);
      jest.spyOn(repo, 'delete').mockImplementationOnce(async (...args: Parameters<typeof real>) => {
        await gate;
        return real(...args);
      });

      const removal = service.remove('s1', 'M1', () => true);
      const read = service.getMessage('s1', 'M1');
      await ticks();
      release();
      await removal;

      expect(await read).toBeNull();
    });

    // An id the caller could not read must not reach the ORM, which drops an undefined condition and
    // would match an arbitrary row of the session.
    it.each([
      ['empty', ''],
      ['missing', undefined as unknown as string],
    ])('does nothing for a %s id', async (_name, id) => {
      await seedSession('s1');
      await service.put('s1', msg('M1'));
      await service.put('s1', msg('M2'));
      const accept = jest.fn(() => true);

      await service.remove('s1', id, accept);

      expect(accept).not.toHaveBeenCalled();
      expect(await repo.count({ where: { sessionId: 's1' } })).toBe(2);
    });
  });

  it('clearSession removes only that session', async () => {
    await seedSession('s1');
    await seedSession('s2');
    await service.put('s1', msg('M1'));
    await service.put('s2', msg('M2'));
    await service.clearSession('s1');
    expect(await service.getMessage('s1', 'M1')).toBeNull();
    expect(await service.getMessage('s2', 'M2')).not.toBeNull();
  });

  it('clearSession up to a time leaves the rows written after it, for an unlink cleared once the database answers', async () => {
    await seedSession('s1');
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'], now: 1_786_000_000_000 });
    try {
      await service.put('s1', msg('OLD'));
      const unlinkedAt = new Date();
      jest.setSystemTime(1_786_000_001_000);
      await service.put('s1', msg('NEW'));

      await service.clearSession('s1', unlinkedAt);
    } finally {
      jest.useRealTimers();
    }

    expect(await service.getMessage('s1', 'OLD')).toBeNull();
    expect(await service.getMessage('s1', 'NEW')).not.toBeNull();
  });

  it('clearSession up to a time that the database refused hides the rows it would delete, until it runs again', async () => {
    await seedSession('s1');
    await service.put('s1', msg('OLD'));
    const del = jest
      .spyOn(repo, 'delete')
      .mockRejectedValueOnce(Object.assign(new Error('Connection terminated'), { code: 'ECONNREFUSED' }));
    const unlinkedAt = new Date(Date.now() + 1);

    await expect(service.clearSession('s1', unlinkedAt)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(await service.getMessage('s1', 'OLD')).toBeNull();
    expect(await service.getMessages('s1', ['OLD'])).toEqual([]);
    del.mockRestore();

    await service.clearSession('s1', unlinkedAt);
    expect(await repo.count({ where: { sessionId: 's1' } })).toBe(0);
  });

  it('writes a copy put back with the time it was first written: hidden by a later unlink, and deleted with it', async () => {
    await seedSession('s1');
    const keptAt = new Date(Date.now() - 120_000);
    const unlinkedAt = new Date(Date.now() - 60_000);
    service.hideUpTo('s1', unlinkedAt);

    await service.put('s1', msg('OLD'), keptAt);

    expect(await service.getMessage('s1', 'OLD')).toBeNull();
    expect(await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'OLD' })).toMatchObject({ createdAt: keptAt });
    await service.clearSession('s1', unlinkedAt);
    expect(await repo.count({ where: { sessionId: 's1' } })).toBe(0);
  });

  // A backup reads the table raw: SQLite hands back the UTC text it stores, with no zone in it. Read in the host's zone,
  // a stamp moves by the zone's offset, which a host in UTC cannot see, so the stamp is also held to the ORM's reading.
  it('hides a raw row up to the unlink, its stamp read as the ORM reads its own rows', async () => {
    await seedSession('s1');
    const unlinkedAt = new Date('2026-11-28T00:00:00.000Z');
    for (const [id, offset] of [
      ['OLD', -60_000],
      ['NEW', 60_000],
    ] as const) {
      await repo.insert({
        sessionId: 's1',
        waMessageId: id,
        serializedMessage: '{}',
        createdAt: new Date(unlinkedAt.getTime() + offset),
      });
    }
    service.hideUpTo('s1', unlinkedAt);
    const raw = await ds.query<Array<Record<string, unknown>>>(
      'SELECT * FROM "baileys_stored_messages" ORDER BY "waMessageId"',
    );
    const hydrate = jest.spyOn(ds.driver, 'prepareHydratedValue');
    const hides = service.watchRawRowHider()();

    expect(raw.map(row => [row.waMessageId, hides(row)])).toEqual([
      ['NEW', false],
      ['OLD', true],
    ]);
    expect(hydrate.mock.calls.map(([value, column]) => [value as unknown, column.propertyName])).toEqual(
      raw.map(row => [row.createdAt, 'createdAt']),
    );
  });

  it('clearSession lifts the hiding once it lands, whatever Date it is handed', async () => {
    await seedSession('s1');
    service.hideUpTo('s1', new Date(2_000));
    await service.clearSession('s1', new Date(2_000));
    // A restore brings an older row of the session back afterwards: it is not hidden any more.
    await repo.insert({
      sessionId: 's1',
      waMessageId: 'RESTORED',
      serializedMessage: JSON.stringify(msg('RESTORED')),
      createdAt: new Date(1_000),
    });

    expect(await service.getMessage('s1', 'RESTORED')).not.toBeNull();
  });

  it('clearSession waits for a write of that session still in flight, so it cannot recreate the row', async () => {
    await seedSession('s1');
    await seedSession('s2');
    await service.put('s2', msg('M2'));
    const held = holdNextUpsert();
    const write = service.put('s1', msg('M1'));
    await ticks();

    const clearing = service.clearSession('s1');
    await ticks();
    held.release();
    await clearing;
    await write;

    expect(await repo.count({ where: { sessionId: 's1' } })).toBe(0);
    expect(await repo.count({ where: { sessionId: 's2' } })).toBe(1);
  });

  describe('forgetSession drops what is kept for a session whose row is gone', () => {
    it('starts the trim count over, as the first write of a session checks the cap, and no other session', async () => {
      process.env.BAILEYS_MESSAGE_STORE_LIMIT = '500';
      await seedSession('s1');
      await seedSession('s2');
      const findSpy = jest.spyOn(repo, 'find');
      await service.put('s1', msg('F-1'));
      await service.put('s1', msg('F-2'));
      await service.put('s2', msg('F-4'));
      await service.put('s2', msg('F-5'));
      const checks = findSpy.mock.calls.length;

      service.forgetSession('s1');
      await service.put('s2', msg('F-6'));
      expect(findSpy.mock.calls.length).toBe(checks);
      await service.put('s1', msg('F-3'));

      expect(findSpy.mock.calls.length).toBe(checks + 1);
    });

    it('drops the hide of an unlink kept for later, and no other session', async () => {
      await seedSession('s1');
      await seedSession('s2');
      await service.put('s1', msg('H-1'));
      await service.put('s2', msg('H-2'));
      const later = new Date(Date.now() + 60_000);
      service.hideUpTo('s1', later);
      service.hideUpTo('s2', later);
      expect(await service.getMessage('s1', 'H-1')).toBeNull();
      expect(await service.getMessage('s2', 'H-2')).toBeNull();

      service.forgetSession('s1');

      expect((await service.getMessage('s1', 'H-1'))?.key.id).toBe('H-1');
      expect(await service.getMessage('s2', 'H-2')).toBeNull();
    });
  });

  // The parent row is gone before the first warning, so nothing clears the entry after: the set is capped, and a
  // session the cap evicted warns once more should its orphan write again.
  it('keeps the orphan warning to once per session, and holds no more than a thousand sessions of them', async () => {
    await ds.query('PRAGMA foreign_keys = ON');
    const warn = jest.spyOn((service as unknown as { logger: { warn: (text: string) => void } }).logger, 'warn');
    const warnedFor = (id: string): number =>
      warn.mock.calls.filter(([text]) => String(text).includes(`"${id}"`)).length;

    await service.put('orphan-0', msg('M1'));
    await service.put('orphan-0', msg('M2'));
    expect(warnedFor('orphan-0')).toBe(1);

    for (let i = 1; i <= 1000; i++) await service.put(`orphan-${i}`, msg('M1'));
    // The oldest of the thousand held is the second session: a limit one short would have evicted it too.
    await service.put('orphan-1', msg('M2'));
    expect(warnedFor('orphan-1')).toBe(1);
    await service.put('orphan-0', msg('M3'));

    expect(warnedFor('orphan-0')).toBe(2);
    await service.put('orphan-1000', msg('M2'));
    expect(warnedFor('orphan-1000')).toBe(1);
  });

  it('amortizes enforceLimit under high caps instead of querying on every message write', async () => {
    process.env.BAILEYS_MESSAGE_STORE_LIMIT = '500';
    await seedSession('s1');
    const findSpy = jest.spyOn(repo, 'find');

    for (let i = 0; i < 20; i++) {
      await service.put('s1', msg(`AMORT-${i}`));
    }

    // Only the initial baseline check (and periodic amortized checks) should run under a 500-message cap.
    expect(findSpy.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
