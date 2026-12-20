import { DataSource, FindOperator, Repository } from 'typeorm';
import { ConversationMapping } from './entities/conversation-mapping.entity';
import { ConversationMappingConflict, ConversationMappingService, MappingKey } from './conversation-mapping.service';
import { AddIntegrationFabric1781900000000 } from '../../database/migrations/1781900000000-AddIntegrationFabric';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';

/** The `In([...])` condition a lid-table fake honours; an absent condition matches every row. */
const inList = (value: string, cond?: FindOperator<string>): boolean =>
  cond === undefined || (cond.value as unknown as string[]).includes(value);

const createLidStore = (table: Array<{ lid: string; phone: string; isReported: boolean }>): LidMappingStoreService =>
  new LidMappingStoreService({
    find: ({ where }: { where: { lid?: FindOperator<string>; phone?: FindOperator<string> } }) =>
      Promise.resolve(table.filter(r => inList(r.lid, where.lid) && inList(r.phone, where.phone))),
    findOne: ({ where }: { where: { lid: string } }) => Promise.resolve(table.find(r => r.lid === where.lid) ?? null),
  } as unknown as Repository<LidMapping>);

describe('ConversationMappingService', () => {
  let ds: DataSource;
  let service: ConversationMappingService;
  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [ConversationMapping],
      migrations: [],
    });
    await ds.initialize();
    const runner = ds.createQueryRunner();
    await new AddIntegrationFabric1781900000000().up(runner);
    await runner.release();
    service = new ConversationMappingService(ds.getRepository(ConversationMapping));
  });
  afterEach(async () => {
    if (ds.isInitialized) await ds.destroy();
  });

  const key: MappingKey = { sessionId: 'sess-1', chatId: 'chat-1', pluginId: 'chatwoot', instanceId: 'acct1' };

  it('upserts a mapping then get(forwardKey) returns it with a non-empty id', async () => {
    await service.upsert(key, 'conv-1');
    const found = await service.get(key);
    expect(found).not.toBeNull();
    expect(found?.id).toEqual(expect.any(String));
    expect(found?.id.length).toBeGreaterThan(0);
    expect(found?.providerConversationId).toBe('conv-1');
  });

  it('getByProvider reverse lookup returns the same row', async () => {
    await service.upsert(key, 'conv-1');
    const forward = await service.get(key);
    const reverse = await service.getByProvider(key.pluginId, key.instanceId, 'conv-1');
    expect(reverse).not.toBeNull();
    expect(reverse?.id).toBe(forward?.id);
  });

  it('upserting again on the same forward key updates providerConversationId instead of inserting a duplicate', async () => {
    await service.upsert(key, 'conv-1');
    const first = await service.get(key);

    await service.upsert(key, 'conv-2');
    const second = await service.get(key);

    expect(second?.id).toBe(first?.id);
    expect(second?.providerConversationId).toBe('conv-2');

    const stale = await service.getByProvider(key.pluginId, key.instanceId, 'conv-1');
    expect(stale).toBeNull();
  });

  it('rethrows ConversationMappingConflict when a providerConversationId is already bound to a different chat', async () => {
    // Reverse unique key (pluginId, instanceId, providerConversationId): binding conv-1 to chat-1 then to
    // a different chat-2 for the same plugin+instance is a genuine conflict with no forward row to
    // converge onto — it must surface, not silently corrupt or fail-soft to a nonexistent row.
    await service.upsert(key, 'conv-1');
    await expect(
      service.upsert({ sessionId: 'sess-1', chatId: 'chat-2', pluginId: 'chatwoot', instanceId: 'acct1' }, 'conv-1'),
    ).rejects.toBeInstanceOf(ConversationMappingConflict);
  });

  it('converges (updates, does not throw) when the same forward key already exists', async () => {
    await service.upsert(key, 'conv-1');
    await expect(service.upsert(key, 'conv-9')).resolves.toBeUndefined();
    expect((await service.get(key))?.providerConversationId).toBe('conv-9');
  });

  it('findHandoverForChat returns any human/closed row for the chat, ignoring pluginId', async () => {
    // faq-bot keeps a bot mapping; chatwoot-adapter takes the same chat over (human).
    await service.upsert({ sessionId: 'sess-1', chatId: 'chat-1', pluginId: 'faq-bot', instanceId: 'i1' }, 'convA');
    await service.upsert(
      { sessionId: 'sess-1', chatId: 'chat-1', pluginId: 'chatwoot-adapter', instanceId: 'i2' },
      'convB',
      { handoverState: 'human' },
    );
    expect(await service.findHandoverForChat('sess-1', 'chat-1')).toEqual({
      pluginId: 'chatwoot-adapter',
      handoverState: 'human',
    });
    expect(await service.findHandoverForChat('sess-1', 'other-chat')).toBeNull();
  });

  // A takeover held by a plugin no longer there is served by nobody: it must not keep the others from the chat.
  it('findHandoverForChat passes over a takeover held by a plugin the caller does not have', async () => {
    await service.upsert({ sessionId: 'sess-1', chatId: 'chat-1', pluginId: 'relay', instanceId: 'i1' }, 'convA', {
      handoverState: 'human',
    });
    await service.upsert({ sessionId: 'sess-1', chatId: 'chat-1', pluginId: 'gone', instanceId: 'i2' }, 'convB', {
      handoverState: 'closed',
    });
    await ds.query(
      `UPDATE "conversation_mappings" SET "updatedAt" = datetime('now', '+1 minute') WHERE "pluginId" = ?`,
      ['gone'],
    );

    expect(await service.findHandoverForChat('sess-1', 'chat-1')).toEqual({
      pluginId: 'gone',
      handoverState: 'closed',
    });
    expect(await service.findHandoverForChat('sess-1', 'chat-1', id => id !== 'gone')).toEqual({
      pluginId: 'relay',
      handoverState: 'human',
    });
    expect(await service.findHandoverForChat('sess-1', 'chat-1', () => false)).toBeNull();
  });

  describe('findHandoverForChat across the lid and phone forms of one chat', () => {
    // lid 111 -> phone 628999. A 1:1 chat's neutral id flips from `111@lid` to `628999@c.us` once the
    // mapping is learned, so a takeover recorded under either form has to govern the other. The store is
    // real but its cache is empty, as for a mapping past the preload cap or evicted: only the table has it.
    const table = [{ lid: '111', phone: '628999', isReported: true }];
    const lidStore = new LidMappingStoreService({
      find: ({ where }: { where: { lid?: FindOperator<string>; phone?: FindOperator<string> } }) =>
        Promise.resolve(table.filter(r => inList(r.lid, where.lid) && inList(r.phone, where.phone))),
      findOne: ({ where }: { where: { lid: string } }) => Promise.resolve(table.find(r => r.lid === where.lid) ?? null),
    } as unknown as Repository<LidMapping>);
    const human = (chatId: string, provider = 'convB') =>
      service.upsert({ sessionId: 'sess-1', chatId, pluginId: 'chatwoot-adapter', instanceId: 'i2' }, provider, {
        handoverState: 'human',
      });
    const bot = (chatId: string, provider: string) =>
      service.upsert({ sessionId: 'sess-1', chatId, pluginId: 'chatwoot-adapter', instanceId: 'i2' }, provider);

    beforeEach(() => {
      service = new ConversationMappingService(ds.getRepository(ConversationMapping), lidStore);
    });

    it('finds a takeover stored under the lid when the chat now arrives by phone', async () => {
      await human('111@lid');
      expect(await service.findHandoverForChat('sess-1', '628999@c.us')).toEqual({
        pluginId: 'chatwoot-adapter',
        handoverState: 'human',
      });
    });

    it('finds a takeover stored under the phone when the chat arrives by lid', async () => {
      await human('628999@c.us');
      expect(await service.findHandoverForChat('sess-1', '111@lid')).toEqual({
        pluginId: 'chatwoot-adapter',
        handoverState: 'human',
      });
    });

    it('does not match another person', async () => {
      await human('111@lid');
      expect(await service.findHandoverForChat('sess-1', '628000@c.us')).toBeNull();
    });

    it('does not share takeover decisions through an unreported phone alias', async () => {
      table[0].isReported = false;
      try {
        await human('111@lid');
        expect(await service.findHandoverForChat('sess-1', '628999@c.us')).toBeNull();
        await bot('628999@c.us', 'convC');
        expect((await row('628999@c.us'))!.handoverState).toBe('bot');
        await service.setHandover((await row('628999@c.us'))!.id, 'bot');
        expect((await row('111@lid'))!.handoverState).toBe('human');
      } finally {
        table[0].isReported = true;
      }
    });

    const row = (chatId: string) =>
      service.get({ sessionId: 'sess-1', chatId, pluginId: 'chatwoot-adapter', instanceId: 'i2' });

    it('keeps the takeover when the flip makes the adapter link a fresh row under the phone form', async () => {
      await human('111@lid');
      await bot('628999@c.us', 'convC'); // linked by the flip, not a hand-back
      await bot('628999@c.us', 'convC'); // and re-linked idempotently
      expect((await row('628999@c.us'))!.handoverState).toBe('human');
      expect(await service.findHandoverForChat('sess-1', '628999@c.us')).toEqual({
        pluginId: 'chatwoot-adapter',
        handoverState: 'human',
      });
    });

    it('a hand-back under either form clears both, and an idempotent upsert does not revive it', async () => {
      await human('111@lid');
      await bot('628999@c.us', 'convC');
      await service.setHandover((await row('628999@c.us'))!.id, 'bot'); // the agent hands the chat back
      expect(await service.findHandoverForChat('sess-1', '628999@c.us')).toBeNull();
      expect(await service.findHandoverForChat('sess-1', '111@lid')).toBeNull();

      await bot('111@lid', 'convB'); // the adapter re-links the lid row with nothing changed
      expect(await service.findHandoverForChat('sess-1', '628999@c.us')).toBeNull();
    });

    it('a takeover under either form survives an idempotent upsert of the other form', async () => {
      await bot('111@lid', 'convB');
      await bot('628999@c.us', 'convC');
      await service.setHandover((await row('111@lid'))!.id, 'human');
      await bot('628999@c.us', 'convC');
      expect(await service.findHandoverForChat('sess-1', '628999@c.us')).toEqual({
        pluginId: 'chatwoot-adapter',
        handoverState: 'human',
      });
    });

    it('a hand-back reaches a row whose form was paired after the takeover', async () => {
      await human('111@lid');
      await bot('628999@c.us', 'convC'); // inherits the takeover
      table.push({ lid: '333', phone: '628999', isReported: true }); // another lid for the number is learned meanwhile
      try {
        await service.setHandover((await row('628999@c.us'))!.id, 'bot');
        expect((await row('111@lid'))!.handoverState).toBe('bot');
        expect(await service.findHandoverForChat('sess-1', '111@lid')).toBeNull();
      } finally {
        table.pop();
      }
    });

    it('a decision on one lid of a number reaches its sibling lid and the phone-form row', async () => {
      table.push({ lid: '222', phone: '628999', isReported: true });
      try {
        await bot('111@lid', 'convB');
        await bot('222@lid', 'convD');
        await service.setHandover((await row('222@lid'))!.id, 'human');
        expect(await service.findHandoverForChat('sess-1', '111@lid')).toEqual({
          pluginId: 'chatwoot-adapter',
          handoverState: 'human',
        });
        await bot('628999@c.us', 'convC'); // a phone-form row joins and inherits the takeover
        expect((await row('628999@c.us'))!.handoverState).toBe('human');
        await service.setHandover((await row('111@lid'))!.id, 'bot');
        expect((await row('628999@c.us'))!.handoverState).toBe('bot');
        expect(await service.findHandoverForChat('sess-1', '222@lid')).toBeNull();
      } finally {
        table.pop();
      }
    });

    it('a hand-back that lands while a row under the other form is being linked still reaches it', async () => {
      await human('111@lid');
      const repo = ds.getRepository(ConversationMapping);
      const insert = repo.insert.bind(repo);
      jest.spyOn(repo, 'insert').mockImplementationOnce(async (entity: Parameters<typeof insert>[0]) => {
        // The agent hands back on the lid conversation after the new row read the takeover.
        await service.setHandover((await row('111@lid'))!.id, 'bot');
        return insert(entity);
      });
      await bot('628999@c.us', 'convC');
      expect(await service.findHandoverForChat('sess-1', '628999@c.us')).toBeNull();
    });

    it('a row rebound from a deleted session keeps a takeover a fresh row in the new session does not hold', async () => {
      await human('111@lid');
      // The session is re-paired, and the chat arrives by phone before the old lid row is rebound.
      await service.upsert(
        { sessionId: 'sess-2', chatId: '628999@c.us', pluginId: 'chatwoot-adapter', instanceId: 'i2' },
        'convC',
      );
      await service.rebindSession((await row('111@lid'))!.id, 'sess-2');
      expect(await service.findHandoverForChat('sess-2', '628999@c.us')).toEqual({
        pluginId: 'chatwoot-adapter',
        handoverState: 'human',
      });
    });
  });

  it('deleteForPlugin removes every row of the plugin, its takeovers with them, and leaves other plugins alone', async () => {
    await service.upsert(key, 'conv-1', { handoverState: 'human' });
    await service.upsert({ ...key, chatId: 'chat-2' }, 'conv-2', { handoverState: 'closed' });
    await service.upsert({ ...key, sessionId: 'sess-2', instanceId: 'other-instance' }, 'conv-4');
    await service.upsert({ ...key, pluginId: 'other', chatId: 'chat-3' }, 'conv-3', { handoverState: 'human' });
    expect(await service.findHandoverForChat('sess-1', 'chat-1')).toMatchObject({ handoverState: 'human' });

    await service.deleteForPlugin('chatwoot');

    expect(await service.findHandoverForChat('sess-1', 'chat-1')).toBeNull();
    expect(await service.findHandoverForChat('sess-1', 'chat-2')).toBeNull();
    expect(await ds.getRepository(ConversationMapping).countBy({ pluginId: 'chatwoot' })).toBe(0);
    expect(await service.findHandoverForChat('sess-1', 'chat-3')).toMatchObject({
      pluginId: 'other',
      handoverState: 'human',
    });
  });

  // SQLite serves every repository from one connection, so a transaction the insert opens is shared with
  // the writes made while it is open, and the rollback of the conflict it expects would undo them too.
  it('does not undo a write made while an upsert is refused for a bound conversation', async () => {
    await service.upsert(key, 'conv-1');
    const repo = ds.getRepository(ConversationMapping);
    const other = { ...key, instanceId: 'acct2', chatId: 'chat-9' };
    let concurrent: Promise<unknown> | undefined;
    ds.subscribers.push({
      listenTo: () => ConversationMapping,
      beforeInsert: event => {
        if ((event.entity as ConversationMapping).chatId === 'chat-3') {
          concurrent = repo.insert({ ...other, providerConversationId: 'conv-9' });
        }
      },
    });

    await expect(service.upsert({ ...key, chatId: 'chat-3' }, 'conv-1')).rejects.toBeInstanceOf(
      ConversationMappingConflict,
    );
    await concurrent;

    expect(await service.get(other)).not.toBeNull();
  });

  it('delete removes the row so a later reverse-key insert no longer conflicts', async () => {
    await service.upsert(key, 'conv-1');
    const row = await service.get(key);
    if (!row) throw new Error('expected a mapping row');

    await service.delete(row.id);

    expect(await service.get(key)).toBeNull();
    // The reverse key is free again: binding conv-1 to a different chat now succeeds.
    await expect(
      service.upsert({ sessionId: 'sess-2', chatId: 'chat-2', pluginId: 'chatwoot', instanceId: 'acct1' }, 'conv-1'),
    ).resolves.toBeUndefined();
  });

  it('rebindSession moves a stale row onto the current session (forward key moves with it)', async () => {
    await service.upsert(key, 'conv-1');
    const row = await service.get(key);
    if (!row) throw new Error('expected a mapping row');

    await service.rebindSession(row.id, 'sess-2');

    expect(await service.get(key)).toBeNull();
    const rebound = await service.getByProvider(key.pluginId, key.instanceId, 'conv-1');
    expect(rebound?.sessionId).toBe('sess-2');
    expect(
      await service.get({ sessionId: 'sess-2', chatId: 'chat-1', pluginId: 'chatwoot', instanceId: 'acct1' }),
    ).not.toBeNull();
  });

  it('rebindSession supersedes (deletes) the stale row when the current session already owns the chat', async () => {
    // sess-1's row and sess-2's row bind the SAME chat for the same plugin+instance under different
    // provider conversations (e.g. the provider opened a fresh conversation after the re-pair).
    await service.upsert(key, 'conv-1');
    await service.upsert(
      { sessionId: 'sess-2', chatId: 'chat-1', pluginId: 'chatwoot', instanceId: 'acct1' },
      'conv-2',
    );
    const stale = await service.get(key);
    if (!stale) throw new Error('expected a stale mapping row');

    await service.rebindSession(stale.id, 'sess-2');

    // The forward-key collision is resolved in favor of sess-2's own (fresher) row; the stale one is gone.
    expect(await service.getByProvider('chatwoot', 'acct1', 'conv-1')).toBeNull();
    expect((await service.getByProvider('chatwoot', 'acct1', 'conv-2'))?.sessionId).toBe('sess-2');
  });

  describe('effectiveHandover across the lid and phone forms of one chat', () => {
    const table = [
      { lid: '111', phone: '628999', isReported: true },
      { lid: '222', phone: '628999', isReported: true },
    ];
    let lidStore: LidMappingStoreService;
    let repo: Repository<ConversationMapping>;
    const baseKey: MappingKey = {
      sessionId: 'sess-1',
      chatId: '111@lid',
      pluginId: 'chatwoot',
      instanceId: 'acct1',
    };
    beforeEach(() => {
      lidStore = createLidStore(table);
      repo = ds.getRepository(ConversationMapping);
      service = new ConversationMappingService(repo, lidStore);
    });

    it('returns human when requested row is closed and another form of the same instance is human', async () => {
      await service.upsert(baseKey, 'conv-lid', { handoverState: 'closed' });
      await service.upsert({ ...baseKey, chatId: '628999@c.us' }, 'conv-phone', { handoverState: 'human' });
      const requested = await service.get(baseKey);
      expect(requested?.handoverState).toBe('closed');
      expect(await service.effectiveHandover(requested!)).toBe('human');
    });

    it('returns closed when requested row is bot and another form of the same instance is closed', async () => {
      await service.upsert(baseKey, 'conv-lid');
      await service.upsert({ ...baseKey, chatId: '628999@c.us' }, 'conv-phone', { handoverState: 'closed' });
      const requested = await service.get(baseKey);
      expect(requested?.handoverState).toBe('bot');
      expect(await service.effectiveHandover(requested!)).toBe('closed');
    });

    it('ignores human rows belonging to another plugin, instance, or session', async () => {
      await service.upsert(baseKey, 'conv-lid');
      await service.upsert({ ...baseKey, chatId: '628999@c.us', pluginId: 'other-plugin' }, 'conv-other-p', {
        handoverState: 'human',
      });
      await service.upsert({ ...baseKey, chatId: '628999@c.us', instanceId: 'acct2' }, 'conv-other-i', {
        handoverState: 'human',
      });
      await service.upsert({ ...baseKey, chatId: '628999@c.us', sessionId: 'sess-2' }, 'conv-other-s', {
        handoverState: 'human',
      });
      const requested = await service.get(baseKey);
      expect(await service.effectiveHandover(requested!)).toBe('bot');
    });

    it('returns the row own handoverState when there are no sibling rows', async () => {
      await service.upsert({ ...baseKey, chatId: 'solo@c.us' }, 'conv-solo-bot');
      await service.upsert(baseKey, 'conv-lid-closed', { handoverState: 'closed' });
      expect(await service.effectiveHandover((await service.get({ ...baseKey, chatId: 'solo@c.us' }))!)).toBe('bot');
      expect(await service.effectiveHandover((await service.get(baseKey))!)).toBe('closed');
    });

    it('applies the same rule to a row loaded via getByProvider', async () => {
      await service.upsert(baseKey, 'conv-lid', { handoverState: 'closed' });
      await service.upsert({ ...baseKey, chatId: '222@lid' }, 'conv-lid-2', { handoverState: 'human' });
      const row = await service.getByProvider('chatwoot', 'acct1', 'conv-lid');
      expect(row?.chatId).toBe('111@lid');
      expect(await service.effectiveHandover(row!)).toBe('human');
    });

    it('skips alias and repository queries when the requested row is already human', async () => {
      await service.upsert(baseKey, 'conv-lid', { handoverState: 'human' });
      await service.upsert({ ...baseKey, chatId: '628999@c.us' }, 'conv-phone', { handoverState: 'bot' });
      const row = (await service.get(baseKey))!;
      const repoFind = jest.spyOn(repo, 'find');
      const lidLookup = jest.spyOn(lidStore, 'findPhoneForLid');

      expect(await service.effectiveHandover(row)).toBe('human');
      expect(repoFind).not.toHaveBeenCalled();
      expect(lidLookup).not.toHaveBeenCalled();
    });

    it('gives human precedence over closed and bot across alias siblings', async () => {
      await service.upsert(baseKey, 'conv-lid', { handoverState: 'bot' });
      await service.upsert({ ...baseKey, chatId: '222@lid' }, 'conv-closed', { handoverState: 'closed' });
      await service.upsert({ ...baseKey, chatId: '628999@c.us' }, 'conv-human', { handoverState: 'human' });
      const requested = (await service.get(baseKey))!;
      expect(await service.effectiveHandover(requested)).toBe('human');
    });

    it('cleans up mappings via deleteForSession, deleteForInstance, and cleanupDeletedTargets', async () => {
      await service.upsert(baseKey, 'conv-1');
      await service.upsert({ ...baseKey, sessionId: 'sess-2', chatId: '222@c.us' }, 'conv-2');
      await service.upsert({ ...baseKey, instanceId: 'acct2', chatId: '333@c.us' }, 'conv-3');

      expect(await service.deleteForSession('sess-2')).toBe(1);
      expect(await service.get({ ...baseKey, sessionId: 'sess-2', chatId: '222@c.us' })).toBeNull();

      expect(await service.deleteForInstance('chatwoot', 'acct2')).toBe(1);
      expect(await service.get({ ...baseKey, instanceId: 'acct2', chatId: '333@c.us' })).toBeNull();

      await service.upsert({ ...baseKey, sessionId: 'stale-sess', chatId: '444@c.us' }, 'conv-4');
      await service.upsert({ ...baseKey, instanceId: 'stale-inst', chatId: '555@c.us' }, 'conv-5');
      const cleaned = await service.cleanupDeletedTargets({
        activeSessionIds: ['sess-1'],
        activeInstances: [{ pluginId: 'chatwoot', instanceId: 'acct1' }],
      });
      expect(cleaned).toBe(2);
      expect(await service.get(baseKey)).not.toBeNull();
    });

    it('cleanupDeletedTargets queries sessions and plugin_instances tables directly when explicit lists are omitted', async () => {
      await ds.query(`CREATE TABLE IF NOT EXISTS "sessions" ("id" varchar PRIMARY KEY)`);
      await ds.query(`INSERT INTO "sessions" ("id") VALUES ('sess-live')`);
      await ds.query(
        `INSERT INTO "plugin_instances" ("id", "pluginId", "instanceId", "secret", "enabled")
         VALUES ('chatwoot:inst-live', 'chatwoot', 'inst-live', 'sec', 1)`,
      );

      // 1) Live session + live plugin_instance (even when old) -> MUST be preserved.
      await service.upsert(
        { sessionId: 'sess-live', chatId: '1@c.us', pluginId: 'chatwoot', instanceId: 'inst-live' },
        'conv-live',
      );
      // 2) Deleted session + live instance (aged) -> MUST be pruned.
      await service.upsert(
        { sessionId: 'sess-deleted', chatId: '2@c.us', pluginId: 'chatwoot', instanceId: 'inst-live' },
        'conv-dead-sess',
      );
      // 3) Live session + deleted instance (aged) -> MUST be pruned.
      await service.upsert(
        { sessionId: 'sess-live', chatId: '3@c.us', pluginId: 'chatwoot', instanceId: 'inst-deleted' },
        'conv-dead-inst',
      );
      // 4) Deleted session + fresh updatedAt newer than cutoff -> MUST be preserved for re-pair window.
      await service.upsert(
        { sessionId: 'sess-deleted-recent', chatId: '4@c.us', pluginId: 'chatwoot', instanceId: 'inst-live' },
        'conv-recent-dead',
      );

      const oldIso = new Date('2025-01-01T00:00:00.000Z').toISOString();
      await ds.query(
        `UPDATE "conversation_mappings" SET "updatedAt" = ? WHERE "providerConversationId" IN ('conv-live', 'conv-dead-sess', 'conv-dead-inst')`,
        [oldIso],
      );

      const deleted = await service.cleanupDeletedTargets({
        olderThan: new Date('2026-01-01T00:00:00.000Z'),
      });
      expect(deleted).toBe(2);
      expect(
        await service.get({ sessionId: 'sess-live', chatId: '1@c.us', pluginId: 'chatwoot', instanceId: 'inst-live' }),
      ).not.toBeNull();
      expect(
        await service.get({
          sessionId: 'sess-deleted',
          chatId: '2@c.us',
          pluginId: 'chatwoot',
          instanceId: 'inst-live',
        }),
      ).toBeNull();
      expect(
        await service.get({
          sessionId: 'sess-live',
          chatId: '3@c.us',
          pluginId: 'chatwoot',
          instanceId: 'inst-deleted',
        }),
      ).toBeNull();
      expect(
        await service.get({
          sessionId: 'sess-deleted-recent',
          chatId: '4@c.us',
          pluginId: 'chatwoot',
          instanceId: 'inst-live',
        }),
      ).not.toBeNull();
    });

    it('cleanupDeletedTargets preserves session-keyed adapters (chatwoot-adapter), non-ingress plugins, and handles activeSessionIds: [] without olderThan', async () => {
      await ds.query(`CREATE TABLE IF NOT EXISTS "sessions" ("id" varchar PRIMARY KEY)`);
      await ds.query(`INSERT INTO "sessions" ("id") VALUES ('sess-live')`);
      await ds.query(
        `INSERT INTO "plugin_instances" ("id", "pluginId", "instanceId", "sessionScope", "secret", "enabled")
         VALUES ('chatwoot-adapter:main', 'chatwoot-adapter', 'main', 'sess-live', 'sec', 1)`,
      );

      // Session-keyed adapter row (instanceId === sessionId while plugin_instances has instanceId='main').
      await service.upsert(
        { sessionId: 'sess-live', chatId: '10@c.us', pluginId: 'chatwoot-adapter', instanceId: 'sess-live' },
        'conv-session-keyed',
      );
      // Non-ingress plugin row (no rows in plugin_instances for this pluginId).
      await service.upsert(
        { sessionId: 'sess-live', chatId: '11@c.us', pluginId: 'notes-plugin', instanceId: 'default' },
        'conv-non-ingress',
      );
      // Orphaned instance row of an ingress-backed plugin.
      await service.upsert(
        { sessionId: 'sess-live', chatId: '12@c.us', pluginId: 'chatwoot-adapter', instanceId: 'deleted-inst' },
        'conv-orphan-inst',
      );

      const oldIso = new Date('2025-01-01T00:00:00.000Z').toISOString();
      await ds.query(`UPDATE "conversation_mappings" SET "updatedAt" = ?`, [oldIso]);

      const deleted = await service.cleanupDeletedTargets({
        olderThan: new Date('2026-01-01T00:00:00.000Z'),
      });
      expect(deleted).toBe(1);
      expect(
        await service.get({
          sessionId: 'sess-live',
          chatId: '10@c.us',
          pluginId: 'chatwoot-adapter',
          instanceId: 'sess-live',
        }),
      ).not.toBeNull();
      expect(
        await service.get({
          sessionId: 'sess-live',
          chatId: '11@c.us',
          pluginId: 'notes-plugin',
          instanceId: 'default',
        }),
      ).not.toBeNull();
      expect(
        await service.get({
          sessionId: 'sess-live',
          chatId: '12@c.us',
          pluginId: 'chatwoot-adapter',
          instanceId: 'deleted-inst',
        }),
      ).toBeNull();

      // activeSessionIds: [] with no olderThan must delete all mappings without throwing TypeORMError.
      const wiped = await service.cleanupDeletedTargets({ activeSessionIds: [] });
      expect(wiped).toBe(2);
    });

    it('preserves operator-activated session-keyed rows when another concrete instance exists and prunes orphaned ingress rows when zero instances remain', async () => {
      await ds.query('CREATE TABLE IF NOT EXISTS sessions (id VARCHAR PRIMARY KEY)');
      await ds.query(
        'CREATE TABLE IF NOT EXISTS plugin_instances (id VARCHAR PRIMARY KEY, "pluginId" VARCHAR NOT NULL, "instanceId" VARCHAR NOT NULL, "sessionScope" VARCHAR)',
      );
      await ds.query(`INSERT INTO sessions (id) VALUES ('sess-a'), ('sess-b')`);
      // chatwoot-adapter has a concrete instance only for sess-b, while operator activated '*' globally.
      await ds.query(
        `INSERT INTO plugin_instances (id, "pluginId", "instanceId", "sessionScope", secret) VALUES ('cw:inst-b', 'chatwoot-adapter', 'inst-b', 'sess-b', 'test-secret-0123456789')`,
      );
      // direct-ingress has 0 rows in plugin_instances (sole instance deleted), but is loaded with manifest.ingress.
      const loader = {
        getAllPlugins: () => [
          { manifest: { id: 'chatwoot-adapter', ingress: [{ route: 'cw' }] }, activeSessions: ['*'] },
          { manifest: { id: 'direct-ingress', ingress: [{ route: 'di' }] }, activeSessions: [] },
        ],
        getPlugin: (id: string) =>
          id === 'chatwoot-adapter'
            ? { manifest: { id, ingress: [{ route: 'cw' }] }, activeSessions: ['*'] }
            : id === 'direct-ingress'
              ? { manifest: { id, ingress: [{ route: 'di' }] }, activeSessions: [] }
              : undefined,
        restorePendingIds: () => [],
      };
      const loaderAware = new ConversationMappingService(
        ds.getRepository(ConversationMapping),
        undefined,
        loader as never,
      );

      await loaderAware.upsert(
        { sessionId: 'sess-a', chatId: '1@c.us', pluginId: 'chatwoot-adapter', instanceId: 'sess-a' },
        'cw-a',
      );
      await loaderAware.upsert(
        { sessionId: 'sess-a', chatId: '2@c.us', pluginId: 'direct-ingress', instanceId: 'deleted-only-inst' },
        'di-orphan',
      );
      await loaderAware.upsert(
        { sessionId: 'sess-a', chatId: '3@c.us', pluginId: 'notes-plugin', instanceId: 'default' },
        'notes-live',
      );

      const removed = await loaderAware.cleanupDeletedTargets();
      expect(removed).toBe(1);
      expect(
        await loaderAware.get({
          sessionId: 'sess-a',
          chatId: '1@c.us',
          pluginId: 'chatwoot-adapter',
          instanceId: 'sess-a',
        }),
      ).not.toBeNull();
      expect(
        await loaderAware.get({
          sessionId: 'sess-a',
          chatId: '2@c.us',
          pluginId: 'direct-ingress',
          instanceId: 'deleted-only-inst',
        }),
      ).toBeNull();
      expect(
        await loaderAware.get({
          sessionId: 'sess-a',
          chatId: '3@c.us',
          pluginId: 'notes-plugin',
          instanceId: 'default',
        }),
      ).not.toBeNull();
    });

    it('findHandoverForChat matches @s.whatsapp.net and @c.us aliases even when lidMappingStore is absent', async () => {
      const targetKey = {
        sessionId: 'sess-1',
        chatId: '628111@s.whatsapp.net',
        pluginId: 'chatwoot',
        instanceId: 'acct1',
      };
      await service.upsert(targetKey, 'conv-wa-net');
      const saved = await service.get(targetKey);
      await service.setHandover(saved!.id, 'human');

      expect(await service.findHandoverForChat('sess-1', '628111@c.us')).toEqual({
        pluginId: 'chatwoot',
        handoverState: 'human',
      });
    });

    it('preserves mappings for sessionScoped:false plugins and plugins with omitted activeSessions', async () => {
      await ds.query('CREATE TABLE IF NOT EXISTS sessions (id VARCHAR PRIMARY KEY)');
      await ds.query(
        'CREATE TABLE IF NOT EXISTS plugin_instances (id VARCHAR PRIMARY KEY, "pluginId" VARCHAR NOT NULL, "instanceId" VARCHAR NOT NULL, "sessionScope" VARCHAR)',
      );
      await ds.query(`INSERT INTO sessions (id) VALUES ('sess-live')`);

      const loader = {
        getAllPlugins: () => [
          { manifest: { id: 'global-ingress', sessionScoped: false, ingress: [{ route: 'gl' }] }, activeSessions: [] },
          { manifest: { id: 'default-star-ingress', ingress: [{ route: 'ds' }] } },
        ],
        getPlugin: (id: string) =>
          id === 'global-ingress'
            ? {
                manifest: { id: 'global-ingress', sessionScoped: false, ingress: [{ route: 'gl' }] },
                activeSessions: [],
              }
            : id === 'default-star-ingress'
              ? { manifest: { id: 'default-star-ingress', ingress: [{ route: 'ds' }] } }
              : undefined,
        restorePendingIds: () => [],
      };
      const loaderAware = new ConversationMappingService(
        ds.getRepository(ConversationMapping),
        undefined,
        loader as never,
      );

      await loaderAware.upsert(
        { sessionId: 'sess-live', chatId: '1@c.us', pluginId: 'global-ingress', instanceId: 'sess-live' },
        'conv-global',
      );
      await loaderAware.upsert(
        { sessionId: 'sess-live', chatId: '2@c.us', pluginId: 'default-star-ingress', instanceId: 'sess-live' },
        'conv-star',
      );

      const removed = await loaderAware.cleanupDeletedTargets();
      expect(removed).toBe(0);
      expect(
        await loaderAware.get({
          sessionId: 'sess-live',
          chatId: '1@c.us',
          pluginId: 'global-ingress',
          instanceId: 'sess-live',
        }),
      ).not.toBeNull();
      expect(
        await loaderAware.get({
          sessionId: 'sess-live',
          chatId: '2@c.us',
          pluginId: 'default-star-ingress',
          instanceId: 'sess-live',
        }),
      ).not.toBeNull();
    });
  });
});
