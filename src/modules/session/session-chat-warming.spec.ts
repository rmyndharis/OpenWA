import type { DataSource } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { SessionService } from './session.service';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// A chat of a large history holds rows that keep their media inline, and a read of the columns after it, or a delete,
// walks every page of one on the event loop: a reader thread reads the rows first.
describe('the rows a chat read or purge touches', () => {
  const GROUP = '120363000000000001@g.us';
  let ds: DataSource;
  let close: () => Promise<void>;
  let service: {
    groupAuthors(sessionId: string, chatId: string, ids: string[]): Promise<ReadonlyMap<string, string> | undefined>;
    storedLastMessage(sessionId: string, chatId: string, engine: IWhatsAppEngine): () => Promise<unknown>;
    purgeStoredChatOnce(sessionId: string, chatId: string, cutoff: Date): Promise<void>;
  };

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([Message]));
    await ds.getRepository(Message).insert({
      sessionId: 's1',
      waMessageId: 'm1',
      chatId: GROUP,
      from: GROUP,
      to: '15559990000@c.us',
      author: '15550001111@c.us',
      body: 'photo',
      type: 'image',
      direction: MessageDirection.INCOMING,
      status: MessageStatus.SENT,
      timestamp: 1_700_000_000,
      metadata: { media: { mimetype: 'image/jpeg', data: 'QUFB'.repeat(200_000) } },
    });
    service = Object.assign(Object.create(SessionService.prototype) as object, {
      messageRepository: ds.getRepository(Message),
      lidMappingStore: { findPhoneForLid: () => Promise.resolve(null), findLidsForPhone: () => Promise.resolve([]) },
      emitPurged: jest.fn(),
      keepDeletions: jest.fn(),
    }) as unknown as typeof service;
  });

  afterEach(() => close());

  const ofMessages = async (work: () => Promise<unknown>) => {
    const { timeline } = await mainThreadStatements(ds, work);
    return timeline.filter(event => /"messages"/.test(event.sql));
  };

  it('are read ahead when a read receipt asks who posted them', async () => {
    const events = await ofMessages(() => service.groupAuthors('s1', GROUP, ['m1']));

    expect(events[0]).toMatchObject({ op: 'drain' });
  });

  // Only the newest one, as the lookup reads: a read ahead of the whole chat walks every row it keeps.
  it('are read ahead when the newest message of the chat is looked up', async () => {
    const engine = { getPhoneNumber: () => '15559990000' } as unknown as IWhatsAppEngine;

    const events = await ofMessages(() => service.storedLastMessage('s1', GROUP, engine)());

    expect(events[0]).toMatchObject({ op: 'drain' });
    expect(events[0].sql).toMatch(/ LIMIT 1$/);
  });

  it('are read ahead of the id read and of each delete of a purge', async () => {
    const events = await ofMessages(() => service.purgeStoredChatOnce('s1', GROUP, new Date(Date.now() + 60_000)));

    expect(events[0]).toMatchObject({ op: 'drain' });
    const removal = events.findIndex(event => !event.op && /^DELETE/.test(event.sql));
    expect(removal).toBeGreaterThan(0);
    expect(events[removal - 1]).toMatchObject({ op: 'drain' });
  });
});
