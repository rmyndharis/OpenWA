import { randomUUID } from 'crypto';
import { waitUntil } from '../../../test/helpers/wait-until';
import { DataSource, FindOperator, In, Repository } from 'typeorm';
import { LidMappingStoreService } from './lid-mapping-store.service';
import { LidMapping } from './lid-mapping.entity';
import { Session } from '../../modules/session/entities/session.entity';
import { ChatScopeService } from '../../modules/auth/chat-scope.service';
import { BaileysSessionStore } from '../adapters/baileys-session-store';

/** A where-clause value: a literal, or a TypeORM `In([...])` FindOperator. */
type Cond = string | FindOperator<unknown>;

function matches(value: string | null, cond: Cond | undefined): boolean {
  if (cond === undefined) return true;
  if (cond instanceof FindOperator) {
    if (cond.type !== 'in') throw new Error(`fake repo does not support ${cond.type}`);
    return (cond.value as unknown[]).includes(value);
  }
  return value === cond;
}

/** Minimal in-memory stand-in for the TypeORM repo: just the find()/findOne()/upsert() the store uses. */
function makeFakeRepo(seed: Partial<LidMapping>[] = []) {
  const rows: LidMapping[] = seed.map(r => ({
    lid: '',
    phone: null,
    sessionId: null,
    isReported: true,
    updatedAt: new Date(0),
    ...r,
  }));
  return {
    rows,
    find: jest
      .fn()
      .mockImplementation((options?: { where?: { lid?: Cond; phone?: Cond } }) =>
        Promise.resolve(
          rows
            .filter(r => matches(r.lid, options?.where?.lid) && matches(r.phone, options?.where?.phone))
            .map(r => ({ ...r })),
        ),
      ),
    findOne: jest
      .fn()
      .mockImplementation((options: { where: { lid: string } }) =>
        Promise.resolve(rows.find(r => r.lid === options.where.lid) ?? null),
      ),
    upsert: jest.fn().mockImplementation((values: Partial<LidMapping>) => {
      const i = rows.findIndex(r => r.lid === values.lid);
      if (i >= 0) rows[i] = { ...rows[i], ...values };
      else rows.push(values as LidMapping);
      return Promise.resolve({});
    }),
    createQueryBuilder: () => {
      let values: Partial<LidMapping>;
      const builder = {
        insert: () => builder,
        values: (input: Partial<LidMapping>) => {
          values = input;
          return builder;
        },
        getQueryAndParameters: () => ['', [values]],
      };
      return builder;
    },
    query: jest.fn().mockImplementation((_sql: string, [values]: [Partial<LidMapping>]) => {
      const row = rows.find(r => r.lid === values.lid);
      if (!row) rows.push(values as LidMapping);
      else if (row.phone !== values.phone) Object.assign(row, values);
      else row.isReported = true;
      return Promise.resolve([]);
    }),
    update: jest.fn().mockImplementation((where: Partial<LidMapping>, values: Partial<LidMapping>) => {
      let affected = 0;
      for (const row of rows) {
        if (Object.entries(where).some(([key, value]) => row[key as keyof LidMapping] !== value)) continue;
        for (const [key, value] of Object.entries(values))
          if (typeof value !== 'function') Object.assign(row, { [key]: value });
        affected++;
      }
      return Promise.resolve({ affected });
    }),
  };
}

/**
 * Lets the table statements of one lid land in any order. The store runs them in the order their calls began, so a
 * case that holds an older statement while a newer write of the lid completes switches that off first. Another node
 * writes the same row with no such order, and the cache's rules are written for any landing order: those cases keep
 * them pinned.
 */
function landInAnyOrder(store: LidMappingStoreService): void {
  (store as unknown as { inTurn: (lid: string, statements: () => Promise<unknown>) => Promise<unknown> }).inTurn = (
    _lid,
    statements,
  ) => statements();
}

async function newStore(repo: ReturnType<typeof makeFakeRepo>): Promise<LidMappingStoreService> {
  const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
  await store.onModuleInit();
  return store;
}

describe('LidMappingStoreService', () => {
  it('loads the persisted table into the cache on boot (forward + reverse)', async () => {
    const store = await newStore(makeFakeRepo([{ lid: '111', phone: '628999' }]));
    expect(store.getCached('111')).toBe('628999');
    expect(store.lidsForPhone('628999')).toEqual(['111']);
  });

  it('returns undefined for an unseen lid', async () => {
    const store = await newStore(makeFakeRepo());
    expect(store.getCached('nope')).toBeUndefined();
    expect(store.lidsForPhone('628999')).toEqual([]);
  });

  it('writes a learned mapping through to cache and persistence', async () => {
    const repo = makeFakeRepo();
    const store = await newStore(repo);
    await store.remember('222', '628888', 'sess-1');
    expect(store.getCached('222')).toBe('628888');
    expect(store.lidsForPhone('628888')).toEqual(['222']);
    expect(repo.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ lid: '222', phone: '628888', sessionId: 'sess-1' }),
      ['lid'],
    );
  });

  it('a phone is last-write-wins and reindexes the reverse map on a phone change', async () => {
    const store = await newStore(makeFakeRepo([{ lid: '111', phone: '628999' }]));
    await store.remember('111', '628000');
    expect(store.getCached('111')).toBe('628000');
    expect(store.lidsForPhone('628999')).toEqual([]); // stale reverse entry dropped
    expect(store.lidsForPhone('628000')).toEqual(['111']);
  });

  it('skips a redundant write when the mapping is unchanged', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628999' }]);
    const store = await newStore(repo);
    repo.upsert.mockClear();
    await store.remember('111', '628999');
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('survives a restart: a fresh store over the same table reloads the mapping', async () => {
    const repo = makeFakeRepo();
    const first = await newStore(repo);
    await first.remember('111', '628999', 'sess-1');

    const second = await newStore(repo); // simulate process restart against the persisted rows
    expect(second.getCached('111')).toBe('628999');
    expect(second.lidsForPhone('628999')).toEqual(['111']);
  });

  it('times the warning about failed writes on a monotonic clock of its own', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeFakeRepo();
      const store = await newStore(repo);
      const warn = jest
        .spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => {});
      repo.upsert.mockRejectedValue(new Error('connection lost'));

      await store.remember('111', '628111', 's1');
      jest.setSystemTime(Date.now() - 3_600_000); // the wall clock alone is set back an hour
      jest.advanceTimersByTime(60_000);
      await store.remember('111', '628111', 's1');

      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not throw when the table is unavailable on boot', async () => {
    const repo = makeFakeRepo();
    repo.find.mockRejectedValueOnce(new Error('no such table: lid_mappings'));
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await expect(store.onModuleInit()).resolves.toBeUndefined();
    expect(store.getCached('111')).toBeUndefined();
  });
});

describe('LidMappingStoreService — LRU cap', () => {
  const prevMax = process.env.LID_MAPPING_CACHE_MAX;
  afterEach(() => {
    if (prevMax === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
    else process.env.LID_MAPPING_CACHE_MAX = prevMax;
  });

  it('evicts the least-recently-used forward entry when the cap is exceeded (no unbounded growth)', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '3';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();

    await store.remember('lid-a', '620001');
    await store.remember('lid-b', '620002');
    await store.remember('lid-c', '620003');
    // Touch lid-a so it is the most-recently-used; lid-b becomes the LRU candidate.
    expect(store.getCached('lid-a')).toBe('620001');
    // Inserting a fourth evicts the LRU (lid-b, not lid-a).
    await store.remember('lid-d', '620004');

    expect(store.getCached('lid-b')).toBeUndefined(); // evicted
    expect(store.getCached('lid-a')).toBe('620001'); // touched, survived
    expect(store.getCached('lid-c')).toBe('620003');
    expect(store.getCached('lid-d')).toBe('620004');
  });

  it('finds a lid by phone from the table once it has left the cache', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();

    await store.remember('lid-a', '620001');
    await store.remember('lid-b', '620002'); // evicts lid-a; its row stays persisted
    expect(store.lidsForPhone('620001')).toEqual([]);
    expect(await store.findLidsForPhone('620001')).toEqual(['lid-a']);
    expect(await store.findLidsForPhone('620002')).toEqual(['lid-b']);
    expect(store.getCached('lid-b')).toBe('620002'); // the table read did not evict the resident entry
  });

  it('skips a table row this process has since re-mapped, and falls back to the cache on a read error', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628999' }]);
    const store = await newStore(repo);
    jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});
    repo.upsert.mockRejectedValueOnce(new Error('connection lost')); // the re-map has not reached the table
    await store.remember('111', '628000');
    expect(await store.findLidsForPhone('628999')).toEqual([]);

    repo.find.mockRejectedValueOnce(new Error('connection lost'));
    expect(await store.findLidsForPhone('628000')).toEqual(['111']);
  });

  it('finds a phone by lid from the table on a cache miss, without indexing the row', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();

    await store.remember('lid-a', '620001');
    await store.remember('lid-b', '620002'); // evicts lid-a; its row stays persisted
    expect(await store.findPhoneForLid('lid-a')).toBe('620001');
    expect(await store.findPhoneForLid('lid-b')).toBe('620002');
    expect(await store.findPhoneForLid('lid-x')).toBeNull();
    expect(store.lidsForPhone('620002')).toEqual(['lid-b']); // the table read did not evict it

    repo.findOne.mockRejectedValueOnce(new Error('connection lost'));
    expect(await store.findPhoneForLid('lid-a')).toBeNull();
  });

  it('reconciles the reverse map on eviction (no orphan phoneToLids entries)', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '2';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();

    await store.remember('lid-a', '620001');
    await store.remember('lid-b', '620001');
    expect(store.lidsForPhone('620001')).toEqual(expect.arrayContaining(['lid-a', 'lid-b']));
    // A third entry evicts lid-a (the LRU); the reverse set must drop it.
    await store.remember('lid-c', '620002');
    expect(store.lidsForPhone('620001')).toEqual(['lid-b']);
    expect(store.lidsForPhone('620002')).toEqual(['lid-c']);
  });

  it('drops a phone key from the reverse map once its last lid is evicted or re-mapped', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '2';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();
    const phoneToLids = (store as unknown as { phoneToLids: Map<string, Set<string>> }).phoneToLids;

    await store.remember('lid-a', '620001');
    await store.remember('lid-b', '620002');
    await store.remember('lid-c', '620003'); // evicts lid-a, the only lid under 620001
    expect(phoneToLids.has('620001')).toBe(false);

    await store.remember('lid-c', '620004'); // re-maps lid-c away from 620003
    expect(phoneToLids.has('620003')).toBe(false);
    expect([...phoneToLids.keys()].sort()).toEqual(['620002', '620004']);
  });

  it('drops who reported a phone along with the evicted entry', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '2';
    const store = await newStore(makeFakeRepo());
    const seenBy = (store as unknown as { seenBy: Map<string, Set<string>> }).seenBy;

    await store.remember('lid-a', '620001', 's1');
    await store.remember('lid-b', '620002', 's1');
    await store.remember('lid-c', '620003', 's1'); // evicts lid-a

    expect([...seenBy.keys()].sort()).toEqual(['lid-b', 'lid-c']);
  });

  it('writes a changed phone on its next report after the write failed, once the old one left the cache', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    const store = await newStore(repo);
    jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});
    await store.remember('lid-a', '620001', 's1');
    await store.remember('lid-b', '620002', 's1'); // evicts lid-a
    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('lid-a', '620009', 's1'); // the contact's new number; the table keeps the old one

    await store.remember('lid-a', '620009', 's1');

    expect(repo.rows.find(r => r.lid === 'lid-a')?.phone).toBe('620009');
  });

  it('keeps a failed write past the evicted entry, until a report of the lid lands', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo([{ lid: 'lid-a', phone: '620001' }]);
    const store = await newStore(repo);
    jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});
    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('lid-a', '620002'); // fails; the table keeps 620001
    await store.remember('lid-b', '620003'); // evicts lid-a
    store.getCached('lid-a'); // warms lid-a back from its row
    const mirror = (store as unknown as { lidToPhone: Map<string, string | null> }).lidToPhone;
    for (let i = 0; i < 20 && mirror.get('lid-a') === undefined; i++) await new Promise(r => setImmediate(r));
    expect(mirror.get('lid-a')).toBe('620001');
    // The row is the phone this node was told the lid no longer has: no view and no lookup answers it.
    expect(store.getCached('lid-a')).toBeNull();
    expect(store.lidsForPhone('620001')).toEqual([]);
    expect(await store.findPhoneForLid('lid-a@lid')).toBeNull();

    repo.rows[0].phone = '620009'; // another node re-maps it: refused as while the entry is resident
    expect(await store.findPhoneForLid('lid-a@lid')).toBeNull();

    await store.remember('lid-a', '620009'); // the next report of the lid lands and ends the refusal
    expect(await store.findPhoneForLid('lid-a@lid')).toBe('620009');
  });

  it('LID_MAPPING_CACHE_MAX=0 disables the cap (legacy unbounded behaviour)', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '0';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();

    for (let i = 0; i < 10; i++) {
      await store.remember(`lid-${i}`, `62000${i}`);
    }
    // Nothing evicted — all 10 stay resident.
    for (let i = 0; i < 10; i++) {
      expect(store.getCached(`lid-${i}`)).toBe(`62000${i}`);
    }
  });

  it('falls back to the default cap on a non-numeric env value', () => {
    process.env.LID_MAPPING_CACHE_MAX = 'not-a-number';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    // The constructor must not throw, and must apply the default (5000) rather than NaN/0.
    expect((store as unknown as { maxCachedLids: number }).maxCachedLids).toBe(5000);
  });

  it('treats a blank env value as unset, not as 0 (unbounded)', () => {
    process.env.LID_MAPPING_CACHE_MAX = '';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    expect((store as unknown as { maxCachedLids: number }).maxCachedLids).toBe(5000);
  });
});

