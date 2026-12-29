import 'reflect-metadata';
import type { WASocket } from '@whiskeysockets/baileys';
import { DataSource, Repository } from 'typeorm';
import { HookManager } from '../../core/hooks';
import { BaileysMessaging } from '../../engine/adapters/baileys-messaging';
import { BaileysSessionStore } from '../../engine/adapters/baileys-session-store';
import { WhatsAppWebJsAdapter } from '../../engine/adapters/whatsapp-web-js.adapter';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import { EngineStatus, type IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Message } from './entities/message.entity';
import { MessageSendService } from './message-send.service';
import { MessageService } from './message.service';

/**
 * WhatsApp writes a group and a lid in lower case, and every chat filter reads them so. A send to one written in upper
 * case was filed under the id as written, in no thread, and Baileys, which reads a group by its exact server, sent a
 * group message written `@G.US` as a one-to-one message. A phone id with the `.0` agent suffix is the number without it.
 *
 * Real tables and the real send path of each engine, SQLite in memory. The send writes its row before any echo could.
 */
type Engine = (sessionId: string, store: LidMappingStoreService, handed: string[]) => IWhatsAppEngine;

const wwebjs: Engine = (_sessionId, _store, handed) => {
  const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
  Object.assign(adapter as unknown as Record<string, unknown>, {
    status: EngineStatus.READY,
    callbacks: {},
    client: {
      getNumberId: (digits: string) => Promise.resolve({ _serialized: `${digits}@c.us` }),
      sendMessage: (to: string) => {
        handed.push(to);
        return Promise.resolve({ id: { _serialized: `M${handed.length}` }, timestamp: 1_700_000_100 });
      },
    },
  });
  return adapter;
};

const baileys: Engine = (sessionId, store, handed) => {
  const sessionStore = new BaileysSessionStore(store, sessionId);
  const sock = {
    onWhatsApp: (jid: string) => Promise.resolve([{ jid, exists: true }]),
    sendMessage: (jid: string) => {
      handed.push(jid);
      return Promise.resolve({ key: { id: `M${handed.length}`, remoteJid: jid, fromMe: true }, messageTimestamp: 1 });
    },
    signalRepository: { lidMapping: { getLIDForPN: () => Promise.resolve(null) } },
  };
  const messaging = new BaileysMessaging({
    sessionProxyUrl: () => undefined,
    ensureReady: () => undefined,
    getSocket: () => sock as unknown as WASocket,
    getSocketOrNull: () => sock as unknown as WASocket,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    toNeutralJid: (jid: string) => sessionStore.toNeutralJid(jid),
    toEngineJid: (jid: string) => sessionStore.toEngineJid(jid),
    normalizedSelfJid: () => '628000000000@s.whatsapp.net',
    getEphemeralExpiration: () => undefined,
    toUnixSeconds: (ts: unknown) => (typeof ts === 'number' ? ts : 0),
    putStoredMessage: () => undefined,
    recordMessage: () => undefined,
    rememberOwnSend: () => undefined,
    recordLidMapping: () => undefined,
    getOnMessageCreate: () => undefined,
  } as never);
  return {
    sendTextMessage: (...args: Parameters<BaileysMessaging['sendTextMessage']>) => messaging.sendTextMessage(...args),
  } as unknown as IWhatsAppEngine;
};

describe.each([
  ['whatsapp-web.js', wwebjs, (id: string) => id.replace('@s.whatsapp.net', '@c.us')],
  ['Baileys', baileys, (id: string) => id.replace('@c.us', '@s.whatsapp.net')],
])('a %s send to a chat written another way than WhatsApp writes it', (_engine, build, onTheWire) => {
  let ds: DataSource;
  let store: LidMappingStoreService;
  let messages: Repository<Message>;
  let sender: MessageSendService;
  let service: MessageService;
  let sessionId: string;
  let handed: string[];
  let paced: unknown[];

  const rows = async (): Promise<Array<[string, string]>> =>
    (await messages.find()).map(row => [row.waMessageId ?? '', row.chatId]);
  const thread = async (chatId: string): Promise<string[]> =>
    (await service.getMessages(sessionId, { chatId })).messages.map(m => m.waMessageId);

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
      await sessions.save(sessions.create({ name: 'case', phone: '628000000000', status: SessionStatus.READY }))
    ).id;
    store = new LidMappingStoreService(ds.getRepository(LidMapping));
    await store.onModuleInit();
    handed = [];
    paced = [];
    const engines = new EngineRegistry();
    engines.set(sessionId, build(sessionId, store, handed));
    const hooks = new HookManager();
    const pacing = {
      handOver: (_: string, send: () => unknown) => send(),
      assertSendAllowed: (_session: string, chatId: unknown) => {
        paced.push(chatId);
        return Promise.resolve(() => undefined);
      },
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
    delete process.env.SIMULATE_TYPING;
    store.onModuleDestroy();
    await ds.destroy();
  });

  it.each([
    ['a group in upper case', '120363401234567890@G.US', '120363401234567890@g.us'],
    ['a lid in upper case', '484848484848@LID', '484848484848@lid'],
    ['a channel in upper case', '120363401234567890@NEWSLETTER', '120363401234567890@newsletter'],
    ['a phone id with the .0 agent suffix', '6281234567890.0@c.us', '6281234567890@c.us'],
    ['a raw phone id with the .0 agent suffix', '6281234567890.0@S.WHATSAPP.NET', '6281234567890@s.whatsapp.net'],
    ['a phone id with the .0 agent suffix twice', '6281234567890.0.0@c.us', '6281234567890@c.us'],
    ['a privacy id with the .0 agent suffix three times', '484848484848.0.0.0@LID', '484848484848@lid'],
    ['a phone id with a device suffix', '6281234567890:5@C.US', '6281234567890@c.us'],
    ['a hosted phone id', '6281234567890:99@HOSTED', '6281234567890@c.us'],
    ['a hosted phone id without its :99', '6281234567890@HOSTED', '6281234567890@c.us'],
    ['a hosted privacy id without its :99', '484848484848@HOSTED.LID', '484848484848@lid'],
    ['a bot id in upper case', '123456789@BOT', '123456789@bot'],
    // Baileys drops whatever follows a `:`, so the send goes to the account or group and is filed there too.
    ['a phone id with a device suffix of three digits', '6281234567890:123@c.us', '6281234567890@c.us'],
    ['a privacy id with a device suffix that is no number', '484848484848:ABC@LID', '484848484848@lid'],
    ['a group id with a device suffix', '120363401234567890:5@G.US', '120363401234567890@g.us'],
    ['a phone id in upper case', '6281234567890@C.US', '6281234567890@c.us'],
    ['a broadcast list in upper case', '1700000000@BROADCAST', '1700000000@broadcast'],
    ['the status broadcast in upper case', 'STATUS@BROADCAST', 'status@broadcast'],
  ])('sends to %s, paces it and files its row under the id WhatsApp writes', async (_case, written, id) => {
    await sender.sendText(sessionId, { chatId: written, text: 'hello' });

    expect({
      handed,
      paced,
      rows: await rows(),
      thread: await thread(id),
      threadAsWritten: await thread(written),
    }).toEqual({
      handed: [onTheWire(id)],
      paced: [id],
      rows: [['M1', id]],
      thread: ['M1'],
      threadAsWritten: ['M1'],
    });
  });
});
