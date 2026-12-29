import { DataSource, type Repository } from 'typeorm';
import type { WAMessage } from '@whiskeysockets/baileys';
import { BaileysSessionStore, type StoredChatReader } from './baileys-session-store';
import { mergeTwinStates, type ChatStateStore, type ChatStateValue } from './baileys-chat-state-store.service';
import {
  ownAccountIds,
  StoredChatPreviewService,
  type StoredChatPreview,
} from './baileys-stored-chat-previews.service';
import { Message, MessageDirection, MessageStatus } from '../../modules/message/entities/message.entity';
import type { ChatUpdateEvent } from '../interfaces/whatsapp-engine.interface';
import type { LidMappingStore } from '../identity/lid-mapping-store.service';

/** In-memory ChatStateStore, synchronous: enough for the row a deletion writes. */
class MemoryChatStateStore implements ChatStateStore {
  readonly rows = new Map<string, ChatStateValue>();
  private key(s: string, c: string): string {
    return `${s}|${c}`;
  }
  get(s: string, c: string): ChatStateValue | undefined {
    return this.rows.get(this.key(s, c));
  }
  chatIds(s: string): string[] {
    return [...this.rows.keys()].filter(k => k.startsWith(`${s}|`)).map(k => k.slice(s.length + 1));
  }
  remember(s: string, c: string, patch: Partial<ChatStateValue>): Promise<void> {
    const existing = this.rows.get(this.key(s, c)) ?? { muteEndTime: null, archived: false, pinned: false };
    this.rows.set(this.key(s, c), { ...existing, ...patch });
    return Promise.resolve();
  }
  reload(): Promise<void> {
    return Promise.resolve();
  }
  clearSession(): Promise<void> {
    return Promise.resolve();
  }
  fold(s: string, c: string, twins: string[], patch: Partial<ChatStateValue>): Promise<void> {
    const merged = mergeTwinStates([c, ...twins].flatMap(t => this.get(s, t) ?? []));
    for (const t of twins) this.rows.delete(this.key(s, t));
    return this.remember(s, c, { ...(merged ?? {}), ...patch });
  }
  forget(s: string, chatIds: string[]): Promise<void> {
    for (const c of chatIds) this.rows.delete(this.key(s, c));
    return Promise.resolve();
  }
  refreshSession(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * A session that starts with no chat (a first link: its chat list comes from the history sync, and nothing of the stored
 * messages is seeded) weighs a deletion the account made of a chat only against what it holds. What the table stores of
 * the chat is seeded again by the next restart, which lists the chat by its newest stored message unless the row the
 * deletion left holds a date at least as late.
 */
describe('Baileys chat deletions weighed against the messages the table stores', () => {
  const SID = 'sess-1';
  const PHONE = '628333@s.whatsapp.net';
  const LISTED = '628333@c.us';
  const LID = '777333@lid';
  const OTHER = '628444@s.whatsapp.net';
  const LINKED_AT_MS = 1_800_000_000_000;
  // The newest message the phone held when it deleted the chat (seconds), and when it deleted it, with no device linked.
  const BOUND_SEC = 1_799_000_000;
  const MADE_AT_MS = LINKED_AT_MS - 600_000;
  const ARRIVED_MS = LINKED_AT_MS + 20_000;
  const settle = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 30));

  const row = (over: Partial<StoredChatPreview> & { id: string }): StoredChatPreview => ({
    chatId: LISTED,
    fromMe: false,
    timestamp: BOUND_SEC - 100,
    type: 'text',
    body: 'hello',
    ...over,
  });
  /** A message of the gateway's own, which the phone names in a deletion though it dates it after the deletion's bound. */
  const sent = (id: string, after: number, chatId = LISTED) =>
    row({ id, chatId, fromMe: true, timestamp: BOUND_SEC + after });
  /** A received message that carries nothing the gateway can show. */
  const noise = (id: string, after: number, chatId = LISTED) =>
    row({ id, chatId, timestamp: BOUND_SEC + after, type: 'unknown', body: undefined });

  const deletion = (over: Record<string, unknown> = {}, named: string[] = []) => ({
    type: 'deleteChat',
    id: PHONE,
    at: MADE_AT_MS,
    messageRange: {
      lastMessageTimestamp: BOUND_SEC,
      ...(named.length ? { messages: named.map(id => ({ key: { id } })) } : {}),
    },
    initial: true,
    ...over,
  });

  const showsNothing = (r: StoredChatPreview) => r.type === 'unknown' && !r.body;
  /** As the table answers for each chat: its newest row, with the newest that shows something when that one shows nothing. */
  const newestOf = (rows: StoredChatPreview[]): Map<string, StoredChatPreview> => {
    const newest = new Map<string, StoredChatPreview>();
    const showing = new Map<string, StoredChatPreview>();
    for (const r of rows) {
      if ((newest.get(r.chatId)?.timestamp ?? -1) <= r.timestamp) newest.set(r.chatId, r);
      if (!showsNothing(r) && (showing.get(r.chatId)?.timestamp ?? -1) <= r.timestamp) showing.set(r.chatId, r);
    }
    return new Map(
      [...newest].map(([chatId, r]) => {
        const shown = showsNothing(r) ? showing.get(chatId) : undefined;
        return [chatId, shown ? { ...r, shown: { id: shown.id, timestamp: shown.timestamp } } : r] as const;
      }),
    );
  };

  /** As the table answers: the newest of the rows of each chat asked for. */
  const tableOf = (rows: StoredChatPreview[]) =>
    jest.fn<ReturnType<StoredChatReader>, Parameters<StoredChatReader>>(chatIds =>
      Promise.resolve(
        [...newestOf(rows).values()].filter(r => chatIds.includes(r.chatId)).sort((a, b) => b.timestamp - a.timestamp),
      ),
    );

  let fake: MemoryChatStateStore;
  let events: ChatUpdateEvent[];
  beforeEach(() => {
    fake = new MemoryChatStateStore();
    events = [];
    jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS);
  });
  afterEach(() => jest.restoreAllMocks());

  /**
   * The session of a link just made, over a table holding `rows`; `read` stands in for the table when it is given, and
   * `null` is a session built with no way to read it.
   */
  function linked(rows: StoredChatPreview[], read?: StoredChatReader | null, lidStore?: LidMappingStore) {
    const reader = read === null ? undefined : (read ?? tableOf(rows));
    const store = new BaileysSessionStore(lidStore, SID, fake, event => events.push(event), reader);
    store.setLinkedAt(LINKED_AT_MS);
    return store;
  }

  /** The chats listed after the next restart: the table seeds the newest row of each, the persisted rows are read. */
  const afterRestart = (rows: StoredChatPreview[]): string[] => {
    const restarted = new BaileysSessionStore(undefined, SID, fake);
    restarted.addLidMappings([{ lid: LID, pn: PHONE }]);
    restarted.seedStoredPreviews([...newestOf(rows).values()]);
    return restarted.listChats().map(chat => chat.id);
  };

  /** The sync after a link: the action, then the end of its resync. */
  const synced = async (
    store: BaileysSessionStore,
    action: ReturnType<typeof deletion>,
    ...others: Parameters<BaileysSessionStore['noteSyncAction']>[0][]
  ) => {
    for (const other of others) store.noteSyncAction(other);
    store.noteSyncAction(action);
    store.settleSyncedDeletions();
    await settle();
  };
  /** A pin that was reset, which the phone writes along with a deletion: the session holds a state of the chat. */
  const unpin = { type: 'pin_v1', id: PHONE, at: MADE_AT_MS, reset: true, initial: true };

