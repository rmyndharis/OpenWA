import { DataSource } from 'typeorm';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { resolveJidCandidates, type ContactDirectory } from '../../engine/identity/jid-candidates';
import {
  buildChatScope,
  buildExpandedChatScope,
  chatIdAllowed,
  filterByChatScope,
  type ChatScopeDirectory,
} from '../../common/security/chat-scope';
import { Session, SessionStatus } from './entities/session.entity';
import { Message } from '../message/entities/message.entity';
import { SessionService } from './session.service';
import { PresenceStore } from './presence-store.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus, type IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';

const SID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PHONE_A = '628111000111';
const PHONE_B = '628222000222';
const LID_1 = '100000000000001';
const LID_2 = '200000000000002';

describe('Read-side LID/phone merge and chat-scope isolation invariants', () => {
  let ds: DataSource;
  let store: LidMappingStoreService;
  let presence: PresenceStore;
  let service: SessionService;
  let registry: EngineRegistry;

  const singleDirectory = (): ContactDirectory => ({
    resolveLid: lid => store.findPhoneForLid(lid),
    lidsForPhone: phone => store.findLidsForPhone(phone),
  });

  const batchDirectory = (): ChatScopeDirectory => ({
    phonesForLids: lids => store.phonesForLidsPersisted(lids),
    lidsForPhones: phones => store.lidsForPhonesPersisted(phones),
  });

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [LidMapping, Session, Message],
      synchronize: true,
    }).initialize();
    store = new LidMappingStoreService(ds.getRepository(LidMapping));
    await store.onModuleInit();

    const sessions = ds.getRepository(Session);
    await sessions.save(
      sessions.create({
        id: SID,
        name: 'lid-read-invariants',
        status: SessionStatus.READY,
        phone: '628999000999',
      }),
    );

    registry = new EngineRegistry();
    registry.set(SID, {
      getStatus: () => EngineStatus.READY,
      getPhoneNumber: () => '628999000999',
      destroy: jest.fn().mockResolvedValue(undefined),
    } as unknown as IWhatsAppEngine);

    presence = new PresenceStore();
    service = new SessionService(
      sessions,
      ds.getRepository(Message),
      ds,
      registry,
      { start: jest.fn(), stop: jest.fn(), clear: jest.fn() } as never,
      new SessionErrorStore(),
      new SessionRestrictionStore(),
      presence,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      { hasLocalCredentials: jest.fn().mockReturnValue(true) } as never,
      store,
    );
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('never bridges an unreported cache-only lookup (rememberIfUnknown) into chat reads or chat-scope authorization', async () => {
    await store.rememberIfUnknown(LID_1, PHONE_A, SID);

    // Table holds the display-only row with isReported=false, so read-side resolvers must not treat it as an alias.
    expect(await store.findPhoneForLid(`${LID_1}@lid`)).toBeNull();
    expect(await store.findLidsForPhone(PHONE_A)).toEqual([]);
    expect(store.resolveLid(`${LID_1}@lid`)).toBeNull();
    expect(store.lidsForPhone(PHONE_A)).toEqual([]);

    expect(await resolveJidCandidates(`${PHONE_A}@c.us`, singleDirectory())).toEqual([
      `${PHONE_A}@c.us`,
      `${PHONE_A}@s.whatsapp.net`,
    ]);
    expect(await resolveJidCandidates(`${LID_1}@lid`, singleDirectory())).toEqual([`${LID_1}@lid`]);

    // Chat-scoped authorization for Phone A must reject LID_1 (both single-chat guard and batched list filter).
    const scopeA = buildChatScope([`${PHONE_A}@c.us`]);
    expect(await chatIdAllowed(scopeA, `${LID_1}@lid`, singleDirectory())).toBe(false);
    const expandedA = await buildExpandedChatScope([`${PHONE_A}@c.us`], batchDirectory());
    expect(
      filterByChatScope(expandedA, [{ chatId: `${PHONE_A}@c.us` }, { chatId: `${LID_1}@lid` }], row => row.chatId),
    ).toEqual([{ chatId: `${PHONE_A}@c.us` }]);

    // Presence recorded under LID_1 must not leak into Phone A's presence read.
    presence.record(SID, {
      chatId: `${LID_1}@lid`,
      participants: [{ id: `${LID_1}@lid`, state: 'composing' }],
    });
    expect(await service.getPresence(SID, `${PHONE_A}@c.us`)).toBeNull();
    expect(await service.getPresence(SID, `${LID_1}@lid`)).toMatchObject({
      chatId: `${LID_1}@lid`,
      participants: [{ id: `${LID_1}@lid`, state: 'composing' }],
    });

    // Even after a cache reload from DB, unreported rows stay isolated in both sync and async views.
    await store.reload();
    expect(store.resolveLid(`${LID_1}@lid`)).toBeNull();
    expect(store.lidsForPhone(PHONE_A)).toEqual([]);
    expect(await store.findPhoneForLid(`${LID_1}@lid`)).toBeNull();
    expect(await store.findLidsForPhone(PHONE_A)).toEqual([]);
  });

  it('prevents stale cached LID mappings remapped or deleted by a peer from cross-contaminating chat reads or scopes', async () => {
    // Node A learns an authoritative reported mapping: LID_1 -> PHONE_A.
    await store.remember(LID_1, PHONE_A, SID);
    expect(await store.findPhoneForLid(`${LID_1}@lid`)).toBe(PHONE_A);
    expect(await store.findLidsForPhone(PHONE_A)).toEqual([LID_1]);

    // Simulate a peer replica remapping LID_1 to PHONE_B directly in the shared database table
    // while this node's in-memory cache still holds LID_1 -> PHONE_A.
    await ds.getRepository(LidMapping).save({
      lid: LID_1,
      phone: PHONE_B,
      sessionId: 'peer-session',
      isReported: true,
      updatedAt: new Date(),
    });

    // Read-side lookups must consult the shared table so Phone A can no longer access LID_1.
    expect(await store.findPhoneForLid(`${LID_1}@lid`)).toBe(PHONE_B);
    expect(await store.findLidsForPhone(PHONE_A)).toEqual([]);
    expect(await store.findLidsForPhone(PHONE_B)).toEqual([LID_1]);

    const scopeA = buildChatScope([`${PHONE_A}@c.us`]);
    const scopeB = buildChatScope([`${PHONE_B}@c.us`]);
    expect(await chatIdAllowed(scopeA, `${LID_1}@lid`, singleDirectory())).toBe(false);
    expect(await chatIdAllowed(scopeB, `${LID_1}@lid`, singleDirectory())).toBe(true);

    const expandedA = await buildExpandedChatScope([`${PHONE_A}@c.us`], batchDirectory());
    const expandedB = await buildExpandedChatScope([`${PHONE_B}@c.us`], batchDirectory());
    const rows = [{ chatId: `${LID_1}@lid` }, { chatId: `${PHONE_A}@c.us` }, { chatId: `${PHONE_B}@c.us` }];
    expect(filterByChatScope(expandedA, rows, r => r.chatId)).toEqual([{ chatId: `${PHONE_A}@c.us` }]);
    expect(filterByChatScope(expandedB, rows, r => r.chatId)).toEqual([
      { chatId: `${LID_1}@lid` },
      { chatId: `${PHONE_B}@c.us` },
    ]);

    // Presence recorded under LID_1 (now Phone B) must not leak into Phone A's read.
    presence.record(SID, {
      chatId: `${LID_1}@lid`,
      participants: [{ id: `${LID_1}@lid`, state: 'available' }],
    });
    expect(await service.getPresence(SID, `${PHONE_A}@c.us`)).toBeNull();
    expect(await service.getPresence(SID, `${PHONE_B}@c.us`)).toMatchObject({
      chatId: `${LID_1}@lid`,
      participants: [{ id: `${LID_1}@lid`, state: 'available' }],
    });

    // If a peer deletes the row entirely, neither Phone A nor Phone B merges with LID_1.
    await ds.getRepository(LidMapping).delete({ lid: LID_1 });
    expect(await store.findPhoneForLid(`${LID_1}@lid`)).toBeNull();
    expect(await store.findLidsForPhone(PHONE_A)).toEqual([]);
    expect(await store.findLidsForPhone(PHONE_B)).toEqual([]);
    expect(await chatIdAllowed(scopeA, `${LID_1}@lid`, singleDirectory())).toBe(false);
    expect(await chatIdAllowed(scopeB, `${LID_1}@lid`, singleDirectory())).toBe(false);
    expect(await service.getPresence(SID, `${PHONE_B}@c.us`)).toBeNull();
  });

  it('revokes alias trust on conflicting display lookup until an authoritative engine report re-establishes it', async () => {
    await store.remember(LID_2, PHONE_A, SID);
    expect(await chatIdAllowed(buildChatScope([`${PHONE_A}@c.us`]), `${LID_2}@lid`, singleDirectory())).toBe(true);

    // Conflicting cached display lookup claims LID_2 belongs to Phone B: must revoke alias trust for BOTH chats.
    await store.rememberIfUnknown(LID_2, PHONE_B, SID);

    expect(await store.findPhoneForLid(`${LID_2}@lid`)).toBeNull();
    expect(await store.findLidsForPhone(PHONE_A)).toEqual([]);
    expect(await store.findLidsForPhone(PHONE_B)).toEqual([]);
    expect(store.resolveLid(`${LID_2}@lid`)).toBeNull();
    expect(store.lidsForPhone(PHONE_A)).toEqual([]);
    expect(store.lidsForPhone(PHONE_B)).toEqual([]);

    expect(await chatIdAllowed(buildChatScope([`${PHONE_A}@c.us`]), `${LID_2}@lid`, singleDirectory())).toBe(false);
    expect(await chatIdAllowed(buildChatScope([`${PHONE_B}@c.us`]), `${LID_2}@lid`, singleDirectory())).toBe(false);

    presence.record(SID, {
      chatId: `${LID_2}@lid`,
      participants: [{ id: `${LID_2}@lid`, state: 'recording' }],
    });
    expect(await service.getPresence(SID, `${PHONE_A}@c.us`)).toBeNull();
    expect(await service.getPresence(SID, `${PHONE_B}@c.us`)).toBeNull();

    // Once an authoritative engine report lands for Phone B, only Phone B bridges with LID_2.
    await store.remember(LID_2, PHONE_B, SID);
    expect(await chatIdAllowed(buildChatScope([`${PHONE_A}@c.us`]), `${LID_2}@lid`, singleDirectory())).toBe(false);
    expect(await chatIdAllowed(buildChatScope([`${PHONE_B}@c.us`]), `${LID_2}@lid`, singleDirectory())).toBe(true);
    expect(await service.getPresence(SID, `${PHONE_A}@c.us`)).toBeNull();
    expect(await service.getPresence(SID, `${PHONE_B}@c.us`)).toMatchObject({
      chatId: `${LID_2}@lid`,
      participants: [{ id: `${LID_2}@lid`, state: 'recording' }],
    });
  });

  it('vetoes a stale DB row after a failed local remap write so neither old nor uncommitted chat gains alias access', async () => {
    await store.remember(LID_1, PHONE_A, SID);
    expect(await store.findPhoneForLid(`${LID_1}@lid`)).toBe(PHONE_A);

    // Fail the remap write to Phone B so the DB still holds LID_1 -> PHONE_A while this node knows it moved.
    const repo = ds.getRepository(LidMapping);
    const upsertSpy = jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    await expect(store.remember(LID_1, PHONE_B, SID)).resolves.toBe(false);
    upsertSpy.mockRestore();

    // Persisted read-side resolvers must veto the stale DB row for Phone A and must not authorize uncommitted Phone B.
    expect(await store.findPhoneForLid(`${LID_1}@lid`)).toBeNull();
    expect(await store.findLidsForPhone(PHONE_A)).toEqual([]);
    expect(await store.findLidsForPhone(PHONE_B)).toEqual([]);
    expect(await chatIdAllowed(buildChatScope([`${PHONE_A}@c.us`]), `${LID_1}@lid`, singleDirectory())).toBe(false);
    expect(await chatIdAllowed(buildChatScope([`${PHONE_B}@c.us`]), `${LID_1}@lid`, singleDirectory())).toBe(false);

    presence.record(SID, {
      chatId: `${LID_1}@lid`,
      participants: [{ id: `${LID_1}@lid`, state: 'composing' }],
    });
    expect(await service.getPresence(SID, `${PHONE_A}@c.us`)).toBeNull();
    expect(await service.getPresence(SID, `${PHONE_B}@c.us`)).toBeNull();
  });
});
