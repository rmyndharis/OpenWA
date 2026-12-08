import type { DataSource, Repository } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { Session } from './entities/session.entity';
import { MessageProjector } from './message-projector.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import type { EventsGateway } from '../events/events.gateway';
import type { WebhookService } from '../webhook/webhook.service';
import type { HookManager } from '../../core/hooks';
import type { StatusStoreService } from '../status-store/status-store.service';
import type { SessionLidResolver } from './session-lid-resolver.service';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// better-sqlite3 reads from the disk on the calling thread, and a message that keeps its media inline stores it ahead
// of most of its columns, so a change of an old one read from a slow disk held the gateway while it was read. A reader
// thread reads the row first, so that the main thread finds it cached.
describe('a message row is read on a reader thread before the main thread changes it', () => {
  const SESSION = 's1';
  const PEER = '15550001111@c.us';
  let ds: DataSource;
  let close: () => Promise<void>;
  let messages: Repository<Message>;
  let projector: MessageProjector;
  let engine: IWhatsAppEngine;

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([Message, Session]));
    messages = ds.getRepository(Message);
    await messages.insert({
      sessionId: SESSION,
      waMessageId: 'm1',
      chatId: PEER,
      from: '15559990000@c.us',
      to: PEER,
      body: 'photo',
      type: 'image',
      direction: MessageDirection.OUTGOING,
      status: MessageStatus.SENT,
      timestamp: 1_700_000_000,
      metadata: { media: { mimetype: 'image/jpeg', data: 'QUFB'.repeat(200_000) } },
    });
    const engines = new EngineRegistry();
    engine = {} as IWhatsAppEngine;
    engines.set(SESSION, engine);
    const emitter = new Proxy({}, { get: () => () => undefined }) as EventsGateway;
    projector = new MessageProjector(
      messages,
      ds.getRepository(Session),
      engines,
      emitter,
      { dispatch: jest.fn() } as unknown as WebhookService,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as unknown as HookManager,
      {} as StatusStoreService,
      {} as SessionLidResolver,
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await close();
  });

  /** Resolves once the next update of message rows has run. */
  const written = (): Promise<void> =>
    new Promise(resolve => {
      const update = messages.update.bind(messages);
      jest.spyOn(messages, 'update').mockImplementationOnce(async (...args: Parameters<typeof update>) => {
        const result = await update(...args);
        resolve();
        return result;
      });
    });

  const historyRevoke = (): IncomingMessage => ({
    id: 'm1',
    chatId: PEER,
    from: '15559990000@c.us',
    to: PEER,
    body: '',
    type: 'revoked',
    timestamp: 1_700_000_000,
    fromMe: true,
    isGroup: false,
    kind: 'individual',
  });

  it.each([
    ['a delivery receipt naming its chat', () => projector.handleMessageAck(SESSION, engine, 'm1', 'read', PEER)],
    ['a delivery receipt naming no chat', () => projector.handleMessageAck(SESSION, engine, 'm1', 'read')],
    [
      'a reaction',
      () => projector.applyReactionQueued(SESSION, { messageId: 'm1', chatId: PEER, reaction: '+', senderId: PEER }),
    ],
    [
      'an edit',
      () =>
        projector.applyMessageEditQueued(SESSION, {
          messageId: 'm1',
          chatId: PEER,
          body: 'new caption',
          senderId: '15559990000@c.us',
          from: '15559990000@c.us',
          to: PEER,
          fromMe: true,
          isGroup: false,
          type: 'image',
          hasMedia: true,
          timestamp: 1_700_000_100,
        }),
    ],
    [
      'a revoke',
      () =>
        projector.handleMessageRevoked(SESSION, engine, {
          id: 'm1',
          chatId: PEER,
          from: '15559990000@c.us',
          to: PEER,
          type: 'revoked',
          body: '',
          timestamp: 1_700_000_100,
        }),
    ],
    ['a revoke in a history sync', () => projector.persistHistoryMessages(SESSION, engine, [historyRevoke()])],
  ])('for %s', async (_what: string, change: () => unknown) => {
    const done = written();

    const { timeline } = await mainThreadStatements(ds, async () => {
      await change();
      await done;
    });

    expect(timeline.find(event => /"messages"/.test(event.sql))).toMatchObject({ op: 'drain' });
    // A statement that rewrites the row reads every page of it, so what a reader read before it is the whole row, not
    // the few columns an earlier lookup selected: a column stored after the media that holds nothing costs no page.
    const rewrites = timeline.flatMap((event, at) => (!event.op && /^UPDATE "messages"/.test(event.sql) ? [at] : []));
    expect(rewrites.length).toBeGreaterThan(0);
    for (const at of rewrites) {
      const read = timeline
        .slice(0, at)
        .reverse()
        .find(event => event.op);
      expect(read?.sql).toContain('"warm_metadata"');
    }
  });
});
