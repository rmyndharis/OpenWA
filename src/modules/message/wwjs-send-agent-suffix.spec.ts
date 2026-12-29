import 'reflect-metadata';
import type { Client } from 'whatsapp-web.js';
import { DataSource, Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { HookManager } from '../../core/hooks';
import { WwebjsContacts } from '../../engine/adapters/wwebjs-contacts';
import type { WwebjsEngineHost } from '../../engine/adapters/wwebjs-host';
import { WwebjsMessaging } from '../../engine/adapters/wwebjs-messaging';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Message } from './entities/message.entity';
import { MessageSendService } from './message-send.service';
import { MessageService } from './message.service';

/**
 * WhatsApp Web reads `<n>.0@c.us` as the account `<n>`, the `.0` naming its agent. A send asked the page about the
 * digits of the whole user part, `<n>0`, which is another number, and went to whoever held it.
 *
 * Real tables, the real lid store and the real lookup and send of the adapter, SQLite in memory.
 */
const NUMBER = '6281234567890';
const LID = '484848484848@lid';
const logger = createLogger('wwjs-send-agent-suffix.spec');

describe('a whatsapp-web.js send to a phone id written with the .0 agent suffix', () => {
  let ds: DataSource;
  let messages: Repository<Message>;
  let store: LidMappingStoreService;
  let sender: MessageSendService;
  let service: MessageService;
  let sessionId: string;
  let askPage: jest.Mock;
  let sendMessage: jest.Mock;
  let writes: Set<Promise<unknown>>;

  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn++) {
      await new Promise(resolve => setImmediate(resolve));
      await Promise.allSettled([...writes]);
    }
  };
  const rows = async (): Promise<Array<[string, string]>> =>
    (await messages.find({ order: { waMessageId: 'ASC' } })).map(row => [row.waMessageId, row.chatId]);
  const thread = async (chatId: string): Promise<string[]> =>
    (await service.getMessages(sessionId, { chatId })).messages.map(m => m.waMessageId);
  const pair = async (): Promise<string | null> =>
    (await ds.getRepository(LidMapping).findOneBy({ lid: '484848484848' }))?.phone ?? null;

  beforeEach(async () => {
    process.env.SIMULATE_TYPING = 'false';
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [LidMapping, Session, Message],
      synchronize: true,
    }).initialize();
    const sessions = ds.getRepository(Session);
    messages = ds.getRepository(Message);
    sessionId = (
      await sessions.save(sessions.create({ name: 'wwjs', phone: '628000000000', status: SessionStatus.READY }))
    ).id;
    store = new LidMappingStoreService(ds.getRepository(LidMapping));
    await store.onModuleInit();
    writes = new Set();
    for (const method of ['remember', 'findPhoneForLid'] as const) {
      const real = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
      jest.spyOn(store, method).mockImplementation(((...args: unknown[]) => {
        const write = real(...args);
        writes.add(write);
        return write;
      }) as never);
    }
    askPage = jest.fn();
    sendMessage = jest.fn(() => Promise.resolve({ id: { _serialized: 'M1' }, timestamp: 1_700_000_100 }));
    const client = { getNumberId: askPage, sendMessage };
    const host = {
      ensureReady: jest.fn(),
      ensureNotChannelRecipient: jest.fn(),
      getClient: () => client as unknown as Client,
      logger,
      config: { lidMappingStore: store, sessionId },
      getNumberId: (number: string) => contacts.lookupNumberId(number),
      isPageTransportError: () => false,
      reportIfPageTransportError: jest.fn(),
    } as unknown as WwebjsEngineHost;
    const contacts = new WwebjsContacts(host);
    const messaging = new WwebjsMessaging(host);
    const engines = new EngineRegistry();
    engines.set(sessionId, {
      sendTextMessage: (...args: Parameters<WwebjsMessaging['sendTextMessage']>) => messaging.sendTextMessage(...args),
      sendChatState: () => Promise.resolve(),
    } as unknown as IWhatsAppEngine);
    const hooks = new HookManager();
    const pacing = {
      handOver: (_: string, send: () => unknown) => send(),
      assertSendAllowed: () => Promise.resolve(() => undefined),
      recordSendSuccess: () => undefined,
      recordSendFailure: () => undefined,
      noteResolvedNumber: jest.fn(),
    };
    sender = new MessageSendService(
      messages,
      { findOne: (id: string) => sessions.findOneBy({ id }) } as never,
      engines,
      hooks,
      {} as never,
      pacing as never,
      undefined,
      undefined,
      store,
    );
    service = new MessageService(messages, engines, {} as never, hooks, store, pacing as never, sender);
  });

  afterEach(async () => {
    await settle();
    delete process.env.SIMULATE_TYPING;
    jest.restoreAllMocks();
    store.onModuleDestroy();
    await ds.destroy();
  });

  // Every number is someone's here, so asking about the wrong digits sends to a stranger.
  it.each([
    ['its phone id', `${NUMBER}@c.us`],
    ['its lid', LID],
  ])('asks the page about the number, sends to %s and files the row in its thread', async (_answer, answer) => {
    askPage.mockImplementation((digits: string) =>
      Promise.resolve({ _serialized: digits === NUMBER ? answer : `${digits}@c.us` }),
    );

    await sender.sendText(sessionId, { chatId: `${NUMBER}.0@c.us`, text: 'hello' });
    await settle();

    expect(askPage.mock.calls).toEqual([[NUMBER]]);
    expect(sendMessage.mock.calls.map(([to]) => to as unknown)).toStrictEqual([answer]);
    expect(await rows()).toEqual([['M1', answer]]);
    expect(await thread(`${NUMBER}@c.us`)).toEqual(['M1']);
    expect(await pair()).toBe(answer === LID ? NUMBER : null);
  });

  // The send then goes to the id as the caller wrote it, which has to be the number too.
  it.each([
    ['answers no account', () => Promise.resolve(null)],
    ['fails', () => Promise.reject(new Error('Evaluation failed'))],
  ])('sends to the number and files the row in its thread when the lookup %s', async (_outcome, answer) => {
    askPage.mockImplementation(answer);

    await sender.sendText(sessionId, { chatId: `${NUMBER}.0@c.us`, text: 'hello' });
    await settle();

    expect(askPage.mock.calls).toEqual([[NUMBER]]);
    expect(sendMessage.mock.calls.map(([to]) => to as unknown)).toStrictEqual([`${NUMBER}@c.us`]);
    expect(await rows()).toEqual([['M1', `${NUMBER}@c.us`]]);
    expect(await thread(`${NUMBER}@c.us`)).toEqual(['M1']);
  });
});