  describe('a chat the session holds nothing of', () => {
    it('keeps a row for the deletion, dated by the newest message it covered, so a restart does not list the chat', async () => {
      const rows = [row({ id: 'OLD', timestamp: BOUND_SEC - 100 })];
      const store = linked(rows);

      await synced(store, deletion());

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
      expect(afterRestart(rows)).toEqual([]);
      expect(events).toEqual([]);
    });

    it('lists the chat again after a restart when the session cannot read the table', async () => {
      const rows = [row({ id: 'OLD', timestamp: BOUND_SEC - 100 })];

      await synced(linked(rows, null), deletion());

      expect(fake.get(SID, PHONE)).toBeUndefined();
      expect(afterRestart(rows)).toEqual([LISTED]);
    });

    it('dates the row by the newest stored message the deletion named, which is later than the one it ends at', async () => {
      const rows = [row({ id: 'OLD' }), sent('SENT1', 5000), sent('SENT2', 9000)];
      const store = linked(rows);

      await synced(store, deletion({}, ['SENT1', 'SENT2']));

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 9000) * 1000 });
      expect(store.chatDeletedAt(PHONE)).toBe((BOUND_SEC + 9000) * 1000);
      expect(afterRestart(rows)).toEqual([]);
    });

    it('leaves no row, and the chat listed after a restart, for a stored message newer than the deletion that it did not name', async () => {
      const rows = [row({ id: 'OLD' }), row({ id: 'LATER', timestamp: BOUND_SEC + 50, body: 'still talking' })];

      await synced(linked(rows), deletion());

      expect(fake.get(SID, PHONE)).toBeUndefined();
      expect(afterRestart(rows)).toEqual([LISTED]);
    });

    it('leaves the chat listed once after a restart when its other spelling holds a stored message from before a deletion made since the link, and the chat one from after it', async () => {
      const rows = [
        row({ id: 'OLD', chatId: LID }),
        row({ id: 'LATER', timestamp: BOUND_SEC + 50, body: 'still talking' }),
      ];
      const store = linked(rows);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);

      await synced(store, deletion({ at: LINKED_AT_MS + 5000 }));

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });
      expect(afterRestart(rows)).toEqual([LISTED]);
    });

    it('leaves it as it was when the table holds nothing of the chat', async () => {
      const read = tableOf([]);
      const store = linked([], read);

      await synced(store, deletion());

      expect(read).toHaveBeenCalledTimes(1);
      expect(fake.chatIds(SID)).toEqual([]);
    });

    it('dates the row by a send the table files under the other spelling of the phone, as one addressed in that dialect is', async () => {
      const rows = [row({ id: 'OLD' }), sent('SENT1', 5000, PHONE), sent('SENT2', 7000, PHONE)];
      const store = linked(rows);

      await synced(store, deletion({}, ['SENT1', 'SENT2']));

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 7000) * 1000 });
      expect(afterRestart(rows)).toEqual([]);
    });
  });

  describe('a chat the session holds a state of, which the deletion is applied to at once', () => {
    it('raises the row to the newest stored message the deletion named', async () => {
      const rows = [row({ id: 'OLD' }), sent('SENT1', 5000), sent('SENT2', 9000)];
      const store = linked(rows);

      await synced(store, deletion({}, ['SENT1', 'SENT2']), unpin);

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 9000) * 1000 });
      expect(store.chatDeletedAt(PHONE)).toBe((BOUND_SEC + 9000) * 1000);
      expect(store.listChats()).toEqual([]);
      expect(afterRestart(rows)).toEqual([]);
      expect(events).toEqual([]);
    });

    it('is dated by the end of the deletion alone while the table is being read', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));

      await synced(store, deletion({}, ['SENT1']), unpin);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });

      answer(rows);
      await settle();
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
    });

    it('leaves the row as it was for a stored message newer than the deletion that it did not name', async () => {
      const rows = [sent('SENT1', 5000), row({ id: 'LATER', timestamp: BOUND_SEC + 9000, body: 'still talking' })];
      const store = linked(rows);

      await synced(store, deletion({}, ['SENT1']), unpin);

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
      expect(afterRestart(rows)).toEqual([LISTED]);
    });

    it('does not take a chat a message re-created while the table was read for deleted again', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      await synced(store, deletion({}, ['SENT1']), unpin);
      expect(store.listChats()).toEqual([]);

      const message: WAMessage = {
        key: { remoteJid: PHONE, fromMe: false, id: 'NEW' },
        messageTimestamp: BOUND_SEC + 9000,
        message: { conversation: 'hello again' },
      };
      store.recordMessage(message, 'text');
      answer(rows);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBe(BOUND_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });
      expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
    });

    it('does not take a chat a record re-created while the table was read for deleted again, nor drop its unread count', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      await synced(store, deletion({}, ['SENT1']), unpin);
      expect(store.listChats()).toEqual([]);

      const at = BOUND_SEC + 9000;
      const message = { key: { remoteJid: PHONE, fromMe: false, id: 'NEW1' }, messageTimestamp: at };
      store.upsertChats([{ id: PHONE, conversationTimestamp: at, unreadCount: 1, messages: [{ message }] }]);
      answer(rows);
      await settle();

      expect(store.listChats().map(chat => [chat.id, chat.unreadCount])).toEqual([[LISTED, 1]]);
      expect(store.chatDeletedAt(PHONE)).toBe(BOUND_SEC * 1000);
    });

    it('does not apply the deletion again under an update that waits for its message, which the message then applies', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      // Made in the second of the newest message the phone held, so a message of that second is told by the order it came in.
      await synced(store, deletion({ at: BOUND_SEC * 1000 + 300 }, ['SENT1']), unpin);
      const message: WAMessage = {
        key: { remoteJid: PHONE, fromMe: false, id: 'SAMESECOND' },
        messageTimestamp: BOUND_SEC,
        message: { conversation: 'hello again' },
      };
      store.upsertChats([{ id: PHONE, conversationTimestamp: BOUND_SEC, unreadCount: 1, messages: [{ message }] }]);
      expect(store.listChats()).toEqual([]);

      answer(rows);
      await settle();
      store.recordMessage(message, 'text', store.nextMessageOrder());

      expect(store.listChats().map(chat => [chat.id, chat.unreadCount])).toEqual([[LISTED, 1]]);
    });

    it('still raises the row when a message from before the deletion is recorded while the table is read', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      await synced(store, deletion({}, ['SENT1']), unpin);

      store.recordMessage(
        {
          key: { remoteJid: PHONE, fromMe: false, id: 'REDELIVERED' },
          messageTimestamp: BOUND_SEC - 50,
          message: { conversation: 'an old one, again' },
        },
        'text',
      );
      answer(rows);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
      expect(afterRestart(rows)).toEqual([]);
    });

    it('reports the mute a deletion cleared once, though the deletion is applied again with the table read', async () => {
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows);
      store.upsertChats([{ id: PHONE, conversationTimestamp: BOUND_SEC - 100, muteEndTime: -1 }]);
      await settle();
      events.length = 0;

      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }, ['SENT1']));
      store.removeChats([PHONE]);
      await settle();

      expect(events).toEqual([{ chatId: LISTED, muted: false, archived: false }]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
    });

    describe('a message of the second the deletion ended in', () => {
      // Made in the second of the newest message the phone held, so a message of that second is told by the order it came in.
      const madeAt = { at: BOUND_SEC * 1000 + 300 };
      const sameSecond: WAMessage = {
        key: { remoteJid: PHONE, fromMe: false, id: 'SAMESECOND' },
        messageTimestamp: BOUND_SEC,
        message: { conversation: 'hello again' },
      };

      it('that came while the table was read re-creates the chat, which is not hidden again', async () => {
        let answer: (rows: StoredChatPreview[]) => void = () => undefined;
        const rows = [sent('SENT1', 5000)];
        const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
        await synced(store, deletion(madeAt, ['SENT1']), unpin);
        expect(store.listChats()).toEqual([]);

        store.recordMessage(sameSecond, 'text', store.nextMessageOrder());
        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        answer(rows);
        await settle();

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        // Held under the second of the message that re-created the chat, which it shared with the deletion's bound.
        expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 - 1 });
        expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
      });

      it('does the same for a chat the session held nothing of, whose deletion was only kept', async () => {
        let answer: (rows: StoredChatPreview[]) => void = () => undefined;
        const rows = [sent('SENT1', 5000)];
        const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
        await synced(store, deletion(madeAt, ['SENT1']));

        store.recordMessage(sameSecond, 'text', store.nextMessageOrder());
        answer(rows);
        await settle();

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        expect(fake.get(SID, PHONE)).toBeUndefined();
      });

      it('that history records while the table is read has no place in the order, is older than the deletion, and does not hold it back', async () => {
        let answer: (rows: StoredChatPreview[]) => void = () => undefined;
        const rows = [sent('SENT1', 5000)];
        const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
        await synced(store, deletion(madeAt, ['SENT1']), unpin);

        store.recordMessage(sameSecond, 'text', 0);
        answer(rows);
        await settle();

        expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
        expect(store.listChats()).toEqual([]);
      });

      // Made ten minutes later. No message of that second is newer than it, but WhatsApp names those of them it covers.
      it.each([
        ['re-creates the chat, whenever the deletion was made, when it names messages but not that one', ['SENT1'], 1],
        ['does not re-create the chat when a deletion made a second or more after it names no message', [], 0],
        ['does not re-create the chat when the deletion names it', ['SENT1', 'SAMESECOND'], 0],
      ])('%s', async (_what, named, count) => {
        let answer: (rows: StoredChatPreview[]) => void = () => undefined;
        const rows = named.length ? [sent('SENT1', 5000)] : [];
        const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
        await synced(store, deletion({}, named), unpin);

        store.recordMessage(sameSecond, 'text', store.nextMessageOrder());
        answer(rows);
        await settle();

        expect(store.listChats().map(chat => chat.id)).toEqual(count ? [LISTED] : []);
        expect(!!fake.get(SID, PHONE)?.deletedAt).toBe(!count);
      });
    });

    it('is not held back by a message from before the end of the deletion that is observed while the table is read', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      await synced(store, deletion({ at: BOUND_SEC * 1000 + 300 }, ['SENT1']), unpin);

      // A redelivery of an old message takes a place in the order, as any live message does.
      store.recordMessage(
        {
          key: { remoteJid: PHONE, fromMe: false, id: 'REDELIVERED' },
          messageTimestamp: BOUND_SEC - 50,
          message: { conversation: 'old news' },
        },
        'text',
        store.nextMessageOrder(),
      );
      answer(rows);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
      expect(store.listChats()).toEqual([]);
    });

    it('is not held back by an update that waits under a mark a later deletion of the chat replaced', async () => {
      const answers: Array<(rows: StoredChatPreview[]) => void> = [];
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => answers.push(resolve)));
      await synced(store, deletion({ at: BOUND_SEC * 1000 + 300 }, ['SENT1']), unpin);
      // The update a message of that second brings is refused and held for its message, which does not come.
      store.upsertChats([
        {
          id: PHONE,
          conversationTimestamp: BOUND_SEC,
          unreadCount: 1,
          messages: [
            {
              message: {
                key: { remoteJid: PHONE, fromMe: false, id: 'NEVER' },
                messageTimestamp: BOUND_SEC,
                message: { conversation: 'hello again' },
              },
            },
          ],
        },
      ]);
      // The chat is deleted again, which puts a mark of its own in the place of the first one.
      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }, ['SENT1']));
      store.removeChats([PHONE]);
      await settle();
      expect(answers).toHaveLength(2);

      answers[1](rows);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
    });

    it('is not held back by a record of its other spelling that the session pairs with it while the table is read', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      // A record under the lid, which nothing pairs with the phone yet: the deletion cannot reach it.
      store.upsertChats([{ id: LID, conversationTimestamp: BOUND_SEC - 50 }]);
      await synced(store, deletion({}, ['SENT1']), unpin);

      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      answer(rows);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
      expect(store.listChats()).toEqual([]);
    });

    it('is not held back by a record that comes under a lid the session pairs with it only once the table is being read', async () => {
      let answer: (rows: StoredChatPreview[]) => void = () => undefined;
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, () => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      await synced(store, deletion({}, ['SENT1']), unpin);

      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.upsertChats([{ id: LID, conversationTimestamp: BOUND_SEC + 9000, unreadCount: 2 }]);
      const before = store.listChats().map(chat => chat.id);
      answer(rows);
      await settle();

      expect(before).not.toEqual([]);
      expect(store.listChats().map(chat => chat.id)).toEqual(before);
    });
  });

  describe('a stored message that carries nothing the gateway can show', () => {
    it('is covered when the phone deleted the chat after it came and held no such message', async () => {
      const rows = [row({ id: 'OLD' }), sent('SENT1', 5000), noise('NOISE', 6000)];
      const store = linked(rows);

      await synced(store, deletion({}, ['SENT1']), unpin);

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 6000) * 1000 });
      expect(afterRestart(rows)).toEqual([]);
    });

    it.each([
      ['has text', [row({ id: 'NOISE', timestamp: BOUND_SEC + 50, type: 'unknown', body: 'text' })]],
      ['is a media message', [row({ id: 'NOISE', timestamp: BOUND_SEC + 50, type: 'image', body: undefined })]],
      ['came after the deletion was made', [noise('NOISE', MADE_AT_MS / 1000 - BOUND_SEC + 5)]],
    ])('is a message of the chat when it %s', async (_label, rows) => {
      await synced(linked(rows), deletion());

      expect(fake.get(SID, PHONE)).toBeUndefined();
      expect(afterRestart(rows)).toEqual([LISTED]);
    });

    it('is a message of the chat when the deletion carries no time to tell it by', async () => {
      const rows = [noise('NOISE', 50)];

      await synced(linked(rows), deletion({ at: undefined }));

      expect(fake.get(SID, PHONE)).toBeUndefined();
      expect(afterRestart(rows)).toEqual([LISTED]);
    });

    it('is covered at the very second the deletion was made, and a message of the chat one second later', async () => {
      const madeAtSec = MADE_AT_MS / 1000 - BOUND_SEC;
      const covered = [noise('NOISE', madeAtSec)];
      await synced(linked(covered), deletion());
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: MADE_AT_MS });
      expect(afterRestart(covered)).toEqual([]);

      fake.rows.clear();
      const later = [noise('NOISE', madeAtSec + 1)];
      await synced(linked(later), deletion());
      expect(fake.get(SID, PHONE)).toBeUndefined();
      expect(afterRestart(later)).toEqual([LISTED]);
    });

    it('is covered when the only message beneath it is older than the end of the deletion', async () => {
      const rows = [row({ id: 'OLD', timestamp: BOUND_SEC - 5 }), noise('NOISE', 6000)];

      await synced(linked(rows), deletion());

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 6000) * 1000 });
      expect(afterRestart(rows)).toEqual([]);
    });

    describe('with a message that shows something beneath it, which the deletion did not name', () => {
      const real = row({ id: 'REAL', timestamp: BOUND_SEC + 3000, body: 'are you there?' });

      it('leaves the chat listed after a restart, and no row, for a session that holds nothing of it', async () => {
        const rows = [row({ id: 'OLD' }), real, noise('NOISE', 6000)];

        await synced(linked(rows), deletion());

        expect(fake.get(SID, PHONE)).toBeUndefined();
        expect(afterRestart(rows)).toEqual([LISTED]);
      });

      it('leaves the row at the end of the deletion for a session that holds a state of the chat', async () => {
        const rows = [row({ id: 'OLD' }), real, noise('NOISE', 6000)];

        await synced(linked(rows), deletion(), unpin);

        expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
        expect(afterRestart(rows)).toEqual([LISTED]);
      });

      it('does not count a message the deletion named, which the phone held', async () => {
        const rows = [row({ id: 'OLD' }), real, noise('NOISE', 6000)];

        await synced(linked(rows), deletion({}, ['REAL']));

        expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 6000) * 1000 });
        expect(afterRestart(rows)).toEqual([]);
      });

      it('does not count one from before the end of the deletion', async () => {
        const rows = [row({ id: 'OLD' }), row({ id: 'EARLIER', timestamp: BOUND_SEC - 1 }), noise('NOISE', 6000)];

        await synced(linked(rows), deletion());

        expect(afterRestart(rows)).toEqual([]);
      });

      it('does not count the message the deletion ends at, which the phone held', async () => {
        const rows = [row({ id: 'END', timestamp: BOUND_SEC }), noise('NOISE', 6000)];

        await synced(linked(rows), deletion());

        expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 6000) * 1000 });
        expect(afterRestart(rows)).toEqual([]);
      });

      it.each([
        ['@s.whatsapp.net', '@c.us', PHONE, LISTED],
        ['@c.us', '@s.whatsapp.net', LISTED, PHONE],
      ])(
        'leaves the chat listed when it is filed under %s and the one that shows nothing under %s',
        async (_real, _stub, realChat, stubChat) => {
          const rows = [row({ id: 'OLD' }), row({ ...real, chatId: realChat }), noise('NOISE', 6000, stubChat)];

          await synced(linked(rows), deletion());

          expect(fake.get(SID, PHONE)).toBeUndefined();
          expect(afterRestart(rows)).toEqual([LISTED]);
        },
      );
    });
  });

  /**
   * The same message in the session's memory, which a deletion made while the gateway stayed linked, or after a restart
   * seeded the newest stored message of each chat, is weighed against before any table is read.
   */
  describe('a message the session holds that carries nothing the gateway can show', () => {
    const heard = (id: string, after: number, fromMe: boolean, text?: string): WAMessage => ({
      key: { remoteJid: PHONE, fromMe, id },
      messageTimestamp: BOUND_SEC + after,
      message: text ? { conversation: text } : {},
    });
    const live = (store: BaileysSessionStore, named: string[] = []) => {
      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }, named));
      store.removeChats([PHONE]);
      return settle();
    };

    it('is covered when it is the newest message of a chat deleted while the gateway stayed linked', async () => {
      const rows = [row({ id: 'OLD' }), noise('NOISE', 6000)];
      const store = linked(rows);
      store.recordMessage(heard('OLD', -100, false, 'hello'), 'text');
      store.recordMessage(heard('NOISE', 6000, false), 'unknown');
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);

      await live(store);

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe((BOUND_SEC + 6000) * 1000);
      expect(afterRestart(rows)).toEqual([]);
    });

    it('is covered when it is the newest message the chat received and a send the deletion named is newer', async () => {
      const rows = [row({ id: 'OLD' }), noise('NOISE', 5000), sent('SENT1', 7000)];
      const store = linked(rows);
      store.recordMessage(heard('OLD', -100, false, 'hello'), 'text');
      store.recordMessage(heard('NOISE', 5000, false), 'unknown');
      store.recordMessage(heard('SENT1', 7000, true, 'on its way'), 'text');

      await live(store, ['SENT1']);

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe((BOUND_SEC + 7000) * 1000);
      expect(afterRestart(rows)).toEqual([]);
    });

    it('is covered when a restart seeded it as the newest stored message of the chat', async () => {
      const rows = [noise('NOISE', 6000)];
      const store = linked(rows);
      store.seedStoredPreviews(rows);
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);

      await live(store);

      expect(store.listChats()).toEqual([]);
      expect(afterRestart(rows)).toEqual([]);
    });

    it.each([
      ['has text', heard('NOISE', 6000, false, 'text'), 'unknown' as const],
      ['is a media message', heard('NOISE', 6000, false), 'image' as const],
      [
        'came after the deletion was made',
        heard('NOISE', (LINKED_AT_MS + 120_000) / 1000 - BOUND_SEC, false),
        'unknown' as const,
      ],
    ])('is a message of the chat when it %s', async (_label, message, type) => {
      const store = linked([]);
      store.recordMessage(heard('OLD', -100, false, 'hello'), 'text');
      store.recordMessage(message, type);

      await live(store);

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBeNull();
    });

    it('is a message of the chat when the deletion carries no time to tell it by', async () => {
      const store = linked([]);
      store.recordMessage(heard('NOISE', 6000, false), 'unknown');

      store.noteSyncAction(deletion({ initial: false, at: undefined }));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    describe('with a message that shows something beneath it, which the deletion did not name', () => {
      it('leaves a chat deleted while the gateway stayed linked listed', async () => {
        const store = linked([]);
        store.recordMessage(heard('REAL', 3000, false, 'are you there?'), 'text');
        store.recordMessage(heard('NOISE', 6000, false), 'unknown');

        await live(store);

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        expect(store.chatDeletedAt(PHONE)).toBeNull();
      });

      it('goes by the newest of them, not the first it held', async () => {
        const store = linked([]);
        store.recordMessage(heard('OLD', -100, false, 'hello'), 'text');
        store.recordMessage(heard('REAL', 3000, false, 'are you there?'), 'text');
        store.recordMessage(heard('NOISE', 6000, false), 'unknown');

        await live(store);

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      });

      it('leaves a chat listed when it was seeded as the newest stored message of the chat after a restart', async () => {
        const rows = [row({ id: 'OLD' }), row({ id: 'REAL', timestamp: BOUND_SEC + 3000 }), noise('NOISE', 6000)];
        const store = linked([]);
        store.seedStoredPreviews([...newestOf(rows).values()]);

        await live(store);

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        expect(store.chatDeletedAt(PHONE)).toBeNull();
      });

      it('goes by the newest of them when history records an older one after a newer', async () => {
        const store = linked([]);
        store.recordMessage(heard('REAL', 3000, false, 'are you there?'), 'text');
        store.recordMessage(heard('NOISE', 6000, false), 'unknown');
        store.recordMessage(heard('OLD', -100, false, 'hello'), 'text', 0);

        await live(store);

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        expect(store.chatDeletedAt(PHONE)).toBeNull();
      });

      it('leaves a chat listed when a restart seeded the message that shows something under the other spelling of the phone', async () => {
        const rows = [
          row({ id: 'OLD' }),
          row({ id: 'REAL', chatId: PHONE, fromMe: true, timestamp: BOUND_SEC + 3000 }),
          noise('NOISE', 6000),
        ];
        const store = linked([]);
        store.seedStoredPreviews([...newestOf(rows).values()]);

        await live(store);

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        expect(store.chatDeletedAt(PHONE)).toBeNull();
      });

      /** A message of another chat, the way live traffic brings it. */
      const heardOf = (jid: string, id: string, after: number): WAMessage => ({
        key: { remoteJid: jid, fromMe: false, id },
        messageTimestamp: BOUND_SEC + after,
        message: { conversation: 'hello' },
      });
      /** The maps hold two chats each, so what one more chat takes in is what an eviction would cost another. */
      const crowded = async (run: () => Promise<void>) => {
        process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES = '2';
        try {
          await run();
        } finally {
          delete process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES;
        }
      };

      it('keeps what a restart seeded under a message that shows nothing, when other chats crowd the maps', async () => {
        const rows = [
          row({ id: 'OLD' }),
          row({ id: 'REAL', fromMe: true, timestamp: BOUND_SEC + 3000, body: 'are you there?' }),
          noise('NOISE', 6000),
          // Another chat, newer than the first, so that it is seeded after it.
          row({ id: 'B1', chatId: '628444@c.us', timestamp: BOUND_SEC + 7000 }),
        ];
        await crowded(async () => {
          const store = linked([]);
          store.seedStoredPreviews([...newestOf(rows).values()]);
          // One message of a chat that was not seeded.
          store.recordMessage(heardOf('628401@s.whatsapp.net', 'C1', 8000), 'text');

          await live(store);

          expect(store.listChats().map(chat => chat.id)).toContain(LISTED);
          expect(store.chatDeletedAt(PHONE)).toBeNull();
        });
      });

      it('keeps what a chat showed when the rows read for the deletions of other chats crowd the maps', async () => {
        const rows = [
          row({ id: 'X1', chatId: '628401@c.us' }),
          row({ id: 'X2', chatId: '628402@c.us' }),
          row({ id: 'REAL', fromMe: true, timestamp: BOUND_SEC + 3000, body: 'are you there?' }),
          noise('NOISE', 6000),
        ];
        await crowded(async () => {
          const store = linked(rows);
          store.recordMessage(heard('REAL', 3000, true, 'are you there?'), 'text');
          store.recordMessage(heard('NOISE', 6000, false), 'unknown');
          // The first sync replays the deletions of two chats the session holds nothing of, whose rows are read.
          store.noteSyncAction(deletion({ id: '628401@s.whatsapp.net' }));
          store.noteSyncAction(deletion({ id: '628402@s.whatsapp.net' }));
          store.settleSyncedDeletions();
          await settle();

          await live(store);

          expect(store.listChats().map(chat => chat.id)).toContain(LISTED);
          expect(store.chatDeletedAt(PHONE)).toBeNull();
        });
      });

      describe.each([
        ['with one that shows nothing newer still', [noise('NOISE', 6000)]],
        ['with none that shows nothing', []],
      ])(
        'a message that shows something, filed under the other spelling, older than a send the deletion named, %s',
        (_label, above) => {
          const rows = [
            row({ id: 'OLD' }),
            row({ id: 'REAL', timestamp: BOUND_SEC + 3000, body: 'are you there?' }),
            sent('SENT1', 5000, PHONE),
            ...above,
          ];

          it('leaves the chat listed after a restart, when the table was weighed', async () => {
            await synced(linked(rows), deletion({}, ['SENT1']));

            expect(fake.get(SID, PHONE)).toBeUndefined();
            expect(afterRestart(rows)).toEqual([LISTED]);
          });

          it('leaves the chat listed, when a restart seeded the rows', async () => {
            const store = linked([]);
            store.seedStoredPreviews([...newestOf(rows).values()]);

            await live(store, ['SENT1']);

            expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
            expect(store.chatDeletedAt(PHONE)).toBeNull();
          });
        },
      );

      it('keeps what a chat showed for as long as the message that shows nothing, when other chats crowd the maps', async () => {
        await crowded(async () => {
          const store = linked([]);
          store.recordMessage(heard('REAL', 3000, true, 'are you there?'), 'text');
          store.recordMessage(heardOf('628401@s.whatsapp.net', 'O1', 4000), 'text');
          store.recordMessage(heard('NOISE', 6000, false), 'unknown');
          store.recordMessage(heardOf('628402@s.whatsapp.net', 'O2', 7000), 'text');

          await live(store);

          expect(store.listChats().map(chat => chat.id)).toContain(LISTED);
          expect(store.chatDeletedAt(PHONE)).toBeNull();
        });
      });

      it('does not count the message the deletion named', async () => {
        const store = linked([]);
        store.recordMessage(heard('REAL', 3000, true, 'on its way'), 'text');
        store.recordMessage(heard('NOISE', 6000, false), 'unknown');

        await live(store, ['REAL']);

        expect(store.listChats()).toEqual([]);
        expect(store.chatDeletedAt(PHONE)).toBe((BOUND_SEC + 6000) * 1000);
      });
    });

    it('is not taken for a message of no text when the session dropped it, which keeps its text out of the preview', async () => {
      const store = linked([]);
      store.recordMessage(heard('OLD', -100, false, 'hello'), 'text');
      store.recordMessage(heard('KEPT', 6000, false, 'a secret'), 'unknown', store.nextMessageOrder(), true);

      await live(store);

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('is covered when the session dropped it and it carries no text either', async () => {
      const store = linked([]);
      store.recordMessage(heard('OLD', -100, false, 'hello'), 'text');
      store.recordMessage(heard('NOISE', 6000, false), 'unknown', store.nextMessageOrder(), true);

      await live(store);

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe((BOUND_SEC + 6000) * 1000);
    });
  });

  describe('a chat stored under both its spellings', () => {
    const lidRows = (...over: StoredChatPreview[]) => [sent('SENT1', 5000), ...over];

    it('is weighed against the messages of each, and listed by none after a restart', async () => {
      const rows = lidRows(noise('NOISE', 6000, LID));
      const store = linked(rows);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);

      await synced(store, deletion({ id: LID }, ['SENT1']), { ...unpin, id: LID });

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 6000) * 1000 });
      expect(afterRestart(rows)).toEqual([]);
    });

    it('stays listed when a message of one spelling is newer than the deletion and was not named', async () => {
      const rows = lidRows(row({ id: 'LATER', chatId: LID, timestamp: BOUND_SEC + 6000, body: 'still talking' }));
      const store = linked(rows);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);

      await synced(store, deletion({ id: LID }, ['SENT1']), { ...unpin, id: LID });

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
      expect(afterRestart(rows).sort()).toEqual([LISTED, LID].sort());
    });
  });

  describe('a chat a message re-created, whose other spelling holds nothing from after the deletion', () => {
    const BEFORE = row({ id: 'BEFORE', fromMe: true, timestamp: BOUND_SEC - 100, body: 'before the deletion' });
    const BEFORE_LID = noise('BEFORE-LID', -5000, LID);
    const rows = [BEFORE, BEFORE_LID];
    const own = (id: string, after: number, jid: string): WAMessage => ({
      key: { remoteJid: jid, fromMe: true, id },
      messageTimestamp: BOUND_SEC + after,
      message: { conversation: id },
    });
    /** What the listing shows of each chat: its id, its time after the end of the deletion, and its preview. */
    const shown = (store: BaileysSessionStore) =>
      store.listChats().map(chat => [chat.id, (chat.timestamp ?? 0) - BOUND_SEC, chat.lastMessage] as const);
    /** A restart over the chat states as they stand, the table seeding the newest message of each chat it holds. */
    const restartedOver = (table: StoredChatPreview[]) => {
      const restarted = new BaileysSessionStore(undefined, SID, fake);
      restarted.addLidMappings([{ lid: LID, pn: PHONE }]);
      restarted.seedStoredPreviews([...newestOf(table).values()]);
      return restarted;
    };
    /** The deletion the sync of a link brings, which a restart finds as the row of the chat states. */
    const deletedAtLink = async () => {
      const first = linked(rows);
      first.addLidMappings([{ lid: LID, pn: PHONE }]);
      await synced(first, deletion({ id: PHONE }));
    };
    const newRow = (chatId: string) =>
      row({ id: 'NEW', chatId, fromMe: true, timestamp: BOUND_SEC + 9000, body: 'NEW' });

    it.each([
      ['its lid', LID, LID],
      ['its phone', PHONE, LISTED],
    ])('lists the chat alone under %s once a message came with it, and after a restart', async (_label, jid, id) => {
      await deletedAtLink();
      const restarted = restartedOver(rows);
      expect(shown(restarted)).toEqual([]);

      restarted.recordMessage(own('NEW', 9000, jid), 'text');
      await settle();

      expect(shown(restarted)).toEqual([[id, 9000, 'NEW']]);
      expect(restarted.chatDeletedAt(PHONE)).toBe(BOUND_SEC * 1000);
      const again = restartedOver([...rows, newRow(id)]);
      expect(shown(again)).toEqual([[id, 9000, 'NEW']]);
      expect(again.chatDeletedAt(PHONE)).toBe(BOUND_SEC * 1000);
    });

    it('lists the chat alone when the mapping of its spellings is learned after the deletion, and a message re-creates it', async () => {
      const store = linked(rows);
      store.seedStoredPreviews([...newestOf(rows).values()]);
      await synced(store, deletion({ id: LID }));
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      expect(shown(store)).toEqual([]);

      store.recordMessage(own('NEW', 9000, LID), 'text');

      expect(shown(store)).toEqual([[LID, 9000, 'NEW']]);
    });

    it('lists nothing of a message from before the deletion that comes late, under either spelling', async () => {
      const store = linked(rows);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.seedStoredPreviews([...newestOf(rows).values()]);
      await synced(store, deletion({ id: PHONE }));
      store.recordMessage(own('NEW', 9000, LID), 'text');

      store.recordMessage(own('LATE', -50, PHONE), 'text');
      store.recordMessage(own('LATE-LID', -60, LID), 'text');

      expect(shown(store)).toEqual([[LID, 9000, 'NEW']]);
    });

    it('lists the chat a message of the second the deletion ended in re-created, also after a restart', async () => {
      const first = linked(rows);
      first.addLidMappings([{ lid: LID, pn: PHONE }]);
      await synced(first, deletion({ id: PHONE, at: BOUND_SEC * 1000 + 300 }), unpin);

      first.recordMessage(own('SAMESECOND', 0, LID), 'text', first.nextMessageOrder());
      await settle();

      expect(shown(first)).toEqual([[LID, 0, 'SAMESECOND']]);
      const sameSecond = row({ id: 'SAMESECOND', chatId: LID, fromMe: true, timestamp: BOUND_SEC, body: 'SAMESECOND' });
      expect(shown(restartedOver([...rows, sameSecond]))).toEqual([[LID, 0, 'SAMESECOND']]);
    });

    it('lists the other spelling again once it holds a message from after the deletion', async () => {
      await deletedAtLink();
      const restarted = restartedOver(rows);
      restarted.recordMessage(own('NEW', 9000, LID), 'text');

      restarted.recordMessage(own('NEWER', 9500, PHONE), 'text');

      expect(shown(restarted)).toEqual(
        expect.arrayContaining([
          [LID, 9000, 'NEW'],
          [LISTED, 9500, 'NEWER'],
        ]),
      );
      expect(shown(restarted)).toHaveLength(2);
    });

    it('applies the change a restart finds made to the state of the chat the message re-created', async () => {
      await deletedAtLink();
      const restarted = restartedOver(rows);
      restarted.recordMessage(own('NEW', 9000, LID), 'text');
      await settle();

      const again = restartedOver([...rows, newRow(LID)]);
      again.upsertChats([{ id: LID, archived: true }]);

      expect(again.listChats().map(chat => [chat.id, chat.archived])).toEqual([[LID, true]]);
    });

    it('lists nothing of a chat a message re-created once nothing of it is stored any more', async () => {
      await deletedAtLink();
      const restarted = restartedOver(rows);
      restarted.recordMessage(own('NEW', 9000, LID), 'text');
      await settle();

      expect(restartedOver([]).listChats()).toEqual([]);
    });

    it('lists a pinned chat a message re-created, though nothing of it is stored any more', async () => {
      await deletedAtLink();
      const restarted = restartedOver(rows);
      restarted.recordMessage(own('NEW', 9000, LID), 'text');
      restarted.upsertChats([{ id: LID, pinned: 1 }]);
      await settle();

      expect(
        restartedOver([])
          .listChats()
          .map(chat => chat.pinned),
      ).toEqual([true]);
    });

    it('hides the chat again when it is deleted once more, and lists it when a newer message comes', async () => {
      await deletedAtLink();
      const store = restartedOver(rows);
      store.recordMessage(own('NEW', 9000, LID), 'text');
      store.noteSyncAction(
        deletion({
          initial: false,
          at: LINKED_AT_MS + 60_000,
          messageRange: { lastMessageTimestamp: BOUND_SEC + 9000 },
        }),
      );
      store.removeChats([PHONE]);
      await settle();
      expect(shown(store)).toEqual([]);

      store.recordMessage(own('AGAIN', 9500, LID), 'text');

      expect(shown(store)).toEqual([[LID, 9500, 'AGAIN']]);
    });

    it.each([
      ['at the floor', 0, 1],
      ['a second after the floor', 1, 2],
    ])('lists a row of the other spelling %s only when it is newer than the floor', async (_label, after, listed) => {
      await deletedAtLink();
      const stale = row({ id: 'STALE', chatId: LID, timestamp: BOUND_SEC + after, body: 'stale' });
      const restarted = restartedOver([...rows, stale]);

      restarted.recordMessage(own('NEW', 9000, PHONE), 'text');
      await settle();

      expect(shown(restarted)).toHaveLength(listed);
    });

    it('lists both spellings when neither holds a message after the floor, as the message that re-created the chat is not stored', async () => {
      await deletedAtLink();
      const first = restartedOver(rows);
      first.recordMessage(own('NEW', 9000, PHONE), 'text');
      await settle();
      const atFloor = (chatId: string) =>
        row({ id: `AT-${chatId}`, chatId, timestamp: BOUND_SEC, body: 'at the floor' });

      expect(shown(restartedOver([atFloor(PHONE), atFloor(LID)]))).toHaveLength(2);
    });

    it('counts a record of the other spelling that carries a time after the floor, with no message of it held', async () => {
      await deletedAtLink();
      const restarted = restartedOver(rows);

      restarted.upsertChats([{ id: PHONE, conversationTimestamp: BOUND_SEC + 9000, unreadCount: 1 }]);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });
      expect(restarted.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('holds the floor at a send the deletion named, which is later than the end of the conversation it covered', async () => {
      const table = [BEFORE, sent('SENT1', 5000, LISTED), sent('STALE', 4000, LID)];
      const first = linked(table);
      first.addLidMappings([{ lid: LID, pn: PHONE }]);
      await synced(first, deletion({ id: PHONE }, ['SENT1', 'STALE']));
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
      const restarted = restartedOver(table);
      expect(shown(restarted)).toEqual([]);

      restarted.recordMessage(own('NEW', 9000, PHONE), 'text');
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: (BOUND_SEC + 5000) * 1000 });
      expect(shown(restarted)).toEqual([[LISTED, 9000, 'NEW']]);
      restarted.recordMessage(
        {
          key: { remoteJid: LID, fromMe: false, id: 'TALK' },
          messageTimestamp: BOUND_SEC + 6000,
          message: { conversation: 'TALK' },
        },
        'text',
      );
      expect(shown(restarted)).toHaveLength(2);
    });

    it('lists the chat with what it holds when no other spelling holds a message since, as one whose message is not stored', async () => {
      await deletedAtLink();
      const first = restartedOver(rows);
      first.recordMessage(own('NEW', 9000, PHONE), 'text');
      await settle();

      expect(shown(restartedOver([BEFORE]))).toEqual([[LISTED, -100, 'before the deletion']]);
    });

    it('leaves out a record of the other spelling that carries a state and no message, and lists the state once', async () => {
      await deletedAtLink();
      const restarted = restartedOver([BEFORE]);
      restarted.recordMessage(own('NEW', 9000, PHONE), 'text');
      await settle();

      restarted.upsertChats([{ id: LID, archived: true }]);
      await settle();

      expect(restarted.listChats().map(chat => [chat.id, chat.archived])).toEqual([[LISTED, true]]);
    });

    it('does not list a chat that holds nothing but the floor for an unarchive that names no chat', async () => {
      await deletedAtLink();
      const first = restartedOver(rows);
      first.recordMessage(own('NEW', 9000, LID), 'text');
      await settle();
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });

      const later = restartedOver([]);
      // The pair Baileys writes for a message when the account unarchives on a new message.
      later.upsertChats([{ id: LID, archived: false, readOnly: false }]);

      expect(later.listChats()).toEqual([]);
    });

    it('keeps the floor on the row of the state key alone, whichever spelling the message came under', async () => {
      await deletedAtLink();
      const restarted = restartedOver(rows);

      restarted.recordMessage(own('NEW', 9000, LID), 'text');
      await settle();

      expect([...fake.rows.keys()]).toEqual([`${SID}|${PHONE}`]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });
      expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
    });

    it('restores the date and drops the floor when it is deleted once more, also after a restart', async () => {
      await deletedAtLink();
      const store = restartedOver(rows);
      store.recordMessage(own('NEW', 9000, LID), 'text');
      store.noteSyncAction(
        deletion({
          initial: false,
          at: LINKED_AT_MS + 60_000,
          messageRange: { lastMessageTimestamp: BOUND_SEC + 9000 },
        }),
      );
      store.removeChats([PHONE]);
      await settle();
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 9000) * 1000, deletionFloor: null });

      const again = restartedOver([...rows, newRow(LID)]);
      expect(shown(again)).toEqual([]);
      again.recordMessage(own('AGAIN', 9500, PHONE), 'text');
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: (BOUND_SEC + 9000) * 1000 });
      expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
      expect(shown(again)).toEqual([[LISTED, 9500, 'AGAIN']]);
    });

    it('lists a group a message re-created with the name of its record', async () => {
      const GROUP = '120363@g.us';
      const groupRow = row({ id: 'G-BEFORE', chatId: GROUP, timestamp: BOUND_SEC - 100, body: 'before' });
      const first = linked([groupRow]);
      first.seedStoredPreviews([groupRow]);
      await synced(first, deletion({ id: GROUP }));
      expect(fake.get(SID, GROUP)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });

      const restarted = new BaileysSessionStore(undefined, SID, fake);
      restarted.seedStoredPreviews([groupRow]);
      restarted.recordMessage(own('G-NEW', 9000, GROUP), 'text');
      restarted.upsertChats([{ id: GROUP, name: 'Team' }]);
      await settle();

      expect(restarted.listChats().map(chat => [chat.id, chat.name])).toEqual([[GROUP, 'Team']]);
    });

    it('does not take the row that holds the floor for a state of the chat when a deletion made before a link is weighed', async () => {
      await deletedAtLink();
      const restarted = restartedOver(rows);
      restarted.recordMessage(own('NEW', 9000, LID), 'text');
      await settle();
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });

      await synced(linked([]), deletion());

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });
      expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
    });

    describe('the row that holds the floor', () => {
      const floorRow = (over: Partial<ChatStateValue>): ChatStateValue => ({
        muteEndTime: null,
        archived: false,
        pinned: false,
        deletedAt: null,
        deletionFloor: BOUND_SEC * 1000,
        ...over,
      });
      const listedFor = (over: Partial<ChatStateValue>) => {
        fake.rows.set(`${SID}|${PHONE}`, floorRow(over));
        return new BaileysSessionStore(undefined, SID, fake).listChats().map(chat => chat.id);
      };

      it.each([
        ['an archive', { archived: true }],
        ['a pin', { pinned: true }],
        ['a mute with an end', { muteEndTime: 4_000_000_000_000 }],
        ['a mute with no end', { muteEndTime: -1 }],
      ])('lists the chat when it holds %s too, with no message of it held', (_label, state) => {
        expect(listedFor(state)).toEqual([LISTED]);
      });

      it.each([
        ['nothing else', {}],
        ['a default an update restated, as the unarchive every message brings', { observed: ['archived' as const] }],
      ])('lists no chat when it holds %s', (_label, state) => {
        expect(listedFor(state)).toEqual([]);
      });

      it('is read as the floor of no chat when it sits under a group', () => {
        const GROUP = '120363@g.us';
        fake.rows.set(`${SID}|${GROUP}`, floorRow({}));

        expect(new BaileysSessionStore(undefined, SID, fake).chatDeletedAt(GROUP)).toBeNull();
      });

      it('is taken for the row of a deletion when it holds a date beside the floor', async () => {
        fake.rows.set(`${SID}|${PHONE}`, floorRow({ deletedAt: 1 }));

        await synced(linked([]), deletion());

        expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: BOUND_SEC * 1000, deletionFloor: null });
      });
    });

    describe('a chat re-created when the rows of its spellings are written', () => {
      const GROUP = '120363@g.us';
      const heard = (id: string, atSec: number, jid: string): WAMessage => ({
        key: { remoteJid: jid, fromMe: false, id },
        messageTimestamp: atSec,
        message: { conversation: id },
      });

      it('keeps the floor when the table that pairs its spellings is read as a message re-creates it', async () => {
        let answer: (phone: string | null) => void = () => undefined;
        const lidStore: LidMappingStore = {
          getCached: () => undefined,
          resolveLid: () => null,
          lidsForPhone: () => [],
          findPhoneForLid: () => new Promise<string | null>(resolve => (answer = resolve)),
          findLidsForPhone: () => Promise.resolve([]),
          remember: () => Promise.resolve(true),
        };
        // What the chat held under its phone before the deletion, which only the table pairs with its lid.
        fake.rows.set(`${SID}|${PHONE}`, { muteEndTime: null, archived: false, pinned: true });
        const store = linked([], undefined, lidStore);

        store.removeChats([LID]);
        store.addLidMappings([{ lid: LID, pn: PHONE }]);
        store.recordMessage(heard('NEW', ARRIVED_MS / 1000 + 5, LID), 'text');
        answer('628333');
        await settle();

        expect(fake.get(SID, PHONE)).toMatchObject({ pinned: false, deletionFloor: ARRIVED_MS });
        expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
        expect(store.chatDeletedAt(LID)).toBe(ARRIVED_MS);
      });

      it('clears the date on the row of the floor itself, as a forget the table refused leaves the row it would drop', async () => {
        await deletedAtLink();
        jest.spyOn(fake, 'forget').mockResolvedValue(undefined);
        const restarted = restartedOver(rows);

        restarted.recordMessage(own('NEW', 9000, LID), 'text');
        await settle();

        expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: BOUND_SEC * 1000 });
        expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
      });

      it.each([
        ['in the session that saw the deletion', false],
        ['after a restart', true],
      ])(
        'keeps the floor of a group a message re-created, which lists nothing by itself, %s',
        async (_label, restart) => {
          const groupRow = row({ id: 'G-BEFORE', chatId: GROUP, timestamp: BOUND_SEC - 100, body: 'before' });
          const first = linked([groupRow]);
          first.seedStoredPreviews([groupRow]);
          await synced(first, deletion({ id: GROUP }));
          const second = restart ? new BaileysSessionStore(undefined, SID, fake) : first;

          second.recordMessage(own('G-NEW', 9000, GROUP), 'text');
          await settle();

          expect(fake.chatIds(SID)).toEqual([GROUP]);
          expect(fake.get(SID, GROUP)).toMatchObject({ deletedAt: null, deletionFloor: BOUND_SEC * 1000 });
          expect(new BaileysSessionStore(undefined, SID, fake).listChats()).toEqual([]);
        },
      );

      it.each([
        ['in the session that saw the deletion', false],
        ['after a restart', true],
      ])(
        'refuses an update of a group from before its deletion once a message re-created it, %s',
        async (_label, restart) => {
          const groupRow = row({ id: 'G-BEFORE', chatId: GROUP, timestamp: BOUND_SEC - 100, body: 'before' });
          const first = linked([groupRow]);
          first.seedStoredPreviews([groupRow]);
          await synced(first, deletion({ id: GROUP }));
          first.recordMessage(own('G-NEW', 9000, GROUP), 'text');
          await settle();
          const second = restart ? new BaileysSessionStore(undefined, SID, fake) : first;
          if (restart) second.seedStoredPreviews([row({ id: 'G-NEW', chatId: GROUP, timestamp: BOUND_SEC + 9000 })]);

          second.upsertChats([{ id: GROUP, conversationTimestamp: BOUND_SEC - 50, pinned: 1 }]);
          await settle();

          expect(second.listChats().find(chat => chat.id === GROUP)?.pinned).toBe(false);
        },
      );

      it('keeps the floor on the row of a group that holds a state, which the message leaves in place', async () => {
        fake.rows.set(`${SID}|${GROUP}`, {
          muteEndTime: null,
          archived: true,
          pinned: false,
          deletedAt: BOUND_SEC * 1000,
          deletionFloor: BOUND_SEC * 1000,
        });
        const restarted = new BaileysSessionStore(undefined, SID, fake);

        restarted.recordMessage(own('G-NEW', 9000, GROUP), 'text');
        await settle();

        expect(fake.get(SID, GROUP)).toMatchObject({
          archived: true,
          deletedAt: null,
          deletionFloor: BOUND_SEC * 1000,
        });
      });
    });

    describe('a phone the cache maps to two lids', () => {
      const LID2 = '777444@lid';
      const OLDER = row({
        id: 'OLDER',
        chatId: LID2,
        timestamp: BOUND_SEC - 5000,
        body: 'older chat of the other holder',
      });
      const both = [
        { lid: LID, pn: PHONE },
        { lid: LID2, pn: PHONE },
      ];

      it("leaves the other holder's chat listed and its messages unrefused once the first holder's chat is re-created", async () => {
        const first = linked([BEFORE, OLDER]);
        first.addLidMappings(both);
        await synced(first, deletion({ id: PHONE }));
        const restarted = new BaileysSessionStore(undefined, SID, fake);
        restarted.addLidMappings(both);
        restarted.seedStoredPreviews([...newestOf([BEFORE, OLDER]).values()]);

        restarted.recordMessage(own('NEW', 9000, LID), 'text');
        restarted.recordMessage(own('REPLY', 9500, PHONE), 'text');
        await settle();

        expect(shown(restarted).map(([id]) => id)).toEqual(expect.arrayContaining([LID, LISTED, LID2]));
        expect(restarted.chatDeletedAt(LID2)).toBeNull();
        expect(restarted.chatDeletedAt(LID)).toBeNull();
      });
    });

    describe('a chat deleted again before its phone and its lid were paired', () => {
      const heard = (id: string, atSec: number, jid: string): WAMessage => ({
        key: { remoteJid: jid, fromMe: false, id },
        messageTimestamp: atSec,
        message: { conversation: id },
      });

      it('goes by the later of its two deletions', () => {
        const store = linked([]);
        store.removeChats([PHONE]);
        store.recordMessage(heard('M1', ARRIVED_MS / 1000 + 5, PHONE), 'text');
        jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS + 20_000);
        store.removeChats([LID]);

        store.addLidMappings([{ lid: LID, pn: PHONE }]);

        expect(store.chatDeletedAt(LID)).toBe(ARRIVED_MS + 20_000);
        expect(store.listChats()).toEqual([]);
      });
    });

    describe('a record or a message from before the deletion, after a message re-created the chat', () => {
      const stale = { id: LID, conversationTimestamp: BOUND_SEC - 5000, pinned: 1 };
      const sameSecond = { id: LID, conversationTimestamp: BOUND_SEC, pinned: 1 };
      const newer = { id: LID, conversationTimestamp: BOUND_SEC + 9500, pinned: 1 };
      const pinnedOf = (store: BaileysSessionStore) => store.listChats().map(chat => chat.pinned);

      const recreated = async (restart: boolean) => {
        const first = linked(rows);
        first.addLidMappings([{ lid: LID, pn: PHONE }]);
        await synced(first, deletion({ id: PHONE }));
        const store = restart ? restartedOver(rows) : first;
        store.recordMessage(own('NEW', 9000, LID), 'text');
        await settle();
        return restart ? restartedOver([...rows, newRow(LID)]) : store;
      };

      it.each([
        ['in the session that saw the deletion', false],
        ['after a restart', true],
      ])('applies no update of an earlier second, %s', async (_label, restart) => {
        const store = await recreated(restart);

        store.upsertChats([stale]);
        await settle();

        expect(pinnedOf(store)).toEqual([false]);
      });

      it.each([
        ['the second the deletion ended in', sameSecond, false],
        ['a later second', newer, false],
        ['the second the deletion ended in', sameSecond, true],
        ['a later second', newer, true],
      ])('applies an update of %s, restart: %s', async (_label, update, restart) => {
        const store = await recreated(restart);

        store.upsertChats([update]);
        await settle();

        expect(pinnedOf(store)).toEqual([true]);
      });
    });

    describe('a chat a record re-created before its message is held', () => {
      it('lists the time of the record, and nothing of the message from before the deletion', async () => {
        await deletedAtLink();
        restartedOver(rows).recordMessage(own('NEW', 9000, LID), 'text');
        await settle();
        const again = restartedOver([BEFORE]);

        again.upsertChats([{ id: PHONE, conversationTimestamp: BOUND_SEC + 9000, unreadCount: 1 }]);

        expect(shown(again)).toEqual([[LISTED, 9000, undefined]]);
      });
    });

    describe('a state change that names the spelling holding a message from before the deletion', () => {
      it('is told under the spelling the chat is listed under as well', async () => {
        await deletedAtLink();
        const restarted = new BaileysSessionStore(undefined, SID, fake, event => events.push(event));
        restarted.addLidMappings([{ lid: LID, pn: PHONE }]);
        restarted.seedStoredPreviews([...newestOf(rows).values()]);
        restarted.recordMessage(own('NEW', 9000, PHONE), 'text');
        await settle();
        expect(shown(restarted).map(([id]) => id)).toEqual([LISTED]);

        restarted.upsertChats([{ id: LID, archived: true }]);
        await settle();

        expect(events.map(event => event.chatId)).toContain(LISTED);
      });
    });
  });

  describe('a chat whose other spelling only the mapping table pairs', () => {
    /** The persisted table, which the session's own mappings do not hold: `pairs` maps a lid to its phone digits. */
    const table = (pairs: Record<string, string>) => {
      const findPhoneForLid = jest.fn((jid: string) => Promise.resolve(pairs[jid] ?? null));
      const findLidsForPhone = jest.fn((phone: string) =>
        Promise.resolve(
          Object.entries(pairs).flatMap(([lid, digits]) => (digits === phone ? [lid.split('@')[0]] : [])),
        ),
      );
      const lidStore: LidMappingStore = {
        getCached: () => undefined,
        resolveLid: () => null,
        lidsForPhone: () => [],
        findPhoneForLid,
        findLidsForPhone,
        remember: () => Promise.resolve(true),
      };
      return { lidStore, findPhoneForLid, findLidsForPhone };
    };

    it.each([
      ['holds a state of the chat', true],
      ['holds nothing of the chat', false],
    ])('dates a lid chat by the sends filed under its phone, for a session that %s', async (_label, pinned) => {
      const rows = [row({ id: 'OLD' }), sent('SENT1', 5000), sent('SENT2', 7000)];
      const read = tableOf(rows);
      const store = linked(rows, read, table({ [LID]: '628333' }).lidStore);

      await synced(store, deletion({ id: LID }, ['SENT1', 'SENT2']), ...(pinned ? [{ ...unpin, id: LID }] : []));

      expect(read.mock.calls[0][0]).toEqual(expect.arrayContaining([LID, PHONE, LISTED]));
      expect(afterRestart(rows)).toEqual([]);
    });

    it('dates a phone chat by the sends filed under its lid', async () => {
      const rows = [row({ id: 'OLD', chatId: LID }), sent('SENT1', 5000, LID), sent('SENT2', 7000, LID)];
      const read = tableOf(rows);
      const store = linked(rows, read, table({ [LID]: '628333' }).lidStore);

      await synced(store, deletion({}, ['SENT1', 'SENT2']));

      expect(read.mock.calls[0][0]).toEqual(expect.arrayContaining([PHONE, LISTED, LID]));
      expect(afterRestart(rows)).toEqual([]);
    });

    it('leaves a lid chat listed when a message of its phone that shows something sits beneath one that shows nothing', async () => {
      const rows = [row({ id: 'OLD' }), row({ id: 'REAL', timestamp: BOUND_SEC + 3000 }), noise('NOISE', 6000)];
      const store = linked(rows, undefined, table({ [LID]: '628333' }).lidStore);

      await synced(store, deletion({ id: LID }), { ...unpin, id: LID });

      expect(afterRestart(rows)).toEqual([LISTED]);
    });

    it('leaves a lid chat listed when its phone holds a message that shows something, though the lid holds a newer one that shows nothing', async () => {
      const rows = [row({ id: 'OLD' }), row({ id: 'REAL', timestamp: BOUND_SEC + 3000 }), noise('NOISE', 6000, LID)];
      const store = linked(rows, undefined, table({ [LID]: '628333' }).lidStore);

      await synced(store, deletion({ id: LID }), { ...unpin, id: LID });

      expect(fake.get(SID, LID)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
      expect(afterRestart(rows).sort()).toEqual([LISTED, LID].sort());
    });

    it('leaves a lid chat listed when its phone shows a message the session heard, though the lid holds one that shows nothing', async () => {
      const rows = [row({ id: 'OLD' }), noise('NOISE', 6000, LID)];
      const store = linked(rows, undefined, table({ [LID]: '628333' }).lidStore);
      store.recordMessage(
        {
          key: { remoteJid: PHONE, fromMe: false, id: 'REAL' },
          messageTimestamp: BOUND_SEC + 3000,
          message: { conversation: 'are you there?' },
        },
        'text',
      );

      await synced(store, deletion({ id: LID }), { ...unpin, id: LID });

      expect(fake.get(SID, LID)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
    });

    it('leaves a lid chat listed when its own message that shows something is beneath one that shows nothing, and its phone holds a send the deletion named', async () => {
      const rows = [
        row({ id: 'OLD' }),
        row({ id: 'REAL', chatId: LID, timestamp: BOUND_SEC + 3000, body: 'are you there?' }),
        noise('NOISE', 6000, LID),
        sent('SENT1', 5000),
      ];
      const store = linked(rows, undefined, table({ [LID]: '628333' }).lidStore);

      await synced(store, deletion({ id: LID }, ['SENT1']), { ...unpin, id: LID });

      expect(fake.get(SID, LID)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
    });

    it('dates a lid chat by a send filed under its phone, though the lid holds an older message', async () => {
      const rows = [row({ id: 'OLD', chatId: LID }), sent('SENT1', 5000)];
      const store = linked(rows, undefined, table({ [LID]: '628333' }).lidStore);

      await synced(store, deletion({ id: LID }, ['SENT1']));

      expect(fake.get(SID, LID)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
    });

    it('leaves a lid chat listed when its own newest message is newer than the send of its phone that the deletion named', async () => {
      const rows = [
        sent('SENT1', 5000),
        row({ id: 'LATER', chatId: LID, timestamp: BOUND_SEC + 9000, body: 'still talking' }),
      ];
      const store = linked(rows, undefined, table({ [LID]: '628333' }).lidStore);

      await synced(store, deletion({ id: LID }, ['SENT1']));

      expect(fake.chatIds(SID)).toEqual([]);
      expect(afterRestart(rows).sort()).toEqual([LISTED, LID].sort());
    });

    describe('read for several chats at once', () => {
      const LID2 = '777444@lid';
      /** A table that answers nothing yet: each chat a lookup names is recorded. */
      const pending = () => {
        const findPhoneForLid = jest.fn<Promise<string | null>, [string]>(() => new Promise(() => undefined));
        const lidStore: LidMappingStore = {
          getCached: () => undefined,
          resolveLid: () => null,
          lidsForPhone: () => [],
          findPhoneForLid,
          findLidsForPhone: () => new Promise<string[]>(() => undefined),
          remember: () => Promise.resolve(true),
        };
        return { lidStore, asked: () => findPhoneForLid.mock.calls.map(([jid]) => jid).sort() };
      };

      it('asks for the phone of every lid chat a deletion removes without waiting for the first', async () => {
        const { lidStore, asked } = pending();
        const store = linked([], null, lidStore);
        for (const [jid, id] of [
          [LID, 'A1'],
          [LID2, 'B1'],
        ]) {
          store.recordMessage({ key: { remoteJid: jid, fromMe: false, id }, messageTimestamp: BOUND_SEC - 10 }, 'text');
        }

        store.removeChats([LID, LID2]);
        await settle();

        expect(asked()).toEqual([LID, LID2]);
      });

      it('asks for the phone of every lid chat a deletion is weighed for without waiting for the first', async () => {
        const { lidStore, asked } = pending();
        const store = linked([], undefined, lidStore);

        await synced(store, deletion({ id: LID }), deletion({ id: LID2 }));

        expect(asked()).toEqual([LID, LID2]);
      });
    });

    it('is not looked up in the table for a lid chat whose phone the session pairs itself', async () => {
      const rows = [sent('SENT1', 5000, LID)];
      const { lidStore, findPhoneForLid } = table({ [LID]: '628333' });
      let lookupsBeforeRead = -1;
      const answer = tableOf(rows);
      const read: StoredChatReader = ids => {
        lookupsBeforeRead = findPhoneForLid.mock.calls.length;
        return answer(ids);
      };
      const store = linked(rows, read, lidStore);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);

      await synced(store, deletion({ id: LID }, ['SENT1']));

      expect(lookupsBeforeRead).toBe(0);
    });

    it('is not looked up in the table for a chat whose other spelling the session pairs itself', async () => {
      const rows = [sent('SENT1', 5000)];
      const { lidStore, findLidsForPhone } = table({ [LID]: '628333' });
      let lookupsBeforeRead = -1;
      const answer = tableOf(rows);
      const read: StoredChatReader = ids => {
        lookupsBeforeRead = findLidsForPhone.mock.calls.length;
        return answer(ids);
      };
      const store = linked(rows, read, lidStore);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);

      await synced(store, deletion({}, ['SENT1']));

      expect(lookupsBeforeRead).toBe(0);
    });

    it('is asked for under the spellings the session pairs itself, and no others, when the table holds no more', async () => {
      const rows = [sent('SENT1', 5000)];
      const read = tableOf(rows);
      const store = linked(rows, read, table({ [LID]: '628333' }).lidStore);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);

      await synced(store, deletion({}, ['SENT1']));

      expect(read).toHaveBeenCalledTimes(1);
      expect([...read.mock.calls[0][0]].sort()).toEqual([LID, LISTED, PHONE].sort());
    });

    it('is asked for under the spellings the session knows when the table cannot be read', async () => {
      const rows = [sent('SENT1', 5000, LID)];
      const read = tableOf(rows);
      const { lidStore, findPhoneForLid } = table({ [LID]: '628333' });
      findPhoneForLid.mockRejectedValue(new Error('database is locked'));
      const store = linked(rows, read, lidStore);

      await synced(store, deletion({ id: LID }, ['SENT1']), { ...unpin, id: LID });

      expect(read).toHaveBeenCalledTimes(1);
      expect([...read.mock.calls[0][0]].sort()).toEqual([LID].sort());
      expect(fake.get(SID, LID)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
    });
  });

  // The newest message of a chat the session holds is the one it goes by, whether a restart seeded it or this process
  // heard it: a send the deletion did not name that sits behind a newer one it did name is not seen either way.
  describe('a send of the gateway behind a newer send the deletion named', () => {
    const own = (id: string, after: number, jid = PHONE): WAMessage => ({
      key: { remoteJid: jid, fromMe: true, id },
      messageTimestamp: BOUND_SEC + after,
      message: { conversation: id },
    });
    const FIRST = sent('G1', 100);
    const rows = [row({ id: 'OLD' }), FIRST, sent('G2', 200), sent('G3', 300)];

    it.each([
      ['a restart seeded', (store: BaileysSessionStore) => store.seedStoredPreviews([FIRST])],
      ['this process heard', (store: BaileysSessionStore) => store.recordMessage(own('G1', 100), 'text')],
    ])('is not seen when the first of the three sends is one %s', async (_label, first) => {
      const store = linked(rows);
      first(store);
      store.recordMessage(own('G2', 200), 'text');
      store.recordMessage(own('G3', 300), 'text');
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);

      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }, ['G3']));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe((BOUND_SEC + 300) * 1000);
      expect(afterRestart(rows)).toEqual([]);
    });

    it('is not seen under the other spelling of the chat either', async () => {
      const store = linked(rows);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.seedStoredPreviews([FIRST]);
      store.recordMessage(own('G2', 200, LID), 'text');
      store.recordMessage(own('G3', 300, LID), 'text');

      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }, ['G3']));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(afterRestart(rows)).toEqual([]);
    });

    it('is a message of the chat all the same when no newer send of this process stands above it', async () => {
      const store = linked(rows);
      store.seedStoredPreviews([FIRST]);

      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('is still a message of the chat under a newer message this process heard that shows nothing', async () => {
      const store = linked(rows);
      store.seedStoredPreviews([row({ id: 'REAL', fromMe: true, timestamp: BOUND_SEC + 100, body: 'are you there?' })]);
      store.recordMessage(
        { key: { remoteJid: PHONE, fromMe: false, id: 'NOISE' }, messageTimestamp: BOUND_SEC + 200, message: {} },
        'unknown',
      );

      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });
  });

  describe('the reads it makes of the table', () => {
    it('asks once for every chat of a sync the session holds nothing of, under each spelling, and not at all for a deletion dated on arrival', async () => {
      const read = tableOf([]);
      const store = linked([], read);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion());
      store.noteSyncAction(deletion({ id: OTHER }));
      store.settleSyncedDeletions();
      await settle();

      expect(read).toHaveBeenCalledTimes(1);
      expect([...read.mock.calls[0][0]].sort()).toEqual([LISTED, PHONE, '628444@c.us', OTHER, LID].sort());

      read.mockClear();
      store.removeChats(['628555@s.whatsapp.net']);
      await settle();
      expect(read).not.toHaveBeenCalled();
    });

    it('reads the table once for a deletion, whatever it answers', async () => {
      const rows = [sent('SENT1', 5000)];
      const table = tableOf(rows);
      // A second read would loop for good: it is answered with a failure once it is asked again, to end that.
      const read: jest.Mock<ReturnType<StoredChatReader>, Parameters<StoredChatReader>> = jest.fn(chatIds =>
        read.mock.calls.length > 3 ? Promise.reject(new Error('the table was read again')) : table(chatIds),
      );

      await synced(linked(rows, read), deletion({}, ['SENT1']), unpin);

      expect(read).toHaveBeenCalledTimes(1);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
    });

    it('walks the lid mappings a bounded number of times, however many chats it weighs', async () => {
      const store = linked([]);
      store.addLidMappings(
        Array.from({ length: 50 }, (_, i) => ({ lid: `${1000 + i}@lid`, pn: `${2000 + i}@s.whatsapp.net` })),
      );
      const walks = jest.spyOn((store as unknown as { lidToPn: { entries(): unknown } }).lidToPn, 'entries');
      const ids = Array.from({ length: 40 }, (_, i) => `${3000 + i}@s.whatsapp.net`);
      for (const id of ids) store.noteSyncAction(deletion({ id }));

      store.settleSyncedDeletions();
      await settle();
      store.removeChats(ids);

      // One for the settle, one for the weighing of what the table holds, one for the removal made directly.
      expect(walks.mock.calls.length).toBeLessThanOrEqual(3);
    });

    it.each([
      ['rejects', () => Promise.reject(new Error('database is locked'))],
      [
        'throws',
        () => {
          throw new Error('no connection');
        },
      ],
    ])('leaves the dates as they were when the read %s', async (_label, read) => {
      const rows = [sent('SENT1', 5000)];
      const store = linked(rows, read);

      await synced(store, deletion({}, ['SENT1']), unpin);

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: BOUND_SEC * 1000 });
      expect(store.listChats()).toEqual([]);
    });

    it('is made for a deletion reported as a change as well, by a session that started with no chats', async () => {
      const rows = [row({ id: 'OLD' }), sent('SENT1', 5000)];
      const store = linked(rows);

      store.noteSyncAction(deletion({ initial: false, at: LINKED_AT_MS + 60_000 }, ['SENT1']));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 5000) * 1000 });
      expect(afterRestart(rows)).toEqual([]);
    });
  });
});

