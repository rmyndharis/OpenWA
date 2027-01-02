import { EventEmitter } from 'events';
import { DataSource } from 'typeorm';
import type { Client } from 'whatsapp-web.js';
import { createLogger, LoggerService } from '../../common/services/logger.service';
import type { WwebjsEngineHost } from '../../engine/adapters/wwebjs-host';
import { registerWwebjsMessageEvents } from '../../engine/adapters/wwebjs-message-events';
import type { EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { mediaFetch, SESSION } from '../../../test/helpers/message-media-fetch';

/** The library's own message over a page model, as its events hand it over. */
const { Message: PageMessage, Client: PageClient } = jest.requireActual<{
  Message: new (client: unknown, model: unknown) => object;
  Client: { prototype: { attachEventListeners: () => Promise<void> } };
}>('whatsapp-web.js');

const ME = '628000@c.us';
const MY_LID = '999888777@lid';
const PHONE = '628111@c.us';
const LID = '111222333@lid';
const GROUP = '120363000000000001@g.us';
const CHANNEL = '120363000000000002@newsletter';

interface PageModel {
  fromMe: boolean;
  remote: string;
  from: string;
  to: string;
  key?: string;
  author?: string;
  body?: string;
  type?: string;
  broadcast?: boolean;
}

/** Every turn a message takes through the projector and SQLite, which answers within the same turns. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 30; turn++) await new Promise(resolve => setImmediate(resolve));
};

/**
 * WhatsApp Web's events through the adapter into the stored rows. Each message is built as WhatsApp Web builds one of
 * its kind: the key names the chat it is kept in, `from` and `to` its two ends.
 */
describe('the chat a whatsapp-web.js message is announced and stored in', () => {
  let ds: DataSource;
  let gateway: ReturnType<typeof mediaFetch>;
  let client: EventEmitter;
  let remember: jest.Mock;

  beforeEach(async () => {
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Message], synchronize: true });
    await ds.initialize();
    gateway = mediaFetch(ds);
    const { projector, engine } = gateway;
    client = Object.assign(new EventEmitter(), { getContactById: () => Promise.resolve(null) });
    const callbacks: EngineEventCallbacks = {
      onMessage: message => void projector.handleInboundMessage(SESSION, engine, message),
      onMessageCreate: message => projector.handleOwnSendEcho(SESSION, engine, message),
      onMessageEdited: message => projector.applyMessageEditQueued(SESSION, message),
      onMessageRevoked: message => projector.handleMessageRevoked(SESSION, engine, message),
      onMessageReaction: event => projector.applyReactionQueued(SESSION, event),
      onMessageAck: (...ack) => projector.handleMessageAck(SESSION, engine, ...ack),
    };
    const logger = createLogger('message-projector.wwebjs-chat.spec');
    remember = jest.fn().mockResolvedValue(true);
    const config = { lidMappingStore: { remember, resolveLid: () => null } };
    const host = { logger, config, getCallbacks: () => callbacks } as unknown as WwebjsEngineHost;
    registerWwebjsMessageEvents(client as unknown as Client, host);
  });

  afterEach(async () => {
    gateway.projector.onModuleDestroy();
    await ds.destroy();
    jest.restoreAllMocks();
  });

  const idOf = ({ fromMe, remote, key = 'KEY' }: PageModel): string => `${fromMe}_${remote}_${key}`;
  const onPage = (model: PageModel): object =>
    new PageMessage(client, {
      type: 'chat',
      body: 'hello',
      t: 1786000000,
      ...model,
      id: { fromMe: model.fromMe, remote: model.remote, id: model.key ?? 'KEY', _serialized: idOf(model) },
    });
  const arrive = async (model: PageModel): Promise<void> => {
    client.emit(model.fromMe ? 'message_create' : 'message', onPage(model));
    await settle();
  };
  const announced = (event: string): unknown[] =>
    (gateway.dispatch.mock.calls as unknown[][]).filter(call => call[1] === event).map(call => call[2]);

  it.each<[string, PageModel, string]>([
    ['a message received from a contact', { fromMe: false, remote: LID, from: LID, to: ME }, 'individual'],
    [
      'one from a contact WhatsApp keeps under the phone number',
      { fromMe: false, remote: PHONE, from: PHONE, to: ME },
      'individual',
    ],
    ['a message sent to a contact', { fromMe: true, remote: LID, from: ME, to: LID }, 'individual'],
    ['a group message received', { fromMe: false, remote: GROUP, from: GROUP, to: ME, author: LID }, 'group'],
    ['a group message sent', { fromMe: true, remote: GROUP, from: MY_LID, to: GROUP, author: MY_LID }, 'group'],
    ['a note to the account itself', { fromMe: true, remote: ME, from: ME, to: ME }, 'individual'],
    [
      'one in a chat with itself kept under the lid',
      { fromMe: true, remote: MY_LID, from: ME, to: MY_LID },
      'individual',
    ],
    ['a channel post received', { fromMe: false, remote: CHANNEL, from: CHANNEL, to: ME }, 'channel'],
    ['a channel post sent through the gateway', { fromMe: true, remote: CHANNEL, from: ME, to: CHANNEL }, 'channel'],
    [
      'a message received through a broadcast list of its sender',
      { fromMe: false, remote: LID, from: LID, to: ME, broadcast: true },
      'individual',
    ],
  ])('is the end of %s that is not the account', async (_kind, model, kind) => {
    await arrive(model);

    const chatId = model.fromMe ? model.to : model.from;
    const reported = { id: idOf(model), chatId, from: model.from, to: model.to, kind, isGroup: kind === 'group' };
    expect(announced(model.fromMe ? 'message.sent' : 'message.received')).toEqual([expect.objectContaining(reported)]);
    expect(await gateway.messages.find()).toEqual([
      expect.objectContaining({ waMessageId: idOf(model), chatId, from: model.from, to: model.to }),
    ]);
  });

  // WhatsApp Web builds a post of the account that arrives from another of its devices like a received one, from the
  // channel to the account.
  const POSTED_ON_PHONE: PageModel = { fromMe: true, remote: CHANNEL, from: CHANNEL, to: ME };

  it('is the channel for a post the account made on its phone, which goes from the account to the channel', async () => {
    await arrive(POSTED_ON_PHONE);

    const reported = { chatId: CHANNEL, from: ME, to: CHANNEL };
    expect(announced('message.sent')).toEqual([expect.objectContaining({ ...reported, kind: 'channel' })]);
    expect(await gateway.row(idOf(POSTED_ON_PHONE))).toMatchObject({
      ...reported,
      direction: MessageDirection.OUTGOING,
    });
  });

  it('takes the edit and the deletion of a post the account made on its phone', async () => {
    await arrive(POSTED_ON_PHONE);

    client.emit('message_edit', onPage({ ...POSTED_ON_PHONE, body: 'hello, all' }), 'hello, all', 'hello');
    await settle();
    expect(announced('message.edited')).toEqual([
      expect.objectContaining({ chatId: CHANNEL, from: ME, to: CHANNEL, body: 'hello, all' }),
    ]);
    expect(await gateway.row(idOf(POSTED_ON_PHONE))).toMatchObject({ chatId: CHANNEL, body: 'hello, all' });

    client.emit('message_revoke_everyone', onPage({ ...POSTED_ON_PHONE, type: 'revoked', body: '' }), undefined);
    await settle();
    expect(announced('message.revoked')).toEqual([expect.objectContaining({ chatId: CHANNEL, from: ME, to: CHANNEL })]);
    expect(await gateway.row(idOf(POSTED_ON_PHONE))).toMatchObject({ chatId: CHANNEL, type: 'revoked', body: '' });
  });

  /**
   * WhatsApp Web files a deleted message under the id of the delete notice. The library keeps the last message that
   * changed, whichever chat it is of, and hands over what was deleted only while that is still the deleted one.
   */
  describe('a message deleted for everyone', () => {
    const OTHER: PageModel = { fromMe: true, remote: CHANNEL, from: ME, to: CHANNEL, key: 'OTHER' };
    let raise: Record<string, (model: object) => void>;

    beforeEach(async () => {
      raise = {};
      const pupPage = {
        evaluate: () => Promise.resolve(false),
        exposeFunction: (name: string, raised: (model: object) => void) => Promise.resolve((raise[name] = raised)),
      };
      await PageClient.prototype.attachEventListeners.call(Object.assign(client, { pupPage }));
    });

    const keyOf = (model: PageModel): object => ({
      fromMe: model.fromMe,
      remote: model.remote,
      id: model.key ?? 'KEY',
      _serialized: idOf(model),
    });
    /** The events of a deletion whose notice names the message by `named`, with another message changed or not. */
    const remove = async (model: PageModel, named: PageModel, otherChanged: boolean): Promise<void> => {
      const notice = {
        t: 1786000060,
        ...model,
        id: keyOf({ ...model, key: 'NOTICE' }),
        protocolMessageKey: keyOf(named),
      };
      raise.onChangeMessageEvent({ ...notice, type: 'chat', body: 'hello' });
      if (otherChanged) raise.onChangeMessageEvent({ ...OTHER, type: 'chat', body: 'hi', id: keyOf(OTHER) });
      raise.onChangeMessageTypeEvent({ ...notice, type: 'revoked', body: '' });
      await settle();
    };
    const RECEIVED: PageModel = { fromMe: false, remote: LID, from: LID, to: ME };
    const IN_GROUP: PageModel = { fromMe: false, remote: GROUP, from: GROUP, to: ME, author: LID };
    const SENT: PageModel = { fromMe: true, remote: LID, from: ME, to: LID };

    it.each<[string, PageModel, PageModel, boolean]>([
      ['one received', RECEIVED, RECEIVED, false],
      ['one received, after another message changed', RECEIVED, RECEIVED, true],
      ['one received in a group, after another message changed', IN_GROUP, IN_GROUP, true],
      ['one sent, after another message changed', SENT, SENT, true],
      [
        'one received whose notice names the number, after another message changed',
        RECEIVED,
        { ...RECEIVED, remote: PHONE },
        true,
      ],
    ])('is named and cleared: %s', async (_which, model, named, otherChanged) => {
      await arrive(model);

      await remove(model, named, otherChanged);

      expect(announced('message.revoked')).toEqual([
        expect.objectContaining({
          id: idOf({ ...model, key: 'NOTICE' }),
          revokedId: idOf(named),
          chatId: model.remote,
        }),
      ]);
      expect(await gateway.messages.find()).toEqual([
        expect.objectContaining({ waMessageId: idOf(model), type: 'revoked', body: '' }),
      ]);
    });

    it('is not announced with its text when it was deleted while it was processed', async () => {
      client.emit('message', onPage(RECEIVED));
      await remove(RECEIVED, RECEIVED, true);

      expect(announced('message.received')).toEqual([]);
      expect(announced('message.revoked')).toEqual([expect.objectContaining({ revokedId: idOf(RECEIVED) })]);
      expect(await gateway.messages.find()).toEqual([]);
    });
  });

  const LIST_COPY: PageModel = { fromMe: true, remote: LID, from: ME, to: PHONE, broadcast: true };

  it('is the lid for the copy of a message the account sent to a broadcast list on its phone', async () => {
    await arrive(LIST_COPY);

    expect(announced('message.sent')).toEqual([expect.objectContaining({ chatId: LID, from: ME, to: PHONE })]);
    expect(await gateway.row(idOf(LIST_COPY))).toMatchObject({ chatId: LID, from: ME, to: PHONE });
  });

  it('keeps one row for a channel post sent through the gateway', async () => {
    const sent: PageModel = { fromMe: true, remote: CHANNEL, from: ME, to: CHANNEL };
    await gateway.store({
      waMessageId: idOf(sent),
      chatId: CHANNEL,
      from: ME,
      to: CHANNEL,
      type: 'text',
      direction: MessageDirection.OUTGOING,
    });
    await arrive(sent);
    expect(await gateway.messages.find()).toEqual([expect.objectContaining({ chatId: CHANNEL })]);
  });

  // Where earlier versions stored them: in the chat their `to` names, unless a message hook chose another.
  it.each<[string, PageModel, Partial<Message>]>([
    ['a post stored in the chat of the account with itself', POSTED_ON_PHONE, { chatId: ME }],
    [
      'a post a message hook moved from there',
      POSTED_ON_PHONE,
      { chatId: GROUP, engineRef: { chatId: ME, direction: MessageDirection.OUTGOING } },
    ],
    ['the copy of a list message stored by the phone number', LIST_COPY, { chatId: PHONE }],
  ])('still edits and deletes %s', async (_what, model, stored) => {
    const waMessageId = idOf(model);
    const { from, to } = model;
    const filed = { waMessageId, chatId: stored.chatId, from, to, direction: MessageDirection.OUTGOING };
    await gateway.store({ ...filed, ...stored, type: 'text', body: 'hello' });

    client.emit('message_edit', onPage({ ...model, body: 'hello, all' }), 'hello, all', 'hello');
    await settle();

    const chatId = model.remote;
    expect(announced('message.edited')).toEqual([expect.objectContaining({ chatId, body: 'hello, all' })]);
    expect(await gateway.row(waMessageId)).toMatchObject({ ...filed, body: 'hello, all' });

    // A deletion through the API, which names the chat its caller and the engine both name.
    await gateway.projector.recordRevoke(SESSION, waMessageId, { kind: 'revoke', chatId, callerChatId: chatId });
    expect(await gateway.row(waMessageId)).toMatchObject({ ...filed, type: 'revoked', body: '' });
  });

  /**
   * When WhatsApp moved the chats of persons from the phone number to the lid, WhatsApp Web renamed the chat in the ids
   * of their messages and left the number at the messages' ends. A row keeps the id it was stored under.
   */
  describe('a message stored before its chat moved to the lid', () => {
    const SENT: PageModel = { fromMe: true, remote: LID, from: ME, to: PHONE };
    const RECEIVED: PageModel = { fromMe: false, remote: LID, from: PHONE, to: ME };
    const storedIdOf = (model: PageModel, chat = PHONE): string => idOf({ ...model, remote: chat });
    const storeBefore = (model: PageModel, chat = PHONE, filedUnder = chat): Promise<Message> =>
      gateway.store({
        waMessageId: storedIdOf(model, chat),
        chatId: filedUnder,
        from: model.fromMe ? ME : chat,
        to: model.fromMe ? chat : ME,
        type: 'text',
        body: 'hello',
        direction: model.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
      });
    const indexed: Array<[id: string, body: string]> = [];
    const edit = async (model: PageModel): Promise<void> => {
      client.emit('message_edit', onPage({ ...model, body: 'hello, all' }), 'hello, all', 'hello');
      await settle();
    };
    const revoke = async (model: PageModel): Promise<void> => {
      client.emit('message_revoke_everyone', onPage({ ...model, type: 'revoked', body: '' }), onPage(model));
      await settle();
    };
    const reaction = (model: PageModel): object => ({
      msgId: { _serialized: idOf(model) },
      id: { remote: model.remote },
      senderId: LID,
      reaction: '+1',
    });

    beforeEach(() => {
      indexed.length = 0;
      gateway.hooks.register('index', 'message:persisted', ctx => {
        const { waMessageId, body } = (ctx.data as { message: Message }).message;
        indexed.push([waMessageId, body]);
        return Promise.resolve({ continue: true });
      });
    });
    // The number at the end of an old message is no word on whose number it is today, so no pair is reported by it.
    afterEach(() => expect(remember).not.toHaveBeenCalled());

    it.each([
      ['sent', SENT, PHONE],
      ['received', RECEIVED, PHONE],
      ['sent that a message hook filed under another chat', SENT, GROUP],
    ])('is edited, then cleared, by the events of one %s, which name the lid', async (_way, model, filedUnder) => {
      const { id } = await storeBefore(model, PHONE, filedUnder);

      await edit(model);
      expect(announced('message.edited')).toEqual([
        expect.objectContaining({ messageId: idOf(model), chatId: LID, body: 'hello, all' }),
      ]);
      expect(await gateway.messages.find()).toEqual([
        expect.objectContaining({
          id,
          body: 'hello, all',
          metadata: expect.objectContaining({ edited: true }) as object,
        }),
      ]);

      await revoke(model);
      expect(announced('message.revoked')).toEqual([expect.objectContaining({ revokedId: idOf(model), chatId: LID })]);
      expect(await gateway.messages.find()).toEqual([expect.objectContaining({ id, type: 'revoked', body: '' })]);
      expect(indexed).toEqual([
        [storedIdOf(model), 'hello, all'],
        [storedIdOf(model), ''],
      ]);
    });

    it('is delivered and read by the acks of one sent', async () => {
      await storeBefore(SENT);
      const statusAfter = async (ack: number): Promise<string | undefined> => {
        client.emit('message_ack', onPage(SENT), ack);
        await settle();
        return (await gateway.row(storedIdOf(SENT)))?.status;
      };

      expect(await statusAfter(2)).toBe(MessageStatus.DELIVERED);
      expect(await statusAfter(3)).toBe(MessageStatus.READ);
      expect(announced('message.ack')).toEqual([
        expect.objectContaining({ messageId: idOf(SENT), chatId: LID, status: 'delivered' }),
        expect.objectContaining({ messageId: idOf(SENT), chatId: LID, status: 'read' }),
      ]);
    });

    it('takes a reaction, which carries no number, once the lid is known for it', async () => {
      await storeBefore(RECEIVED);
      client.emit('message_reaction', reaction(RECEIVED));
      await settle();
      expect((await gateway.row(storedIdOf(RECEIVED)))?.metadata).not.toHaveProperty('reactions');

      gateway.lids.findPhoneForLid.mockImplementation(jid => Promise.resolve(jid === LID ? '628111' : null));
      client.emit('message_reaction', reaction(RECEIVED));
      await settle();

      expect((await gateway.row(storedIdOf(RECEIVED)))?.metadata).toMatchObject({ reactions: { [LID]: '+1' } });
      expect(announced('message.reaction')).toEqual([
        expect.not.objectContaining({ reactions: expect.anything() as unknown }),
        expect.objectContaining({ messageId: idOf(RECEIVED), chatId: LID, reactions: { [LID]: '+1' } }),
      ]);
    });

    it('is edited in the row under its own id when it was stored again since, and cleared in both', async () => {
      await storeBefore(RECEIVED);
      await gateway.store({
        waMessageId: idOf(RECEIVED),
        chatId: LID,
        from: PHONE,
        to: ME,
        type: 'text',
        body: 'hello',
      });

      await edit(RECEIVED);
      expect(await gateway.row(idOf(RECEIVED))).toMatchObject({ body: 'hello, all' });
      expect(await gateway.row(storedIdOf(RECEIVED))).toMatchObject({ body: 'hello' });

      await revoke(RECEIVED);
      expect(await gateway.row(idOf(RECEIVED))).toMatchObject({ type: 'revoked', body: '' });
      expect(await gateway.row(storedIdOf(RECEIVED))).toMatchObject({ type: 'revoked', body: '' });
    });

    it('is not the message of another contact that has the same key', async () => {
      const other = '628999@c.us';
      await storeBefore(SENT, other);

      client.emit('message_ack', onPage(SENT), 3);
      client.emit('message_reaction', reaction(SENT));
      await edit(SENT);
      await revoke(SENT);

      expect(await gateway.row(storedIdOf(SENT, other))).toMatchObject({
        body: 'hello',
        type: 'text',
        status: MessageStatus.SENT,
      });
      expect(indexed).toEqual([]);
    });

    // The copies of a message sent to a broadcast list have the same key, each in the chat of its recipient.
    it('is not the one of the contact whose number is on file for the lid when it names another number', async () => {
      const other = '628999@c.us';
      await storeBefore(SENT, other);
      gateway.lids.findPhoneForLid.mockResolvedValue('628999');
      const byApi = { chatId: LID, callerChatId: PHONE };

      await edit(SENT);
      await gateway.projector.recordOutboundMessageEdit(SESSION, idOf(SENT), 'hello, all', {
        kind: 'edit',
        ...byApi,
        fromMe: true,
      });
      await gateway.projector.recordRevoke(SESSION, idOf(SENT), { kind: 'revoke', ...byApi });

      expect(await gateway.row(storedIdOf(SENT, other))).toMatchObject({ body: 'hello', type: 'text' });
      expect(indexed).toEqual([]);
    });

    // A deletion is announced at once, while an edit reported before it can still wait to be written.
    describe('deleted while an edit of it waits', () => {
      const other = '628999@c.us';
      const events = (): unknown[] => (gateway.dispatch.mock.calls as unknown[][]).map(([, event]) => event);
      /** Hold the changes of a message, as one being written does, until what this hands back is called. */
      const hold = (messageId: string, sessionId = SESSION): (() => void) => {
        let written!: () => void;
        const writing = new Promise<void>(resolve => (written = resolve));
        gateway.projector.enqueueMessageMutation(sessionId, messageId, () => writing);
        return written;
      };

      it.each([
        ['one sent', 'the number', SENT, PHONE, PHONE],
        ['one received', 'the number', RECEIVED, PHONE, PHONE],
        ['one sent that a message hook filed under another chat', 'the lid', SENT, LID, GROUP],
      ])('is announced as deleted alone when the edit of %s names %s', async (_way, _which, model, remote, filed) => {
        await storeBefore(model, PHONE, filed);
        const written = hold(idOf(model));
        await edit({ ...model, remote });
        await revoke(model);
        written();
        await settle();

        expect(events()).toEqual(['message.revoked']);
        expect(await gateway.row(storedIdOf(model))).toMatchObject({ type: 'revoked', body: '' });
      });

      // The row is filed under a number that nothing ties to the lid then, while both events name one message.
      it.each([
        ['one sent', SENT, { ...SENT, to: LID }],
        ['one received', RECEIVED, { ...RECEIVED, from: LID }],
      ])('is announced as deleted alone when the deletion of %s names the lid alone', async (_way, model, deleted) => {
        await storeBefore(model);
        const written = hold(idOf(model));
        await edit(model);
        await revoke(deleted);
        written();
        await settle();

        expect(events()).toEqual(['message.revoked']);
      });

      it.each([
        ['the lid, the deletion the number', LID, PHONE],
        ['the number, the deletion the lid', PHONE, LID],
      ])('is announced as deleted alone on Baileys when the edit names %s', async (_which, edited, deleted) => {
        gateway.lids.findPhoneForLid.mockImplementation(jid => Promise.resolve(jid === LID ? '628111' : null));
        const written = hold('KEY');
        gateway.projector.applyMessageEditQueued(SESSION, {
          messageId: 'KEY',
          chatId: edited,
          body: 'hello, all',
          fromMe: false,
        } as never);
        const revoked = { id: 'KEY', revokedId: 'KEY', chatId: deleted } as never;
        gateway.projector.handleMessageRevoked(SESSION, gateway.engine, revoked, { fromMe: false });
        await settle();
        written();
        await settle();

        expect(events()).toEqual(['message.revoked']);
      });

      // As above, the number on file for the lid can be the one of another recipient of a list message.
      it('leaves the edit of the copy another contact got announced', async () => {
        gateway.lids.findPhoneForLid.mockResolvedValue('628999');
        const written = hold(idOf(SENT));
        await edit({ ...SENT, remote: other, to: other });
        await revoke(SENT);
        written();
        await settle();

        expect(events()).toEqual(['message.revoked', 'message.edited']);
      });

      it('leaves the edit of the message in another session announced, and is forgotten once written', async () => {
        const otherSession = '55555555-5555-4555-8555-555555555555';
        const { announcedRevokes } = (
          gateway.projector as unknown as { mutationProjector: { announcedRevokes: Set<unknown> } }
        ).mutationProjector;
        gateway.engines.set(otherSession, gateway.engine);
        const written = hold(idOf(SENT), otherSession);
        const { from, to } = SENT;
        gateway.projector.handleMessageRevoked(otherSession, gateway.engine, {
          id: 'NOTICE',
          revokedId: idOf(SENT),
          chatId: LID,
          from,
          to,
        } as never);
        await edit(SENT);

        expect(events()).toEqual(['message.revoked', 'message.edited']);
        expect(announcedRevokes.size).toBe(1);
        written();
        await settle();
        expect(announcedRevokes.size).toBe(0);
      });
    });

    it.each([
      ['a group', `false_${GROUP}_KEY_${LID}`, GROUP],
      ['a channel', `false_${CHANNEL}_KEY`, CHANNEL],
      ['a contact on Baileys', 'KEY', PHONE],
    ])(
      'has no other id in %s: no lid is looked up for a message that is not stored',
      async (_kind, messageId, chatId) => {
        gateway.projector.applyReactionQueued(SESSION, { messageId, chatId, reaction: '+1', senderId: PHONE });
        await settle();

        expect(announced('message.reaction')).toHaveLength(1);
        expect(gateway.lids.findPhoneForLid).not.toHaveBeenCalled();
      },
    );
  });
});
