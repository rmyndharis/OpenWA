import { EventEmitter } from 'events';
import { DataSource } from 'typeorm';
import type { Client } from 'whatsapp-web.js';
import { createLogger, LoggerService } from '../../common/services/logger.service';
import type { WwebjsEngineHost } from '../../engine/adapters/wwebjs-host';
import { registerWwebjsMessageEvents } from '../../engine/adapters/wwebjs-message-events';
import type { EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';
import { Message, MessageDirection } from '../message/entities/message.entity';
import { mediaFetch, SESSION } from '../../../test/helpers/message-media-fetch';

/** The library's own message over a page model, as its events hand it over. */
const { Message: PageMessage } = jest.requireActual<{ Message: new (client: unknown, model: unknown) => object }>(
  'whatsapp-web.js',
);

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
    };
    const logger = createLogger('message-projector.wwebjs-chat.spec');
    const host = { logger, getCallbacks: () => callbacks } as unknown as WwebjsEngineHost;
    registerWwebjsMessageEvents(client as unknown as Client, host);
  });

  afterEach(async () => {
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
});