/**
 * The same, over the table itself: what a gateway that was linked to an account before holds of a chat the phone deleted
 * while no device was linked, in the shapes a live account left (the gateway's own sends, which the phone names though it
 * dates them after where its deletion ends, and messages of a contact that carry nothing and that the deletion does not
 * name).
 */
describe('Baileys chat deleted on the phone while no device was linked, over the stored messages', () => {
  const SID = 'sess-1';
  const OWN = '628999';
  const PHONE = '628333@s.whatsapp.net';
  const CHAT = '628333@c.us';
  const LINKED_AT_MS = 1_800_000_000_000;
  const BOUND_SEC = 1_799_000_000;
  const MADE_AT_MS = LINKED_AT_MS - 600_000;
  const settle = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 30));

  let db: DataSource;
  let repository: Repository<Message>;
  let service: StoredChatPreviewService;
  let fake: MemoryChatStateStore;
  let stored = 0;

  async function save(over: Partial<Message> & { waMessageId: string; timestamp: number }): Promise<void> {
    const incoming = (over.direction ?? MessageDirection.INCOMING) === MessageDirection.INCOMING;
    await repository.save(
      repository.create({
        sessionId: SID,
        chatId: CHAT,
        from: incoming ? CHAT : `${OWN}@c.us`,
        to: incoming ? `${OWN}@c.us` : CHAT,
        body: 'text',
        type: 'text',
        direction: MessageDirection.INCOMING,
        status: MessageStatus.SENT,
        createdAt: new Date(Date.UTC(2026, 10, 1) + ++stored * 1000),
        ...over,
      }),
    );
  }

  beforeEach(async () => {
    db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Message], synchronize: true });
    await db.initialize();
    repository = db.getRepository(Message);
    service = new StoredChatPreviewService(repository);
    fake = new MemoryChatStateStore();
    jest.spyOn(Date, 'now').mockReturnValue(LINKED_AT_MS + 20_000);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.destroy();
  });

  async function linkAndRestart(named: string[], pin: boolean): Promise<string[]> {
    const store = new BaileysSessionStore(undefined, SID, fake, undefined, ids =>
      service.latestOf(SID, ownAccountIds(OWN), ids),
    );
    store.setLinkedAt(LINKED_AT_MS);
    if (pin) store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: MADE_AT_MS, reset: true, initial: true });
    store.noteSyncAction({
      type: 'deleteChat',
      id: PHONE,
      at: MADE_AT_MS,
      messageRange: {
        lastMessageTimestamp: BOUND_SEC,
        messages: named.map(id => ({ key: { id } })),
      },
      initial: true,
    });
    store.settleSyncedDeletions();
    await settle();

    const restarted = new BaileysSessionStore(undefined, SID, fake);
    restarted.seedStoredPreviews(await service.latestPerChat(SID, ownAccountIds(OWN), 0));
    return restarted.listChats().map(chat => chat.id);
  }

  async function aChatWithSendsAndSilentMessages(): Promise<string[]> {
    await save({ waMessageId: 'RECEIVED-AT-END', timestamp: BOUND_SEC });
    const sends = ['3EB0AAAA', '3EB0BBBB'];
    await save({ waMessageId: sends[0], timestamp: BOUND_SEC + 3600, direction: MessageDirection.OUTGOING });
    await save({ waMessageId: sends[1], timestamp: BOUND_SEC + 7200, direction: MessageDirection.OUTGOING });
    await save({
      waMessageId: 'STUB-AFTER-END',
      timestamp: BOUND_SEC + 10_000,
      type: 'unknown',
      body: undefined,
    });
    return sends;
  }

  it.each([
    ['holds a state of the chat', true],
    ['holds nothing of the chat', false],
  ])('is not listed after the restart that follows, by a session that %s', async (_label, pin) => {
    const sends = await aChatWithSendsAndSilentMessages();

    await expect(linkAndRestart(sends, pin)).resolves.toEqual([]);

    expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 10_000) * 1000 });
  });

  it('is not listed after the restart that follows when the gateway addressed its sends in the other dialect of the phone', async () => {
    await save({ waMessageId: 'RECEIVED-AT-END', timestamp: BOUND_SEC });
    await save({
      waMessageId: '3EB0AAAA',
      chatId: PHONE,
      timestamp: BOUND_SEC + 3600,
      direction: MessageDirection.OUTGOING,
    });
    await save({
      waMessageId: '3EB0BBBB',
      chatId: PHONE,
      timestamp: BOUND_SEC + 7200,
      direction: MessageDirection.OUTGOING,
    });

    await expect(linkAndRestart(['3EB0AAAA', '3EB0BBBB'], false)).resolves.toEqual([]);

    expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (BOUND_SEC + 7200) * 1000 });
  });

  it('is listed after it when a message of the contact that carries text came after the deletion was made', async () => {
    const sends = await aChatWithSendsAndSilentMessages();
    await save({ waMessageId: '3EB0LATE', timestamp: MADE_AT_MS / 1000 + 60, body: 'are you there?' });

    await expect(linkAndRestart(sends, false)).resolves.toEqual([CHAT]);
  });
});
