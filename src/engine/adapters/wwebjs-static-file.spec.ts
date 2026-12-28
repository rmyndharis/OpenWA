import { EventEmitter } from 'events';
import * as wwebjs from 'whatsapp-web.js';
import { type EditedMessage, EngineStatus, type IncomingMessage } from '../interfaces/whatsapp-engine.interface';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { type WwebjsLifecycle } from './wwebjs-lifecycle';

/**
 * WhatsApp keeps the file of its own announcements at a static address, and the message carries no media path.
 * whatsapp-web.js takes that path alone for the sign of a file, so each path here reported such a message as one
 * without a file. The messages are the library's own, built over the page's model as it builds them.
 */
const { Message } = wwebjs as unknown as { Message: new (client: unknown, model: unknown) => unknown };

const WHATSAPP = '0@c.us';
const OWN = '628123@c.us';
const TEXT = 'What is new this month';
const FILE = { mimetype: 'video/mp4', data: 'QUJD' };
const VIDEO = {
  type: 'video',
  body: '/9j/4AAQSkZJRgABAQAA',
  caption: TEXT,
  mimetype: 'video/mp4',
  size: 3,
  mediaKey: 'a2V5',
  staticUrl: 'https://static.whatsapp.net/v/f1',
};
const ID = `false_${WHATSAPP}_3EB0NEWS`;

function ready() {
  const client = Object.assign(new EventEmitter(), {
    info: { wid: { user: '628123' }, pushname: 'Tester' },
    getState: jest.fn().mockResolvedValue('CONNECTED'),
    getContactById: jest.fn().mockResolvedValue(undefined),
    pupPage: { evaluate: jest.fn().mockResolvedValue({ ...FILE, sizeBytes: 3 }) },
  });
  const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
  const callbacks = {
    onMessage: jest.fn<void, [IncomingMessage]>(),
    onMessageCreate: jest.fn<void, [IncomingMessage]>(),
    onMessageEdited: jest.fn<void, [EditedMessage]>(),
  };
  Object.assign(adapter, { status: EngineStatus.READY, client, callbacks });
  (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
  const message = (fromMe = false) =>
    new Message(client, {
      id: { _serialized: ID, fromMe, remote: WHATSAPP },
      from: { _serialized: fromMe ? OWN : WHATSAPP },
      to: { _serialized: fromMe ? WHATSAPP : OWN },
      t: 1700000072,
      ...VIDEO,
    });
  const handedOver = async (count: number) => {
    const calls = () => Object.values(callbacks).reduce((sum, callback) => sum + callback.mock.calls.length, 0);
    while (calls() < count) await new Promise(resolve => setImmediate(resolve));
  };
  return { adapter, client, callbacks, message, handedOver };
}

describe('a whatsapp-web.js message whose file WhatsApp keeps at a static address', () => {
  it('arrives with its file, received or sent from the phone', async () => {
    const { client, callbacks, message, handedOver } = ready();

    client.emit('message', message());
    client.emit('message_create', message(true));
    await handedOver(2);

    const [[received]] = callbacks.onMessage.mock.calls;
    const [[sent]] = callbacks.onMessageCreate.mock.calls;
    expect(received).toMatchObject({ type: 'video', body: TEXT, media: FILE });
    expect(sent).toMatchObject({ type: 'video', body: TEXT, media: FILE });
  });

  it('is announced with a file when its caption is edited', async () => {
    const { client, callbacks, message, handedOver } = ready();

    client.emit('message_edit', message(), TEXT, 'What was new');
    await handedOver(1);

    const [[edited]] = callbacks.onMessageEdited.mock.calls;
    expect(edited).toMatchObject({ body: TEXT, hasMedia: true });
  });

  it('has its file in the chat history and in the status list', async () => {
    const { adapter, client, message } = ready();
    const story = { msgs: [message()], getContact: jest.fn().mockResolvedValue({ id: { _serialized: WHATSAPP } }) };
    Object.assign(client, {
      getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue([message()]) }),
      getBroadcasts: jest.fn().mockResolvedValue([story]),
    });

    const [old] = await adapter.getChatHistory(WHATSAPP, 10, true);
    const [status] = await adapter.getContactStatuses();

    expect(old.media).toMatchObject(FILE);
    expect(status.media).toMatchObject(FILE);
  });

  it('is a channel post with a file', async () => {
    const { adapter, client, message } = ready();
    const channel = {
      id: { _serialized: '120363@newsletter' },
      fetchMessages: jest.fn().mockResolvedValue([message()]),
    };
    Object.assign(client, { getChannels: jest.fn().mockResolvedValue([channel]) });

    expect(await adapter.getChannelMessages('120363@newsletter', 10)).toEqual([
      expect.objectContaining({ body: TEXT, hasMedia: true }),
    ]);
  });

  it('hands over its file when somebody asks for it', async () => {
    const { adapter, client, message } = ready();
    Object.assign(client, { getMessageById: jest.fn().mockResolvedValue(message()) });

    const found = await adapter.findMessageMedia(WHATSAPP, ID);

    expect(found.message.media).toMatchObject({ mimetype: 'video/mp4', sizeBytes: 3 });
    expect(await found.download()).toMatchObject(FILE);
  });
});
