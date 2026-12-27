import { EventEmitter } from 'events';
import * as wwebjs from 'whatsapp-web.js';
import { EngineStatus, type IncomingMessage } from '../interfaces/whatsapp-engine.interface';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { type WwebjsLifecycle } from './wwebjs-lifecycle';

/**
 * What a message says, on every path that reports one: the live event, the chat history, a quote, the chat list, the
 * status list and the channel posts.
 *
 * WhatsApp Web keeps the text of a business prompt in `caption` and the picture above it in `body`, and that of other
 * kinds in a field of their own. whatsapp-web.js reads the caption of a message with a file to download only, so such a
 * message came out with a picture as its text, or with none. The messages here are the library's own, built over the
 * page's model as it builds them.
 */
const { Message } = wwebjs as unknown as { Message: new (client: unknown, model: unknown) => unknown };

const CHAT = '628111@c.us';
const PICTURE = '/9j/4AAQSkZJRgABAQAA';
const TEXT = 'Your code is 1234';

const PROMPT = { type: 'interactive', body: PICTURE, caption: TEXT };
const PLACE = { type: 'location', body: PICTURE, lat: -6.2, lng: 106.8 };

const page = (id: string, model: Record<string, unknown>): Record<string, unknown> => ({
  id: { _serialized: id, fromMe: false, remote: CHAT },
  from: { _serialized: CHAT },
  to: { _serialized: '628123@c.us' },
  t: 1700000072,
  ...model,
});

const evaluate = jest.fn();

/** An adapter that is ready, over a client that answers what a test gives it. */
function ready(over: Record<string, unknown> = {}) {
  const client = Object.assign(new EventEmitter(), {
    info: { wid: { user: '628123' }, pushname: 'Tester' },
    getState: jest.fn().mockResolvedValue('CONNECTED'),
    getContactById: jest.fn().mockResolvedValue(undefined),
    pupPage: { evaluate },
    ...over,
  });
  const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
  const internals = adapter as unknown as { status: EngineStatus; client: unknown; callbacks: unknown };
  const onMessage = jest.fn<void, [IncomingMessage]>();
  Object.assign(internals, { status: EngineStatus.READY, client, callbacks: { onMessage } });
  const message = (id: string, model: Record<string, unknown>) => new Message(client, page(id, model));
  return { adapter, client, message, onMessage };
}

beforeEach(() => evaluate.mockReset());

