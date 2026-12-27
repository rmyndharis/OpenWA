import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { DataSource, Repository } from 'typeorm';
import { BaileysHistory, BaileysHistoryHost } from './baileys-history';
import { BaileysEvents, BaileysEventsHost } from './baileys-events';
import { BaileysMessaging } from './baileys-messaging';
import { BaileysMessageStoreService } from './baileys-message-store.service';
import { BaileysStoredMessage } from './baileys-stored-message.entity';
import { BaileysSessionStore } from './baileys-session-store';
import { Message, MessageDirection, MessageStatus } from '../../modules/message/entities/message.entity';
import { Session, SessionStatus } from '../../modules/session/entities/session.entity';
import { persistHistoryMessages } from '../../modules/session/message-history-projector';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { createLogger } from '../../common/services/logger.service';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import type { IncomingMessage } from '../interfaces/whatsapp-engine.interface';

const CHAT = '628111@s.whatsapp.net';
const SELF = '628222@s.whatsapp.net';
const target = (over: Partial<WAMessage> = {}): WAMessage => ({
  key: { id: 'M1', remoteJid: CHAT, fromMe: false },
  message: { conversation: 'withdrawn secret' },
  messageTimestamp: 1_700_000_000,
  ...over,
});
const revoke = (key: WAMessage['key'] = target().key, envelope: Partial<WAMessage['key']> = {}): WAMessage => ({
  key: { id: 'R1', remoteJid: key.remoteJid, fromMe: false, ...envelope },
  message: { protocolMessage: { type: 0, key } },
  messageTimestamp: 1_700_000_100,
});

