import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { MessageService } from '../../modules/message/message.service';
import { Message, MessageDirection } from '../../modules/message/entities/message.entity';
import { Session } from '../../modules/session/entities/session.entity';
import { MessageProjector } from '../../modules/session/message-projector.service';
import { EngineRegistry } from '../engine-registry.service';
import { HookManager } from '../../core/hooks';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { sendChatId } from '../identity/wa-id';
import type { EventsGateway } from '../../modules/events/events.gateway';
import type { WebhookService } from '../../modules/webhook/webhook.service';
import type { StatusStoreService } from '../../modules/status-store/status-store.service';
import type { SessionLidResolver } from '../../modules/session/session-lid-resolver.service';

// A send to a chat id WhatsApp Web refuses as written, but whose chat is plain (a suffix after a `:`, a repeated `.0`
// agent suffix, a hosted id without its `:99`), goes to that chat and is filed under it. The actions on that message
// and on its chat take the same id: whatsapp-web.js answered them 400 while their send went through.
const WRITTEN = [
  '6281234567890.0.0@c.us',
  '6281234567890:abc@c.us',
  '6281234567890@hosted',
  '120363000000000000:5@g.us',
  // WhatsApp Web takes this one as written; the page is handed the chat the send files it under.
  '6281234567890.0@c.us',
];

function stubbedAdapter(handed: string[]): WhatsAppWebJsAdapter {
  const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
  const record =
    <T>(answer: T) =>
    (chatId: string): Promise<T> => {
      handed.push(chatId);
      return Promise.resolve(answer);
    };
  Object.assign(adapter as unknown as Record<string, unknown>, {
    messaging: {
      sendTextMessage: record({ id: 'WA-1', timestamp: 1 }),
      editMessage: record({ id: 'WA-1', timestamp: 2 }),
      reactToMessage: record(undefined),
      getMessageReactions: record([]),
      getMessageReceipts: record([]),
      deleteMessage: record({ engineChatId: 'x' }),
      starMessage: record(undefined),
      pinMessage: record(undefined),
      unpinMessage: record(undefined),
      votePoll: record(undefined),
      getChatHistory: record([]),
    },
    chats: {
      sendSeen: record(true),
      muteChat: record(undefined),
      pinChat: record(undefined),
      archiveChat: record(undefined),
      clearChatMessages: record(true),
      markUnread: record(undefined),
      deleteChat: record(true),
      sendChatState: record(undefined),
    },
    labels: {
      getChatLabels: record([]),
      addLabelToChat: record(undefined),
      removeLabelFromChat: record(undefined),
    },
    groups: { getGroupInfo: record(null) },
  });
  return adapter;
}

describe('whatsapp-web.js actions by the chat id a send was addressed with', () => {
  let ds: DataSource;
  let messages: Repository<Message>;
  let service: MessageService;
  let adapter: WhatsAppWebJsAdapter;
  let handed: string[];

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Message, Session],
      synchronize: true,
    }).initialize();
    messages = ds.getRepository(Message);
    handed = [];
    adapter = stubbedAdapter(handed);
    const engines = new EngineRegistry();
    engines.set('s1', adapter);
    const hooks = new HookManager();
    const projector = new MessageProjector(
      messages,
      ds.getRepository(Session),
      engines,
      { emitMessage: jest.fn() } as unknown as EventsGateway,
      { dispatch: jest.fn() } as unknown as WebhookService,
      hooks,
      {} as StatusStoreService,
      {} as SessionLidResolver,
      undefined,
      undefined,
      undefined,
      { findPhoneForLid: jest.fn().mockResolvedValue(null) } as never,
    );
    const pacing = { assertSendAllowed: jest.fn().mockResolvedValue(undefined) };
    service = new MessageService(messages, engines, projector, hooks, {} as never, pacing as never, {} as never);
  });

  afterEach(() => ds.destroy());

  it.each(WRITTEN)('%s: the actions on the message it sent', async written => {
    const filed = sendChatId(written);
    await expect(adapter.sendTextMessage(written, 'hi')).resolves.toMatchObject({ id: 'WA-1' });
    await messages.insert({
      sessionId: 's1',
      waMessageId: 'WA-1',
      chatId: filed,
      from: '628000@c.us',
      to: filed,
      body: 'hi',
      type: 'text',
      direction: MessageDirection.OUTGOING,
    });
    const target = { chatId: written, messageId: 'WA-1' };

    await service.editMessage('s1', { ...target, body: 'edited' });
    await service.reactToMessage('s1', { ...target, emoji: '' });
    await service.getMessageReactions('s1', written, 'WA-1');
    await service.getMessageReceipts('s1', written, 'WA-1');
    await service.starMessage('s1', { ...target, star: true });
    await service.pinMessage('s1', { ...target, durationSeconds: 86400 });
    await service.unpinMessage('s1', target);
    await service.votePoll('s1', { chatId: written, pollMessageId: 'WA-1', options: ['a'] });
    await service.deleteMessage('s1', target);

    expect(handed).toEqual(Array(10).fill(filed));
  });

  it.each(WRITTEN)('%s: the actions on its chat', async written => {
    const filed = sendChatId(written);

    await adapter.sendSeen(written);
    await adapter.muteChat(written, null);
    await adapter.pinChat(written, true);
    await adapter.archiveChat(written, true);
    await adapter.clearChatMessages(written);
    await adapter.markUnread(written);
    await adapter.deleteChat(written);
    await adapter.sendChatState(written, 'typing');
    await adapter.getChatLabels(written);
    await adapter.addLabelToChat(written, '1');
    await adapter.removeLabelFromChat(written, '1');
    await adapter.getChatHistory(written, 10);

    expect(handed).toEqual(Array(12).fill(filed));
  });

  it('still refuses a chat whose account WhatsApp Web refuses, naming the id as written', async () => {
    await expect(adapter.archiveChat('6281234567890.1@c.us', true)).rejects.toThrow(
      new BadRequestException(
        '6281234567890.1@c.us is not an id WhatsApp accepts: a phone id is the number with its country code in digits, as in 628123456789@c.us',
      ),
    );
    expect(handed).toEqual([]);
  });

  // A group route reads the group as written, as Baileys does.
  it('keeps a group route to the id as written', async () => {
    await expect(adapter.getGroupInfo('120363000000000000:5@g.us')).rejects.toThrow(BadRequestException);
    expect(handed).toEqual([]);
  });
});
