import { ConfigService } from '@nestjs/config';
import type { DataSource, Repository } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import { engineChatOf } from './engine-chat-of';
import { MessageSendService } from './message-send.service';
import { PendingMessageReaperService } from './pending-message-reaper.service';
import { WebhookProcessor } from '../queue/processors/webhook.processor';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { HookManager } from '../../core/hooks';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// A message that keeps its media inline stores it ahead of most of its columns, so on SQLite a lookup of an old one read
// from a slow disk held the gateway. A reader thread reads the row first, so that the main thread finds it cached.
describe('a message row is read on a reader thread before the main thread reads past its media', () => {
  const PEER = '15550001111@c.us';
  let ds: DataSource;
  let close: () => Promise<void>;
  let messages: Repository<Message>;
  let sender: MessageSendService;

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([Message]));
    messages = ds.getRepository(Message);
    await messages.insert(
      [
        { waMessageId: 'm1', status: MessageStatus.SENT },
        { waMessageId: 'pending', status: MessageStatus.PENDING },
        { waMessageId: undefined, status: MessageStatus.SENT, echoOf: 'm1' },
      ].map(row => ({
        ...row,
        sessionId: 's1',
        chatId: PEER,
        from: '15559990000@c.us',
        to: PEER,
        body: 'photo',
        type: 'image',
        direction: MessageDirection.OUTGOING,
        createdAt: new Date(Date.UTC(2026, 0, 1)),
        metadata: { media: { mimetype: 'image/jpeg', data: 'QUFB'.repeat(200_000) } },
      })),
    );
    sender = new MessageSendService(
      messages,
      {} as never,
      new EngineRegistry(),
      new HookManager(),
      {} as never,
      {} as never,
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await close();
  });

  const ofMessages = async (work: () => Promise<unknown>) => {
    const { result, timeline } = await mainThreadStatements(ds, work);
    return { result, events: timeline.filter(event => /"messages"/.test(event.sql)) };
  };

  const internals = () =>
    sender as unknown as {
      storedForwardContent(sessionId: string, chatId: string, messageId: string): Promise<unknown>;
      resolveQuotedBody(sessionId: string, quotedMessageId: string): Promise<string>;
    };

  it.each([
    ['an action on the message', () => engineChatOf(messages, 's1', PEER, 'm1', () => Promise.resolve([]))],
    ['a forward of the message', () => internals().storedForwardContent('s1', PEER, 'm1')],
    [
      'the sweep of stuck sends',
      () =>
        new PendingMessageReaperService(messages, new HookManager()).sweep({
          intervalMs: 600_000,
          graceMs: 0,
          batchSize: 10,
        }),
    ],
    [
      'the sweep of stuck sends excluding peer-leased sessions',
      () =>
        new PendingMessageReaperService(messages, new HookManager(), undefined, {
          heldByOtherNodes: () => Promise.resolve(['peer-session']),
        } as never).sweep({
          intervalMs: 600_000,
          graceMs: 0,
          batchSize: 10,
        }),
    ],
    ['the sweep of sent rows left beside their echo', () => sender.reconcileEchoTwins(new Date(), 10)],
    [
      'a webhook job that reads the stored message',
      () =>
        (
          new WebhookProcessor(
            {} as never,
            {} as never,
            new HookManager(),
            new ConfigService({}),
            {} as never,
            messages,
          ) as unknown as { storedChange(sessionId: string, event: string, data: object): Promise<unknown> }
        ).storedChange('s1', 'message.edited', { messageId: 'm1' }),
    ],
  ])('for %s', async (_what, work) => {
    const { events } = await ofMessages(work);

    expect(events[0]).toMatchObject({ op: 'drain' });
  });

  it('is done for a kept SENT write replayed once the database answers', async () => {
    const row = await messages.findOneByOrFail({ waMessageId: 'pending' });

    const { events } = await ofMessages(() =>
      sender.rerunSentWrite(
        {
          kind: 'update',
          sessionId: 's1',
          rowId: row.id,
          result: { id: 'pending', timestamp: 1_700_000_000 },
          changed: {},
        },
        Date.now(),
      ),
    );

    const rewrite = events.findIndex(event => !event.op && /^UPDATE "messages"/.test(event.sql));
    expect(rewrite).toBeGreaterThan(0);
    expect(events[rewrite - 1].sql).toContain('"warm_metadata"');
  });

  it('reads a quoted text without reading past it', async () => {
    const { result, events } = await ofMessages(() => internals().resolveQuotedBody('s1', 'm1'));

    expect(result).toBe('photo');
    expect(events).toHaveLength(1);
    expect(events[0].sql).not.toMatch(/"(metadata|status|createdAt|chatName|author|mediaPath|engineRef|echoOf)"/);
  });
});