describe('LidMappingStoreService — deterministic preload + repository fallback', () => {
  const prevMax = process.env.LID_MAPPING_CACHE_MAX;
  afterEach(() => {
    if (prevMax === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
    else process.env.LID_MAPPING_CACHE_MAX = prevMax;
  });

  it('preloads deterministically: last-write-first, capped at the LRU limit', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '3';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();
    expect(repo.find).toHaveBeenCalledWith({ order: { updatedAt: 'DESC' }, take: 3 });
  });

  // The query answers newest first; indexed in that order the newest row sat at the LRU's eviction
  // end, so the first mapping learned after boot evicted the most recently written one.
  it('keeps the newest preloaded row when a new mapping evicts', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '2';
    const repo = makeFakeRepo();
    repo.find.mockResolvedValueOnce([
      { lid: 'lid-new', phone: '620002', sessionId: null, updatedAt: new Date(2000) },
      { lid: 'lid-old', phone: '620001', sessionId: null, updatedAt: new Date(1000) },
    ]);
    const store = await newStore(repo);

    await store.remember('lid-fresh', '620003');

    expect(store.getCached('lid-new')).toBe('620002');
    expect(store.getCached('lid-fresh')).toBe('620003');
    expect(store.getCached('lid-old')).toBeUndefined();
  });

  it('preloads without a take when the cap is disabled (0)', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '0';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();
    expect(repo.find).toHaveBeenCalledWith({ order: { updatedAt: 'DESC' }, take: undefined });
  });

  it('warms an evicted-but-persisted mapping from the repository on a cache miss', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();
    await store.remember('lid-a', '620001');
    await store.remember('lid-b', '620002'); // evicts lid-a (cap 1); its row stays persisted

    expect(store.getCached('lid-a')).toBeUndefined(); // the miss itself stays a miss (sync contract)
    await new Promise(resolve => setImmediate(resolve)); // let the fallback lookup settle

    expect(repo.findOne).toHaveBeenCalledWith({ where: { lid: 'lid-a' } });
    expect(store.getCached('lid-a')).toBe('620001'); // the NEXT lookup hits the warmed cache
  });

  it('runs at most one fallback query per lid while a lookup is in flight', async () => {
    const repo = makeFakeRepo([{ lid: 'lid-a', phone: '620001' }]);
    // No onModuleInit: the cache starts empty even though the row is persisted.
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    let resolveFind: (row: LidMapping | null) => void = () => undefined;
    repo.findOne.mockImplementationOnce(
      () =>
        new Promise<LidMapping | null>(resolve => {
          resolveFind = resolve;
        }),
    );

    expect(store.getCached('lid-a')).toBeUndefined();
    expect(store.getCached('lid-a')).toBeUndefined();
    expect(repo.findOne).toHaveBeenCalledTimes(1);

    resolveFind({ lid: 'lid-a', phone: '620001' } as LidMapping);
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-a')).toBe('620001');
  });

  it('stops re-querying the table for a lid it has no row for', async () => {
    // The callers are hot: a webhook filter resolves the event's actor AND each of its own rule
    // values on every dispatch. pendingLookups collapses the lookups that overlap a query still in
    // flight, which within one dispatch is all of them, so an unmapped lid used to cost one query
    // per dispatch rather than one per webhook.
    const repo = makeFakeRepo(); // empty table: every lookup misses
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    expect(store.getCached('lid-absent')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(repo.findOne).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 5; i++) {
      expect(store.getCached('lid-absent')).toBeUndefined();
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(repo.findOne).toHaveBeenCalledTimes(1);
  });

  it('a recorded absence never shadows a mapping learned afterwards, even once it is evicted', async () => {
    // The forward map answers a learned mapping directly, so the absence only matters after the
    // entry is evicted: a stale one would block the warm-back and make the row unresolvable for
    // the life of the process, although it is still in the table.
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.onModuleInit();

    expect(store.getCached('lid-late')).toBeUndefined(); // records the absence
    await new Promise(resolve => setImmediate(resolve));

    await store.remember('lid-late', '620009');
    await store.remember('lid-other', '620010'); // evicts lid-late (cap 1); its row stays persisted

    expect(store.getCached('lid-late')).toBeUndefined(); // the miss itself stays a miss
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-late')).toBe('620009'); // warmed back rather than blocked
  });

  it('records no absence for a lid learned while its table read was in flight', async () => {
    // The read and the write race on every busy session: a filter looks the lid up, and the next
    // message from that person teaches it. The read was issued first, so it answers "no row" about a
    // row that now exists. Recording that as an absence poisons the lid: the forward entry hides it
    // until the LRU evicts, and from then on the warm-back is blocked and the persisted row is
    // unreachable until something teaches the same lid again.
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    let answer: (row: LidMapping | null) => void = () => undefined;
    repo.findOne.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    expect(store.getCached('lid-raced')).toBeUndefined(); // the query is now in flight
    await store.remember('lid-raced', '620001'); // learned and persisted inside that window
    answer(null); // the query had already run, so it answers about the table as it was
    await new Promise(resolve => setImmediate(resolve));

    await store.remember('lid-other', '620002'); // cap 1: evicts lid-raced, the row stays persisted
    expect(store.getCached('lid-raced')).toBeUndefined(); // the read itself is still a miss
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-raced')).toBe('620001'); // warmed back rather than blocked
  });

  it('records no absence for a lid whose own write has not reached the table yet', async () => {
    // remember() indexes synchronously and writes afterwards, and its callers fire it without
    // awaiting (one per mapping in a history batch). A lookup issued inside that window reads a
    // table that does not carry the row yet, and the LRU can evict the forward entry in the same
    // window, so "did this process learn it" answers no. An absence recorded there shadows a row
    // that then commits.
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    let commit: () => void = () => undefined;
    repo.upsert.mockImplementationOnce(
      (values: Partial<LidMapping>) =>
        new Promise(resolve => {
          commit = () => {
            repo.rows.push(values as LidMapping);
            resolve({});
          };
        }),
    );
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    const writing = store.remember('lid-writing', '620001'); // indexed; its upsert is held open
    await store.remember('lid-other', '620002'); // cap 1: evicts lid-writing from the forward map

    expect(store.getCached('lid-writing')).toBeUndefined(); // issues the query, which finds no row
    await new Promise(resolve => setImmediate(resolve));

    commit(); // the write lands: the row is in the table from here on
    await writing;

    expect(store.getCached('lid-writing')).toBeUndefined(); // the read itself is still a miss
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-writing')).toBe('620001'); // warmed back rather than blocked
  });

  /** Hold the next upsert open until the returned commit() applies it, as the fake repo would. */
  function holdNextUpsert(repo: ReturnType<typeof makeFakeRepo>): () => void {
    const apply = repo.upsert.getMockImplementation() as (values: Partial<LidMapping>) => Promise<object>;
    let commit: () => void = () => undefined;
    repo.upsert.mockImplementationOnce(
      (values: Partial<LidMapping>) => new Promise(resolve => (commit = () => resolve(apply(values)))),
    );
    return () => commit();
  }

  // The same window from the other side: the table still holds the OLD phone, so the read returns a
  // row, and indexing it would leave the stale phone served as a cache hit after the write commits.
  it('does not index a table row read while a newer write for that lid is in flight', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo([{ lid: 'lid-moved', phone: '620001' }]);
    const commit = holdNextUpsert(repo);
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    const writing = store.remember('lid-moved', '620009'); // indexed; its upsert is held open
    await store.remember('lid-other', '620002'); // cap 1: evicts lid-moved from the forward map

    expect(store.getCached('lid-moved')).toBeUndefined(); // the query reads the uncommitted table
    await new Promise(resolve => setImmediate(resolve));
    commit();
    await writing;

    expect(store.getCached('lid-moved')).not.toBe('620001');
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-moved')).toBe('620009');
  });

  it('does not index a table row read before a write that settled while the read was in flight', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo([{ lid: 'lid-moved', phone: '620001' }]);
    let answer: (row: LidMapping | null) => void = () => undefined;
    repo.findOne.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    expect(store.getCached('lid-moved')).toBeUndefined(); // the query is now in flight
    const before = { ...repo.rows[0] };
    await store.remember('lid-moved', '620009'); // re-mapped and committed inside that window
    await store.remember('lid-other', '620002'); // cap 1: evicts lid-moved from the forward map
    answer(before); // the query had already run, so it answers with the old row
    await new Promise(resolve => setImmediate(resolve));

    expect(store.getCached('lid-moved')).not.toBe('620001');
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-moved')).toBe('620009');
  });

  it('keeps a lid unsettled until the last of two overlapping writes commits', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    const commitFirst = holdNextUpsert(repo);
    const commitSecond = holdNextUpsert(repo);
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    const first = store.remember('lid-busy', '620001');
    const second = store.remember('lid-busy', '620009');
    commitFirst();
    await first; // the second write is still open
    await store.remember('lid-other', '620002'); // cap 1: evicts lid-busy from the forward map

    expect(store.getCached('lid-busy')).toBeUndefined(); // reads the first write's row
    await new Promise(resolve => setImmediate(resolve));
    commitSecond();
    await second;

    expect(store.getCached('lid-busy')).not.toBe('620001');
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-busy')).toBe('620009');
  });

  it('records no absence at all when the cap is disabled', async () => {
    // LID_MAPPING_CACHE_MAX=0 is documented as the legacy unbounded cache. An absence set that grows
    // on every lookup would be a new unbounded map the operator never asked for, and unlike the
    // forward map it grows on caller-supplied ids rather than on mappings the account really has.
    process.env.LID_MAPPING_CACHE_MAX = '0';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    for (let i = 0; i < 3; i++) {
      expect(store.getCached('lid-absent')).toBeUndefined();
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(repo.findOne).toHaveBeenCalledTimes(3); // re-queried, as the legacy behaviour did
  });

  it('bounds the recorded absences by the same cap as the forward map', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '2';
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    for (const lid of ['a', 'b', 'c']) {
      expect(store.getCached(lid)).toBeUndefined();
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(repo.findOne).toHaveBeenCalledTimes(3);

    // 'a' is the oldest absence and was dropped when 'c' was recorded, so it asks again; 'c' does not.
    expect(store.getCached('a')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(repo.findOne).toHaveBeenCalledTimes(4);
    expect(store.getCached('c')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(repo.findOne).toHaveBeenCalledTimes(4);
  });

  it('forgets every recorded absence when the table is reloaded', async () => {
    // An import or a restore rewrites the table underneath the process, so every answer it recorded
    // about that table is a stale one. Re-indexing the reloaded rows is not enough on its own: the
    // preload takes only the newest `cap` rows, so an imported mapping past that cap is never
    // indexed, and its recorded absence would go on blocking the warm-back that would find it.
    process.env.LID_MAPPING_CACHE_MAX = '1';
    const repo = makeFakeRepo();
    // The real query is `order: { updatedAt: 'DESC' }, take: cap`; the shared fake ignores both.
    repo.find.mockImplementation((options: { take?: number }) =>
      Promise.resolve(
        [...repo.rows]
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
          .slice(0, options?.take ?? repo.rows.length)
          .map(r => ({ ...r })),
      ),
    );
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    expect(store.getCached('lid-imported')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(repo.findOne).toHaveBeenCalledTimes(1);

    repo.rows.push({
      lid: 'lid-imported',
      phone: '620003',
      sessionId: null,
      isReported: true,
      updatedAt: new Date(1000),
    });
    repo.rows.push({ lid: 'lid-newer', phone: '620004', sessionId: null, isReported: true, updatedAt: new Date(2000) });
    await store.reload(); // cap 1: only lid-newer is preloaded, so lid-imported is never re-indexed

    expect(store.getCached('lid-imported')).toBeUndefined(); // the read itself is still a miss
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-imported')).toBe('620003'); // asked the table again rather than blocked
  });

  it('forgets every recorded absence even when the reload cannot read the table', async () => {
    const repo = makeFakeRepo();
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    expect(store.getCached('lid-restored')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(repo.findOne).toHaveBeenCalledTimes(1); // 'lid-restored' is now known to have no row

    // A restore brings the row back, then the post-commit reload fails.
    repo.rows.push({ lid: 'lid-restored', phone: '620005', sessionId: null, isReported: true, updatedAt: new Date() });
    repo.find.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    await expect(store.reload()).resolves.toBeUndefined();

    expect(store.getCached('lid-restored')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('lid-restored')).toBe('620005');
  });

  it('swallows a fallback read error (table unavailable) — the miss stays a miss and never throws', async () => {
    const repo = makeFakeRepo();
    repo.findOne.mockRejectedValueOnce(new Error('no such table: lid_mappings'));
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    expect(store.getCached('lid-a')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    // A read error is not recorded as an absence: the table said nothing, so there is nothing to
    // remember, and the next lookup must ask again rather than treat the outage as "no such row".
    expect(store.getCached('lid-a')).toBeUndefined();
  });
});

describe('LidMappingStoreService — deterministic persisted lookups (authorization path)', () => {
  it('does not authorize a resident mapping removed from the table', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628999' }]);
    const store = await newStore(repo);
    repo.rows.splice(0, 1); // the preload cached 111; the table no longer holds it
    expect(store.getCached('111')).toBe('628999');
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
    expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: null });
    expect(await store.findLidsForPhone('628999')).toEqual([]);
    expect(await store.lidsForPhonesPersisted(['628999'])).toEqual({ 628999: [] });
    const scope = new ChatScopeService(store);
    expect(await scope.allows({ allowedChats: ['628999@c.us'] }, '111@lid')).toBe(false);
    expect(await scope.allows({ allowedChats: ['111@lid'] }, '628999@c.us')).toBe(false);
    expect(await scope.allows({ allowedChats: ['111@lid'] }, '111@lid')).toBe(true);
    expect(await scope.allows({ allowedChats: ['628999@c.us'] }, '628999@c.us')).toBe(true);
    expect(repo.findOne).toHaveBeenCalledWith({ where: { lid: '111' } });
  });

  it('findPhoneForLid answers from the cache when the table read fails', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628999' }]);
    const store = await newStore(repo);
    repo.findOne.mockRejectedValueOnce(new Error('connection lost'));
    expect(await store.findPhoneForLid('111@lid')).toBe('628999');
  });

  it('findPhoneForLid reads the table for a lid evicted from the LRU cache', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    try {
      // Preload keeps one row; the other is persisted but not cached, so the table must answer.
      const repo = makeFakeRepo([
        { lid: '111', phone: '628999' },
        { lid: '222', phone: '628888' },
      ]);
      const store = await newStore(repo);
      expect(await store.findPhoneForLid('111@lid')).toBe('628999');
      expect(await store.findPhoneForLid('222@lid')).toBe('628888');
    } finally {
      delete process.env.LID_MAPPING_CACHE_MAX;
    }
  });

  it('a stale cached negative never shadows a mapping the table has', async () => {
    const repo = makeFakeRepo([{ lid: '222', phone: null }]);
    const store = await newStore(repo); // this node cached a negative
    expect(store.getCached('222')).toBeNull();
    repo.rows[0].phone = '628888'; // another node has since mapped it in the table
    expect(await store.findPhoneForLid('222@lid')).toBe('628888');
    expect(await store.phonesForLidsPersisted(['222'])).toEqual({ 222: '628888' });
    expect(await store.findLidsForPhone('628888')).toEqual(['222']);
    expect(await store.lidsForPhonesPersisted(['628888'])).toEqual({ 628888: ['222'] });
  });

  it('a cached mapping another node has re-mapped answers the table row, not the cache', async () => {
    const repo = makeFakeRepo();
    const store = await newStore(repo);
    await store.remember('333', '628111'); // this node cached 333 -> 628111
    repo.rows[0].phone = '628222'; // another node has since re-mapped it in the shared table
    expect(store.getCached('333')).toBe('628111');
    expect(await store.findPhoneForLid('333@lid')).toBe('628222');
  });

  it('findPhoneForLid returns null for a lid with no persisted row', async () => {
    const repo = makeFakeRepo();
    const store = await newStore(repo);
    expect(await store.findPhoneForLid('999@lid')).toBeNull();
    expect(repo.findOne).toHaveBeenCalledWith({ where: { lid: '999' } });
  });

  it('findPhoneForLid fails soft (null) when the table read throws', async () => {
    const repo = makeFakeRepo();
    const store = await newStore(repo);
    repo.findOne.mockRejectedValueOnce(new Error('no such table'));
    expect(await store.findPhoneForLid('555@lid')).toBeNull();
  });

  it('findLidsForPhone reads the table for a lid evicted from the LRU cache', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    try {
      // Preload keeps one of the two lids; the reverse map then holds only that one, so the second
      // can only come from the table.
      const repo = makeFakeRepo([
        { lid: '111', phone: '628999' },
        { lid: '222', phone: '628999' },
      ]);
      const store = await newStore(repo);
      expect((await store.findLidsForPhone('628999')).sort()).toEqual(['111', '222']);
    } finally {
      delete process.env.LID_MAPPING_CACHE_MAX;
    }
  });

  it('findLidsForPhone reads all current persisted rows', async () => {
    const repo = makeFakeRepo([
      { lid: '111', phone: '628999' },
      { lid: '222', phone: '628999' },
    ]);
    const store = await newStore(repo);
    expect((await store.findLidsForPhone('628999')).sort()).toEqual(['111', '222']);
  });

  it('phonesForLidsPersisted reads the table for a lid evicted from the LRU cache', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    try {
      const repo = makeFakeRepo([
        { lid: '111', phone: '628999' },
        { lid: '222', phone: '628888' },
      ]);
      const store = await newStore(repo);
      expect(await store.phonesForLidsPersisted(['111', '222'])).toEqual({ 111: '628999', 222: '628888' });
    } finally {
      delete process.env.LID_MAPPING_CACHE_MAX;
    }
  });

  it('lidsForPhonesPersisted reads the table for a lid evicted from the LRU cache', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    try {
      const repo = makeFakeRepo([
        { lid: '111', phone: '628999' },
        { lid: '222', phone: '628999' },
      ]);
      const store = await newStore(repo);
      expect((await store.lidsForPhonesPersisted(['628999']))['628999'].sort()).toEqual(['111', '222']);
    } finally {
      delete process.env.LID_MAPPING_CACHE_MAX;
    }
  });

  it('batched lookups query only the requested keys', async () => {
    const repo = makeFakeRepo([
      { lid: '111', phone: '628999' },
      { lid: '222', phone: '628888' },
    ]);
    const store = await newStore(repo);
    repo.find.mockClear();
    expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: '628999' });
    expect(repo.find).toHaveBeenCalledWith({ where: { lid: In(['111']) } });
    expect(await store.lidsForPhonesPersisted(['628888'])).toEqual({ 628888: ['222'] });
    expect(repo.find).toHaveBeenCalledWith({ where: { phone: In(['628888']) } });
  });

  // An allowlist of N lids that the mirror has not seen used to cost N single-row reads ahead of the one
  // batched query, because the mirror was read through getCached, which warms every miss.
  it('phonesForLidsPersisted answers a batch of lids the mirror lacks with one query and no per-lid reads', async () => {
    process.env.LID_MAPPING_CACHE_MAX = '1';
    try {
      const lids = Array.from({ length: 300 }, (_, i) => `9${i}`);
      const repo = makeFakeRepo(lids.map(lid => ({ lid, phone: `62${lid}` })));
      const store = await newStore(repo); // the cap keeps one of the 300 resident
      repo.find.mockClear();
      repo.findOne.mockClear();

      const answer = await store.phonesForLidsPersisted(lids);

      expect(Object.keys(answer)).toHaveLength(300);
      expect(answer['9299']).toBe('629299');
      expect(repo.findOne).not.toHaveBeenCalled();
      expect(repo.find).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.LID_MAPPING_CACHE_MAX;
    }
  });

  it('batched lookups handle an empty input, a null-phone row, and a read error', async () => {
    const repo = makeFakeRepo([
      { lid: '111', phone: '628999' },
      { lid: '333', phone: null },
    ]);
    const store = await newStore(repo);
    expect(await store.phonesForLidsPersisted([])).toEqual({});
    expect(await store.lidsForPhonesPersisted([])).toEqual({});
    // The null-phone row is skipped rather than indexed under a null key.
    expect((await store.lidsForPhonesPersisted(['628999']))['628999']).toEqual(['111']);
    // A read error falls back to the cache, which the preload filled.
    repo.find.mockRejectedValueOnce(new Error('no such table'));
    expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: '628999' });
    repo.find.mockRejectedValueOnce(new Error('no such table'));
    expect(await store.lidsForPhonesPersisted(['628999'])).toEqual({ 628999: ['111'] });
    // The strict read says so instead: its caller deletes what the table does not hold.
    repo.find.mockRejectedValueOnce(new Error('no such table'));
    await expect(store.readPhonesForLids(['111'])).rejects.toThrow('no such table');
    expect(await store.readPhonesForLids(['111', '444'])).toEqual({ 111: '628999', 444: null });
  });

  it('drops a cached lid that another node has re-mapped to a different phone', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628999' }]);
    const store = await newStore(repo);
    repo.rows[0].phone = '628000'; // another node re-mapped 111; this node's cache still says 628999
    expect(store.lidsForPhone('628999')).toEqual(['111']);
    expect(await store.findLidsForPhone('628999')).toEqual([]);
    expect(await store.lidsForPhonesPersisted(['628999'])).toEqual({ 628999: [] });
    // Removing the row also removes its alias from successful reads.
    await store.remember('222', '628999');
    repo.rows.splice(
      repo.rows.findIndex(r => r.lid === '222'),
      1,
    );
    expect(await store.findLidsForPhone('628999')).toEqual([]);
  });

  it('answers the row of a lid another node has re-mapped, in every lookup', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628111' }]);
    const store = await newStore(repo);
    repo.rows[0].phone = '628222'; // another node re-mapped 111; this node's cache still says 628111

    expect(await store.findPhoneForLid('111@lid')).toBe('628222');
    expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: '628222' });
    expect(await store.findLidsForPhone('628222')).toEqual(['111']);
    expect(await store.lidsForPhonesPersisted(['628222', '628111'])).toEqual({ 628222: ['111'], 628111: [] });
  });

  it('answers no phone for a lid whose phone write has not reached the table, in every lookup', async () => {
    const repo = makeFakeRepo([
      { lid: '111', phone: '628111' },
      { lid: '444', phone: '628444' },
    ]);
    const store = await newStore(repo);
    jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});
    const none = async (lid: string, phones: string[]) => {
      expect(await store.findPhoneForLid(`${lid}@lid`)).toBeNull();
      expect(await store.phonesForLidsPersisted([lid])).toEqual({ [lid]: null });
      for (const phone of phones) expect(await store.findLidsForPhone(phone)).toEqual([]);
      expect(await store.lidsForPhonesPersisted(phones)).toEqual(Object.fromEntries(phones.map(p => [p, []])));
    };

    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('111', '628222'); // a re-map: the table still names the old phone
    await none('111', ['628111', '628222']);
    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('333', '628333'); // a first write: the table has no row
    await none('333', ['628333']);

    let land!: () => void;
    repo.upsert.mockImplementationOnce(
      (values: Partial<LidMapping>) =>
        new Promise(resolve => {
          land = () => {
            repo.rows[1] = { ...repo.rows[1], ...values };
            resolve({});
          };
        }),
    );
    const writing = store.remember('444', '628555', 'sess-1');
    await none('444', ['628444', '628555']); // still in flight
    land();
    await writing;
    await store.remember('111', '628222', 'sess-1'); // the failed re-map lands on its next report

    expect(await store.findPhoneForLid('444@lid')).toBe('628555');
    expect(await store.phonesForLidsPersisted(['111', '444'])).toEqual({ 111: '628222', 444: '628555' });
    expect(await store.lidsForPhonesPersisted(['628222', '628111'])).toEqual({ 628222: ['111'], 628111: [] });
  });

  it('authorizes a first report only once its write reaches the table', async () => {
    const repo = makeFakeRepo();
    const store = await newStore(repo);
    let land!: () => void;
    repo.upsert.mockImplementationOnce(
      (values: Partial<LidMapping>) =>
        new Promise(resolve => {
          land = () => {
            repo.rows.push(values as LidMapping);
            resolve({});
          };
        }),
    );
    const writing = store.remember('111', '628111', 'sess-1');

    expect(await store.findPhoneForLid('111@lid')).toBeNull();
    expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: null });
    expect(await store.findLidsForPhone('628111')).toEqual([]);
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: [] });
    land();
    await writing;
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
    expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: '628111' });
    expect(await store.findLidsForPhone('628111')).toEqual(['111']);
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['111'] });
  });

  it('keeps answering a phone the table holds when only another session failed to take it', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628111' }]);
    const store = await newStore(repo);
    jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});
    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('111', '628111', 'sess-2');

    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
    expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: '628111' });
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['111'] });
  });

  it('settles two overlapping writes for a lid by the phone the cache holds', async () => {
    const repo = makeFakeRepo([
      { lid: '111', phone: '628111' },
      { lid: '222', phone: '628222' },
    ]);
    const store = await newStore(repo);
    landInAnyOrder(store);
    jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});
    /** Holds the next upsert until settle(true) applies it to row i, or settle(false) fails it. */
    const held = (i: number) => {
      let settle!: (ok: boolean) => void;
      repo.upsert.mockImplementationOnce(
        (values: Partial<LidMapping>) =>
          new Promise((resolve, reject) => {
            settle = ok => {
              if (!ok) return reject(new Error('connection lost'));
              repo.rows[i] = { ...repo.rows[i], ...values };
              resolve({});
            };
          }),
      );
      return (ok: boolean) => settle(ok);
    };

    const older = held(0);
    const first = store.remember('111', '628000', 'sess-1');
    await store.remember('111', '628001', 'sess-1'); // the newer one lands first
    older(false);
    await first;
    repo.rows[0].phone = '628999'; // another node re-maps it: nothing of this node's is pending
    expect(await store.findPhoneForLid('111@lid')).toBe('628999');

    const older2 = held(1);
    const second = store.remember('222', '628000', 'sess-1');
    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('222', '628001', 'sess-1'); // the newer one fails
    older2(true);
    await second;
    expect(await store.findPhoneForLid('222@lid')).toBeNull(); // the cached 628001 is still not stored
  });

  it('answers the table again once a failed write has landed, or the table was reloaded', async () => {
    const repo = makeFakeRepo([
      { lid: '111', phone: '628111' },
      { lid: '222', phone: '628222' },
    ]);
    const store = await newStore(repo);
    jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});

    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('111', '628000', 'sess-1');
    await store.remember('111', '628000', 'sess-1'); // lands
    repo.rows[0].phone = '628999'; // another node re-maps it
    expect(await store.findPhoneForLid('111@lid')).toBe('628999');

    repo.upsert.mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('222', '628000', 'sess-1');
    await store.reload();
    repo.rows[1].phone = '628999';
    expect(await store.findPhoneForLid('222@lid')).toBe('628999');
  });

  it('findLidsForPhone falls back to the cache when the table read throws', async () => {
    const repo = makeFakeRepo([{ lid: '111', phone: '628999' }]);
    const store = await newStore(repo);
    repo.find.mockRejectedValueOnce(new Error('no such table'));
    expect(await store.findLidsForPhone('628999')).toEqual(['111']);
  });
});