describe('Baileys history revokes', () => {
  let ds: DataSource;
  let repo: Repository<Message>;
  let raw: BaileysMessageStoreService;
  let history: BaileysHistory;
  let messaging: BaileysMessaging;
  let previews: BaileysSessionStore;
  let pending: Promise<IncomingMessage[]>[];
  let onHistory: jest.Mock;
  let liveFanout: jest.Mock;
  let persisted: jest.Mock;
  let isLive: boolean;
  let sendMessage: jest.Mock;
  let events: BaileysEvents;
  let releaseMedia: () => void;

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Message, Session, BaileysStoredMessage],
      synchronize: true,
    }).initialize();
    repo = ds.getRepository(Message);
    raw = new BaileysMessageStoreService(ds.getRepository(BaileysStoredMessage));
    await ds.getRepository(Session).save({ id: 's1', name: 's1', status: SessionStatus.READY, config: {} });
    previews = new BaileysSessionStore(undefined, 's1');
    previews.upsertChats([{ id: CHAT }, { id: '1@g.us' }]);
    pending = [];
    isLive = true;
    liveFanout = jest.fn();
    persisted = jest.fn();
    onHistory = jest.fn((messages: IncomingMessage[]) => {
      const saving = persistHistoryMessages(
        repo,
        undefined,
        's1',
        messages,
        { log: jest.fn() } as never,
        () => isLive,
        persisted,
      );
      pending.push(saving);
      return saving;
    });
    sendMessage = jest.fn().mockResolvedValue({ key: { id: 'S1', remoteJid: CHAT, fromMe: true } });
    const socket = { sendMessage, onWhatsApp: (jid: string) => Promise.resolve([{ jid, exists: true }]) };
    const host = {
      getSocket: () => socket as unknown as WASocket,
      getSocketOrNull: () => socket as unknown as WASocket,
      logger: createLogger('baileys-history-revokes.spec'),
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (m: unknown) => m,
          getContentType: (m: object) => Object.keys(m)[0],
          extractMessageContent: (m: unknown) => m,
          proto: { Message: { ProtocolMessage: { Type: { REVOKE: 0, MESSAGE_EDIT: 14 } } } },
          downloadMediaMessage: () =>
            new Promise(resolve => {
              releaseMedia = () =>
                resolve({
                  // eslint-disable-next-line @typescript-eslint/require-await
                  async *[Symbol.asyncIterator]() {
                    yield Buffer.from('private photo');
                  },
                });
            }),
        } as never),
      normalizedSelfJid: () => SELF,
      toNeutralJid: (jid: string) => previews.toNeutralJid(jid),
      toEngineJid: (jid: string) => jid,
      extractEphemeralDuration: (msg: WAMessage) => previews.extractEphemeralDuration(msg),
      recordMessage: (msg: WAMessage, type: Parameters<BaileysSessionStore['recordMessage']>[1]) =>
        previews.recordMessage(msg, type),
      recordMessageEdit: (...args: Parameters<BaileysSessionStore['recordMessageEdit']>) =>
        previews.recordMessageEdit(...args),
      upsertContacts: () => undefined,
      getOnHistoryMessages: () => onHistory,
      getOnMessageRevoked: () => liveFanout,
      getOnMessage: () => liveFanout,
      getOnMessageCreate: () => liveFanout,
      getFetchDispatcher: () => undefined,
      inboundLimiter: new ConcurrencyLimiter(4),
      recordKeyLidMappings: () => undefined,
      consumeOwnSend: () => false,
      putStoredMessage: (msg: WAMessage) => raw.put('s1', msg),
      getStoredMessage: (id: string) => raw.getMessage('s1', id),
      updateStoredMessage: (id: string, change: (stored: WAMessage) => WAMessage | null) =>
        raw.update('s1', id, change),
      ensureReady: () => undefined,
    };
    events = new BaileysEvents(host as unknown as BaileysEventsHost);
    const shared = {
      ...host,
      applyHistoryRevoke: (...args: Parameters<BaileysEvents['applyHistoryRevoke']>) =>
        events.applyHistoryRevoke(...args),
      wasDeletedForEveryone: (id: string) => events.wasDeletedForEveryone(id),
      pendingEditOf: (id: string, key: WAMessage['key']) => events.pendingEditOf(id, key),
    };
    history = new BaileysHistory(shared as unknown as BaileysHistoryHost);
    messaging = new BaileysMessaging(shared as never);
  });

  afterEach(async () => {
    await Promise.all(pending);
    await ds.destroy();
  });

  const capture = async (messages: WAMessage[]): Promise<void> => {
    await history.captureHistoryMessages(messages);
    await Promise.all(pending);
  };
  /** Capture with STORE_EPHEMERAL_MESSAGES=false: nothing of a disappearing message is stored. */
  const captureWithoutDisappearing = async (messages: WAMessage[]): Promise<void> => {
    const previous = process.env.STORE_EPHEMERAL_MESSAGES;
    process.env.STORE_EPHEMERAL_MESSAGES = 'false';
    try {
      await capture(messages);
    } finally {
      if (previous === undefined) delete process.env.STORE_EPHEMERAL_MESSAGES;
      else process.env.STORE_EPHEMERAL_MESSAGES = previous;
    }
  };
  const cleared = async (): Promise<Message> => {
    const row = await repo.findOneByOrFail({ sessionId: 's1', waMessageId: 'M1' });
    expect(row).toMatchObject({ body: '', type: 'revoked', metadata: null, mediaPath: null, mediaMimetype: null });
    expect(liveFanout).not.toHaveBeenCalled();
    return row;
  };

  it.each([false, true])('persists a cleared target in either batch order (reversed=%s)', async reversed => {
    const batch = [target(), revoke()];
    await capture(reversed ? batch.reverse() : batch);
    await cleared();
    expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
      lastMessage: '',
      lastMessageType: 'revoked',
    });
  });

  it('clears stored poll, archive, quote and reaction data in a revoke-only chunk', async () => {
    const poll = target({
      message: {
        pollCreationMessageV3: {
          name: 'Private question',
          options: [{ optionName: 'Secret' }],
          selectableOptionsCount: 1,
        },
      },
    });
    await capture([poll]);
    const row = await repo.findOneByOrFail({ waMessageId: 'M1' });
    expect(row.metadata.poll).toBeDefined();
    await repo.update(row.id, {
      metadata: {
        ...row.metadata,
        media: { data: 'secret' },
        quotedMessage: { body: 'secret' },
        reactions: { sender: 'yes' },
      },
      mediaPath: 's1/secret.jpg',
      mediaMimetype: 'image/jpeg',
    });
    await raw.put('s1', poll);
    await capture([revoke()]);
    await cleared();
    expect(onHistory).toHaveBeenCalledTimes(2);
    expect(persisted).toHaveBeenCalledWith(
      expect.objectContaining({ id: row.id, body: '', type: 'revoked', metadata: null }),
    );
    expect((await raw.getMessage('s1', 'M1'))?.message).toBeNull();
    await expect(messaging.replyToMessage(CHAT, 'M1', 'reply')).rejects.toBeInstanceOf(MessageNotFoundError);
    await expect(messaging.forwardMessage(CHAT, SELF, 'M1')).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('keeps a tombstone when the target arrives in a later history chunk', async () => {
    await capture([revoke()]);
    await cleared();
    await capture([target()]);
    expect(await cleared()).toMatchObject({ timestamp: 1_700_000_000, createdAt: new Date(1_700_000_000_000) });
    expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
      lastMessage: '',
      lastMessageType: 'revoked',
    });
  });

  it('keeps the preview cleared after the bounded raw-cache marker has been evicted', async () => {
    await raw.put('s1', target());
    await capture([revoke()]);
    for (let i = 0; i <= BaileysEvents.DELETED_FOR_EVERYONE_LIMIT; i++) events.markDeletedForEveryone(`other-${i}`);
    expect(events.wasDeletedForEveryone('M1')).toBe(false);
    await capture([target()]);
    await cleared();
    expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
      lastMessage: '',
      lastMessageType: 'revoked',
    });
  });

  it('keeps the tombstone when a concurrent content chunk finishes its dedup query later', async () => {
    const find = repo.find.bind(repo);
    let releaseFind!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseFind = resolve;
    });
    const spy = jest
      .spyOn(repo, 'find')
      .mockImplementationOnce(async () => {
        await gate;
        return [];
      })
      .mockImplementation(find);
    const m: IncomingMessage = {
      id: 'M1',
      chatId: '628111@c.us',
      from: '628111@c.us',
      to: '628222@c.us',
      fromMe: false,
      isGroup: false,
      kind: 'individual',
      body: 'withdrawn secret',
      type: 'text',
      timestamp: 1_700_000_000,
    };
    const content = persistHistoryMessages(repo, undefined, 's1', [m], { log: jest.fn() } as never, () => true);
    await capture([revoke()]);
    releaseFind();
    await content;
    spy.mockRestore();
    expect(await cleared()).toMatchObject({ timestamp: 1_700_000_000, createdAt: new Date(1_700_000_000_000) });
  });

  it('clears an original still downloading its media without live fanout', async () => {
    const photo = target({ message: { imageMessage: { mimetype: 'image/jpeg', caption: 'withdrawn secret' } } });
    events.handleMessagesUpsert({ messages: [photo], type: 'notify' });
    for (let i = 0; i < 20 && !releaseMedia; i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(releaseMedia).toBeDefined();
    await capture([revoke()]);
    releaseMedia();
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
    await cleared();
    expect((await raw.getMessage('s1', 'M1'))?.message).toBeNull();
  });

  it.each([
    ['another chat', { remoteJid: SELF }],
    ['another author', { fromMe: true }],
  ])('rejects a revoke from %s in the same batch and raw cache', async (_label, envelope) => {
    await raw.put('s1', target());
    await capture([target(), revoke(target().key, envelope)]);
    expect(await repo.findOneByOrFail({ waMessageId: 'M1' })).toMatchObject({ body: 'withdrawn secret', type: 'text' });
    expect((await raw.getMessage('s1', 'M1'))?.message).toEqual(target().message);
  });

  it.each([
    ['another chat', { remoteJid: SELF }],
    ['another author', { fromMe: true }],
  ])('preserves a prior SQL row when a revoke targets %s without a raw copy', async (_label, key) => {
    await capture([target()]);
    const other = { ...target().key, ...key };
    await capture([revoke(other, { fromMe: other.fromMe })]);
    await capture([target()]);
    expect(await repo.findOneByOrFail({ waMessageId: 'M1' })).toMatchObject({ body: 'withdrawn secret', type: 'text' });
    expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
      lastMessage: 'withdrawn secret',
      lastMessageType: 'text',
    });
  });

  it('accepts a group admin revoke and preserves the original outgoing direction', async () => {
    const own = target({ key: { id: 'M1', remoteJid: '1@g.us', fromMe: true } });
    await raw.put('s1', own);
    await capture([own, revoke(own.key, { fromMe: false, participant: CHAT })]);
    expect(await cleared()).toMatchObject({ direction: MessageDirection.OUTGOING, from: '628222@c.us', author: null });
    expect((await raw.getMessage('s1', 'M1'))?.message).toBeNull();
  });

  // The key inside a revoke is written by the revoker's client from its own side: a contact names this
  // account's chat and marks its own message fromMe.
  describe('a revoke in a later chunk, keyed as the revoker wrote it', () => {
    const GROUP = '1@g.us';
    const MEMBER = '628333@s.whatsapp.net';
    const memberRevoke = () =>
      revoke({ id: 'M1', remoteJid: GROUP, fromMe: true }, { remoteJid: GROUP, fromMe: false, participant: MEMBER });

    it('clears the contact message it names in a 1:1 chat', async () => {
      await capture([target()]);
      await capture([revoke({ id: 'M1', remoteJid: SELF, fromMe: true }, { remoteJid: CHAT, fromMe: false })]);
      expect(await cleared()).toMatchObject({ direction: MessageDirection.INCOMING });
      expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
        lastMessage: '',
        lastMessageType: 'revoked',
      });
    });

    it('reads a group member revoke the chunk and the store cannot resolve as the member own message', async () => {
      await capture([memberRevoke()]);
      expect(await cleared()).toMatchObject({ direction: MessageDirection.INCOMING, author: '628333@c.us' });

      const posted = target({ key: { id: 'M1', remoteJid: GROUP, fromMe: false, participant: MEMBER } });
      await capture([posted]);
      await capture([memberRevoke()]);
      expect(await cleared()).toMatchObject({ direction: MessageDirection.INCOMING, author: '628333@c.us' });
    });

    it('clears a group message the store holds, keeping its direction', async () => {
      const posted = target({ key: { id: 'M1', remoteJid: GROUP, fromMe: false, participant: MEMBER } });
      await raw.put('s1', posted);
      await capture([posted]);
      await capture([memberRevoke()]);
      expect(await cleared()).toMatchObject({ direction: MessageDirection.INCOMING });
      expect((await raw.getMessage('s1', 'M1'))?.message).toBeNull();
      expect([events.wasDeletedForEveryone('M1'), events.wasOwnTakenBack('M1')]).toEqual([true, false]);
    });
  });

  // In a history the phone files a deleted message as an empty record under the id of its deletion, which names it.
  describe('a message the phone marks as deleted', () => {
    const GROUP = '1@g.us';
    const MEMBER = '628333@s.whatsapp.net';
    const marked = (key: Partial<WAMessage['key']>, stub: number, params = ['M1', '628444@lid']): WAMessage => ({
      key: { ...key, id: 'R1' },
      messageStubType: stub,
      messageStubParameters: params,
      messageTimestamp: 1_700_000_000,
    });

    it.each<[string, Partial<WAMessage['key']>, number]>([
      ['by its sender', { remoteJid: CHAT, fromMe: false }, 1],
      ['by the account', { remoteJid: CHAT, fromMe: true }, 1],
      ['by a member of a group', { remoteJid: GROUP, fromMe: false, participant: MEMBER }, 1],
      ['by a group admin', { remoteJid: GROUP, fromMe: false, participant: MEMBER }, 132],
      ['by a group admin, one of the account', { remoteJid: GROUP, fromMe: true }, 132],
    ])('clears it, stored before or not: deleted %s', async (_label, key, stub) => {
      const direction = key.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING;
      await capture([marked(key, stub)]);
      expect(await cleared()).toMatchObject({ direction, timestamp: 1_700_000_000 });
      await repo.clear();

      const stored = target({ key: { ...key, id: 'M1' } });
      await raw.put('s1', stored);
      await capture([stored]);
      await capture([marked(key, stub)]);
      expect(await cleared()).toMatchObject({ direction });
      expect((await raw.getMessage('s1', 'M1'))?.message).toBeNull();
      expect(await repo.count()).toBe(1);
    });

    it.each([true, false])('previews as deleted where it was the newest of the chat (stored=%s)', async stored => {
      const earlier = target({ key: { id: 'M0', remoteJid: CHAT, fromMe: false }, messageTimestamp: 1_699_999_999 });
      if (stored) await capture([marked(target().key, 1), earlier]);
      else await captureWithoutDisappearing([{ ...marked(target().key, 1), ephemeralDuration: 86_400 }, earlier]);
      expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
        lastMessage: '',
        lastMessageType: 'revoked',
        timestamp: 1_700_000_000,
      });
    });

    it.each([true, false])('leaves a stored message of the other side, and its preview (stored=%s)', async stored => {
      await capture([target()]);
      const mark = { ...marked({ remoteJid: CHAT, fromMe: true }, 1), messageTimestamp: 1_700_000_001 };
      if (stored) await capture([mark]);
      else await captureWithoutDisappearing([{ ...mark, ephemeralDuration: 86_400 }]);
      expect(await repo.find()).toMatchObject([{ waMessageId: 'M1', body: 'withdrawn secret' }]);
      expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
        lastMessage: 'withdrawn secret',
        lastMessageType: 'text',
      });
    });

    it('leaves no row for a disappearing message while those are not stored, and clears one stored before', async () => {
      const timed = { ephemeralDuration: 86_400 };
      await captureWithoutDisappearing([
        { ...marked(target().key, 1), ...timed },
        { ...marked({ remoteJid: CHAT, fromMe: true }, 1, ['M2']), ...timed },
        target({ key: { id: 'M3', remoteJid: CHAT, fromMe: false }, ...timed }),
        revoke({ id: 'M3', remoteJid: CHAT, fromMe: false }),
        marked(target().key, 1, ['M4']),
      ]);
      expect(await repo.find()).toMatchObject([{ waMessageId: 'M4', type: 'revoked' }]);
      expect(persisted).toHaveBeenCalledTimes(1);
      await repo.clear();

      await capture([target(timed)]);
      await captureWithoutDisappearing([{ ...marked(target().key, 1), ...timed }]);
      await cleared();
      expect(persisted).toHaveBeenCalledTimes(2);
    });

    // As WhatsApp Web reads a record: by its content first.
    it('is named by the delete a record holds, not by its mark', async () => {
      await capture([{ ...revoke(), messageStubType: 1, messageStubParameters: ['M9'] }]);
      await cleared();
      expect(await repo.count()).toBe(1);
    });

    it('is no other notice the phone files, such as of a member who was added', async () => {
      await capture([marked({ remoteJid: GROUP, fromMe: false, participant: MEMBER }, 27, ['628444@s.whatsapp.net'])]);
      expect(await repo.count()).toBe(0);
    });

    // What the library makes of a history message whose deletion came with it: the deletion follows as its own message.
    it('leaves a mark that names no message', async () => {
      await capture([target(), marked({ remoteJid: CHAT, fromMe: false }, 1, [])]);
      expect(await repo.find()).toMatchObject([{ waMessageId: 'M1', body: 'withdrawn secret' }]);
    });
  });

  // In a history the phone files an edited message as its last edit: under that edit's id, dated as the message.
  describe('a message edited before the link', () => {
    const GROUP = '1@g.us';
    const MEMBER = '628333@s.whatsapp.net';
    const edited = (
      key: Partial<WAMessage['key']>,
      editedMessage: WAMessage['message'] = { conversation: 'as it reads now' },
      over: Partial<WAMessage> = {},
    ): WAMessage => ({
      key: { ...key, id: 'E1' },
      message: {
        messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: 'ALBUM' } } },
        // A contact's client writes the key from its own side.
        protocolMessage: {
          type: 14,
          key: { ...key, id: 'M1', fromMe: true },
          editedMessage,
          timestampMs: 1_700_000_300_000,
        },
      },
      messageTimestamp: 1_700_000_000,
      ...over,
    });

    it.each<[string, Partial<WAMessage['key']>, Record<string, unknown>]>([
      ['one of a contact', { remoteJid: CHAT, fromMe: false }, { direction: MessageDirection.INCOMING, author: null }],
      [
        'one of a group member',
        { remoteJid: GROUP, fromMe: false, participant: MEMBER },
        { direction: MessageDirection.INCOMING, author: '628333@c.us' },
      ],
      [
        'one of the account',
        { remoteJid: CHAT, fromMe: true },
        { direction: MessageDirection.OUTGOING, status: MessageStatus.READ },
      ],
    ])('is stored under its own id and time, as it reads now: %s', async (_label, key, row) => {
      await capture([edited(key, undefined, { status: 4 })]);
      expect(await repo.find()).toEqual([
        expect.objectContaining({
          waMessageId: 'M1',
          type: 'text',
          body: 'as it reads now',
          timestamp: 1_700_000_000,
          metadata: { album: { id: 'ALBUM' }, edited: true },
          ...row,
        }),
      ]);
      const chat = previews.listChats().find(({ id }) => id === previews.toNeutralJid(key.remoteJid!));
      expect(chat).toMatchObject({ lastMessage: 'as it reads now', lastMessageType: 'text' });
    });

    it('keeps its media', async () => {
      const photo = { imageMessage: { mimetype: 'image/jpeg', caption: 'new caption' } };
      await capture([edited({ remoteJid: CHAT, fromMe: false }, photo)]);
      expect(await repo.find()).toMatchObject([
        { waMessageId: 'M1', type: 'image', body: 'new caption', metadata: { media: { omitted: true }, edited: true } },
      ]);
    });

    it('is not stored where it disappears and such messages are not', async () => {
      const inside = { extendedTextMessage: { text: 'as it reads now', contextInfo: { expiration: 86_400 } } };
      const key = target().key;
      await captureWithoutDisappearing([edited(key, undefined, { ephemeralDuration: 86_400 })]);
      await captureWithoutDisappearing([edited(key, inside)]);
      expect(await repo.count()).toBe(0);
      await captureWithoutDisappearing([edited(key)]);
      expect(await repo.count()).toBe(1);
    });

    // The batch can be older than an edit that came live since, and a row does not say when its text was written.
    it('does not rewrite a stored message', async () => {
      await capture([target()]);
      await capture([edited(target().key)]);
      expect(await repo.find()).toMatchObject([{ waMessageId: 'M1', body: 'withdrawn secret', metadata: null }]);
    });
  });

  it('does not write history tombstones after the session is retired', async () => {
    isLive = false;
    await capture([revoke()]);
    expect(await repo.count()).toBe(0);
  });

  it('does not apply a history revoke whose raw lookup outlives unlinking', async () => {
    await raw.put('s1', target());
    let release!: (message: WAMessage) => void;
    const spy = jest.spyOn(raw, 'getMessage').mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        }),
    );
    const applying = events.applyHistoryRevoke(target().key, revoke().key);
    events.fenceStoredWrites();
    release(target());
    expect(await applying).toBeUndefined();
    spy.mockRestore();
    expect((await raw.getMessage('s1', 'M1'))?.message).toEqual(target().message);
  });

  it('keeps distinct raw LIDs separate even when both keys carry the same phone', async () => {
    const original = target({ key: { id: 'M1', remoteJid: '111@lid', remoteJidAlt: CHAT, fromMe: false } });
    await raw.put('s1', original);
    const applying = events.applyHistoryRevoke(original.key, {
      remoteJid: '222@lid',
      remoteJidAlt: CHAT,
      fromMe: false,
    });
    expect(await applying).toBeUndefined();
    expect((await raw.getMessage('s1', 'M1'))?.message).toEqual(original.message);
  });

  it('does not apply a history revoke whose directory lookup outlives unlinking', async () => {
    await raw.put('s1', target());
    let release!: (phone: string) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    (events as unknown as { host: BaileysEventsHost }).host.findPersistedLidPhone = () => {
      entered();
      return new Promise(resolve => {
        release = resolve;
      });
    };
    const applying = events.applyHistoryRevoke(target().key, { remoteJid: '111@lid', fromMe: false });
    await started;
    events.fenceStoredWrites();
    release('628111');
    expect(await applying).toBeUndefined();
    expect((await raw.getMessage('s1', 'M1'))?.message).toEqual(target().message);
  });

  it.each([
    ['edit', 'preview'],
    ['edit', 'stored'],
    ['revoke', 'preview'],
    ['revoke', 'stored'],
  ] as const)('does not resume a live %s after its %s lookup outlives reset', async (kind, phase) => {
    await raw.put('s1', target());
    previews.upsertChats([{ id: CHAT }]);
    previews.recordMessage(target());
    let release!: (phone: string) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    const host = (events as unknown as { host: BaileysEventsHost }).host;
    const phone = new Promise<string>(resolve => {
      release = resolve;
    });
    let reads = 0;
    host.findPersistedLidPhone = () => {
      reads++;
      if (reads !== (phase === 'preview' ? 1 : 2)) return Promise.resolve('628111');
      entered();
      return phone;
    };
    host.getOnMessageEdited = () => liveFanout;
    const change =
      kind === 'revoke'
        ? revoke(target().key, { remoteJid: '111@lid' })
        : {
            key: { id: 'EDIT', remoteJid: '111@lid', fromMe: false },
            message: {
              protocolMessage: { type: 14, key: { id: 'M1' }, editedMessage: { conversation: 'old connection edit' } },
            },
            messageTimestamp: 1700000100,
          };
    events.handleMessagesUpsert({ type: 'notify', messages: [change] });
    await started;
    const jobs = [
      ...(events as unknown as { inboundInFlight: Map<string, { done: Promise<void> }> }).inboundInFlight.values(),
    ].map(job => job.done);
    events.fenceStoredWrites();
    await raw.clearSession('s1');
    const current = target({ message: { conversation: 'current connection body' } });
    await raw.put('s1', current);
    previews = new BaileysSessionStore(undefined, 's1');
    previews.upsertChats([{ id: CHAT }]);
    previews.recordMessage(current);
    release('628111');
    await Promise.all(jobs);
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    expect((await raw.getMessage('s1', 'M1'))?.message).toEqual(current.message);
    expect(previews.listChats().find(chat => chat.id === '628111@c.us')?.lastMessage).toBe('current connection body');
    expect(liveFanout).not.toHaveBeenCalled();
  });

  it('does not bridge a history preview after its directory lookup outlives reset', async () => {
    let generation = 0;
    let release!: (phone: string) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    const host = (history as unknown as { host: BaileysHistoryHost & { getStoredWriteGeneration?: () => number } })
      .host;
    host.getStoredWriteGeneration = () => generation;
    const phone = new Promise<string>(resolve => {
      release = resolve;
    });
    host.findPersistedLidPhone = () => {
      entered();
      return phone;
    };
    onHistory.mockImplementationOnce((messages: IncomingMessage[]) =>
      Promise.resolve(messages.map(message => ({ ...message, type: 'revoked', body: '' }))),
    );
    const capturing = history.captureHistoryMessages([
      target({ key: { id: 'M1', remoteJid: '111@lid', fromMe: false } }),
    ]);
    await started;
    generation++;
    previews = new BaileysSessionStore(undefined, 's1');
    previews.upsertChats([{ id: CHAT }]);
    previews.recordMessage(target({ message: { conversation: 'current connection body' } }));
    release('628111');
    await capturing;
    expect(previews.listChats().find(chat => chat.id === '628111@c.us')?.lastMessage).toBe('current connection body');
  });

  it('clears old content with retention enabled without inserting old content again', async () => {
    await capture([target()]);
    const previous = process.env.MESSAGE_RETENTION_DAYS;
    process.env.MESSAGE_RETENTION_DAYS = '1';
    try {
      await capture([target(), revoke()]);
      await cleared();
      previews = new BaileysSessionStore(undefined, 's1');
      previews.upsertChats([{ id: CHAT }]);
      await capture([target()]);
      expect(previews.listChats().find(chat => chat.id === '628111@c.us')).toMatchObject({
        lastMessage: '',
        lastMessageType: 'revoked',
      });
    } finally {
      if (previous === undefined) delete process.env.MESSAGE_RETENTION_DAYS;
      else process.env.MESSAGE_RETENTION_DAYS = previous;
    }
  });
});