describe('the text of a whatsapp-web.js message whose file cannot be downloaded or that has none', () => {
  it.each([
    ['a prompt with a picture above it', PROMPT, 'text'],
    ['a prompt with nothing above it', { type: 'interactive', caption: TEXT }, 'text'],
    ['a prompt with a file above it', { ...PROMPT, directPath: '/v/f1' }, 'text'],
    ['a list prompt', { type: 'list', list: { title: 'Menu', description: TEXT } }, 'text'],
    ['a video with no file', { type: 'video', body: PICTURE, caption: TEXT }, 'video'],
    ['a product shared without a text', { type: 'product', directPath: '/v/p1', title: TEXT }, 'product'],
    [
      'a product shared with an empty text',
      { type: 'product', directPath: '/v/p1', caption: '', title: TEXT },
      'product',
    ],
    ['an order with a note', { type: 'order', orderId: 'O1', message: TEXT, orderTitle: 'Order 1', body: '' }, 'order'],
    ['an order without a note', { type: 'order', orderId: 'O1', message: '', orderTitle: TEXT, body: '' }, 'order'],
    ['a live location', { ...PLACE, isLive: true, comment: TEXT }, 'location'],
    ['an invite to a group', { type: 'groups_v4_invite', body: PICTURE, comment: TEXT }, 'unknown'],
    [
      'an invite to manage a channel',
      { type: 'newsletter_admin_invite', newsletterAdminInviteInfo: { inviteMessage: TEXT } },
      'unknown',
    ],
    [
      'an invite to follow a channel',
      { type: 'newsletter_follower_invite', newsletterFollowerInviteInfo: { inviteMessage: TEXT } },
      'unknown',
    ],
  ])('is the one %s shows, live and in the history', async (_label, model, type) => {
    const { adapter, client, message, onMessage } = ready();
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    client.emit('message', message('LIVE', model));
    await new Promise(resolve => setImmediate(resolve));
    const fetchMessages = jest.fn().mockResolvedValue([message('OLD', model)]);
    Object.assign(client, { getChatById: jest.fn().mockResolvedValue({ fetchMessages }) });
    const [old] = await adapter.getChatHistory(CHAT, 10, false);

    expect(onMessage.mock.calls.map(([received]) => received)).toEqual([
      expect.objectContaining({ id: 'LIVE', type, body: TEXT }),
    ]);
    expect(old).toMatchObject({ id: 'OLD', type, body: TEXT });
  });

  it.each([
    ['a prompt', PROMPT, TEXT],
    ['a location, which says nothing', PLACE, ''],
  ])('is what a reply to %s quotes, live and in the history', async (_label, quoted, body) => {
    const { adapter, client, message, onMessage } = ready();
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    evaluate.mockResolvedValue(page('Q1', quoted));
    const reply = { type: 'chat', body: 'Got it', quotedMsg: { type: quoted.type } };

    client.emit('message', message('LIVE', reply));
    await new Promise(resolve => setImmediate(resolve));
    const fetchMessages = jest.fn().mockResolvedValue([message('OLD', reply)]);
    Object.assign(client, { getChatById: jest.fn().mockResolvedValue({ fetchMessages }) });
    const [old] = await adapter.getChatHistory(CHAT, 10, false);

    expect(onMessage.mock.calls[0]?.[0].quotedMessage).toEqual({ id: 'Q1', body });
    expect(old.quotedMessage).toEqual({ id: 'Q1', body });
  });

  it('is missing from an invite to a channel nobody wrote a text with, which stays out', async () => {
    const invite = { type: 'newsletter_admin_invite', newsletterAdminInviteInfo: { inviteMessage: '' } };
    const { adapter, client, message, onMessage } = ready();
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    client.emit('message', message('LIVE', invite));
    await new Promise(resolve => setImmediate(resolve));
    const fetchMessages = jest.fn().mockResolvedValue([message('OLD', invite)]);
    Object.assign(client, { getChatById: jest.fn().mockResolvedValue({ fetchMessages }) });

    expect(onMessage).not.toHaveBeenCalled();
    expect(await adapter.getChatHistory(CHAT, 10, false)).toEqual([]);
  });

  it('is the preview of a chat, with the type of a text', async () => {
    const { adapter } = ready();
    const chat = { id: { _serialized: CHAT }, formattedTitle: 'Shop', t: 1700000072, isGroup: false };
    evaluate.mockResolvedValue([{ ...chat, lastMessage: page('LAST', PROMPT) }]);

    expect(await adapter.getChats()).toEqual([
      expect.objectContaining({ id: CHAT, lastMessage: TEXT, lastMessageType: 'text' }),
    ]);
  });

  it('is the caption of a status and the text of a channel post', async () => {
    const video = { type: 'video', body: PICTURE, caption: TEXT };
    const { adapter, client, message } = ready();
    const story = { id: { _serialized: CHAT }, msgs: [message('ST', video)] };
    const getContact = jest.fn().mockResolvedValue({ id: { _serialized: CHAT } });
    const channel = {
      id: { _serialized: '120363@newsletter' },
      fetchMessages: jest
        .fn()
        .mockResolvedValue([
          message('P', video),
          message('LIST', { type: 'list', list: { description: TEXT } }),
          message('PICTURE', { ...video, caption: undefined }),
          message('EMPTY', { type: 'chat', body: '' }),
        ]),
    };
    Object.assign(client, {
      getBroadcasts: jest.fn().mockResolvedValue([{ ...story, getContact }]),
      getChannels: jest.fn().mockResolvedValue([channel]),
    });

    expect(await adapter.getContactStatuses()).toEqual([
      expect.objectContaining({ id: 'ST', type: 'video', caption: TEXT }),
    ]);
    // A post keeps its place in the list when nothing was written with it, but never with the picture as its text.
    const posts = await adapter.getChannelMessages('120363@newsletter', 10);
    expect(posts.map(({ id, body }) => [id, body])).toEqual([
      ['P', TEXT],
      ['LIST', TEXT],
      ['PICTURE', ''],
    ]);
  });
});