describe('LidMappingStoreService: a negative result on the shared table', () => {
  // Linked sessions in `sessions` (each carries its account's phone); `gone` names one that was deleted.
  const [s1, s2, s3, s9] = ['1', '2', '3', '9'].map(n => `0000000${n}-0000-4000-8000-000000000000`);
  const gone = '0000000d-0000-4000-8000-000000000000';
  let ds: DataSource;
  let repo: Repository<LidMapping>;
  let store: LidMappingStoreService;
  let warn: jest.SpyInstance;
  let clock = 0;
  const row = (lid: string) => repo.findOne({ where: { lid } });
  /** Moves the store's clock on, past or short of the interval between two warnings about failed writes. */
  const later = (ms: number) => (clock += ms);
  const settleWarm = async () => {
    const deadline = performance.now() + 5000;
    while ((store as unknown as { pendingLookups: Set<string> }).pendingLookups.size) {
      if (performance.now() >= deadline) throw new Error('mapping lookup did not finish');
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  };

  /** Holds the next call of a repository method until `release` is called; `reached` settles on entry. */
  function hold(method: 'upsert' | 'update') {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const reached = new Promise<void>(resolve => (entered = resolve));
    const real = repo[method].bind(repo) as (...args: unknown[]) => Promise<unknown>;
    jest.spyOn(repo, method).mockImplementationOnce((async (...args: unknown[]) => {
      entered();
      await gate;
      return real(...args);
    }) as never);
    return { release, reached };
  }

  // SQLite in memory; on PostgreSQL (DATABASE_TYPE=postgres, the test-postgres job) a schema of its own, on
  // the search_path as the app sets it, since the statements differ by dialect.
  const pg = process.env.DATABASE_TYPE === 'postgres';
  const server = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
  let schema = '';
  const onServer = async (sql: string): Promise<void> => {
    const admin = await new DataSource(server).initialize();
    await admin.query(sql).finally(() => admin.destroy());
  };

  beforeEach(async () => {
    schema = '';
    const entities = [LidMapping, Session];
    if (pg) {
      schema = `lid_store_${randomUUID().replace(/-/g, '')}`;
      await onServer(`CREATE SCHEMA "${schema}"`);
    }
    ds = await new DataSource(
      pg
        ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities, synchronize: true }
        : { type: 'better-sqlite3', database: ':memory:', entities, synchronize: true },
    ).initialize();
    await ds.getRepository(Session).insert([s1, s2, s3, s9].map(id => ({ id, name: id, phone: `6290000000${id[7]}` })));
    repo = ds.getRepository(LidMapping);
    store = new LidMappingStoreService(repo);
    clock = 0;
    (store as unknown as { now: () => number }).now = () => clock;
    // A statement that fails is only logged, which would let a case pass on a write that never ran.
    warn = jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn');
    await store.onModuleInit();
  });

  afterEach(async () => {
    const activeSchema = schema;
    schema = '';
    try {
      if (ds?.isInitialized) await ds.destroy();
    } finally {
      if (pg && activeSchema) await onServer(`DROP SCHEMA IF EXISTS "${activeSchema}" CASCADE`);
    }
    if (warn) {
      expect(warn).not.toHaveBeenCalled();
      warn.mockClear();
    }
  });

  it('records a negative for a lid with no row', async () => {
    await store.remember('333', null, s1);

    expect(await row('333')).toMatchObject({ phone: null, sessionId: s1 });
    expect(await store.findPhoneForLid('333@lid')).toBeNull();
  });

  it('seeds an unknown phone without optimistically indexing a cached answer', async () => {
    const pending = store.rememberIfUnknown('111', '628111', s1);
    expect(store.getCached('111')).toBeUndefined();
    await expect(pending).resolves.toBe(true);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
    expect(await store.findLidsForPhone('628111')).toEqual([]);
    const restarted = new LidMappingStoreService(repo);
    await restarted.onModuleInit();
    expect(restarted.getCached('111')).toBe('628111');
    expect(await restarted.findPhoneForLid('111@lid')).toBeNull();
  });

  it.each(['preload', 'warm', 'revoked'] as const)(
    'does not count a display-only owner as an actual reporter after %s',
    async mode => {
      if (mode === 'revoked') {
        await store.remember('111', '628111', s1);
        await store.rememberIfUnknown('111', '628222', s3);
      } else await store.rememberIfUnknown('111', '628111', s1);
      if (mode === 'preload') await store.reload();
      else if (mode === 'warm') {
        store.getCached('111');
        await settleWarm();
      }
      await store.remember('111', '628111', s2);
      await repo.update({ lid: '111' }, { updatedAt: new Date('2020-01-01T00:00:00Z') });
      await store.remember('111', '628111', s1);
      expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1, isReported: true });
      expect((await row('111'))!.updatedAt.getTime()).toBeGreaterThan(Date.parse('2020-01-01T00:00:00Z'));
    },
  );

  it('applies a successful actual negative even when a cached lookup completes before its acknowledgment', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628111', s1);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const update = repo.update.bind(repo);
    jest.spyOn(repo, 'update').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      entered();
      await gate;
      return result;
    });
    const negative = store.remember('111', null, s1);
    await reached;
    await store.rememberIfUnknown('111', '628111', s2);
    release();
    await expect(negative).resolves.toBe(true);
    expect(store.resolveLid('111@lid')).toBeNull();
    await settleWarm();
    jest.spyOn(repo, 'findOne').mockRejectedValue(new Error('connection lost'));
    jest.spyOn(repo, 'find').mockRejectedValue(new Error('connection lost'));
    await noAlias(store);
    warn.mockClear();
  });

  it.each(['628222', null])('does not seed over a stored %s or change its mirror or owner', async phone => {
    await store.remember('111', phone, s2);
    await store.reload();
    await expect(store.rememberIfUnknown('111', '628111', s1)).resolves.toBe(true);
    expect(await row('111')).toMatchObject({ phone, sessionId: s2 });
    expect(store.getCached('111')).toBe(phone);
    expect(store.lidsForPhone('628111')).toEqual([]);
    if (phone) {
      await store.remember('111', phone, s1);
      expect(await row('111')).toMatchObject({ phone, sessionId: s1 });
    }
  });

  it('keeps a phone stored by a peer while a cached seed waits to execute', async () => {
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    const builder = repo.createQueryBuilder().insert().values({});
    const execute = builder.execute.bind(builder);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    jest.spyOn(builder, 'execute').mockImplementation(async () => {
      await gate;
      return execute();
    });
    const create = jest.spyOn(repo, 'createQueryBuilder').mockReturnValueOnce(builder as never);
    const pending = store.rememberIfUnknown('111', '628111', s1);
    await peer.remember('111', '628222', s2);
    release();
    await expect(pending).resolves.toBe(true);
    create.mockRestore();
    expect(await row('111')).toMatchObject({ phone: '628222', sessionId: s2 });
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
  });

  it('does not clear a failed actual replacement when a cached seed is ignored', async () => {
    await store.remember('111', '628111', s1);
    const fail = jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', '628222', s1)).resolves.toBe(false);
    fail.mockRestore();
    warn.mockClear();
    await expect(store.rememberIfUnknown('111', '628111', s1)).resolves.toBe(true);
    expect(store.getCached('111')).toBe('628222');
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
  });

  it('retries every failed cached seed and limits only warnings', async () => {
    const builder = repo.createQueryBuilder().insert().values({});
    const execute = jest.spyOn(builder, 'execute').mockRejectedValue(new Error('connection lost'));
    const create = jest.spyOn(repo, 'createQueryBuilder').mockReturnValue(builder as never);
    for (let i = 0; i < 1000; i++) await expect(store.rememberIfUnknown('111', '628111', s1)).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1000);
    expect(warn).toHaveBeenCalledTimes(1);
    later(60_000);
    await expect(store.rememberIfUnknown('111', '628111', s1)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect((warn.mock.calls as Array<[string]>)[1][0]).toContain('999 more failed');
    create.mockRestore();
    execute.mockRestore();
    warn.mockClear();
    await expect(store.rememberIfUnknown('111', '628111', s1)).resolves.toBe(true);
    expect(await row('111')).toMatchObject({ phone: '628111' });
  });

  it('does not keep an old read absence after a cached seed commits', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const read = jest.spyOn(repo, 'findOne').mockImplementationOnce(async () => {
      await gate;
      return null;
    });
    expect(store.getCached('111')).toBeUndefined();
    await store.rememberIfUnknown('111', '628111', s1);
    release();
    await settleWarm();
    expect(store.getCached('111')).toBeUndefined();
    await settleWarm();
    expect(store.getCached('111')).toBe('628111');
    read.mockRestore();
  });

  it('warms a cached seed after remembering that the table had no row', async () => {
    expect(store.getCached('111')).toBeUndefined();
    await settleWarm();
    await store.rememberIfUnknown('111', '628111', s1);
    expect(store.getCached('111')).toBeUndefined();
    await settleWarm();
    expect(store.getCached('111')).toBe('628111');
  });

  it('does not remember a missing row read while a cached seed waits to execute', async () => {
    const builder = repo.createQueryBuilder().insert().values({});
    const execute = builder.execute.bind(builder);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    jest.spyOn(builder, 'execute').mockImplementation(async () => {
      await gate;
      return execute();
    });
    const create = jest.spyOn(repo, 'createQueryBuilder').mockReturnValueOnce(builder as never);
    const pending = store.rememberIfUnknown('111', '628111', s1);
    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => (releaseRead = resolve));
    const read = jest.spyOn(repo, 'findOne').mockImplementationOnce(async () => {
      await readGate;
      return null;
    });
    expect(store.getCached('111')).toBeUndefined();
    release();
    await pending;
    releaseRead();
    await settleWarm();
    create.mockRestore();
    read.mockRestore();
    expect(store.getCached('111')).toBeUndefined();
    await settleWarm();
    expect(store.getCached('111')).toBe('628111');
  });

  it('keeps the actual failed-phone veto when a cached seed cannot fit beside it', async () => {
    const previous = process.env.LID_MAPPING_CACHE_MAX;
    process.env.LID_MAPPING_CACHE_MAX = '1';
    try {
      const limited = new LidMappingStoreService(repo);
      await limited.onModuleInit();
      await limited.remember('111', '628111', s1);
      const failure = jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
      const limitedWarn = jest.spyOn((limited as unknown as { logger: { warn: () => void } }).logger, 'warn');
      await expect(limited.remember('111', '628222', s1)).resolves.toBe(false);
      failure.mockRestore();
      limitedWarn.mockRestore();
      await limited.rememberIfUnknown('222', '628333', s2);
      await limited.rememberIfUnknown('111', '628111', s2);
      expect(limited.getCached('111')).toBe('628222');
      expect(await limited.findPhoneForLid('111@lid')).toBeNull();
      expect(await limited.findLidsForPhone('628111')).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = previous;
    }
  });

  const noAlias = async (node: LidMappingStoreService, lid = '111', phone = '628111') => {
    expect(await node.findPhoneForLid(`${lid}@lid`)).toBeNull();
    expect(await node.findLidsForPhone(phone)).toEqual([]);
    expect(await node.phonesForLidsPersisted([lid])).toEqual({ [lid]: null });
    expect(await node.lidsForPhonesPersisted([phone])).toEqual({ [phone]: [] });
    const fence = new ChatScopeService(node);
    expect(await fence.allows({ allowedChats: [`${phone}@c.us`] }, `${lid}@lid`)).toBe(false);
    expect(await fence.allows({ allowedChats: [`${lid}@lid`] }, `${phone}@c.us`)).toBe(false);
    expect((await fence.scopeForFilter({ allowedChats: [`${phone}@c.us`] }))!.allowed.has(`${lid}@lid`)).toBe(false);
    expect((await fence.scopeForFilter({ allowedChats: [`${lid}@lid`] }))!.allowed.has(`${phone}@c.us`)).toBe(false);
    expect(await fence.candidatesFor(`${lid}@lid`)).not.toContain(`${phone}@c.us`);
    expect(await fence.candidatesFor(`${phone}@c.us`)).not.toContain(`${lid}@lid`);
    expect(await fence.allows({ allowedChats: [`${lid}@lid`] }, `${lid}@lid`)).toBe(true);
  };

  it('keeps a cached seed for display without authorizing aliases, including after restart and owner release', async () => {
    await store.rememberIfUnknown('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', isReported: false });
    await store.reload();
    expect(store.getCached('111')).toBe('628111');
    await noAlias(store);
    await store.releaseSession(s1);
    expect(await row('111')).toMatchObject({ sessionId: null, isReported: false });
    const restarted = new LidMappingStoreService(repo);
    await restarted.onModuleInit();
    expect(restarted.getCached('111')).toBe('628111');
    expect(restarted.resolveLid('111@lid')).toBeNull();
    expect(restarted.lidsForPhone('628111')).toEqual([]);
    await noAlias(restarted);
  });

  it('upgrades an actual report of the same cached seed instead of skipping its write', async () => {
    await store.rememberIfUnknown('111', '628111', s1);
    await store.reload();
    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', isReported: true });
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
  });

  it('revokes a conflicting lookup without replacing the stored phone, then accepts an actual same-phone report', async () => {
    await store.remember('111', '628111', s1);
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.rememberIfUnknown('111', '628222', s2);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1, isReported: false });
    await noAlias(store);
    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1, isReported: true });
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
  });

  it('preserves a loaded unchanged negative owner and timestamp while checking the shared row', async () => {
    await store.remember('111', null, s1);
    await store.reload();
    const original = await row('111');
    const writes = jest.spyOn(repo, 'update');
    for (let i = 0; i < 10; i++) await store.remember('111', null, s2);
    expect(writes).toHaveBeenCalledTimes(10);
    expect(await row('111')).toEqual(original);
  });

  it('rechecks a loaded negative after a peer mapped the lid and its owner logged out', async () => {
    await store.remember('111', null, s1);
    await store.reload();
    expect(store.getCached('111')).toBeNull();
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628111', s2);
    await ds.getRepository(Session).update(s2, { phone: null });
    await store.remember('111', null, s1);
    expect(await row('111')).toMatchObject({ phone: null, sessionId: s1 });
    await noAlias(store);
    await noAlias(peer);
  });

  it('takes ownership when a local conflicting lookup made the previous report untrusted', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('111', '628111', s2);
    await store.rememberIfUnknown('111', '628222', s3);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2, isReported: false });
    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1, isReported: true });
  });

  it('checks repeated actual reports without changing an unchanged owner or timestamp', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('111', '628111', s2);
    const original = await row('111');
    await ds.query('CREATE TABLE mapping_updates (n integer NOT NULL)');
    await ds.query('INSERT INTO mapping_updates VALUES (0)');
    if (pg) {
      await ds.query(
        `CREATE FUNCTION count_mapping_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE mapping_updates SET n = n + 1; RETURN NEW; END $$`,
      );
      await ds.query(
        'CREATE TRIGGER mapping_update AFTER UPDATE ON lid_mappings FOR EACH ROW EXECUTE FUNCTION count_mapping_update()',
      );
    } else {
      await ds.query(
        'CREATE TRIGGER mapping_update AFTER UPDATE ON lid_mappings BEGIN UPDATE mapping_updates SET n = n + 1; END',
      );
    }
    const query = jest.spyOn(repo, 'query');
    const upsert = jest.spyOn(repo, 'upsert');
    for (let i = 0; i < 1000; i++) await expect(store.remember('111', '628111', i % 2 ? s1 : s2)).resolves.toBe(true);
    expect(query).toHaveBeenCalledTimes(1000);
    expect(upsert).not.toHaveBeenCalled();
    expect(await row('111')).toEqual(original);
    expect(await ds.query('SELECT n FROM mapping_updates')).toEqual([{ n: 0 }]);
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.rememberIfUnknown('111', '628222', s3);
    await store.remember('111', '628111', s1);
    expect(await row('111')).toEqual(original);
    expect(await ds.query('SELECT n FROM mapping_updates')).toEqual([{ n: 2 }]);
  });

  it('stores the latest actual phone report even when this node counted the same phone before a peer changed it', async () => {
    await store.remember('111', '628111', s1);
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628222', s2);
    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1, isReported: true });
  });

  it('preserves a same-phone peer owner after a repeated report fails and recovers', async () => {
    await store.remember('111', '628111', s1);
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628111', s2);
    await repo.update({ lid: '111' }, { updatedAt: new Date('2020-01-01T00:00:00Z') });
    const original = await row('111');
    jest.spyOn(repo, 'query').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', '628111', s1)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    await expect(store.remember('111', '628111', s1)).resolves.toBe(true);
    expect(await row('111')).toEqual(original);
    await store.remember('111', null, s1);
    expect(await row('111')).toEqual(original);
  });

  it('counts a reporter only after its first phone write succeeds', async () => {
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', '628111', s1)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628111', s2);
    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1, isReported: true });
  });

  it.each(['628111', '628222'])(
    'keeps a newer successful report counted when an older %s write fails late',
    async oldPhone => {
      landInAnyOrder(store);
      let reject!: (err: Error) => void;
      jest.spyOn(repo, 'upsert').mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      );
      const older = store.remember('111', oldPhone, s1);
      await store.remember('111', '628111', s1);
      const peer = new LidMappingStoreService(repo);
      await peer.onModuleInit();
      await peer.remember('111', '628111', s2);
      await repo.update({ lid: '111' }, { updatedAt: new Date('2020-01-01T00:00:00Z') });
      const original = await row('111');
      reject(new Error('connection lost'));
      await expect(older).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();
      await expect(store.remember('111', '628111', s1)).resolves.toBe(true);
      expect(await row('111')).toEqual(original);
    },
  );

  it('does not count an old successful phone report after the cache changes away and back', async () => {
    landInAnyOrder(store);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const upsert = repo.upsert.bind(repo);
    jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args) => {
      const result = await upsert(...args);
      entered();
      await gate;
      return result;
    });
    const older = store.remember('111', '628111', s1);
    await reached;
    await store.remember('111', '628222', s2);
    await store.remember('111', '628111', s2);
    release();
    await expect(older).resolves.toBe(true);
    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1, isReported: true });
  });

  it('counts overlapping successful reports of one phone without changing the later owner', async () => {
    landInAnyOrder(store);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const upsert = repo.upsert.bind(repo);
    jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args) => {
      const result = await upsert(...args);
      entered();
      await gate;
      return result;
    });
    const older = store.remember('111', '628111', s1);
    await reached;
    await store.remember('111', '628111', s2);
    await repo.update({ lid: '111' }, { updatedAt: new Date('2020-01-01T00:00:00Z') });
    const original = await row('111');
    release();
    await expect(older).resolves.toBe(true);
    await store.remember('111', '628111', s1);
    expect(await row('111')).toEqual(original);
  });

  it.each([
    ['positive', true],
    ['negative', true],
    ['positive', false],
    ['negative', false],
  ] as const)(
    'keeps a newer phone failure veto after an older %s acknowledgment (changed phone: %s)',
    async (kind, changed) => {
      landInAnyOrder(store);
      if (kind === 'negative') await store.remember('111', '628111', s1);
      let release!: () => void;
      let entered!: () => void;
      const reached = new Promise<void>(resolve => {
        entered = resolve;
      });
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const method = kind === 'positive' ? 'upsert' : 'update';
      const execute = repo[method].bind(repo) as (...args: unknown[]) => Promise<unknown>;
      jest.spyOn(repo, method).mockImplementationOnce((async (...args: unknown[]) => {
        const result = await execute(...args);
        entered();
        await gate;
        return result;
      }) as never);
      const older = store.remember('111', kind === 'positive' ? '628111' : null, s1);
      await reached;
      if (changed) await store.remember('111', '628222', s2);
      if (kind === 'negative' && !changed)
        jest.spyOn(repo, 'query').mockRejectedValueOnce(new Error('connection lost'));
      else jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.remember('111', '628111', s1)).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();
      if (!changed) {
        const peer = new LidMappingStoreService(repo);
        await peer.onModuleInit();
        await peer.remember('111', '628222', s2);
      }
      await noAlias(store, '111', '628111');
      await noAlias(store, '111', '628222');
      release();
      await expect(older).resolves.toBe(true);
      expect(await row('111')).toMatchObject({ phone: '628222', sessionId: s2, isReported: true });
      await noAlias(store, '111', '628111');
      await noAlias(store, '111', '628222');
      await store.remember('111', '628111', s1);
      expect(await store.findPhoneForLid('111@lid')).toBe('628111');
    },
  );

  it.each([true, false])(
    'does not install an old phone failure veto after a newer report succeeds (changed phone: %s)',
    async changed => {
      landInAnyOrder(store);
      let reject!: (err: Error) => void;
      jest.spyOn(repo, 'upsert').mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      );
      const older = store.remember('111', '628111', s1);
      if (changed) await store.remember('111', '628222', s2);
      await store.remember('111', '628111', s2);
      reject(new Error('connection lost'));
      await expect(older).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();
      const peer = new LidMappingStoreService(repo);
      await peer.onModuleInit();
      await peer.remember('111', '628222', s3);
      expect(await store.findPhoneForLid('111@lid')).toBe('628222');
      expect(await store.phonesForLidsPersisted(['111'])).toEqual({ 111: '628222' });
      expect(await store.findLidsForPhone('628222')).toEqual(['111']);
      expect(await store.lidsForPhonesPersisted(['628222'])).toEqual({ 628222: ['111'] });
      expect(await new ChatScopeService(store).allows({ allowedChats: ['628222@c.us'] }, '111@lid')).toBe(true);
    },
  );

  it('vetoes a failed conflict revocation locally and retries it without a hold', async () => {
    await store.remember('111', '628111', s1);
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    const failed = jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.rememberIfUnknown('111', '628222', s2)).resolves.toBe(false);
    failed.mockRestore();
    expect(await row('111')).toMatchObject({ phone: '628111', isReported: true });
    await noAlias(store);
    expect(await peer.findPhoneForLid('111@lid')).toBe('628111');
    warn.mockClear();
    await expect(store.rememberIfUnknown('111', '628222', s2)).resolves.toBe(true);
    await noAlias(peer);
    const restarted = new LidMappingStoreService(repo);
    await restarted.onModuleInit();
    await noAlias(restarted);
  });

  it('keeps a failed cached contradiction veto when an older actual report is acknowledged', async () => {
    landInAnyOrder(store);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const upsert = repo.upsert.bind(repo);
    jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args) => {
      const result = await upsert(...args);
      entered();
      await gate;
      return result;
    });
    const older = store.remember('111', '628111', s1);
    await reached;
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.rememberIfUnknown('111', '628222', s2)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    release();
    await expect(older).resolves.toBe(true);
    await noAlias(store);
    await store.remember('111', '628111', s1);
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
  });

  it.each([true, false])(
    'does not replay old actual trust after cached answers change away and back (revocation fails: %s)',
    async fails => {
      landInAnyOrder(store);
      let release!: () => void;
      let entered!: () => void;
      const reached = new Promise<void>(resolve => {
        entered = resolve;
      });
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const upsert = repo.upsert.bind(repo);
      jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args) => {
        const result = await upsert(...args);
        entered();
        await gate;
        return result;
      });
      const older = store.remember('111', '628111', s1);
      await reached;
      if (fails) jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.rememberIfUnknown('111', '628222', s2)).resolves.toBe(!fails);
      expect(warn).toHaveBeenCalledTimes(fails ? 1 : 0);
      warn.mockClear();
      await store.rememberIfUnknown('111', '628111', s2);
      release();
      await expect(older).resolves.toBe(true);
      await noAlias(store);
      jest.spyOn(repo, 'findOne').mockRejectedValue(new Error('connection lost'));
      jest.spyOn(repo, 'find').mockRejectedValue(new Error('connection lost'));
      await noAlias(store);
      warn.mockClear();
      jest.restoreAllMocks();
      await store.remember('111', '628111', s1);
      expect(await store.findPhoneForLid('111@lid')).toBe('628111');
    },
  );

  it('keeps an uncertain replacement veto when a newer actual negative also fails', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628111', s1);
    let reject!: (err: Error) => void;
    jest.spyOn(repo, 'upsert').mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const replacing = store.remember('111', '628222', s1);
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', null, s1)).resolves.toBe(false);
    reject(new Error('connection lost'));
    await expect(replacing).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    await noAlias(store, '111', '628111');
    await noAlias(store, '111', '628222');
  });

  it('keeps a pending replacement uncertain through two overlapping failed negatives', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628111', s1);
    let failPositive!: (err: Error) => void;
    let failNegative!: (err: Error) => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    jest.spyOn(repo, 'upsert').mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          failPositive = fail;
        }),
    );
    const positive = store.remember('111', '628222', s1);
    jest.spyOn(repo, 'update').mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          failNegative = fail;
          entered();
        }),
    );
    const first = store.remember('111', null, s1);
    await reached;
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', null, s1)).resolves.toBe(false);
    failNegative(new Error('connection lost'));
    await expect(first).resolves.toBe(false);
    failPositive(new Error('connection lost'));
    await expect(positive).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    await noAlias(store, '111', '628111');
    await noAlias(store, '111', '628222');
  });

  it('does not accept a cached old phone when the actual replacement write fails after its lookup', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628111', s1);
    let reject!: (err: Error) => void;
    jest.spyOn(repo, 'upsert').mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const positive = store.remember('111', '628222', s1);
    await store.rememberIfUnknown('111', '628111', s2);
    reject(new Error('connection lost'));
    await expect(positive).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    await noAlias(store, '111', '628111');
    await noAlias(store, '111', '628222');
  });

  it('accepts an actual retry that commits after a consistent cached lookup revokes the older stored phone', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628222', s1);
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', '628111', s1)).resolves.toBe(false);
    warn.mockClear();
    const paused = hold('upsert');
    const actual = store.remember('111', '628111', s1);
    await paused.reached;
    await store.rememberIfUnknown('111', '628111', s2);
    expect(await row('111')).toMatchObject({ phone: '628222', isReported: false });
    paused.release();
    await expect(actual).resolves.toBe(true);
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
    expect(store.resolveLid('111@lid')).toBe('628111');
  });

  it('does not restore a stale mirror when a peer report and cached revocation follow the actual SQL commit', async () => {
    landInAnyOrder(store);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const upsert = repo.upsert.bind(repo);
    jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args) => {
      const result = await upsert(...args);
      entered();
      await gate;
      return result;
    });
    const actual = store.remember('111', '628111', s1);
    await reached;
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628222', s2);
    await store.rememberIfUnknown('111', '628111', s1);
    release();
    await expect(actual).resolves.toBe(true);
    await noAlias(store);
    jest.spyOn(repo, 'findOne').mockRejectedValue(new Error('connection lost'));
    jest.spyOn(repo, 'find').mockRejectedValue(new Error('connection lost'));
    await noAlias(store);
    warn.mockClear();
  });

  it('does not restore trust from a row read that predates a newer cached revocation', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628222', s1);
    const paused = hold('upsert');
    const actual = store.remember('111', '628111', s1);
    await paused.reached;
    await store.rememberIfUnknown('111', '628111', s2);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const findOne = repo.findOne.bind(repo);
    jest.spyOn(repo, 'findOne').mockImplementationOnce(async (...args) => {
      const result = await findOne(...args);
      entered();
      await gate;
      return result;
    });
    paused.release();
    await reached;
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628222', s2);
    await store.rememberIfUnknown('111', '628111', s1);
    release();
    await expect(actual).resolves.toBe(true);
    await noAlias(store);
    jest.spyOn(repo, 'findOne').mockRejectedValue(new Error('connection lost'));
    jest.spyOn(repo, 'find').mockRejectedValue(new Error('connection lost'));
    await noAlias(store);
    warn.mockClear();
  });

  it('keeps a newly reported phone trusted after an older cached revocation acknowledgment', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628111', s1);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const update = repo.update.bind(repo);
    jest.spyOn(repo, 'update').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      entered();
      await gate;
      return result;
    });
    const older = store.rememberIfUnknown('111', '628222', s2);
    await reached;
    await store.remember('111', '628111', s1);
    release();
    await expect(older).resolves.toBe(true);
    expect(store.resolveLid('111@lid')).toBe('628111');
    jest.spyOn(repo, 'findOne').mockRejectedValueOnce(new Error('connection lost'));
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
  });

  it('keeps a failed actual replacement veto when a concurrent same-phone cached lookup also fails', async () => {
    landInAnyOrder(store);
    await store.remember('111', '628111', s1);
    let reject!: (err: Error) => void;
    jest.spyOn(repo, 'upsert').mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const actual = store.remember('111', '628222', s1);
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.rememberIfUnknown('111', '628222', s2)).resolves.toBe(false);
    reject(new Error('connection lost'));
    await expect(actual).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    await noAlias(store, '111', '628111');
    await noAlias(store, '111', '628222');
  });

  it.each([true, false])(
    'accepts a successful actual retry alongside a consistent cached lookup (lookup fails: %s)',
    async fails => {
      landInAnyOrder(store);
      await store.remember('111', '628111', s1);
      jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.remember('111', '628222', s1)).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();
      let release!: () => void;
      let entered!: () => void;
      const reached = new Promise<void>(resolve => {
        entered = resolve;
      });
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const upsert = repo.upsert.bind(repo);
      jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args) => {
        const result = await upsert(...args);
        entered();
        await gate;
        return result;
      });
      const actual = store.remember('111', '628222', s1);
      await reached;
      if (fails) {
        later(60_000);
        jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
      }
      await expect(store.rememberIfUnknown('111', '628222', s2)).resolves.toBe(!fails);
      expect(warn).toHaveBeenCalledTimes(fails ? 1 : 0);
      warn.mockClear();
      release();
      await expect(actual).resolves.toBe(true);
      expect(store.resolveLid('111@lid')).toBe('628222');
      expect(await store.findPhoneForLid('111@lid')).toBe('628222');
      expect(await store.findLidsForPhone('628222')).toEqual(['111']);
      expect(await new ChatScopeService(store).allows({ allowedChats: ['628222@c.us'] }, '111@lid')).toBe(true);
    },
  );

  it.each(['negative', 'seed'] as const)('keeps a reloaded phone after an old %s write acknowledgment', async kind => {
    await store.remember('111', '628111', s1);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const update = repo.update.bind(repo);
    jest.spyOn(repo, 'update').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      entered();
      await gate;
      return result;
    });
    const older = kind === 'negative' ? store.remember('111', null, s1) : store.rememberIfUnknown('111', '628333', s2);
    await reached;
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628222', s2);
    await store.reload();
    release();
    await expect(older).resolves.toBe(true);
    // The reload cannot tell whether the write under way had reached the table when it read, so it left the lid
    // uncached; the read after the write settled warms it from the table, and the old acknowledgment changed nothing.
    expect(store.getCached('111')).toBeUndefined();
    const deadline = performance.now() + 5000;
    while (store.getCached('111') === undefined) {
      if (performance.now() >= deadline) throw new Error('the lid was not warmed from the table');
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    expect(store.resolveLid('111@lid')).toBe('628222');
    expect(await store.findPhoneForLid('111@lid')).toBe('628222');
  });

  it.each(['628222', '628333'])(
    'tests the current phone atomically when a lookup waits and %s is reported',
    async phone => {
      await store.remember('111', '628111', s1);
      const peer = new LidMappingStoreService(repo);
      await peer.onModuleInit();
      const paused = hold('update');
      const lookup = store.rememberIfUnknown('111', '628222', s2);
      await paused.reached;
      await peer.remember('111', phone, s2);
      paused.release();
      await expect(lookup).resolves.toBe(true);
      expect(await row('111')).toMatchObject({ phone, isReported: phone === '628222' });
      await peer.remember('111', phone, s2);
      expect(await row('111')).toMatchObject({ phone, isReported: true });
    },
  );

  it('keeps cache-only alias refusal independent of host clock steps and restart', async () => {
    await store.rememberIfUnknown('111', '628111', s1);
    await store.reload();
    const hostClock = jest.spyOn(Date, 'now');
    try {
      for (const wall of [Date.parse('2020-01-01T00:00:00Z'), Date.parse('2099-01-01T00:00:00Z')]) {
        hostClock.mockReturnValue(wall);
        await noAlias(store);
        const restarted = new LidMappingStoreService(repo);
        await restarted.onModuleInit();
        await noAlias(restarted);
      }
    } finally {
      hostClock.mockRestore();
    }
  });

  it('refuses an unreported mirror fallback when its persisted row cannot be read', async () => {
    await store.rememberIfUnknown('111', '628111', s1);
    await store.reload();
    const one = jest.spyOn(repo, 'findOne').mockRejectedValue(new Error('connection lost'));
    const many = jest.spyOn(repo, 'find').mockRejectedValue(new Error('connection lost'));
    await noAlias(store);
    one.mockRestore();
    many.mockRestore();
    warn.mockClear();
  });

  it('refuses an unreported mirror when its stored row has been removed', async () => {
    await store.rememberIfUnknown('111', '628111', s1);
    await store.reload();
    await repo.delete({ lid: '111' });
    await noAlias(store);
    expect(store.getCached('111')).toBe('628111');
  });

  it('replaces a peer-revoked different phone when an actual phone is reported again', async () => {
    await store.remember('111', '628111', s1);
    const peer = new LidMappingStoreService(repo);
    await peer.onModuleInit();
    await peer.remember('111', '628222', s2);
    await peer.rememberIfUnknown('111', '628333', s2);
    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', isReported: true });
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
  });

  it('bounds origin metadata with the display mirror', async () => {
    const previous = process.env.LID_MAPPING_CACHE_MAX;
    process.env.LID_MAPPING_CACHE_MAX = '1';
    try {
      store = new LidMappingStoreService(repo);
      await store.onModuleInit();
      for (let i = 0; i < 20; i++) {
        await store.rememberIfUnknown(String(i), `628${i}`, s1);
        store.getCached(String(i));
        await settleWarm();
      }
      expect((store as unknown as { unreported: Set<string> }).unreported.size).toBe(1);
      expect((store as unknown as { unreported: Set<string> }).unreported.has('19')).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = previous;
    }
  });

  it('leaves the phone another session stored, in the table and in the cache', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('111', null, s2);

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
    expect(store.getCached('111')).toBe('628111');
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['111'] });
  });

  it('clears the phone when the session that stored it answers no phone (#1058)', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('111', null, s1);

    expect(await row('111')).toMatchObject({ phone: null, sessionId: s1 });
    expect(store.lidsForPhone('628111')).toEqual([]);
    expect(store.getCached('111')).not.toBe('628111');
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
  });

  it('clears a phone that no session owns', async () => {
    await repo.save({ lid: '111', phone: '628111', sessionId: null });
    await store.reload();

    await store.remember('111', null, s2);

    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
  });

  it('clears a phone stored by a session that no longer exists', async () => {
    await repo.save({ lid: '111', phone: '628111', sessionId: gone });
    await store.reload();

    await store.remember('111', null, s2);

    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
    expect(store.lidsForPhone('628111')).toEqual([]);
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
  });

  it('clears a phone stored by a session that has since logged out', async () => {
    await store.remember('111', '628111', s1);
    await ds.getRepository(Session).update({ id: s1 }, { phone: null }); // logout, or WhatsApp unlinked it

    await store.remember('111', null, s2);

    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
  });

  it('keeps it again once that session is linked again', async () => {
    await store.remember('111', '628111', s1);
    await ds.getRepository(Session).update({ id: s1 }, { phone: null });
    await ds.getRepository(Session).update({ id: s1 }, { phone: '629000000001' });

    await store.remember('111', null, s2);

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
  });

  it('touches no other lid, whichever branch would let the negative replace that row', async () => {
    const stamp = new Date('2020-01-01T00:00:00.000Z');
    const others = [
      { lid: '222', phone: '628222', sessionId: null }, // no owner
      { lid: '444', phone: null, sessionId: s3 }, // holds no phone
      { lid: '555', phone: '628555', sessionId: gone }, // owned by a deleted session
      { lid: '777', phone: '628777', sessionId: s9 }, // owned by a session that logged out
      { lid: '666', phone: '628666', sessionId: s2 }, // owned by the session answering
    ];
    await repo.insert([
      { lid: '111', phone: '628111', sessionId: s2, updatedAt: stamp, isReported: true },
      ...others.map(o => ({ ...o, updatedAt: stamp, isReported: true })),
    ]);
    await ds.getRepository(Session).update({ id: s9 }, { phone: null });
    await store.reload();

    await store.remember('111', null, s2);

    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
    for (const other of others) expect(await row(other.lid)).toEqual({ ...other, updatedAt: stamp, isReported: true });
  });

  it('drops a phone cached here once the table holds none, whichever session cleared it', async () => {
    await store.remember('111', '628111', s1);
    await repo.update({ lid: '111' }, { phone: null }); // s1 answered no phone on another node

    await store.remember('111', null, s2);

    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
    expect(store.lidsForPhone('628111')).toEqual([]);
  });

  it('lets a later session clear a phone once the session that stored it is released', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('222', '628222', s9);
    const stamp = new Date('2020-01-01T00:00:00.000Z');
    await repo.update({ lid: '111' }, { updatedAt: stamp });

    await store.releaseSession(s1);

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: null, updatedAt: stamp });
    expect(await row('222')).toMatchObject({ phone: '628222', sessionId: s9 });
    await store.remember('111', null, s2);
    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
  });

  it('releaseSession never throws', async () => {
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));

    await expect(store.releaseSession(s1)).resolves.toBeUndefined();
    warn.mockClear();
  });

  it('gives a released row back to a session that reported its phone before, on its next report', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('111', '628111', s2);
    await ds.getRepository(Session).delete({ id: s2 });
    await store.releaseSession(s2);

    await store.remember('111', '628111', s1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
    await store.remember('111', null, s3);

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
    expect(await store.findPhoneForLid('111@lid')).toBe('628111');
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['111'] });
  });

  it('does so when the release could not write the table as well', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('111', '628111', s2);
    await ds.getRepository(Session).delete({ id: s2 });
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await store.releaseSession(s2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();

    await store.remember('111', '628111', s1);
    await store.remember('111', null, s3);

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
  });

  it('a phone from any session still replaces the row', async () => {
    await store.remember('111', null, s1);
    await store.remember('111', '628111', s2);
    await store.remember('111', '628222', s3);

    expect(await row('111')).toMatchObject({ phone: '628222', sessionId: s3 });
  });

  it('gives the row to a second session that reports the same phone, so the first one no longer clears it', async () => {
    await store.remember('111', '628111', s1);
    await store.remember('111', '628111', s2);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });

    await store.remember('111', null, s1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });
    expect(store.getCached('111')).toBe('628111');

    await store.remember('111', null, s2);
    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
  });

  it('writes a phone each session keeps reporting once, not once per report', async () => {
    const upsert = jest.spyOn(repo, 'upsert');
    for (let i = 0; i < 50; i++) {
      await store.remember('111', '628111', s1);
      await store.remember('111', '628111', s2);
    }

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });
  });

  it('forgets who reported a phone once the phone changes or is cleared', async () => {
    const seenBy = (store as unknown as { seenBy: Map<string, Set<string>> }).seenBy;
    await store.remember('111', '628111', s1);
    await store.remember('111', '628111', s2);
    await store.remember('111', '628222', s3);
    await store.remember('111', '628222', s1); // s1 reported the old phone, not this one

    expect(await row('111')).toMatchObject({ phone: '628222', sessionId: s1 });
    await store.remember('111', null, s1);
    expect(seenBy.has('111')).toBe(false);
  });

  it('knows the owner of a row it loaded, so only another session reporting the phone writes', async () => {
    await repo.insert({ lid: '111', phone: '628111', sessionId: s1, isReported: true });
    await store.reload();
    const upsert = jest.spyOn(repo, 'upsert');

    await store.remember('111', '628111', s1);
    expect(upsert).not.toHaveBeenCalled();
    await store.remember('111', '628111', s2);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });
  });

  it('knows the owner of a row it warms on a miss as well', async () => {
    await repo.insert({ lid: '111', phone: '628111', sessionId: s1, isReported: true }); // stored after this node loaded the table
    for (let i = 0; i < 100 && store.getCached('111') === undefined; i++) await new Promise(r => setTimeout(r, 5));
    const upsert = jest.spyOn(repo, 'upsert');

    await store.remember('111', '628111', s1);
    expect(upsert).not.toHaveBeenCalled();
    await store.remember('111', '628111', s2);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('takes the row on the next report when taking it failed to write', async () => {
    await store.remember('111', '628111', s1);
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', '628111', s2)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });

    await store.remember('111', '628111', s2);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });
    await store.remember('111', null, s1);

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });
  });

  it('writes a new phone on the next report when its first write failed', async () => {
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('111', '628111', s1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    expect(await row('111')).toBeNull();

    await store.remember('111', '628111', s1);

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
  });

  it('writes a changed phone on its next report after the write failed, whichever node stored the old one', async () => {
    const other = new LidMappingStoreService(repo); // another node on the same table
    await other.onModuleInit();
    await other.remember('111', '628111', s2);
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', '628222', s1)).resolves.toBe(false); // the contact's new number
    warn.mockClear();

    await expect(store.remember('111', '628222', s1)).resolves.toBe(true);

    expect(await row('111')).toMatchObject({ phone: '628222', sessionId: s1 });
    expect(await other.findPhoneForLid('111@lid')).toBe('628222');
    expect(await other.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: [] });
  });

  it('writes a phone on every report while its writes keep failing, from any session, warning once a minute', async () => {
    const upsert = jest.spyOn(repo, 'upsert').mockRejectedValue(new Error('database or disk is full'));
    for (let i = 0; i < 1000; i++) await expect(store.remember('111', '628111', i % 2 ? s1 : s2)).resolves.toBe(false);
    expect(upsert).toHaveBeenCalledTimes(1000);
    expect(warn).toHaveBeenCalledTimes(1);

    later(59_999);
    await store.remember('111', '628111', s1);
    expect(warn).toHaveBeenCalledTimes(1);
    later(1);
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('database or disk is full'));
    await expect(store.remember('222', null, s1)).resolves.toBe(false); // any failed write, of any lid
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('(1000 more failed since the last warning)'));
    warn.mockClear();

    upsert.mockRestore(); // the database takes writes again
    await expect(store.remember('111', '628111', s1)).resolves.toBe(true);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
    await expect(store.remember('111', '628111', s1)).resolves.toBe(true); // already counted: nothing to write
    await store.remember('111', '628111', s2);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });
  });

  it('writes another phone, or the same one after a negative, once a write of the lid failed', async () => {
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('111', '628111', s1);
    warn.mockClear();
    await store.remember('111', '628222', s1);
    expect(await row('111')).toMatchObject({ phone: '628222', sessionId: s1 });

    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('222', '628111', s1);
    warn.mockClear();
    await store.remember('222', null, s1);
    await store.remember('222', '628111', s1);
    expect(await row('222')).toMatchObject({ phone: '628111', sessionId: s1 });
  });

  it('writes a phone change on every report until the table takes it, warning once a minute', async () => {
    await store.remember('111', '628111', s1);
    const upsert = jest.spyOn(repo, 'upsert').mockRejectedValue(new Error('connection lost'));
    for (let i = 0; i < 5; i++) await store.remember('111', '628222', s1);
    expect(upsert).toHaveBeenCalledTimes(5);
    expect(warn).toHaveBeenCalledTimes(1);

    later(60_000);
    await store.remember('111', '628222', s1);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('(4 more failed since the last warning)'));
    later(60_000);
    await store.remember('111', '628222', s1);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith(expect.not.stringContaining('more failed'));
    warn.mockClear();

    upsert.mockRestore();
    await store.remember('111', '628222', s1);
    expect(await row('111')).toMatchObject({ phone: '628222', sessionId: s1 });

    // So does another session taking the row.
    const retake = jest.spyOn(repo, 'upsert').mockRejectedValue(new Error('connection lost'));
    await store.remember('111', '628222', s2);
    await store.remember('111', '628222', s2);
    expect(retake).toHaveBeenCalledTimes(2);
    warn.mockClear();
  });

  it('writes a negative again when its first attempt failed', async () => {
    await store.remember('111', '628111', s1);
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await expect(store.remember('111', null, s1)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });

    await expect(store.remember('111', null, s1)).resolves.toBe(true);

    expect(await row('111')).toMatchObject({ phone: null, sessionId: s1 });
    expect(await store.findPhoneForLid('111@lid')).toBeNull();
  });

  it('keeps counted reports after a failed negative until a negative actually clears the row', async () => {
    await store.remember('111', '628111', s2);
    await store.remember('111', '628111', s1);
    await repo.update({ lid: '111' }, { updatedAt: new Date('2020-01-01T00:00:00Z') });
    const original = await row('111');
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('111', null, s2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();
    expect(await row('111')).toEqual(original);

    await store.remember('111', '628111', s2);
    expect(await row('111')).toEqual(original);
    await ds.getRepository(Session).update({ id: s1 }, { phone: null });
    await store.remember('111', null, s2);
    expect(await row('111')).toMatchObject({ phone: null, sessionId: s2 });
    await store.remember('111', '628111', s2);
    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s2 });
  });

  it('answers the table again once a negative clears the row, and a failed negative changes nothing', async () => {
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await store.remember('111', '628111', s1); // a first write that fails: the cache holds an unstored phone
    await store.remember('111', null, s1); // the negative lands and clears the row
    await store.remember('222', '628222', s1);
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    later(60_000); // so that its warning is logged too
    await store.remember('222', null, s1); // fails
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockClear();
    expect(store.getCached('111')).toBeUndefined(); // warms the cleared row back
    for (let i = 0; i < 100 && store.getCached('111') === undefined; i++) await new Promise(r => setTimeout(r, 5));

    await repo.update({ lid: In(['111', '222']) }, { phone: '628999' }); // another node stores a phone for both
    expect(await store.phonesForLidsPersisted(['111', '222'])).toEqual({ 111: '628999', 222: '628999' });
  });

  it('keeps a phone stored while the negative of another session is being written', async () => {
    landInAnyOrder(store);
    const update = hold('update');
    const negative = store.remember('111', null, s2);
    await update.reached; // the row exists (holding no phone); the conditional update has not run
    await store.remember('111', '628111', s1);
    update.release();
    await negative;

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
    expect(store.getCached('111')).toBe('628111');
  });

  it('does not cache a negative over a phone still being written', async () => {
    landInAnyOrder(store);
    const upsert = hold('upsert');
    const phone = store.remember('111', '628111', s1);
    await upsert.reached;
    await store.remember('111', null, s2); // lands first: there is no row yet
    upsert.release();
    await phone;

    expect(await row('111')).toMatchObject({ phone: '628111', sessionId: s1 });
    expect(store.getCached('111')).not.toBeNull();
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['111'] });
  });
});

describe('LidMappingStoreService: a phone reported under a second lid', () => {
  type Report = Parameters<Parameters<LidMappingStoreService['onSecondLid']>[0]>[0];

  /** Checks are collected over a window; these cases run it at once, so a wait is for the check itself. */
  const noWindow = (store: LidMappingStoreService) =>
    ((store as unknown as { secondLidWindowMs: number }).secondLidWindowMs = 0);

  async function watched(seed: Partial<LidMapping>[] = [], repo = makeFakeRepo(seed)) {
    const store = await newStore(repo);
    noWindow(store);
    const reports: Report[] = [];
    store.onSecondLid(report => {
      reports.push(report);
    });
    const warn = jest
      .spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    return { repo, store, reports, warn };
  }

  /**
   * The work, or an error naming `what` once `end` has passed: a callback that never comes fails the case with a
   * message of its own, not through the generic test timeout.
   */
  const within = async <T>(end: number, what: string, work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what} did not finish within 2000 ms`)),
        Math.max(0, end - Date.now()),
      );
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  const deadline = () => Date.now() + 2000;
  /** Let the pending microtasks run: a read's continuation and the report listener are microtask-only. */
  const flushed = (end = deadline(), what = 'a turn of the event loop') =>
    within(end, what, new Promise(resolve => setImmediate(resolve)));
  /**
   * Run out the checks queued so far: each window timer fires (it was set inside a remembered write),
   * the table has been read by phone at least `reads` times (once by default, never where nothing is
   * checked or the window runs into a closed source), every read answers, also one that only starts after
   * another answered, and the reports land. Only where no read is held open on purpose. It fails the case
   * when that does not happen within two seconds, a window that never fires, a read that never starts and a
   * read that never answers included: an absence assertion after it would otherwise pass without the work
   * it stands for having run.
   */
  const checksRun = async (
    store: LidMappingStoreService,
    repo: ReturnType<typeof makeFakeRepo>,
    reads = 1,
  ): Promise<void> => {
    const timers = store as unknown as { secondLidTimer?: unknown };
    const end = deadline();
    const what = 'the second-lid checks';
    for (;;) {
      while (timers.secondLidTimer !== undefined || phoneReads(repo) < reads) {
        if (Date.now() >= end) throw new Error(`${what} did not finish within 2000 ms`);
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      const answered = repo.find.mock.results.map(result => result.value as unknown);
      await within(end, what, Promise.allSettled(answered));
      await flushed(end, what);
      if (timers.secondLidTimer === undefined && repo.find.mock.results.length === answered.length) return;
    }
  };
  /** A failed read's warning gate: a rate-limited step logs no line, so only its held count moves. */
  const readGate = (store: LidMappingStoreService) =>
    (store as unknown as { secondLidReadWarning: { at: number; held: number } }).secondLidReadWarning;
  /** One later turn of the same timer delay: same-delay timers fire in the order they were set. */
  const aTick = () => within(deadline(), 'a turn of the timers', new Promise(resolve => setTimeout(resolve, 0)));
  /** Wait for a condition, and fail the case when it does not hold within the deadline. */
  const until = async (done: () => boolean, ms = 2000): Promise<void> => {
    for (const end = Date.now() + ms; !done(); await new Promise(resolve => setTimeout(resolve, 2)))
      if (Date.now() >= end) throw new Error(`a condition did not hold within ${ms} ms`);
  };
  const owedChecks = (store: LidMappingStoreService) =>
    (store as unknown as { secondLidOwed: Map<string, { phone: string }> }).secondLidOwed;
  const phoneReads = (repo: ReturnType<typeof makeFakeRepo>) =>
    repo.find.mock.calls.filter(([options]) => (options as { where?: { phone?: unknown } })?.where?.phone).length;

  it('reports the phone, both lids and the reporting session once, and logs a warning', async () => {
    const { store, reports, warn } = await watched([{ lid: '111', phone: '628999', sessionId: 's1' }]);

    await expect(store.remember('222', '628999', 's2')).resolves.toBe(true);
    await until(() => reports.length > 0);

    expect(reports).toEqual([{ phone: '628999', previousLid: '111', newLid: '222', sessionId: 's2' }]);
    expect(warn).toHaveBeenCalledWith(
      'A phone number was reported under a second privacy id',
      expect.objectContaining({
        sessionId: 's2',
        phone: '628999',
        previousLid: '111',
        newLid: '222',
        action: 'second_lid_reported',
      }),
    );
    // Detection only: the table and the reverse lookup still hold both lids.
    expect(store.lidsForPhone('628999').sort()).toEqual(['111', '222']);
  });

  it('reports nothing for a phone first reported, or the same lid reported again', async () => {
    const { repo, store, reports, warn } = await watched();

    await store.remember('111', '628999', 's1');
    await store.remember('111', '628999', 's1');
    await store.remember('111', '628999', 's2');
    await checksRun(store, repo);

    expect(reports).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('counts neither an inferred row nor an inferred lookup as an engine report', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999', isReported: false }]);

    await store.remember('222', '628999', 's1'); // the earlier row is display data only
    await store.rememberIfUnknown('333', '628999', 's1'); // a cached lookup is no report
    await checksRun(store, repo);

    expect(reports).toEqual([]);
  });

  it('reports one transition once, however often either lid is reported again', async () => {
    const { store, reports } = await watched([{ lid: '111', phone: '628999', sessionId: 's1' }]);

    await store.remember('222', '628999', 's2');
    await store.remember('222', '628999', 's2');
    await store.remember('222', '628999', 's3');
    await store.remember('111', '628999', 's1'); // a history sync replaying the earlier pairing
    await until(() => reports.length > 0);

    expect(reports).toHaveLength(1);
  });

  it('keeps the writes and every other report when the listener throws or rejects', async () => {
    const { repo, store } = await watched([{ lid: '111', phone: '628999' }]);
    const throwing = jest.fn(() => {
      throw new Error('listener down');
    });
    store.onSecondLid(throwing);
    await expect(store.remember('222', '628999', 's2')).resolves.toBe(true);
    await expect(store.remember('333', '628999', 's2')).resolves.toBe(true);
    await until(() => throwing.mock.calls.length >= 3); // all three pairs reached the old listener
    const rejecting = jest.fn(() => Promise.reject(new Error('listener down')));
    store.onSecondLid(rejecting);
    await expect(store.remember('444', '628999', 's2')).resolves.toBe(true);
    await until(() => rejecting.mock.calls.length >= 3);

    // 222 and 333 were checked together: 111-222, 111-333 and 222-333.
    expect(throwing).toHaveBeenCalledTimes(3);
    expect(rejecting).toHaveBeenCalledTimes(3);
    expect(repo.rows.filter(row => row.phone === '628999').map(row => row.lid)).toEqual(['111', '222', '333', '444']);
    expect(store.getCached('222')).toBe('628999');
  });

  it('reports a lid that only display data mapped to the phone once an engine reports it', async () => {
    const { store, reports } = await watched([
      { lid: '111', phone: '628999' },
      { lid: '222', phone: '628999', isReported: false },
    ]);

    await store.remember('222', '628999', 's2');
    await until(() => reports.length > 0);

    expect(reports).toEqual([{ phone: '628999', previousLid: '111', newLid: '222', sessionId: 's2' }]);
  });

  it('reports nothing for a write that failed, and reports the one that lands', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999' }]);
    repo.upsert.mockRejectedValueOnce(new Error('disk full'));

    await expect(store.remember('222', '628999', 's2')).resolves.toBe(false);
    await checksRun(store, repo, 0); // a write that failed queues no check, so there is no table read to wait for
    expect(reports).toEqual([]);

    await store.remember('222', '628999', 's2');
    await until(() => reports.length > 0);
    expect(reports).toHaveLength(1);
  });

  describe('with a small mapping cache', () => {
    const saved = process.env.LID_MAPPING_CACHE_MAX;
    afterEach(() => {
      if (saved === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = saved;
    });

    // A recycled number: the earlier holder's row is old, so past the preload, and the fence reads the table.
    it('reports an earlier lid that only the table still holds', async () => {
      process.env.LID_MAPPING_CACHE_MAX = '2';
      // reload() indexes the rows in reverse, so the last seed row is the one evicted.
      const { store, reports } = await watched([
        { lid: 'a1', phone: '6201' },
        { lid: 'a2', phone: '6202' },
        { lid: '111', phone: '628999', sessionId: 's1' },
      ]);
      expect(store.lidsForPhone('628999')).toEqual([]);

      await store.remember('222', '628999', 's2');
      await until(() => reports.length > 0);

      expect((await store.findLidsForPhone('628999')).sort()).toEqual(['111', '222']);
      expect(reports).toEqual([{ phone: '628999', previousLid: '111', newLid: '222', sessionId: 's2' }]);
    });
  });

  it('reports nothing when the reported pairs are replayed', async () => {
    const { repo, store, reports } = await watched();
    for (let i = 0; i < 1001; i++) {
      await store.remember(`1${i}`, `62800${i}`, 's1');
      await store.remember(`2${i}`, `62800${i}`, 's2');
    }
    await until(() => reports.length >= 1001);
    expect(reports).toHaveLength(1001);

    for (let i = 0; i < 1001; i++) await store.remember(`2${i}`, `62800${i}`, 's2');
    await checksRun(store, repo);
    expect(reports).toHaveLength(1001);
  });

  it('reports nothing again after a restart for a pair it already reported', async () => {
    const first = await watched([{ lid: '111', phone: '628999', sessionId: 's1' }]);
    await first.store.remember('222', '628999', 's2');
    await until(() => first.reports.length > 0);

    const second = await newStore(first.repo); // same table, new process
    const reports: Report[] = [];
    second.onSecondLid(report => void reports.push(report));
    await second.remember('222', '628999', 's2');
    await checksRun(second, first.repo);

    expect(first.reports).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  it('reports two new lids checked together for one phone once, the first as previous', async () => {
    const { store, reports } = await watched();

    await Promise.all([store.remember('111', '628999', 's1'), store.remember('222', '628999', 's2')]);
    await until(() => reports.length > 0);

    expect(reports).toEqual([{ phone: '628999', previousLid: '111', newLid: '222', sessionId: 's2' }]);
  });

  // The first check runs while the second write has landed in the table but not yet returned, so it reads
  // the second lid as the one already there; the second lid's own check finds the pair reported.
  it('reports two new lids checked on different turns once', async () => {
    const { repo, store, reports } = await watched();
    await store.remember('111', '628999', 's1');
    let release: () => void = () => undefined;
    repo.upsert.mockImplementationOnce((values: Partial<LidMapping>) => {
      repo.rows.push(values as LidMapping);
      return new Promise<object>(resolve => (release = () => resolve({})));
    });
    const second = store.remember('222', '628999', 's2');
    await checksRun(store, repo); // the first check reads the second lid's row before its write returns
    release();
    await second;
    await checksRun(store, repo, 2);

    expect(reports).toEqual([expect.objectContaining({ previousLid: '222', newLid: '111' })]);
  });

  it('reports a new lid whose first report failed while an overlapping report of it landed', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999', sessionId: 's1' }]);
    landInAnyOrder(store);
    let fail: (err: Error) => void = () => undefined;
    repo.upsert.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));

    const first = store.remember('222', '628999', 's2'); // held open, then fails
    await expect(store.remember('222', '628999', 's2')).resolves.toBe(true);
    fail(new Error('SQLITE_BUSY: database is locked'));
    await expect(first).resolves.toBe(false);
    await checksRun(store, repo);
    await expect(store.remember('222', '628999', 's2')).resolves.toBe(true);
    await until(() => reports.length > 0);

    expect(reports).toEqual([expect.objectContaining({ phone: '628999', previousLid: '111', newLid: '222' })]);
  });

  it('collects the checks of a window into one table read', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999' }]);
    (store as unknown as { secondLidWindowMs: number }).secondLidWindowMs = 30;

    await store.remember('222', '628999', 's2');
    await new Promise(resolve => setImmediate(resolve));
    await store.remember('333', '628888', 's2');
    await new Promise(resolve => setTimeout(resolve, 60));

    expect(phoneReads(repo)).toBe(1);
    expect(reports).toEqual([expect.objectContaining({ previousLid: '111', newLid: '222' })]);
  });

  it('stops at module shutdown without waiting: a collected check is dropped and none is read', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999' }]);
    (store as unknown as { secondLidWindowMs: number }).secondLidWindowMs = 30;

    await store.remember('222', '628999', 's2');
    expect(store.onModuleDestroy()).toBeUndefined();
    await store.remember('333', '628999', 's2');
    await new Promise(resolve => setTimeout(resolve, 60));

    expect(phoneReads(repo)).toBe(0);
    expect(reports).toEqual([]);
  });

  it('ends a read still under way at shutdown without a report or a warning', async () => {
    const { repo, store, reports, warn } = await watched([{ lid: '111', phone: '628999' }]);
    let answer: () => void = () => undefined;
    repo.find.mockImplementationOnce(
      (options: { where?: { phone?: Cond } }) =>
        new Promise(
          resolve => (answer = () => resolve(repo.rows.filter(row => matches(row.phone, options.where?.phone)))),
        ),
    );

    await store.remember('222', '628999', 's2');
    await until(() => phoneReads(repo) > 0); // the read is under way and does not answer
    store.onModuleDestroy();
    answer();
    await flushed(); // its continuation only has to notice the stop

    expect(reports).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('checks a new lid the same sync pushed out of the mapping cache before its write landed', async () => {
    const saved = process.env.LID_MAPPING_CACHE_MAX;
    process.env.LID_MAPPING_CACHE_MAX = '3';
    try {
      const { store, reports } = await watched([{ lid: '111', phone: '628999', sessionId: 's1' }]);
      await Promise.all([
        store.remember('222', '628999', 's2'),
        store.remember('901', '628001', 's2'),
        store.remember('902', '628002', 's2'),
        store.remember('903', '628003', 's2'),
      ]);
      await until(() => reports.length > 0);

      expect(reports).toEqual([expect.objectContaining({ phone: '628999', previousLid: '111', newLid: '222' })]);
    } finally {
      if (saved === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = saved;
    }
  });

  it('reports an earlier lid whose own report from outside the cache fails while the new lid is checked', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999', sessionId: 's1' }]);
    // Out of the cache, as the LRU leaves a row of a table larger than the cap.
    const internals = store as unknown as { lidToPhone: Map<string, string>; phoneToLids: Map<string, Set<string>> };
    internals.lidToPhone.delete('111');
    internals.phoneToLids.delete('628999');
    let fail: (err: Error) => void = () => undefined;
    repo.upsert.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));

    const earlier = store.remember('111', '628999', 's1'); // counts as new, held open
    await store.remember('222', '628999', 's2');
    await until(() => reports.length > 0); // the new lid was checked while the earlier write waited
    fail(new Error('Connection terminated unexpectedly'));
    await expect(earlier).resolves.toBe(false);
    await checksRun(store, repo);

    expect(reports).toEqual([expect.objectContaining({ phone: '628999', previousLid: '111', newLid: '222' })]);
  });

  it('reports a pair once when a lid checked again after a failed read finds it reported', async () => {
    const { repo, store, reports } = await watched();
    repo.find.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

    await store.remember('111', '628999', 's1'); // its check's read fails: owed again
    await until(() => owedChecks(store).has('111'));
    await store.remember('222', '628999', 's2');
    await checksRun(store, repo, 2);
    await store.remember('111', '628999', 's1'); // lands and runs 111's owed check
    await checksRun(store, repo, 3);

    expect(reports.map(report => `${report.previousLid}>${report.newLid}`)).toEqual(['111>222']);
  });

  it('names no pair for a phone its lid left again within the window', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999' }]);

    await store.remember('222', '628999', 's2');
    await store.remember('222', '628888', 's2');
    await checksRun(store, repo);

    expect(reports).toEqual([]);
  });

  it('reports a pair again once the time it is remembered for has passed', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999' }]);
    let clock = 0;
    (store as unknown as { now: () => number }).now = () => clock;

    await store.remember('222', '628999', 's2');
    await until(() => reports.length > 0);
    await store.remember('222', '628888', 's2'); // the lid moves away and back: a change each time
    await store.remember('222', '628999', 's2');
    await checksRun(store, repo, 2);
    expect(reports).toHaveLength(1);

    clock += 10 * 60_000;
    await store.remember('222', '628888', 's2');
    await store.remember('222', '628999', 's2');
    await until(() => reports.length >= 2);
    expect(reports).toHaveLength(2);
  });

  const capLines = (warn: jest.SpyInstance) =>
    warn.mock.calls.map(call => String((call as unknown[])[0])).filter(line => line.includes('second-lid'));

  // A first link or history sync starts every write at once: their checks wait on the writes, not on the cap.
  it('checks every lid of a sync larger than the cap of owed checks and logs no drop', async () => {
    const { store, reports, warn } = await watched([{ lid: '111', phone: '628999' }]);

    await Promise.all([
      store.remember('222', '628999', 's2'),
      ...Array.from({ length: 10_001 }, (_, i) => store.remember(`5${i}`, `62700${i}`, 's1')),
    ]);
    await until(() => reports.length > 0);

    expect(reports).toEqual([expect.objectContaining({ phone: '628999', previousLid: '111', newLid: '222' })]);
    expect(capLines(warn)).toEqual([]);
  });

  // The same sync reports every lid twice, and the second statement fails (SQLITE_BUSY) before the first lands.
  it('owes no check and logs no drop while the first write of each lid of such a sync is in flight', async () => {
    const saved = process.env.LID_MAPPING_CACHE_MAX;
    process.env.LID_MAPPING_CACHE_MAX = '0'; // every lid stays cached, so the second report is not new
    try {
      const { repo, store, reports, warn } = await watched([{ lid: '111', phone: '628999' }]);
      landInAnyOrder(store);
      const upsert = repo.upsert.getMockImplementation() as (values: Partial<LidMapping>) => Promise<object>;
      const land: Array<() => void> = [];
      repo.upsert.mockImplementation(
        (values: Partial<LidMapping>) => new Promise(resolve => land.push(() => resolve(upsert(values)))),
      );
      const lids = ['222', ...Array.from({ length: 10_001 }, (_, i) => `5${i}`)];
      const phoneOf = (lid: string) => (lid === '222' ? '628999' : `62700${lid}`);
      const firsts = lids.map(lid => store.remember(lid, phoneOf(lid), 's2'));
      repo.upsert.mockRejectedValue(new Error('SQLITE_BUSY'));
      await Promise.all(lids.map(lid => store.remember(lid, phoneOf(lid), 's2')));
      const owedInFlight = owedChecks(store).size;
      land.forEach(write => write());
      await Promise.all(firsts);
      // Ten thousand writes land first: on the wall clock that takes as long as the machine is busy.
      await waitUntil(() => reports.length > 0);

      expect(owedInFlight).toBe(0);
      expect(reports).toEqual([expect.objectContaining({ phone: '628999', previousLid: '111', newLid: '222' })]);
      expect(capLines(warn)).toEqual([]);
      expect(owedChecks(store).size).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = saved;
    }
  }, 60_000);

  it('keeps at most its cap of owed checks and logs a drop at most once a minute, with a count', async () => {
    const { repo, store, warn } = await watched();
    let clock = 0;
    (store as unknown as { now: () => number }).now = () => clock;
    repo.upsert.mockRejectedValue(new Error('SQLITE_BUSY'));

    await Promise.all(Array.from({ length: 10_002 }, (_, i) => store.remember(`5${i}`, `62700${i}`, 's1')));
    expect((store as unknown as { secondLidOwed: Map<string, unknown> }).secondLidOwed.size).toBe(10_000);
    expect(capLines(warn)).toHaveLength(1);

    clock += 60_000;
    await store.remember('6', '62701', 's1');

    expect(capLines(warn)).toEqual([
      'More than 10000 second-lid checks are owed; dropping the oldest',
      'More than 10000 second-lid checks are owed; dropping the oldest (1 more dropped since the last warning)',
    ]);
  });

  // The data source closes when the gateway stops; a check still waiting must not query it or warn.
  it('neither reads nor warns once the data source is closed', async () => {
    const dataSource = { isInitialized: true };
    const repo = Object.assign(makeFakeRepo([{ lid: '111', phone: '628999' }]), { manager: { dataSource } });
    const { store, reports, warn } = await watched([], repo);

    await store.remember('222', '628999', 's2');
    dataSource.isInitialized = false;
    await checksRun(store, repo, 0); // the window ran into the closed source and read nothing

    expect(phoneReads(repo)).toBe(0);
    expect(reports).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('checks again on the next landed write after its table read failed', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999' }]);
    repo.find.mockRejectedValueOnce(new Error('connection reset'));

    await store.remember('222', '628999', 's2');
    await until(() => owedChecks(store).has('222')); // the read failed: owed again
    expect(reports).toEqual([]);
    await store.remember('222', '628999', 's3');
    await until(() => reports.length > 0);

    expect(reports).toEqual([expect.objectContaining({ previousLid: '111', newLid: '222', sessionId: 's2' })]);
  });

  /** Hold every phone-keyed read open, or fail the one naming `phone`; the others read the fake table. */
  function holdPhoneReads(repo: ReturnType<typeof makeFakeRepo>, phone?: string) {
    const read = repo.find.getMockImplementation() as (options?: { where?: { phone?: Cond } }) => Promise<unknown>;
    const fail: Array<(err: Error) => void> = [];
    repo.find.mockImplementation((options?: { where?: { phone?: Cond } }) => {
      const asked = options?.where?.phone;
      if (!(asked instanceof FindOperator) || (phone && !(asked.value as unknown[]).includes(phone)))
        return read(options);
      return new Promise((_resolve, reject) => fail.push(reject));
    });
    return { read, fail };
  }

  // The new number's write and the current number's check read fail in one database hiccup; the mapping cache then
  // drops the lid and reads it back from the table at the number it was checked for.
  it('checks a lid again when the cache reads it back to the number whose check read failed', async () => {
    const saved = process.env.LID_MAPPING_CACHE_MAX;
    process.env.LID_MAPPING_CACHE_MAX = '3';
    try {
      const { repo, store, reports } = await watched([{ lid: '333', phone: '628777', sessionId: 's1' }]);
      const { read, fail } = holdPhoneReads(repo);

      await store.remember('222', '628777', 's2'); // lands; its check's read is held open
      await until(() => fail.length > 0);
      repo.upsert.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
      await expect(store.remember('222', '628111', 's2')).resolves.toBe(false);
      fail[0](new Error('Connection terminated unexpectedly'));
      repo.find.mockImplementation(read);
      for (const lid of ['901', '902', '903']) await store.remember(lid, `62800${lid}`, 's2');
      expect(store.getCached('222')).toBeUndefined(); // the miss reads the row back
      // The row is the number the failed report was to replace: the view leaves it out beside the mark.
      await until(() => store.getCached('222') === null);
      await expect(store.remember('222', '628777', 's2')).resolves.toBe(true);
      await until(() => reports.length > 0);

      expect(repo.rows.filter(row => row.phone === '628777').map(row => row.lid)).toEqual(['333', '222']);
      expect(reports).toEqual([{ phone: '628777', previousLid: '333', newLid: '222', sessionId: 's2' }]);
    } finally {
      if (saved === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = saved;
    }
  });

  // The lid's holder changed number while its earlier check was read, and one database hiccup failed both
  // that read and the write of the new number.
  it('keeps a newer owed check of a lid over the one whose read failed', async () => {
    const { repo, store, reports } = await watched([{ lid: '333', phone: '628777', sessionId: 's1' }]);
    const { fail } = holdPhoneReads(repo, '628111');

    await store.remember('222', '628111', 's2'); // lands; its check's read is held open
    await until(() => fail.length > 0);
    repo.upsert.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    await expect(store.remember('222', '628777', 's2')).resolves.toBe(false);
    fail[0](new Error('Connection terminated unexpectedly'));
    await flushed(); // the held read's failure was handled
    await expect(store.remember('222', '628777', 's2')).resolves.toBe(true);
    await until(() => reports.length > 0);

    expect(repo.rows.filter(row => row.phone === '628777').map(row => row.lid)).toEqual(['333', '222']);
    expect(reports).toEqual([{ phone: '628777', previousLid: '333', newLid: '222', sessionId: 's2' }]);
  });

  it('checks the newer number of a lid again when both its reads fail, the older first', async () => {
    const { repo, store, reports } = await watched([{ lid: '333', phone: '628777', sessionId: 's1' }]);
    const { read, fail } = holdPhoneReads(repo);

    await store.remember('222', '628111', 's2'); // lands; read held open
    await until(() => fail.length > 0);
    await store.remember('222', '628777', 's2'); // the number changed: lands; read held open
    await until(() => fail.length > 1);
    fail[0](new Error('connection reset')); // the older read fails first
    await flushed(); // its failure was handled
    fail[1](new Error('connection reset'));
    await until(() => owedChecks(store).has('222')); // the newer read failed: owed again
    repo.find.mockImplementation(read);
    await store.remember('222', '628777', 's2');
    await until(() => reports.length > 0);

    expect(reports).toEqual([{ phone: '628777', previousLid: '333', newLid: '222', sessionId: 's2' }]);
  });

  // A history and a contact sync report one new pairing together; the first write lands and its check's read fails
  // while the second write still waits on the database.
  it('checks a new lid when an overlapping write of it lands after its table read failed', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999', sessionId: 's1' }]);
    const { read, fail } = holdPhoneReads(repo);
    const upsert = repo.upsert.getMockImplementation() as (values: Partial<LidMapping>) => Promise<object>;
    let land: () => void = () => undefined;

    const first = store.remember('222', '628999', 's2'); // lands at once
    repo.upsert.mockImplementationOnce(
      (values: Partial<LidMapping>) => new Promise(resolve => (land = () => resolve(upsert(values)))),
    );
    const second = store.remember('222', '628999', 's2'); // the same pairing again, held open
    await expect(first).resolves.toBe(true);
    await until(() => fail.length > 0);
    fail[0](new Error('connection reset'));
    await until(() => owedChecks(store).has('222'));
    repo.find.mockImplementation(read);
    land();
    await expect(second).resolves.toBe(true);
    await until(() => reports.length > 0);

    expect(reports).toEqual([{ phone: '628999', previousLid: '111', newLid: '222', sessionId: 's2' }]);
    expect(owedChecks(store).size).toBe(0);
  });

  it('logs a failed read at most once a minute, with a count', async () => {
    const { repo, store, warn } = await watched([{ lid: '111', phone: '628999' }]);
    let clock = 0;
    (store as unknown as { now: () => number }).now = () => clock;
    repo.find.mockRejectedValue(new Error('connection reset'));

    await store.remember('222', '628999', 's2');
    await until(() => warn.mock.calls.length > 0);
    await store.remember('333', '628999', 's2');
    await until(() => readGate(store).held === 1); // rate-limited: no line, only the count
    clock += 60_000;
    await store.remember('444', '628999', 's2');
    await until(() => warn.mock.calls.length > 1);

    expect(warn.mock.calls.map(call => String((call as unknown[])[0]))).toEqual([
      'Could not check for a second lid: connection reset',
      'Could not check for a second lid: connection reset (1 more failed since the last warning)',
    ]);
  });

  it('stays silent about a read the closing data source cut off', async () => {
    const dataSource = { isInitialized: true };
    const repo = Object.assign(makeFakeRepo([{ lid: '111', phone: '628999' }]), { manager: { dataSource } });
    const { store, warn } = await watched([], repo);
    repo.find.mockImplementationOnce(() => {
      dataSource.isInitialized = false;
      return Promise.reject(new Error('Connection terminated'));
    });

    await store.remember('222', '628999', 's2');
    await until(() => owedChecks(store).has('222')); // the failed read was handled
    await aTick(); // its warning ran and stayed silent

    expect(warn).not.toHaveBeenCalled();
  });

  it('reports a new lid once when two sessions report it while the first write is in flight', async () => {
    const { repo, store, reports } = await watched([{ lid: '111', phone: '628999' }]);
    landInAnyOrder(store);
    let release: () => void = () => undefined;
    repo.upsert.mockImplementationOnce((values: Partial<LidMapping>) => {
      repo.rows.push(values as LidMapping);
      return new Promise<object>(resolve => (release = () => resolve({})));
    });
    const first = store.remember('222', '628999', 's2');
    await store.remember('222', '628999', 's3');
    await until(() => reports.length > 0);
    release();
    await first;
    await checksRun(store, repo);

    expect(reports).toEqual([expect.objectContaining({ previousLid: '111', newLid: '222' })]);
  });

  it('names no earlier lid whose own write never reached the table', async () => {
    const { repo, store, reports } = await watched();
    let fail: (err: Error) => void = () => undefined;
    repo.upsert.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
    const first = store.remember('111', '628999', 's1'); // held open
    await store.remember('222', '628999', 's2');
    await checksRun(store, repo); // its check read the table without the held write's row
    fail(new Error('disk full'));
    await expect(first).resolves.toBe(false);
    await checksRun(store, repo);

    expect(repo.rows.filter(row => row.phone === '628999').map(row => row.lid)).toEqual(['222']);
    expect(reports).toEqual([]);
  });

  it('logs a table read that fails and keeps the write', async () => {
    const { repo, store, reports, warn } = await watched([{ lid: '111', phone: '628999' }]);
    repo.find.mockRejectedValueOnce(new Error('connection reset'));

    await expect(store.remember('222', '628999', 's2')).resolves.toBe(true);
    await until(() => warn.mock.calls.length > 0);

    expect(reports).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
    expect(store.getCached('222')).toBe('628999');
  });
});

describe('LidMappingStoreService: second-lid checks on a real table', () => {
  // SQLite in memory; on PostgreSQL (DATABASE_TYPE=postgres) a schema of its own, where writes land over time.
  const pg = process.env.DATABASE_TYPE === 'postgres';
  const server = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
  const saved = process.env.LID_MAPPING_CACHE_MAX;
  let ds: DataSource;
  let schema = '';
  const onServer = async (sql: string): Promise<void> => {
    const admin = await new DataSource(server).initialize();
    await admin.query(sql).finally(() => admin.destroy());
  };

  beforeEach(async () => {
    schema = '';
    const entities = [LidMapping, Session];
    if (pg) {
      schema = `lid_second_${randomUUID().replace(/-/g, '')}`;
      await onServer(`CREATE SCHEMA "${schema}"`);
    }
    ds = await new DataSource(
      pg
        ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities, synchronize: true }
        : { type: 'better-sqlite3', database: ':memory:', entities, synchronize: true },
    ).initialize();
  });

  afterEach(async () => {
    const activeSchema = schema;
    schema = '';
    try {
      if (ds?.isInitialized) await ds.destroy();
    } finally {
      if (pg && activeSchema) await onServer(`DROP SCHEMA IF EXISTS "${activeSchema}" CASCADE`);
      if (saved === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = saved;
    }
  });

  async function storeOn(cap?: number) {
    if (cap !== undefined) process.env.LID_MAPPING_CACHE_MAX = String(cap);
    const repo = ds.getRepository(LidMapping);
    const store = new LidMappingStoreService(repo);
    await store.onModuleInit();
    const warn = jest
      .spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    const reports: { phone: string; previousLid: string; newLid: string }[] = [];
    store.onSecondLid(report => void reports.push(report));
    const find = jest.spyOn(repo, 'find');
    const reads = () =>
      find.mock.calls.filter(([options]) => (options as { where?: { phone?: unknown } } | undefined)?.where?.phone)
        .length;
    return { repo, store, reports, reads, warn, find };
  }

  /** One sync: every report started together, as addLidMappings does; then its checks have run. */
  async function sync(store: LidMappingStoreService, pairs: string[][], find: jest.SpyInstance): Promise<void> {
    await Promise.all(pairs.map(([lid, phone]) => store.remember(lid, phone, 's1')));
    while ((store as unknown as { secondLidTimer?: unknown }).secondLidTimer !== undefined) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    for (let seen = -1; seen !== find.mock.results.length;) {
      seen = find.mock.results.length;
      await Promise.allSettled(find.mock.results.map(result => result.value as unknown));
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  const singles = Array.from({ length: 600 }, (_, i) => [`9${i}`, `62811${i}`]);
  const earlier = Array.from({ length: 10 }, (_, i) => [`7${i}`, `62899${i}`]);
  const later = Array.from({ length: 10 }, (_, i) => [`8${i}`, `62899${i}`]);
  const pairsOf = (reports: { phone: string; previousLid: string; newLid: string }[]) =>
    reports.map(({ phone, previousLid, newLid }) => `${phone}:${[previousLid, newLid].sort().join('|')}`).sort();
  const numbers = earlier.map(([lid, phone], i) => `${phone}:${lid}|${later[i][0]}`).sort();

  it('reports each number whose two lids arrive in one sync once', async () => {
    const { store, reports, reads, warn, find } = await storeOn();

    await sync(store, [...earlier, ...singles, ...later], find);

    expect(pairsOf(reports)).toEqual(numbers);
    expect(reads()).toBeLessThan(singles.length / 10); // collected over a window; one turn read about 300 times
    expect(warn).toHaveBeenCalledTimes(reports.length);
  });

  // A window shorter than the sync splits its checks across reads, so a lid's check can find the other lid
  // of its number before that lid's own check has run.
  it('reports each such number once when the checks split across reads', async () => {
    const { store, reports, find } = await storeOn();
    (store as unknown as { secondLidWindowMs: number }).secondLidWindowMs = 1;

    await sync(store, [...earlier, ...singles, ...later], find);

    expect(pairsOf(reports)).toEqual(numbers);
  });

  // The new holder's lid arrives early in the first sync of their account, which holds more lids than the cache.
  it('reports a new lid that the rest of a sync larger than the cache pushes out of it', async () => {
    const { repo } = await storeOn();
    await repo.insert(earlier.map(([lid, phone]) => ({ lid, phone, isReported: true })));
    const { store, reports, find } = await storeOn(100);

    await sync(store, [...later, ...singles], find);

    expect(reports.map(({ phone, previousLid, newLid }) => `${phone}:${previousLid}|${newLid}`).sort()).toEqual(
      numbers,
    );
  });

  it('reports each held pair once when a sync replays it from outside a small mapping cache', async () => {
    const { repo } = await storeOn();
    const rows = [...singles, ...earlier, ...later].map(([lid, phone]) => ({ lid, phone, isReported: true }));
    for (let i = 0; i < rows.length; i += 200) await repo.insert(rows.slice(i, i + 200));
    const { store, reports, find } = await storeOn(100);

    await sync(store, [...earlier, ...singles, ...later], find);

    expect(pairsOf(reports)).toEqual(numbers);
  });

  // A PostgreSQL pool can commit two writes of one lid out of the order they were issued (one waits for a fresh
  // connection while the other takes an idle one). Here the older write is issued once the newer has committed,
  // and both return to the store after that, the newer first.
  it('checks the newer number of a lid whose older write commits after it', async () => {
    const { repo } = await storeOn();
    await repo.insert([
      { lid: '333', phone: '628777', isReported: true },
      { lid: '444', phone: '628888', isReported: true },
    ]);
    const { store, reports, find } = await storeOn();
    landInAnyOrder(store);
    const upsert = repo.upsert.bind(repo);
    let issueOlder: () => void = () => undefined;
    let returnOlder: () => void = () => undefined;
    const issued = new Promise<void>(resolve => (issueOlder = resolve));
    const returned = new Promise<void>(resolve => (returnOlder = resolve));
    let olderStored: Promise<unknown> = Promise.resolve();
    jest
      .spyOn(repo, 'upsert')
      .mockImplementationOnce((entity, options) => {
        const stored = issued.then(() => upsert(entity, options));
        olderStored = stored;
        return stored.then(result => returned.then(() => result));
      })
      .mockImplementationOnce(async (entity, options) => {
        const result = await upsert(entity, options);
        issueOlder();
        await olderStored;
        return result;
      });

    const older = store.remember('222', '628777', 's1');
    await expect(store.remember('222', '628888', 's1')).resolves.toBe(true);
    returnOlder();
    await expect(older).resolves.toBe(true);
    await sync(store, [], find);
    expect((await repo.findOneBy({ lid: '222' }))?.phone).toBe('628777');

    await sync(store, [['222', '628888']], find); // the next report of the number this node holds
    expect((await repo.findOneBy({ lid: '222' }))?.phone).toBe('628888');
    expect(pairsOf(reports)).toEqual(['628777:222|333', '628888:222|444']);
  });

  it('checks nothing when a sync replays pairs the mapping cache holds', async () => {
    const { repo } = await storeOn();
    const rows = [...singles, ...earlier, ...later].map(([lid, phone]) => ({ lid, phone, isReported: true }));
    for (let i = 0; i < rows.length; i += 200) await repo.insert(rows.slice(i, i + 200));
    const { store, reports, reads, find } = await storeOn(5000);

    await sync(store, [...earlier, ...singles, ...later], find);

    expect(reads()).toBe(0);
    expect(reports).toEqual([]);
  });
});

describe('LidMappingStoreService: the table statements of one lid run in the order of their calls', () => {
  // SQLite in memory; on PostgreSQL (DATABASE_TYPE=postgres, the test-postgres job) a schema of its own, where a pool
  // hands the statements of two writes to two connections.
  const pg = process.env.DATABASE_TYPE === 'postgres';
  const server = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
  const LIVE = '22222222-2222-4222-8222-222222222222';
  let ds: DataSource;
  let repo: Repository<LidMapping>;
  let store: LidMappingStoreService;
  let warn: jest.SpyInstance;
  let schema = '';
  const onServer = async (sql: string): Promise<void> => {
    const admin = await new DataSource(server).initialize();
    await admin.query(sql).finally(() => admin.destroy());
  };
  const quiet = (on: LidMappingStoreService): jest.SpyInstance =>
    jest.spyOn((on as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);

  beforeEach(async () => {
    schema = '';
    const entities = [LidMapping, Session];
    if (pg) {
      schema = `lid_order_${randomUUID().replace(/-/g, '')}`;
      await onServer(`CREATE SCHEMA "${schema}"`);
    }
    ds = await new DataSource(
      pg
        ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities, synchronize: true }
        : { type: 'better-sqlite3', database: ':memory:', entities, synchronize: true },
    ).initialize();
    await ds.getRepository(Session).insert({ id: LIVE, name: 'live', phone: '6290000001' });
    repo = ds.getRepository(LidMapping);
    store = new LidMappingStoreService(repo);
    warn = quiet(store);
    await store.onModuleInit();
    // The pair is reported by the live session, so its row is owned by it and counted as reported by it.
    await store.remember('333', '628333', LIVE);
  });

  afterEach(async () => {
    const activeSchema = schema;
    schema = '';
    try {
      if (ds?.isInitialized) await ds.destroy();
    } finally {
      if (pg && activeSchema) await onServer(`DROP SCHEMA IF EXISTS "${activeSchema}" CASCADE`);
    }
  });

  type Held = 'query' | 'upsert' | 'update';

  /** Holds the next call of a repository method until `release` is called; `reached` settles on entry. */
  function hold(method: Held, on = repo) {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const reached = new Promise<void>(resolve => (entered = resolve));
    const real = on[method].bind(on) as (...args: unknown[]) => Promise<unknown>;
    jest.spyOn(on, method).mockImplementationOnce((async (...args: unknown[]) => {
      entered();
      await gate;
      return real(...args);
    }) as never);
    return { release, reached };
  }

  /** Long enough for a statement that was not held back to reach the table. */
  const aMoment = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 50));

  /** Waits until no write of the lid is under way. */
  const settled = async (lid: string, on = store): Promise<void> => {
    const state = on as unknown as { unsettledWrites: Map<string, object> };
    const deadline = performance.now() + 10_000;
    while (state.unsettledWrites.has(lid)) {
      if (performance.now() >= deadline) throw new Error(`the writes of lid ${lid} did not settle`);
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  };

  const rowOf = (lid: string): Promise<LidMapping | null> => repo.findOneBy({ lid });

  it.each([
    ['the pair the table holds', 'query', '628333'],
    ['another phone', 'upsert', '628777'],
  ] as const)(
    'a display lookup that contradicts a report of %s waits for that report, and its distrust stands',
    async (_what, method, phone) => {
      const write = hold(method);
      const report = store.remember('333', phone, LIVE); // begun first; its statement is out
      await write.reached;
      const demote = jest.spyOn(repo, 'update');
      const lookup = store.rememberIfUnknown('333', '628999', LIVE); // begun second, so the latest word on the pair
      await aMoment();

      expect(demote).not.toHaveBeenCalled(); // or it would land first, and the report after it would restore trust

      write.release();
      await expect(Promise.all([report, lookup])).resolves.toEqual([true, true]);
      await settled('333');

      expect(await rowOf('333')).toMatchObject({ phone, isReported: false });
      expect(await store.findPhoneForLid('333@lid')).toBeNull();
      expect(store.resolveLid('333@lid')).toBeNull();
      expect(store.lidsForPhone(phone)).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('ends on the later of two reports that name different phones', async () => {
    const write = hold('upsert');
    const earlier = store.remember('333', '628111', LIVE);
    await write.reached;
    const later = store.remember('333', '628222', LIVE);
    await aMoment();
    write.release();
    await expect(Promise.all([earlier, later])).resolves.toEqual([true, true]);
    await settled('333');

    expect(await rowOf('333')).toMatchObject({ phone: '628222', isReported: true });
    expect(await store.findPhoneForLid('333@lid')).toBe('628222');
    expect(store.resolveLid('333@lid')).toBe('628222');
    expect(store.lidsForPhone('628111')).toEqual([]);
    expect(store.lidsForPhone('628222')).toEqual(['333']);
  });

  it('clears the phone of a report that a negative followed', async () => {
    const write = hold('upsert');
    const report = store.remember('333', '628444', LIVE);
    await write.reached;
    const negative = store.remember('333', null, LIVE); // its owner's, so it replaces the phone
    await aMoment();
    write.release();
    await expect(Promise.all([report, negative])).resolves.toEqual([true, true]);
    await settled('333');

    expect(await rowOf('333')).toMatchObject({ phone: null });
    expect(await store.findPhoneForLid('333@lid')).toBeNull();
    expect(store.resolveLid('333@lid')).toBeNull();
    expect(store.lidsForPhone('628444')).toEqual([]);
  });

  it('runs the writes behind a statement that fails', async () => {
    jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    const failing = store.remember('333', '628111', LIVE);
    const later = store.remember('333', '628222', LIVE);

    await expect(failing).resolves.toBe(false);
    await expect(later).resolves.toBe(true);
    await settled('333');

    expect(await rowOf('333')).toMatchObject({ phone: '628222', isReported: true });
    expect(store.resolveLid('333@lid')).toBe('628222');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('drops the cached phone when the earlier of two negatives cleared the row and the later one fails', async () => {
    const update = repo.update.bind(repo) as (...args: unknown[]) => Promise<unknown>;
    jest
      .spyOn(repo, 'update')
      .mockImplementationOnce(((...args: unknown[]) => update(...args)) as never) // the first negative lands
      .mockRejectedValueOnce(new Error('connection lost')); // the second one fails

    const first = store.remember('333', null, LIVE);
    const second = store.remember('333', null, LIVE); // begun while the first is under way: the latest report

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    await settled('333');

    expect(await rowOf('333')).toMatchObject({ phone: null });
    expect(await store.findPhoneForLid('333@lid')).toBeNull();
    // Left to the later negative, the entry would keep answering the phone the table has cleared.
    expect(store.resolveLid('333@lid')).toBeNull();
    expect(store.lidsForPhone('628333')).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves the cached phone to a report of a phone that followed a negative', async () => {
    const write = hold('upsert');
    const negative = store.remember('333', null, LIVE);
    const report = store.remember('333', '628555', LIVE); // the latest report, and it names a phone
    await expect(negative).resolves.toBe(true); // the row is cleared; the entry is the report's
    expect(store.getCached('333')).toBe('628555');
    write.release();
    await expect(report).resolves.toBe(true);
    await settled('333');

    expect(await rowOf('333')).toMatchObject({ phone: '628555', isReported: true });
    expect(store.resolveLid('333@lid')).toBe('628555');
  });

  it('does not take from a reload the row of a lid whose negative is still under way', async () => {
    const second = hold('update');
    const negative = store.remember('333', null, LIVE); // its owner's, so it will clear the phone
    await second.reached; // the statement that clears the row has not run yet

    await store.reload(); // as the data import does after its commit: the row still holds the phone

    second.release();
    await expect(negative).resolves.toBe(true);
    await settled('333');

    expect(await rowOf('333')).toMatchObject({ phone: null });
    expect(await store.findPhoneForLid('333@lid')).toBeNull();
    expect(store.resolveLid('333@lid')).toBeNull();
    expect(store.lidsForPhone('628333')).toEqual([]);
  });

  it('does not take from a reload the row of a lid whose report began while the read was out', async () => {
    const find = repo.find.bind(repo) as (...args: unknown[]) => Promise<unknown>;
    let release!: () => void;
    let read!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const answered = new Promise<void>(resolve => (read = resolve));
    jest.spyOn(repo, 'find').mockImplementationOnce((async (...args: unknown[]) => {
      const rows = await find(...args); // the snapshot: the pair as it was
      read();
      await gate;
      return rows;
    }) as never);
    const reloading = store.reload();
    await answered;
    await expect(store.remember('333', '628777', LIVE)).resolves.toBe(true); // a whole write while the answer is out
    release();
    await reloading;
    await settled('333');

    // The snapshot's phone is not the lid's any more, and nothing cached answers it.
    expect(store.lidsForPhone('628333')).toEqual([]);
    expect(store.getCached('333')).toBeUndefined(); // uncached: this read warms it from the table
    const deadline = performance.now() + 5000;
    while (store.getCached('333') === undefined) {
      if (performance.now() >= deadline) throw new Error('the lid was not warmed from the table');
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    expect(store.resolveLid('333@lid')).toBe('628777');
  });

  it('takes from a reload every row whose lid has no write under way', async () => {
    await store.remember('444', '628444', LIVE);
    const second = hold('update');
    const negative = store.remember('333', null, LIVE);
    await second.reached;

    await store.reload();

    expect(store.getCached('444')).toBe('628444');
    second.release();
    await negative;
  });

  it('does not make the write of another lid wait', async () => {
    const write = hold('upsert');
    const report = store.remember('333', '628111', LIVE);
    await write.reached;

    await expect(store.remember('444', '628444', LIVE)).resolves.toBe(true);
    expect(await rowOf('444')).toMatchObject({ phone: '628444', isReported: true });

    write.release();
    await expect(report).resolves.toBe(true);
  });

  it('ends as the same calls made one after another do, however long each statement takes', async () => {
    // A generator with a seed, so a trial that fails can be run again.
    const seeded = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    type Call = { kind: 'report' | 'negative' | 'lookup'; phone: string };
    const make = (on: LidMappingStoreService, lid: string, call: Call): Promise<boolean> =>
      call.kind === 'lookup'
        ? on.rememberIfUnknown(lid, call.phone, LIVE)
        : on.remember(lid, call.kind === 'negative' ? null : call.phone, LIVE);
    const answers = async (on: LidMappingStoreService, lid: string) => {
      const row = await rowOf(lid);
      return {
        row: row && { phone: row.phone, isReported: row.isReported },
        persisted: await on.findPhoneForLid(`${lid}@lid`),
        cached: on.resolveLid(`${lid}@lid`),
        lids: ['628001', '628002', '628003'].map(phone => on.lidsForPhone(phone).includes(lid)),
      };
    };

    // The store whose calls overlap writes through a repository of its own, where every statement takes its time.
    const slow = new Repository(LidMapping, ds.manager);
    let random = seeded(0);
    for (const method of ['query', 'upsert', 'update'] as const) {
      const real = slow[method].bind(slow) as (...args: unknown[]) => Promise<unknown>;
      jest.spyOn(slow, method).mockImplementation((async (...args: unknown[]) => {
        await new Promise(resolve => setTimeout(resolve, Math.floor(random() * 4)));
        return real(...args);
      }) as never);
    }
    const together = new LidMappingStoreService(slow);
    const inSequence = new LidMappingStoreService(repo);
    quiet(together);
    quiet(inSequence);

    const phones = ['628001', '628002', '628003'];
    const kinds = ['report', 'report', 'negative', 'lookup'] as const;
    for (let trial = 0; trial < (pg ? 60 : 150); trial++) {
      random = seeded(trial + 1);
      const calls: Call[] = Array.from({ length: 2 + Math.floor(random() * 4) }, () => ({
        kind: kinds[Math.floor(random() * kinds.length)],
        phone: phones[Math.floor(random() * phones.length)],
      }));
      const [overlapped, sequential] = [`7${trial}`, `8${trial}`];

      await Promise.all(calls.map(call => make(together, overlapped, call)));
      await settled(overlapped, together);
      for (const call of calls) await make(inSequence, sequential, call);
      await settled(sequential, inSequence);

      const got = await answers(together, overlapped);
      // What the store answers from its cache is what the table holds for the lid.
      expect({ trial, calls, cached: got.cached }).toEqual({
        trial,
        calls,
        cached: got.row?.isReported ? got.row.phone : null,
      });
      expect({ trial, calls, ...got }).toEqual({ trial, calls, ...(await answers(inSequence, sequential)) });
    }
  }, 120_000);
});

describe('LidMappingStoreService: a lid whose table write is still under way', () => {
  // SQLite in memory; on PostgreSQL (DATABASE_TYPE=postgres, the test-postgres job) a schema of its own.
  const pg = process.env.DATABASE_TYPE === 'postgres';
  const server = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
  const OWNER = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const savedCap = process.env.LID_MAPPING_CACHE_MAX;
  let ds: DataSource;
  let repo: Repository<LidMapping>;
  let store: LidMappingStoreService;
  let warn: jest.SpyInstance;
  let schema = '';
  const onServer = async (sql: string): Promise<void> => {
    const admin = await new DataSource(server).initialize();
    await admin.query(sql).finally(() => admin.destroy());
  };

  beforeEach(async () => {
    schema = '';
    // A mirror of two lids: the lids reported after one push it out.
    process.env.LID_MAPPING_CACHE_MAX = '2';
    const entities = [LidMapping, Session];
    if (pg) {
      schema = `lid_inflight_${randomUUID().replace(/-/g, '')}`;
      await onServer(`CREATE SCHEMA "${schema}"`);
    }
    ds = await new DataSource(
      pg
        ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities, synchronize: true }
        : { type: 'better-sqlite3', database: ':memory:', entities, synchronize: true },
    ).initialize();
    await ds.getRepository(Session).insert([
      { id: OWNER, name: 'owner', phone: '6290000001' },
      { id: OTHER, name: 'other', phone: '6290000002' },
    ]);
    repo = ds.getRepository(LidMapping);
    await repo.insert({ lid: '333', phone: '628111', sessionId: OWNER, isReported: true });
    store = new LidMappingStoreService(repo);
    warn = jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn');
    await store.onModuleInit();
  });

  afterEach(async () => {
    const activeSchema = schema;
    schema = '';
    try {
      store?.onModuleDestroy();
      if (ds?.isInitialized) await ds.destroy();
    } finally {
      if (pg && activeSchema) await onServer(`DROP SCHEMA IF EXISTS "${activeSchema}" CASCADE`);
      if (savedCap === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = savedCap;
    }
    if (warn) {
      expect(warn).not.toHaveBeenCalled();
      warn.mockClear();
    }
  });

  /** Holds the next call of a repository method until `release` is called; `reached` settles on entry. */
  function hold(method: 'query' | 'upsert' | 'update') {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const reached = new Promise<void>(resolve => (entered = resolve));
    const real = repo[method].bind(repo) as (...args: unknown[]) => Promise<unknown>;
    jest.spyOn(repo, method).mockImplementationOnce((async (...args: unknown[]) => {
      entered();
      await gate;
      return real(...args);
    }) as never);
    return { release, reached };
  }

  /** Holds the table read of the next reload until `release` is called; `reached` settles once the read is out. */
  const holdRead = () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const reached = new Promise<void>(resolve => (entered = resolve));
    const find = repo.find.bind(repo) as (...args: unknown[]) => Promise<unknown>;
    jest.spyOn(repo, 'find').mockImplementationOnce((async (...args: unknown[]) => {
      entered();
      await gate;
      return find(...args);
    }) as never);
    return { release, reached };
  };

  /** The lids reported after lid 333 push it out of a mirror of two. */
  const pushOut = async (): Promise<void> => {
    await store.remember('444', '628444', OWNER);
    await store.remember('555', '628555', OWNER);
  };

  /** What can happen to the mirror entry of lid 333 while a write of the lid is under way. */
  const leaves = [
    ['its entry is in the mirror', () => Promise.resolve()],
    ['later lids pushed its entry out of the mirror', pushOut],
    ['a reload left its entry out of the mirror', () => store.reload()],
  ] as const;

  /** Another node re-maps the lid in the shared table. */
  const peerRemaps = (phone: string) =>
    repo.update({ lid: '333' }, { phone, sessionId: OTHER, isReported: true, updatedAt: new Date() });

  const fence = (phone: string): Promise<boolean> =>
    new ChatScopeService(store).allows({ allowedChats: [`${phone}@c.us`] }, '333@lid');

  /** Every lookup answers `phone` for lid 333, and the chat fence admits it to a key limited to that phone. */
  const answers = async (phone: string): Promise<void> => {
    expect(await store.findPhoneForLid('333@lid')).toBe(phone);
    expect(await store.phonesForLidsPersisted(['333'])).toEqual({ 333: phone });
    expect(await store.findLidsForPhone(phone)).toEqual(['333']);
    expect(await store.lidsForPhonesPersisted([phone])).toEqual({ [phone]: ['333'] });
    expect(await fence(phone)).toBe(true);
  };

  /** Every lookup answers none for lid 333 and for each phone, and the chat fence admits it to no key. */
  const refused = async (phones: string[]): Promise<void> => {
    expect(await store.findPhoneForLid('333@lid')).toBeNull();
    expect(await store.phonesForLidsPersisted(['333'])).toEqual({ 333: null });
    for (const phone of phones) expect(await store.findLidsForPhone(phone)).toEqual([]);
    expect(await store.lidsForPhonesPersisted(phones)).toEqual(Object.fromEntries(phones.map(phone => [phone, []])));
    for (const phone of phones) expect(await fence(phone)).toBe(false);
  };

  describe.each([
    ['a re-map to another phone', 'upsert', () => store.remember('333', '628222', OWNER), '628222'],
    ['a revocation by a display lookup', 'update', () => store.rememberIfUnknown('333', '628222', OTHER), null],
  ] as const)('while %s is being written', (_write, method, start, landed) => {
    describe.each(leaves)('and %s', (_state, leave) => {
      it('answers no phone for the lid, and the lid for neither phone', async () => {
        const held = hold(method);
        const writing = start();
        await held.reached;
        await leave();

        await refused(['628111', '628222']);

        held.release();
        await writing;
        expect(await store.findPhoneForLid('333@lid')).toBe(landed);
        expect(await store.findLidsForPhone('628222')).toEqual(landed ? ['333'] : []);
        expect(await fence('628222')).toBe(landed !== null);
        expect(await fence('628111')).toBe(false);
      });
    });
  });

  describe.each(leaves)('a negative that clears the row while a later write is under way, and %s', (_state, leave) => {
    it('ends what the earlier writes were held against, as it ends a resident entry', async () => {
      const report = hold('upsert');
      const clearing = hold('update'); // the negative's statement
      const contradicting = hold('update'); // the lookup's, which runs behind it
      const remap = store.remember('333', '628222', OWNER);
      await report.reached;
      const negative = store.remember('333', null, OWNER); // the owner's: it clears the row once the report has landed
      const lookup = store.rememberIfUnknown('333', '628444', OTHER); // contradicts the report
      await leave();
      report.release();
      await clearing.reached;
      clearing.release();
      await negative;
      await contradicting.reached; // the lookup is the only write still under way

      await peerRemaps('628333');

      await answers('628333');

      contradicting.release();
      await Promise.all([remap, lookup]);
    });
  });

  // The statements of one lid run in the order of the calls, so a negative can land while a report begun after it, and
  // another negative begun after that, are still to be written.
  describe('a negative that lands before the reports begun after it', () => {
    it('keeps refusing the lid while the newest of two reports is written, the first having landed', async () => {
      const clearing = hold('update'); // the first negative's statement
      const first = hold('upsert');
      const second = hold('upsert');
      const negative = store.remember('333', null, OWNER); // the owner's: it clears 628111
      const reports = [store.remember('333', '628222', OWNER), store.remember('333', '628333', OWNER)];
      const latest = store.remember('333', null, OWNER); // the lid's latest call is a negative again
      await clearing.reached;
      clearing.release();
      await first.reached;
      first.release();
      await second.reached; // 628222 is in the table, 628333 is being written
      expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628222' });

      await refused(['628111', '628222', '628333']);

      second.release();
      await Promise.all([negative, ...reports, latest]);
      expect(await store.findPhoneForLid('333@lid')).toBeNull(); // the last negative cleared the row
    });

    it('keeps refusing the lid while a lookup that contradicts the report written after the negative is under way', async () => {
      const clearing = hold('update'); // the first negative's statement
      const report = hold('upsert');
      const revocation = hold('update'); // the lookup's, which runs behind the report
      const negative = store.remember('333', null, OWNER);
      const remap = store.remember('333', '628222', OWNER);
      const lookup = store.rememberIfUnknown('333', '628444', OTHER); // contradicts the report
      const latest = store.remember('333', null, OWNER);
      await clearing.reached;
      clearing.release();
      await report.reached;
      report.release();
      await revocation.reached; // 628222 is in the table, its revocation is being written
      expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628222', isReported: true });

      await refused(['628111', '628222', '628444']);

      revocation.release();
      await Promise.all([negative, remap, lookup, latest]);
    });

    it('keeps refusing the lid when the newest report failed, an older negative having landed before it', async () => {
      const upsert = repo.upsert.bind(repo);
      jest
        .spyOn(repo, 'upsert')
        .mockImplementationOnce((...args: Parameters<typeof upsert>) => upsert(...args))
        .mockRejectedValueOnce(new Error('connection lost'));
      const negative = store.remember('333', null, OWNER);
      const reports = [store.remember('333', '628222', OWNER), store.remember('333', '628333', OWNER)];
      const refusedNegative = store.remember('333', null, OTHER); // another linked session: the owner keeps the row
      await expect(Promise.all([negative, ...reports, refusedNegative])).resolves.toEqual([true, true, false, true]);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();
      expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628222', sessionId: OWNER });

      await refused(['628222', '628333']); // this node holds a phone the table does not have
    });
  });

  it('keeps refusing the lid when a lookup of the stored phone follows the report and its entry then leaves the mirror', async () => {
    const held = hold('upsert');
    const remap = store.remember('333', '628222', OWNER);
    await held.reached;
    const lookup = store.rememberIfUnknown('333', '628111', OWNER); // queued behind the report
    await pushOut();

    await refused(['628111', '628222']);

    held.release();
    await Promise.all([remap, lookup]);
    expect(await store.findPhoneForLid('333@lid')).toBeNull(); // the lookup contradicted the phone that landed
  });

  // The writes of the lid still carry the report's phone once it has landed, and a lookup that names that phone revokes
  // no row that names it: its failure leaves the lid answering the row, as a lookup of the stored phone does alone.
  it('keeps answering the phone of a report that landed when a lookup of the same phone fails after it', async () => {
    const held = hold('upsert');
    const report = store.remember('333', '628111', OTHER); // the stored phone, from a session not counted yet
    await held.reached;
    jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
    const lookup = store.rememberIfUnknown('333', '628111', OTHER); // queued behind the report, naming the same phone

    held.release();
    await expect(Promise.all([report, lookup])).resolves.toEqual([true, false]);
    warn.mockClear();

    await answers('628111');
  });

  it('answers the stored phone to a report of it that follows a revocation still being written', async () => {
    const held = hold('update');
    const revocation = store.rememberIfUnknown('333', '628222', OTHER);
    await held.reached;
    const report = store.remember('333', '628111', OWNER); // takes the lid off the lookup's distrust

    expect(await store.findPhoneForLid('333@lid')).toBe('628111');
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['333'] });

    held.release();
    await Promise.all([revocation, report]);
    expect(await store.findPhoneForLid('333@lid')).toBe('628111');
  });

  it('keeps answering the stored pair while a repeat of it is written and its entry has left the mirror', async () => {
    const held = hold('query'); // a pair its owner reported before is checked against the row in one statement
    const repeat = store.remember('333', '628111', OWNER);
    await held.reached;
    await pushOut();

    expect(await store.findPhoneForLid('333@lid')).toBe('628111');
    expect(await store.phonesForLidsPersisted(['333'])).toEqual({ 333: '628111' });
    expect(await store.findLidsForPhone('628111')).toEqual(['333']);
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['333'] });

    held.release();
    await repeat;
  });

  it('keeps answering a lid with no write of its own while a sync of new pairs is written past the cap', async () => {
    const held = hold('upsert');
    const first = store.remember('444', '628444', OWNER);
    await held.reached;
    await store.remember('555', '628555', OWNER); // lid 333 is no longer in the mirror

    expect(await store.findPhoneForLid('333@lid')).toBe('628111');
    expect(await store.phonesForLidsPersisted(['333'])).toEqual({ 333: '628111' });
    expect(await store.findLidsForPhone('628111')).toEqual(['333']);
    expect(await store.lidsForPhonesPersisted(['628111'])).toEqual({ 628111: ['333'] });
    expect(await store.findPhoneForLid('444@lid')).toBeNull(); // a new pair answers once its write has landed

    held.release();
    await first;
    expect(await store.findPhoneForLid('444@lid')).toBe('628444');
  });

  describe('once every write of the lid has settled', () => {
    it('answers the table again after a report landed beside a negative the owner rule refused', async () => {
      const report = store.remember('333', '628222', OWNER);
      const negative = store.remember('333', null, OTHER); // another linked session: the owner keeps the row
      await expect(Promise.all([report, negative])).resolves.toEqual([true, true]);
      expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628222', sessionId: OWNER });

      await peerRemaps('628333');

      await answers('628333');
    });

    it('answers the table again after a report landed beside a lookup that revoked it', async () => {
      const report = store.remember('333', '628222', OWNER);
      const lookup = store.rememberIfUnknown('333', '628444', OTHER); // contradicts the report
      await expect(Promise.all([report, lookup])).resolves.toEqual([true, true]);
      expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628222', isReported: false });

      await peerRemaps('628333');

      await answers('628333');
    });

    it('keeps refusing the lid after a report that failed beside a negative the owner rule refused', async () => {
      jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
      const report = store.remember('333', '628222', OWNER);
      const negative = store.remember('333', null, OTHER);
      await expect(Promise.all([report, negative])).resolves.toEqual([false, true]);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();

      await peerRemaps('628333');

      await refused(['628222', '628333']); // this node holds a phone the table does not have
    });

    it('keeps refusing the lid after a later report failed beside a negative the owner rule refused', async () => {
      const upsert = repo.upsert.bind(repo);
      jest
        .spyOn(repo, 'upsert')
        .mockImplementationOnce((...args: Parameters<typeof upsert>) => upsert(...args))
        .mockRejectedValueOnce(new Error('connection lost'));
      const reports = [store.remember('333', '628222', OWNER), store.remember('333', '628333', OWNER)];
      const negative = store.remember('333', null, OTHER);
      await expect(Promise.all([...reports, negative])).resolves.toEqual([true, false, true]);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();

      await peerRemaps('628444');

      await refused(['628333', '628444']);
    });

    it('keeps refusing the lid after a failed report that only a negative the owner rule refused followed', async () => {
      jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.remember('333', '628222', OWNER)).resolves.toBe(false);
      warn.mockClear();
      await expect(store.remember('333', null, OTHER)).resolves.toBe(true);

      await peerRemaps('628333');

      await refused(['628222', '628333']);
    });
  });

  // The table still names the phone a failed write was to replace. The cap's eviction and a reload are no reason to answer it.
  // A query that judges rows in the table binds what the store refuses of them: it must name the lid's row whenever the
  // store answers no phone for it, and no row the store answers.
  describe('the reported rows it lists as refused', () => {
    /** Whether `vetoes` refuse the reported row of `lid` naming `phone`, as the query that binds them does. */
    const refuses = (lid: string, phone: string): boolean => {
      const { unreported, revoking, held } = store.rowVetoes();
      return (
        unreported.includes(lid) ||
        revoking.includes(lid) ||
        held.some(([heldLid, heldPhone]) => heldLid === lid && heldPhone !== phone)
      );
    };
    /** The listed refusals agree with what the store answers for lid 333's row. */
    const agree = async (): Promise<void> => {
      const row = await repo.findOneByOrFail({ lid: '333' });
      const answered = await store.findPhoneForLid('333@lid');
      expect(refuses('333', row.phone!)).toBe(row.isReported && answered === null);
    };

    it('lists none while every write has settled', async () => {
      expect(store.rowVetoes()).toEqual({ unreported: [], revoking: [], held: [] });
      await agree();
    });

    it.each([
      ['a re-map to another phone', 'upsert', () => store.remember('333', '628222', OWNER)],
      ['a revocation by a display lookup', 'update', () => store.rememberIfUnknown('333', '628222', OTHER)],
    ] as const)('lists the row while %s is being written, and not once it landed', async (_write, method, start) => {
      const held = hold(method);
      const writing = start();
      await held.reached;

      expect(refuses('333', '628111')).toBe(true);
      expect(refuses('333', '628222')).toBe(method === 'update');
      await agree();

      held.release();
      await writing;
      expect(store.rowVetoes()).toEqual({ unreported: [], revoking: [], held: [] });
      await agree();
    });

    it.each([
      ['a re-map to another phone', 'upsert', () => store.remember('333', '628222', OWNER)],
      ['a revocation by a display lookup', 'update', () => store.rememberIfUnknown('333', '628222', OTHER)],
    ] as const)('lists the row once %s failed', async (_write, method, start) => {
      jest.spyOn(repo, method).mockRejectedValueOnce(new Error('connection lost'));
      await expect(start()).resolves.toBe(false);
      warn.mockClear();

      expect(refuses('333', '628111')).toBe(true);
      await agree();
    });
  });

  describe('when its write failed and the mirror entry then left', () => {
    const failReport = async (): Promise<void> => {
      jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.remember('333', '628222', OWNER)).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();
    };
    const evicted = (): number => (store as unknown as { failedPhones: Map<string, string> }).failedPhones.size;
    const mirrored = (): string | null | undefined =>
      (store as unknown as { lidToPhone: Map<string, string | null> }).lidToPhone.get('333');

    /** The row the failed report was to replace is read back into the mirror, beside the mark. */
    const readBack = async (): Promise<void> => {
      store.getCached('333'); // a miss: the row is warmed
      // The warm is one table read: wait for it with a deadline, not for a count of event loop turns.
      const deadline = Date.now() + 5000;
      while (mirrored() === undefined && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
      expect(mirrored()).toBe('628111');
      expect(store.getCached('333')).toBeNull(); // no view returns the row the mark refuses
    };

    it('answers no phone after later lids pushed the entry out, and the lid for neither phone', async () => {
      await failReport();
      await pushOut();
      expect(evicted()).toBe(1);

      await refused(['628111', '628222']);
    });

    it('answers no phone after the entry was pushed out and warmed back from the row it distrusts', async () => {
      await failReport();
      await pushOut();
      await readBack();

      await refused(['628111', '628222']);
    });

    // The Baileys store scopes the twin keys of a chat with the synchronous views, and a deletion removes every one.
    describe('and the synchronous views are read', () => {
      const chatsOf = (): BaileysSessionStore => {
        const chats = new BaileysSessionStore(store, 'sess');
        chats.upsertChats([
          { id: '628111@s.whatsapp.net', conversationTimestamp: 1000 },
          { id: '333@lid', conversationTimestamp: 2000 },
        ]);
        return chats;
      };
      const listed = (chats: BaileysSessionStore): string[] => chats.listChats().map(chat => chat.id);

      it('expands a deletion of the phone chat over the lid while no write of the lid failed', () => {
        const chats = chatsOf();
        expect(chats.chatTwins('628111@s.whatsapp.net')).toContain('333@lid');
        expect(chats.chatTwins('333@lid')).toContain('628111@s.whatsapp.net');

        chats.removeChats(['628111@s.whatsapp.net']);

        expect(listed(chats)).toEqual([]);
      });

      it('leaves the lid out for the row warmed back beside the mark, and for the phone of the failed report', async () => {
        await failReport();
        await pushOut();
        await readBack();

        expect(store.resolveLid('333@lid')).toBeNull();
        expect(store.lidsForPhone('628111')).toEqual([]);
        expect(store.lidsForPhone('628222')).toEqual([]);
      });

      it('keeps the deletion of the chat of the replaced phone from reaching the chat of the lid', async () => {
        await failReport();
        await pushOut();
        await readBack();
        const chats = chatsOf();

        expect(chats.chatTwins('628111@s.whatsapp.net')).not.toContain('333@lid');
        chats.removeChats(['628111@s.whatsapp.net']);

        expect(listed(chats)).toEqual(['333@lid']);
      });

      it('keeps the deletion of the chat of the lid from reaching the chat of the replaced phone', async () => {
        await failReport();
        await pushOut();
        await readBack();
        const chats = chatsOf();

        expect(chats.chatTwins('333@lid')).not.toContain('628111@s.whatsapp.net');
        chats.removeChats(['333@lid']);

        expect(listed(chats)).toEqual(['628111@c.us']);
      });

      it('leaves the lid out for every phone while the empty mark stands', async () => {
        await failReport();
        await pushOut();
        await readBack(); // the entry holds the row 628111, which the mark of the failed report refuses
        jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
        // The mark held names another phone, so the lookup of the row's own phone leaves the empty mark.
        await expect(store.rememberIfUnknown('333', '628111', OTHER)).resolves.toBe(false);
        warn.mockClear();

        expect(store.getCached('333')).toBeNull();
        expect(store.resolveLid('333@lid')).toBeNull();
        expect(store.lidsForPhone('628111')).toEqual([]);
        await refused(['628111', '628222']);
      });

      it('keeps the lid for the phone of the report that failed while its entry is in the mirror', async () => {
        await failReport(); // the entry holds 628222, which the mark names

        expect(store.getCached('333')).toBe('628222');
        expect(store.resolveLid('333@lid')).toBe('628222');
        expect(store.lidsForPhone('628222')).toEqual(['333']);
        expect(store.lidsForPhone('628111')).toEqual([]);
        expect(chatsOf().chatTwins('628222@s.whatsapp.net')).toContain('333@lid');
      });

      it('answers the lid again once a report of it has landed', async () => {
        await failReport();
        await pushOut();
        await readBack();

        await expect(store.remember('333', '628222', OWNER)).resolves.toBe(true);

        expect(store.getCached('333')).toBe('628222');
        expect(store.resolveLid('333@lid')).toBe('628222');
        expect(store.lidsForPhone('628222')).toEqual(['333']);
      });
    });

    it('answers no phone when the entry left while the write was under way and the write then failed', async () => {
      let reject!: (err: Error) => void;
      jest.spyOn(repo, 'upsert').mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      );
      const report = store.remember('333', '628222', OWNER);
      await pushOut();
      reject(new Error('connection lost'));
      await expect(report).resolves.toBe(false);
      warn.mockClear();

      await refused(['628111', '628222']);
    });

    it('answers no phone after a revocation by a display lookup failed and the entry was pushed out', async () => {
      jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.rememberIfUnknown('333', '628222', OTHER)).resolves.toBe(false);
      warn.mockClear();
      await pushOut();

      await refused(['628111', '628222']);
    });

    describe.each([
      ['later lids pushed its entry out', pushOut],
      ['a reload left it out', () => store.reload()],
    ] as const)('a revocation by a display lookup that fails after %s', (_state, leave) => {
      it('keeps refusing the lid, and the lid for neither phone', async () => {
        let reject!: (err: Error) => void;
        const entered = new Promise<void>(resolve =>
          jest.spyOn(repo, 'update').mockImplementationOnce(
            () =>
              new Promise((_, fail) => {
                reject = fail;
                resolve();
              }),
          ),
        );
        const lookup = store.rememberIfUnknown('333', '628222', OTHER); // contradicts the stored 628111
        await entered;
        await leave();
        await refused(['628111', '628222']); // refused while the revocation is written

        reject(new Error('connection lost'));
        await expect(lookup).resolves.toBe(false);
        warn.mockClear();

        expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628111', isReported: true });
        await refused(['628111', '628222']);
      });
    });

    it('keeps refusing the lid when a lookup of the stored phone overlaps the revocation that fails', async () => {
      let reject!: (err: Error) => void;
      const entered = new Promise<void>(resolve =>
        jest.spyOn(repo, 'update').mockImplementationOnce(
          () =>
            new Promise((_, fail) => {
              reject = fail;
              resolve();
            }),
        ),
      );
      const revocation = store.rememberIfUnknown('333', '628222', OTHER); // contradicts the stored 628111
      await entered;
      const repeat = store.rememberIfUnknown('333', '628111', OWNER); // the stored phone, queued behind it
      reject(new Error('connection lost'));
      await expect(Promise.all([revocation, repeat])).resolves.toEqual([false, true]);
      warn.mockClear();
      await pushOut();

      await refused(['628111', '628222']);
    });

    // A lookup revokes only the reported rows that name another phone than its own, so one that repeats the phone of the
    // row hides nothing, however often it fails, and the row another node wrote after it is refused as it would have been
    // had the lookup landed.
    it('keeps answering the stored phone when a lookup of it fails, and refuses the row another node writes after', async () => {
      jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.rememberIfUnknown('333', '628111', OTHER)).resolves.toBe(false);
      warn.mockClear();
      await pushOut();

      expect(evicted()).toBe(1);
      await answers('628111');

      jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.rememberIfUnknown('333', '628111', OTHER)).resolves.toBe(false); // the same lookup again
      warn.mockClear();
      expect(evicted()).toBe(1);
      await answers('628111');

      await peerRemaps('628333'); // the lookup would have revoked this row
      await refused(['628111', '628333']);

      await expect(store.remember('333', '628333', OWNER)).resolves.toBe(true);
      expect(evicted()).toBe(0);
      await answers('628333');
    });

    it('refuses the stored phone while a report of another phone is written after a lookup of it that failed', async () => {
      let reject!: (err: Error) => void;
      const entered = new Promise<void>(resolve =>
        jest.spyOn(repo, 'update').mockImplementationOnce(
          () =>
            new Promise((_, fail) => {
              reject = fail;
              resolve();
            }),
        ),
      );
      const lookup = store.rememberIfUnknown('333', '628111', OTHER); // names the stored phone
      await entered;
      const held = hold('upsert');
      const report = store.remember('333', '628222', OWNER); // queued behind the lookup
      reject(new Error('connection lost'));
      await expect(lookup).resolves.toBe(false);
      warn.mockClear();
      await held.reached;
      await pushOut();

      await refused(['628111', '628222']); // the mark of the lookup does not outrank the report under way

      held.release();
      await report;
      await answers('628222');
    });

    // The statement revokes any reported row that names another phone than the lookup's, whatever the mirror holds: the
    // row another node reported is revoked when the statement lands, so it is not answered when the statement fails.
    describe.each([
      ['a display-only row', false],
      ['a reported row', true],
    ] as const)('a lookup of the phone %s holds', (_row, isReported) => {
      const remapped = async (): Promise<void> => {
        await repo.update({ lid: '333' }, { isReported });
        await store.reload();
        await peerRemaps('628333'); // reported by another node, which this node's mirror has not seen
      };

      it('revokes the row another node reported when it lands', async () => {
        await remapped();

        await expect(store.rememberIfUnknown('333', '628111', OTHER)).resolves.toBe(true);

        await refused(['628111', '628333']);
      });

      it('answers no phone when it fails, as it would have left the lid had it landed', async () => {
        await remapped();
        jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));

        await expect(store.rememberIfUnknown('333', '628111', OTHER)).resolves.toBe(false);
        warn.mockClear();

        await refused(['628111', '628333']);
      });
    });

    it('answers no phone when a lookup of a lid the mirror does not hold fails, and the table holds a reported row', async () => {
      await pushOut(); // 333 is not in the mirror
      jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));

      await expect(store.rememberIfUnknown('333', '628666', OTHER)).resolves.toBe(false);
      warn.mockClear();

      await refused(['628111', '628666']);
    });

    it('keeps refusing the lid when a lookup of the stored phone fails after the report that replaced it failed', async () => {
      await failReport(); // 628222 did not reach the table, which still names 628111
      jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.rememberIfUnknown('333', '628111', OTHER)).resolves.toBe(false); // contradicts 628222
      warn.mockClear();
      await pushOut();

      await refused(['628111', '628222']);
    });

    it('keeps refusing the lid when another node re-maps it, as it did while the entry was resident', async () => {
      await failReport();
      await pushOut();
      await peerRemaps('628333');

      await refused(['628111', '628222', '628333']);
    });

    it('answers the table again once a report of the lid has landed', async () => {
      await failReport();
      await pushOut();

      await expect(store.remember('333', '628222', OWNER)).resolves.toBe(true);

      expect(evicted()).toBe(0);
      await answers('628222');
    });

    it('answers the table again once a report of the lid begins and its write fails the same way', async () => {
      await failReport();
      await pushOut();
      await peerRemaps('628333');
      jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
      await expect(store.remember('333', '628333', OWNER)).resolves.toBe(false);
      warn.mockClear();
      await pushOut();
      expect(evicted()).toBe(1);

      await answers('628333'); // the report of the phone the table holds replaced the mark of the one before it
    });

    it('answers the table again once a negative has cleared the row', async () => {
      await failReport();
      await pushOut();

      await expect(store.remember('333', null, OWNER)).resolves.toBe(true);
      await peerRemaps('628333');

      expect(evicted()).toBe(0);
      await answers('628333');
    });

    // The entry leaves the mirror while the negative's statement is under way: the negative has cleared the row all the
    // same, so the mark that guarded the row it replaced ends with it and the lid answers what the table holds.
    describe.each([
      ['later lids pushed its entry out of the mirror', pushOut],
      ['a reload left its entry out of the mirror', () => store.reload()],
    ] as const)('and %s while its statement is under way', (_state, leave) => {
      it('answers the table again once the negative has cleared the row', async () => {
        await failReport();
        const clearing = hold('update');
        const negative = store.remember('333', null, OWNER);
        await clearing.reached;
        await leave();
        clearing.release();
        await expect(negative).resolves.toBe(true);
        expect((await repo.findOneBy({ lid: '333' }))?.phone).toBeNull();
        await peerRemaps('628333');

        expect(evicted()).toBe(0);
        await answers('628333');
      });
    });

    it('answers the table after a reload, which replaces it', async () => {
      await failReport();
      await pushOut();

      await store.reload();

      expect(evicted()).toBe(0);
      await answers('628111');
    });

    it('keeps no more marks than the mirror holds entries, the oldest dropped first', async () => {
      for (const lid of ['601', '602', '603', '604']) {
        jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
        await expect(store.remember(lid, `62${lid}`, OWNER)).resolves.toBe(false);
        warn.mockClear();
      }
      await pushOut();

      expect(evicted()).toBe(2); // the cap of this mirror
    });

    // The mirror answers when the table cannot be read, and a lid with a failed write can have the row it distrusts
    // warmed back into it beside its mark: the readers judge that entry as they judge a row.
    describe('and the table then cannot be read', () => {
      const unreadable = (): void => {
        jest.spyOn(repo, 'findOne').mockRejectedValue(new Error('the database is down'));
        jest.spyOn(repo, 'find').mockRejectedValue(new Error('the database is down'));
      };

      /** The row 628111 is warmed back into the mirror, beside the mark of a failed report of 628222. */
      const warmedBack = async (): Promise<void> => {
        await failReport();
        await pushOut();
        await readBack();
        expect(evicted()).toBe(1);
      };

      it('answers no phone for the lid, and the lid for neither phone', async () => {
        await warmedBack();
        await refused(['628111', '628222']); // the mark refuses the row while the table is read

        unreadable();

        await refused(['628111', '628222']);
        warn.mockClear();
      });

      it('answers no phone for a lid whose write failed while a reload read the table, once its row was warmed back', async () => {
        const read = holdRead();
        const reloading = store.reload();
        await read.reached;
        let reject!: (err: Error) => void;
        const entered = new Promise<void>(resolve =>
          jest.spyOn(repo, 'upsert').mockImplementationOnce(
            () =>
              new Promise((_, fail) => {
                reject = fail;
                resolve();
              }),
          ),
        );
        const report = store.remember('333', '628222', OWNER); // the reload leaves the lid out of its snapshot
        await entered;
        read.release();
        await reloading;
        reject(new Error('connection lost'));
        await expect(report).resolves.toBe(false);
        warn.mockClear();
        await readBack();

        unreadable();

        await refused(['628111', '628222']);
        warn.mockClear();
      });

      it('answers no phone from the mirror for a lid of a batch whose read failed after another batch was read', async () => {
        await warmedBack();
        const others = Array.from({ length: 500 }, (_, i) => `9${String(i).padStart(3, '0')}`); // the first batch
        const find = repo.find.bind(repo) as (...args: unknown[]) => Promise<unknown>;
        jest
          .spyOn(repo, 'find')
          .mockImplementationOnce(((...args: unknown[]) => find(...args)) as never)
          .mockRejectedValue(new Error('the database is down'));

        const answered = await store.phonesForLidsPersisted([...others, '333']);

        expect(answered['333']).toBeNull();
        expect(answered[others[0]]).toBeNull();
      });

      it('answers the phone its entry holds for a lid with no failed write, and for a report not stored yet', async () => {
        unreadable();
        await answers('628111');

        warn.mockClear();
        jest.restoreAllMocks();
        jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
        await expect(store.remember('333', '628222', OWNER)).resolves.toBe(false); // its entry holds the new phone
        warn.mockClear();
        unreadable();

        expect(await store.findPhoneForLid('333@lid')).toBe('628222');
        expect(await store.findLidsForPhone('628222')).toEqual(['333']);
        expect(await store.findLidsForPhone('628111')).toEqual([]);
        warn.mockClear();
      });
    });
  });

  // A reload ends the marks made before its read, against the table it replaced. A write that fails while the read is out
  // makes its mark after that, for a lid the reload does not take from its snapshot: nothing else refuses the lid then.
  describe('when its write fails while a reload reads the table', () => {
    describe.each([
      ['a re-map of the lid', 'upsert', () => store.remember('333', '628222', OWNER)],
      ['a revocation by a display lookup', 'update', () => store.rememberIfUnknown('333', '628222', OTHER)],
    ] as const)('%s', (_write, method, start) => {
      /** Fails the statement of the write once the read of a reload is out, and returns the reload and the read. */
      const failWhileReading = async () => {
        const read = holdRead();
        const reloading = store.reload();
        await read.reached;
        let reject!: (err: Error) => void;
        const entered = new Promise<void>(resolve =>
          jest.spyOn(repo, method).mockImplementationOnce(
            () =>
              new Promise((_, fail) => {
                reject = fail;
                resolve();
              }),
          ),
        );
        const writing = start();
        await entered;
        reject(new Error('connection lost'));
        await expect(writing).resolves.toBe(false);
        warn.mockClear();
        return { read, reloading };
      };

      it('keeps refusing the lid once the reload has ended, and the lid for neither phone', async () => {
        const { read, reloading } = await failWhileReading();
        await refused(['628111', '628222']); // while the read is out

        read.release();
        await reloading;

        expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628111', isReported: true });
        await refused(['628111', '628222']);
      });

      it('answers the table again once a report of the lid has landed', async () => {
        const { read, reloading } = await failWhileReading();
        read.release();
        await reloading;

        await expect(store.remember('333', '628222', OWNER)).resolves.toBe(true);

        await answers('628222');
      });
    });
  });

  // The marks are bounded like the mirror, and the mirror is not where they live: a sync of more lids than the bound, while
  // the database is down, drops the oldest of them, and nothing else says what this node held for those lids.
  describe('when more writes fail than there are marks', () => {
    type Inner = {
      droppedMarks?: Uint8Array;
      failedPhones: Map<string, string>;
      failedWrites: Set<string>;
      lidToPhone: Map<string, string | null>;
      pendingLookups: Set<string>;
      recordDropped(lid: string): void;
      markDropped(lid: string): boolean;
    };
    const inner = (): Inner => store as unknown as Inner;
    const marks = (): number => inner().failedPhones.size;

    /** What the last of the failing syncs below logged. */
    let logged: string[] = [];
    const forgotten = (): number => logged.filter(line => line.includes('Failed lid writes are remembered')).length;

    /** Every report of these lids fails, as in a sync while the database is down; the database is back when this returns. */
    const failReports = async (reports: Array<[string, string]>): Promise<void> => {
      const upsert = jest.spyOn(repo, 'upsert').mockRejectedValue(new Error('connection lost'));
      for (const [lid, phone] of reports) await expect(store.remember(lid, phone, OWNER)).resolves.toBe(false);
      upsert.mockRestore();
      logged = (warn.mock.calls as unknown[][]).map(call => String(call[0]));
      warn.mockClear();
    };

    /** Every display lookup of these lids fails, as above. */
    const failLookups = async (lookups: Array<[string, string]>): Promise<void> => {
      const update = jest.spyOn(repo, 'update').mockRejectedValue(new Error('connection lost'));
      for (const [lid, phone] of lookups) await expect(store.rememberIfUnknown(lid, phone, OTHER)).resolves.toBe(false);
      update.mockRestore();
      logged = (warn.mock.calls as unknown[][]).map(call => String(call[0]));
      warn.mockClear();
    };

    const rowsOf = async (...pairs: Array<[string, string]>): Promise<void> => {
      for (const [lid, phone] of pairs) await repo.insert({ lid, phone, sessionId: OWNER, isReported: true });
    };

    it('keeps refusing a lid whose mark was dropped, whichever phone another node re-maps it to', async () => {
      await store.remember('333', '628222', OWNER); // lands
      const upsert = jest.spyOn(repo, 'upsert').mockRejectedValue(new Error('connection lost'));
      await expect(store.remember('333', '628333', OWNER)).resolves.toBe(false); // 628333 never reaches the table
      for (const lid of ['601', '602']) await expect(store.remember(lid, `62${lid}`, OWNER)).resolves.toBe(false); // new lids, no row
      upsert.mockRestore();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed lid writes are remembered'));
      warn.mockClear();

      expect(marks()).toBe(2); // 601 and 602: the mark of 333 went, and its entry with it
      expect(inner().lidToPhone.has('333')).toBe(false);
      await refused(['628222', '628333']);

      await peerRemaps('628444'); // another node re-maps it
      await refused(['628222', '628333', '628444']);
    });

    it('keeps refusing every lid whose re-map failed in a sync of more lids than the marks hold', async () => {
      const lids = ['401', '402', '403', '404', '405'];
      await rowsOf(...lids.map((lid): [string, string] => [lid, `62810${lid}`]));
      await store.reload();
      await failReports(lids.map((lid): [string, string] => [lid, `62820${lid}`]));

      for (const lid of lids) {
        expect(await store.findPhoneForLid(`${lid}@lid`)).toBeNull();
        expect(await new ChatScopeService(store).allows({ allowedChats: [`62810${lid}@c.us`] }, `${lid}@lid`)).toBe(
          false,
        );
      }
      expect(marks()).toBe(2);
    });

    it('is not warmed back from the row it may have been refused for', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);

      expect(store.getCached('333')).toBeUndefined();
      expect(inner().pendingLookups.has('333')).toBe(false); // nothing is read to warm it
      await refused(['628111', '628222']);
    });

    it('is not warmed back by a read that began before its mark was dropped', async () => {
      await failReports([['333', '628222']]);
      await pushOut(); // the mark of 333 outlives its entry
      const find = repo.findOne.bind(repo) as (...args: unknown[]) => Promise<unknown>;
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const reached = new Promise<void>(resolve => (entered = resolve));
      jest.spyOn(repo, 'findOne').mockImplementationOnce((async (...args: unknown[]) => {
        entered();
        await gate;
        return find(...args);
      }) as never);
      store.getCached('333'); // the read that warms it is out
      await reached;
      await failReports([
        ['601', '628601'],
        ['602', '628602'],
      ]); // the mark of 333 goes while it is

      release();
      const deadline = Date.now() + 5000;
      while (inner().pendingLookups.has('333') && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));

      expect(store.getCached('333')).toBeUndefined();
      await refused(['628111', '628222']);
    });

    it('refuses a lid kept in the mirror when its mark goes, and the lid for neither phone', async () => {
      await failLookups([['333', '628777']]); // contradicts the stored 628111: its revocation is not stored
      expect(inner().lidToPhone.has('333')).toBe(true);
      await failLookups([
        ['601', '628601'],
        ['602', '628602'],
      ]);

      expect(inner().failedPhones.has('333')).toBe(false);
      expect(inner().lidToPhone.has('333')).toBe(false);
      await refused(['628111', '628777']);
    });

    it('keeps refusing a lid whose mark went when a lookup of the stored phone fails after it', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]); // the mark of 333, which 628222 was to replace the row 628111 with, went
      await failLookups([['333', '628111']]); // names the phone the stale row holds

      await refused(['628111', '628222']); // a mark that names 628111 would answer the phone 628222 replaced
    });

    it('refuses the lid of a lookup that named the row it holds, once its mark went', async () => {
      await failLookups([
        ['333', '628111'], // names the row: nothing contradicts it, and the statement may still have revoked another node's
        ['601', '628601'],
        ['602', '628602'],
      ]);

      await refused(['628111']);
    });

    it('answers the phone a report of the lid stored, and goes on answering it once the entry has left', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);

      await expect(store.remember('333', '628222', OWNER)).resolves.toBe(true);
      await answers('628222');
      await pushOut();
      await answers('628222');
    });

    /** A sync of five lids while the database is down: the marks of 401, 402 and 403 go, those of 404 and 405 stay. */
    const failFive = async (): Promise<void> => {
      const lids = ['401', '402', '403', '404', '405'];
      await rowsOf(...lids.map((lid): [string, string] => [lid, `62810${lid}`]));
      await store.reload();
      await failReports(lids.map((lid): [string, string] => [lid, `62820${lid}`]));
      expect([...inner().failedPhones.keys()]).toEqual(['404', '405']);
    };
    const reportAgain = async (...lids: string[]): Promise<void> => {
      for (const lid of lids) await expect(store.remember(lid, `62820${lid}`, OWNER)).resolves.toBe(true);
    };
    /** The phone the lid answers, and whether a key limited to the phone its report stored reaches it. */
    const answersFor = async (lid: string): Promise<{ phone: string | null; fence: boolean }> => ({
      phone: await store.findPhoneForLid(`${lid}@lid`),
      fence: await new ChatScopeService(store).allows({ allowedChats: [`62820${lid}@c.us`] }, `${lid}@lid`),
    });

    it('keeps the marks of the failed writes, and warns of none, while lids whose marks went are reported again', async () => {
      await failFive();
      const later = performance.now() + 61_000; // past the one-a-minute throttle of the warnings
      (store as unknown as { now: () => number }).now = () => later;

      await reportAgain('401', '402');

      expect([...inner().failedPhones.keys()]).toEqual(['404', '405']); // a landed report is no failed write
      expect(warn).not.toHaveBeenCalled();
      expect(await answersFor('401')).toEqual({ phone: '62820401', fence: true });
      expect(await answersFor('402')).toEqual({ phone: '62820402', fence: true });
      expect(await store.findPhoneForLid('404@lid')).toBeNull();
    });

    it('keeps answering a lid reported again after its mark went, while later writes of other lids fail past the bound', async () => {
      await failFive();
      await reportAgain('401');

      await failReports([
        ['601', '628601'],
        ['602', '628602'],
      ]);

      expect(inner().lidToPhone.has('401')).toBe(false);
      expect(await answersFor('401')).toEqual({ phone: '62820401', fence: true });
    });

    it('answers the phone another node maps a lid to after a report of it landed, once its mark went', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);
      await expect(store.remember('333', '628222', OWNER)).resolves.toBe(true);
      await answers('628222');

      await peerRemaps('628444');

      await answers('628444');
    });

    it('warms a lid reported again after its mark went back into the mirror once its entry has left', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);
      await expect(store.remember('333', '628222', OWNER)).resolves.toBe(true);
      await pushOut();

      expect(store.getCached('333')).toBeUndefined(); // a miss: its row is read
      const deadline = Date.now() + 5000;
      while (!inner().lidToPhone.has('333') && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));

      expect(store.getCached('333')).toBe('628222');
      expect(store.lidsForPhone('628222')).toEqual(['333']);
    });

    it('refuses a lid reported again once the mark of a later failed write of it goes too', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);
      await expect(store.remember('333', '628222', OWNER)).resolves.toBe(true);

      await failReports([
        ['333', '628333'],
        ['603', '628603'],
        ['604', '628604'],
      ]);

      await refused(['628222', '628333']);
      await peerRemaps('628444');
      await refused(['628222', '628333', '628444']);
    });

    // Past the bound the lid reported again least lately is forgotten again: it answers no phone once its entry has
    // left, until it is reported again or the mapping reloads.
    it('keeps the lids reported again most lately past the bound, and refuses the oldest once its entry has left', async () => {
      await failFive();
      await reportAgain('401', '402', '401', '403'); // 401 again: 402 is now the oldest

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Lids reported again after their failed write'));
      warn.mockClear();
      await pushOut(); // no entry is left for any of them

      expect(await answersFor('401')).toEqual({ phone: '62820401', fence: true });
      expect(await answersFor('403')).toEqual({ phone: '62820403', fence: true });
      expect(await answersFor('402')).toEqual({ phone: null, fence: false });

      await reportAgain('402');
      warn.mockClear(); // 401 goes in its turn

      expect(await answersFor('402')).toEqual({ phone: '62820402', fence: true });
    });

    it('answers only the phone of a report of the lid under way, whatever its row says', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);
      const held = hold('upsert');
      const report = store.remember('333', '628333', OWNER);
      await held.reached;
      await pushOut();

      await refused(['628111', '628222', '628333']);

      await peerRemaps('628333'); // another node names the phone this node is writing
      await answers('628333');

      held.release();
      await report;
      await answers('628333');
    });

    it('refuses the lid while a lookup or a negative of it is under way, neither being a report', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);
      const checking = hold('update'); // the statement of a lookup that names the row
      const lookup = store.rememberIfUnknown('333', '628111', OTHER);
      await checking.reached;

      await refused(['628111', '628222']);

      checking.release();
      await lookup;
      const clearing = hold('update'); // the statement of the negative
      const negative = store.remember('333', null, OWNER);
      await clearing.reached;

      await refused(['628111', '628222']);

      clearing.release();
      await negative;
    });

    it('refuses the lid when the mark of its failed lookup goes while a write of it that came after is under way', async () => {
      const repeat = hold('query'); // a report of the stored phone its owner reported before: one statement
      const report = store.remember('333', '628111', OWNER);
      await repeat.reached;
      let reject!: (err: Error) => void;
      const failing = new Promise<void>(resolve =>
        jest.spyOn(repo, 'update').mockImplementationOnce(
          () =>
            new Promise((_, fail) => {
              reject = fail;
              resolve();
            }),
        ),
      );
      const lookup = store.rememberIfUnknown('333', '628111', OTHER); // names the row: nothing contradicts it
      const clearing = hold('update'); // the negative's statement, which runs behind the lookup's
      const negative = store.remember('333', null, OWNER);
      repeat.release();
      await report; // the row is what the report stored
      await failing;
      reject(new Error('connection lost'));
      await expect(lookup).resolves.toBe(false);
      warn.mockClear();
      await failReports([
        ['601', '628601'],
        ['602', '628602'],
      ]); // the mark of the lookup goes, and the negative is still being written
      expect(inner().failedPhones.has('333')).toBe(false);

      await refused(['628111']);

      clearing.release();
      await negative;
    });

    it('answers only the phone of the newest of two reports of the lid once the older has landed', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);
      const older = hold('upsert');
      const newer = hold('upsert');
      const reports = [store.remember('333', '628222', OWNER), store.remember('333', '628333', OWNER)];
      await older.reached;
      older.release();
      await newer.reached; // the table names 628222 and 628333 is being written

      expect(await repo.findOneBy({ lid: '333' })).toMatchObject({ phone: '628222' });
      await refused(['628111', '628222', '628333']);

      newer.release();
      await Promise.all(reports);
      await answers('628333');
    });

    it('answers the table for a lid no write of its own failed, while a sync of other lids fails past the bound', async () => {
      await rowsOf(['777', '628777']);
      await store.reload();
      await failReports([
        ['601', '628601'],
        ['602', '628602'],
        ['603', '628603'],
        ['604', '628604'],
      ]);
      await failLookups([
        ['605', '628605'],
        ['606', '628606'],
        ['607', '628607'],
      ]);

      expect(await store.findPhoneForLid('777@lid')).toBe('628777');
      expect(await new ChatScopeService(store).allows({ allowedChats: ['628777@c.us'] }, '777@lid')).toBe(true);
      expect(await store.findPhoneForLid('333@lid')).toBe('628111');
    });

    it('records nothing while the writes land, however many lids the sync holds', async () => {
      for (const lid of ['601', '602', '603', '604', '605', '606']) await store.remember(lid, `62${lid}`, OWNER);
      for (const lid of ['607', '608', '609']) await store.rememberIfUnknown(lid, `62${lid}`, OTHER);

      expect(marks()).toBe(0);
      expect(inner().droppedMarks).toBeUndefined();
    });

    it('holds marks and entries within their bounds, and the record in the size it started with', async () => {
      const lids = Array.from({ length: 12 }, (_, i) => `7${String(i).padStart(2, '0')}`);
      await failReports(lids.slice(0, 6).map((lid): [string, string] => [lid, `62${lid}`]));
      expect(forgotten()).toBe(1); // once, however many marks went
      await failLookups(lids.slice(6).map((lid): [string, string] => [lid, `62${lid}`]));

      expect(marks()).toBe(2); // the cap of this mirror
      expect(forgotten()).toBe(0); // the lookups: the warning is logged once a minute, and the reports logged it
      expect(inner().lidToPhone.size).toBeLessThanOrEqual(2);
      expect(inner().failedWrites.size).toBeLessThanOrEqual(2);
      expect(inner().droppedMarks?.length).toBe(1 << 17);
    });

    it('keeps the lid of a mark dropped while the read of a reload was out refused after the reload', async () => {
      const read = holdRead();
      const reloading = store.reload();
      await read.reached;
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]); // each is a lid whose write began while the read was out

      read.release();
      await reloading;

      await refused(['628111', '628222']);
    });

    it('ends with a reload, which replaces the table and the marks with it', async () => {
      await failReports([
        ['333', '628222'],
        ['601', '628601'],
        ['602', '628602'],
      ]);
      await refused(['628111', '628222']);

      await store.reload();
      await pushOut(); // the lid has no entry in the mirror, as when it was refused

      await answers('628111');
    });

    it('also refuses a lid that shares the bit of a mark that was dropped, while it has no entry in the mirror', async () => {
      inner().recordDropped('333');
      // The record is a bit per hash of the lid, so some other lid names the same bit.
      let twin = 0;
      while (!inner().markDropped(`9${twin}`)) if (++twin > 50_000_000) throw new Error('no lid shares the bit');
      const lid = `9${twin}`;
      await rowsOf([lid, '628999']);
      await store.reload(); // the lid is in the mirror, and the reload ended the record
      inner().recordDropped('333');

      expect(await store.findPhoneForLid(`${lid}@lid`)).toBe('628999'); // its entry vouches for the row

      await pushOut();

      expect(await store.findPhoneForLid(`${lid}@lid`)).toBeNull();

      await store.reload();

      expect(await store.findPhoneForLid(`${lid}@lid`)).toBe('628999');
    });
  });
});

describe('LidMappingStoreService: the readers agree with the table once overlapping calls have settled', () => {
  // SQLite in memory; on PostgreSQL (DATABASE_TYPE=postgres, the test-postgres job) a schema of its own, where a pool
  // hands the statements of two writes to two connections.
  const pg = process.env.DATABASE_TYPE === 'postgres';
  const server = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
  // Two linked sessions, one logged out, and one that is not in `sessions` at all.
  const LIVE1 = '11111111-1111-4111-8111-111111111111';
  const LIVE2 = '22222222-2222-4222-8222-222222222222';
  const LOGGED_OUT = '33333333-3333-4333-8333-333333333333';
  const DELETED = '44444444-4444-4444-8444-444444444444';
  const PEER_PHONE = '628999';
  const PHONES = ['628001', '628002', '628003'];
  const MODES = ['plain', 'reload', 'evict', 'fail', 'failreload'] as const;
  let ds: DataSource;
  let schema = '';
  const onServer = async (sql: string): Promise<void> => {
    const admin = await new DataSource(server).initialize();
    await admin.query(sql).finally(() => admin.destroy());
  };

  beforeAll(async () => {
    schema = '';
    const entities = [LidMapping, Session];
    if (pg) {
      schema = `lid_readers_${randomUUID().replace(/-/g, '')}`;
      await onServer(`CREATE SCHEMA "${schema}"`);
    }
    ds = await new DataSource(
      pg
        ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities, synchronize: true }
        : { type: 'better-sqlite3', database: ':memory:', entities, synchronize: true },
    ).initialize();
    await ds.getRepository(Session).insert([
      { id: LIVE1, name: 'live1', phone: '6290000001' },
      { id: LIVE2, name: 'live2', phone: '6290000002' },
      { id: LOGGED_OUT, name: 'logged out' },
    ]);
  });

  afterAll(async () => {
    const activeSchema = schema;
    schema = '';
    try {
      if (ds?.isInitialized) await ds.destroy();
    } finally {
      if (pg && activeSchema) await onServer(`DROP SCHEMA IF EXISTS "${activeSchema}" CASCADE`);
    }
  });

  // A generator with a seed, so a trial that fails can be run again.
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const tick = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (done: () => boolean, what: string): Promise<void> => {
    const deadline = performance.now() + 10_000;
    while (!done()) {
      if (performance.now() >= deadline) throw new Error(what);
      await tick(1);
    }
  };

  type Call = { kind: 'report' | 'negative' | 'lookup'; phone: string; session: string | undefined; delay: number };
  type Internals = {
    unsettledWrites: Map<string, unknown>;
    pendingLookups: Set<string>;
    racedLookups: Set<string>;
    reloadsOut: Set<unknown>;
    turns: Map<string, unknown>;
    failedWrites: Set<string>;
    lidToPhone: Map<string, string | null>;
    phoneToLids: Map<string, Set<string>>;
  };

  /** What every lookup answers for the lid and for each phone. */
  const lookups = async (store: LidMappingStoreService, lid: string, phones: string[]) => {
    const batch = await store.lidsForPhonesPersisted(phones);
    return {
      phone: await store.findPhoneForLid(`${lid}@lid`),
      batch: (await store.phonesForLidsPersisted([lid]))[lid],
      lids: await Promise.all(phones.map(async phone => (await store.findLidsForPhone(phone)).includes(lid))),
      batchLids: phones.map(phone => batch[phone].includes(lid)),
    };
  };

  it.each(MODES)(
    'answers the table, with no veto left behind by a write that landed (%s)',
    async mode => {
      const savedCap = process.env.LID_MAPPING_CACHE_MAX;
      if (mode === 'evict') process.env.LID_MAPPING_CACHE_MAX = '2'; // the lids reported beside a trial push its lid out
      const slow = new Repository(LidMapping, ds.manager);
      const store = new LidMappingStoreService(slow);
      if (savedCap === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
      else process.env.LID_MAPPING_CACHE_MAX = savedCap;
      const logger = (store as unknown as { logger: { warn: () => void; log: () => void } }).logger;
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      jest.spyOn(logger, 'log').mockImplementation(() => undefined);
      // Every statement takes its time, and in the failing modes one in five of the writes fails.
      let random = seeded(0);
      const failing = mode === 'fail' || mode === 'failreload';
      for (const method of ['query', 'upsert', 'update', 'findOne', 'find'] as const) {
        const real = slow[method].bind(slow) as (...args: unknown[]) => Promise<unknown>;
        jest.spyOn(slow, method).mockImplementation((async (...args: unknown[]) => {
          await tick(Math.floor(random() * 4));
          if (failing && method !== 'findOne' && method !== 'find' && random() < 0.2) {
            throw new Error('connection lost');
          }
          return real(...args);
        }) as never);
      }
      await store.onModuleInit();
      const inner = store as unknown as Internals;

      const kinds: Call['kind'][] = ['report', 'report', 'report', 'negative', 'lookup'];
      const sessions = [LIVE1, LIVE1, LIVE2, LIVE2, LOGGED_OUT, DELETED, undefined];
      const trials = pg ? 30 : 80;
      const mismatches: unknown[] = [];
      for (let trial = 0; trial < trials && mismatches.length < 3; trial++) {
        random = seeded(trial * 7919 + MODES.indexOf(mode) + 1);
        const calls: Call[] = Array.from({ length: 2 + Math.floor(random() * 5) }, () => ({
          kind: kinds[Math.floor(random() * kinds.length)],
          phone: PHONES[Math.floor(random() * PHONES.length)],
          session: sessions[Math.floor(random() * sessions.length)],
          delay: Math.floor(random() * 7),
        }));
        const lid = `7${MODES.indexOf(mode)}${trial}`;
        const began: Call[] = [];
        const work = calls.map(async call => {
          await tick(call.delay);
          began.push(call);
          return call.kind === 'lookup'
            ? store.rememberIfUnknown(lid, call.phone, call.session)
            : store.remember(lid, call.kind === 'negative' ? null : call.phone, call.session);
        });
        const beside: Promise<unknown>[] = [];
        if (mode === 'reload' || mode === 'failreload')
          beside.push(tick(Math.floor(random() * 8)).then(() => store.reload()));
        if (mode === 'evict') {
          for (let i = 0; i < 4; i++) {
            const other = `9${trial}${i}`;
            beside.push(tick(Math.floor(random() * 8)).then(() => store.remember(other, `62877${i}`, LIVE1)));
          }
        }
        await Promise.all([...work, ...beside]);
        await until(
          () => inner.unsettledWrites.size === 0 && inner.reloadsOut.size === 0 && inner.turns.size === 0,
          `trial ${trial}: the writes did not settle`,
        );

        const row = await ds.getRepository(LidMapping).findOneBy({ lid });
        const tablePhone = row?.isReported ? row.phone : null;
        const answered = await lookups(store, lid, PHONES);
        // The next synchronous read warms the mirror from the table.
        store.getCached(lid);
        await until(() => !inner.pendingLookups.has(lid), `trial ${trial}: the mirror was not warmed`);
        const mirror = store.resolveLid(`${lid}@lid`);

        const problems: string[] = [];
        // A lookup never answers a phone the table does not report for the lid.
        if (answered.phone !== null && answered.phone !== tablePhone) problems.push('findPhoneForLid');
        if (answered.batch !== null && answered.batch !== tablePhone) problems.push('phonesForLidsPersisted');
        PHONES.forEach((phone, i) => {
          if (phone !== tablePhone && answered.lids[i]) problems.push(`findLidsForPhone ${phone}`);
          if (phone !== tablePhone && answered.batchLids[i]) problems.push(`lidsForPhonesPersisted ${phone}`);
        });
        if (failing) {
          // The mirror may distrust a pair the table holds, but not trust one the table lacks while a lookup answers.
          if (mirror !== null && mirror !== tablePhone && answered.phone !== null)
            problems.push('mirror trusts a pair');
        } else {
          // Nothing failed, so nothing may be distrusted, and no mark of a failed write is left.
          if (answered.phone !== tablePhone) problems.push('findPhoneForLid differs from the row');
          if (answered.batch !== tablePhone) problems.push('phonesForLidsPersisted differs from the row');
          PHONES.forEach((phone, i) => {
            if (answered.lids[i] !== (phone === tablePhone)) problems.push(`findLidsForPhone ${phone} differs`);
            if (answered.batchLids[i] !== (phone === tablePhone))
              problems.push(`lidsForPhonesPersisted ${phone} differs`);
          });
          if (mirror !== tablePhone) problems.push('the mirror differs from the row');
          if (inner.failedWrites.has(lid)) problems.push('a mark of a failed write is left');
          // Another node re-maps the lid, with nothing of this node pending: every lookup answers its row.
          await ds
            .getRepository(LidMapping)
            .upsert({ lid, phone: PEER_PHONE, sessionId: LIVE2, isReported: true, updatedAt: new Date() }, ['lid']);
          const remapped = await lookups(store, lid, [PEER_PHONE]);
          if (remapped.phone !== PEER_PHONE) problems.push('findPhoneForLid does not answer a peer re-map');
          if (remapped.batch !== PEER_PHONE) problems.push('phonesForLidsPersisted does not answer a peer re-map');
          if (!remapped.lids[0] || !remapped.batchLids[0])
            problems.push('a lookup by phone does not list a peer re-map');
        }
        // The forward and the reverse mirror agree, and nothing of the trial is left behind.
        PHONES.forEach(phone => {
          if (store.lidsForPhone(phone).includes(lid) !== (mirror === phone)) problems.push(`reverse mirror ${phone}`);
        });
        for (const [phone, lids] of inner.phoneToLids) {
          if (lids.size === 0) problems.push(`empty reverse entry for ${phone}`);
          for (const reverse of lids)
            if (inner.lidToPhone.get(reverse) !== phone) problems.push('orphan reverse entry');
        }
        if (inner.pendingLookups.has(lid) || inner.racedLookups.has(lid)) problems.push('lookup bookkeeping left');
        if (problems.length) mismatches.push({ mode, trial, calls: began, row, answered, mirror, problems });
      }
      store.onModuleDestroy();
      expect(mismatches).toEqual([]);
    },
    120_000,
  );
});

describe('LidMappingStoreService onMappingLearned notifications', () => {
  const pg = process.env.DATABASE_TYPE === 'postgres';
  const server = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };

  it('notifies listeners when remember() persists a non-null phone, skips null/failed writes, and supports unsubscribe', async () => {
    const schema = pg ? `lid_learned_${randomUUID().replace(/-/g, '')}` : '';
    const onServer = async (sql: string): Promise<void> => {
      const admin = await new DataSource(server).initialize();
      await admin.query(sql).finally(() => admin.destroy());
    };
    let ds: DataSource | undefined;
    let store: LidMappingStoreService | undefined;
    let activeSchema = '';

    try {
      if (pg) {
        activeSchema = schema;
        await onServer(`CREATE SCHEMA "${activeSchema}"`);
      }
      ds = await new DataSource(
        pg
          ? {
              ...server,
              schema: activeSchema,
              extra: { options: `-c search_path=${activeSchema},public` },
              entities: [Session, LidMapping],
              synchronize: true,
            }
          : {
              type: 'better-sqlite3',
              database: ':memory:',
              entities: [Session, LidMapping],
              synchronize: true,
            },
      ).initialize();
      const repo = ds.getRepository(LidMapping);
      store = new LidMappingStoreService(repo);
      const learned: Array<{ lid: string; phone: string }> = [];
      const unsubscribe = store.onMappingLearned(mapping => {
        learned.push(mapping);
      });

      await expect(store.remember('123456', '628111000111', 's1')).resolves.toBe(true);
      expect(learned).toEqual([{ lid: '123456', phone: '628111000111' }]);

      // Repeated remember() of the same reported mapping from the same session does not re-fire notifications.
      await expect(store.remember('123456', '628111000111', 's1')).resolves.toBe(true);
      expect(learned).toHaveLength(1);

      // If a peer mutated the DB row behind this node's cache, reconciling it back DOES fire a notification.
      await repo.update({ lid: '123456' }, { phone: '628999999999' });
      await expect(store.remember('123456', '628111000111', 's1')).resolves.toBe(true);
      expect(learned).toEqual([
        { lid: '123456', phone: '628111000111' },
        { lid: '123456', phone: '628111000111' },
      ]);

      // Persisting null does not fire mapping-learned notifications.
      await expect(store.remember('123456', null, 's1')).resolves.toBe(true);
      expect(learned).toHaveLength(2);

      // Failed DB persistence does not fire mapping-learned notifications.
      jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('write failed'));
      await expect(store.remember('789012', '628222000222', 's1')).resolves.toBe(false);
      expect(learned).toHaveLength(2);

      // Unsubscribed listener receives no further notifications.
      unsubscribe();
      await expect(store.remember('789012', '628222000222', 's1')).resolves.toBe(true);
      expect(learned).toHaveLength(2);
    } finally {
      store?.onModuleDestroy();
      try {
        if (ds?.isInitialized) await ds.destroy();
      } finally {
        if (pg && activeSchema) await onServer(`DROP SCHEMA IF EXISTS "${activeSchema}" CASCADE`);
      }
    }
  });
});

describe('LidMappingStoreService concurrency and releaseSession guards', () => {
  it('discards stale warmFromTable results from before reload (reloadSeq)', async () => {
    let resolveFindOne!: (row: LidMapping | null) => void;
    const repo = makeFakeRepo([]);
    repo.findOne.mockImplementationOnce(
      () =>
        new Promise<LidMapping | null>(res => {
          resolveFindOne = res;
        }),
    );
    repo.find.mockResolvedValue([]);
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    // Trigger warmFromTable before reload(); findOne hangs while reload runs.
    expect(store.getCached('stale-lid')).toBeUndefined();
    await store.reload();

    // Pre-reload DB snapshot returns an old mapping even though reload restored an empty table.
    resolveFindOne({
      lid: 'stale-lid',
      phone: '628000111222',
      sessionId: null,
      isReported: true,
      updatedAt: new Date(0),
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(store.getCached('stale-lid')).toBeUndefined();

    // Reverse: pre-reload findOne returns null while reload restores row above cache or resets table;
    // stale absence must not be recorded in absentFromTable.
    let resolveNull!: (row: LidMapping | null) => void;
    repo.findOne
      .mockImplementationOnce(
        () =>
          new Promise<LidMapping | null>(res => {
            resolveNull = res;
          }),
      )
      .mockResolvedValueOnce({
        lid: 'restored-lid',
        phone: '628999888777',
        sessionId: null,
        isReported: true,
        updatedAt: new Date(),
      });
    expect(store.getCached('restored-lid')).toBeUndefined();
    await store.reload();
    resolveNull(null);
    await new Promise(resolve => setImmediate(resolve));

    // If stale null wrote absentFromTable, this miss won't even query findOne a second time.
    expect(store.getCached('restored-lid')).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getCached('restored-lid')).toBe('628999888777');
    store.onModuleDestroy();
  });

  it('clears failedWrites on write completion even after releaseSession cleared seenBy', async () => {
    let releaseFirstFail!: () => void;
    let releaseSecondOk!: () => void;
    const repo = makeFakeRepo([]);
    repo.upsert
      .mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            releaseFirstFail = () => rej(new Error('transient db lock'));
          }),
      )
      .mockImplementationOnce(
        (values: Partial<LidMapping>) =>
          new Promise(res => {
            releaseSecondOk = () => {
              repo.rows.push(values as LidMapping);
              res({});
            };
          }),
      );
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);

    // Concurrent failing write shares the same UnsettledWrite (sets writing.failed = true), so endWrite cannot clear failedWrites.
    const failing = store.remember('rel-lid', '628000000000', 'sess-0');
    const succeeding = store.remember('rel-lid', '628111999000', 'sess-1');
    await new Promise(resolve => setImmediate(resolve));

    releaseFirstFail();
    await expect(failing).resolves.toBe(false);
    await new Promise(resolve => setImmediate(resolve));

    // Unrelated session deletion clears seenBy while succeeding write's upsert is still in flight.
    await store.releaseSession('other-sess');
    releaseSecondOk();
    await expect(succeeding).resolves.toBe(true);

    // failedWrites must not be stranded after the latest operation settled cleanly.
    expect(store.getCached('rel-lid')).toBe('628111999000');
    const inner = store as unknown as { failedWrites: Set<string> };
    expect(inner.failedWrites.has('rel-lid')).toBe(false);
    store.onModuleDestroy();
  });

  it('schema-qualifies sessions table in clear() under a custom PostgreSQL schema', async () => {
    const qb = {
      insert: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({}),
    };
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const repo = {
      ...makeFakeRepo([]),
      createQueryBuilder: jest.fn(() => qb),
      update,
      manager: {
        connection: { options: { type: 'postgres', schema: 'tenant_data' } },
      },
    };
    const store = new LidMappingStoreService(repo as unknown as Repository<LidMapping>);
    await store.remember('lid-schema-test', null, 'sess-1');

    expect(update).toHaveBeenCalledTimes(1);
    const [where] = update.mock.calls[0] as [Array<{ sessionId?: { getSql?: (alias: string) => string } }>];
    expect(where.some(clause => clause.sessionId?.getSql?.('"sessionId"').includes('"tenant_data"."sessions"'))).toBe(
      true,
    );
    store.onModuleDestroy();
  });
});
