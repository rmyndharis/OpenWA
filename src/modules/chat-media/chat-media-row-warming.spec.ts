import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import type { DataSource, Repository } from 'typeorm';
import { StorageService } from '../../common/storage/storage.service';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { ChatMediaArchiveService } from './chat-media-archive.service';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// A message row that keeps its media inline stores it ahead of most of its columns, so the retention purge of the media
// archive reads, and rewrites, all of it on the event loop for every row it clears: a reader thread reads them first.
describe('the rows the chat media retention purge reads and clears', () => {
  let ds: DataSource;
  let close: () => Promise<void>;
  let messages: Repository<Message>;
  let directory: string;
  let archive: ChatMediaArchiveService;

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([Message]));
    messages = ds.getRepository(Message);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-chat-media-warm-'));
    const settings: Record<string, unknown> = {
      'chatMedia.ttlDays': 1,
      'storage.type': 'local',
      'storage.localPath': path.join(directory, 'media'),
    };
    const config = { get: (key: string, fallback?: unknown) => settings[key] ?? fallback } as ConfigService;
    archive = new ChatMediaArchiveService(messages, new StorageService(config), config);
    await messages.insert({
      sessionId: 's1',
      waMessageId: 'm1',
      chatId: '15550001111@c.us',
      from: '15550001111@c.us',
      to: 'me@c.us',
      type: 'image',
      direction: MessageDirection.INCOMING,
      status: MessageStatus.SENT,
      timestamp: 1,
      createdAt: new Date(Date.UTC(2026, 0, 1)),
      mediaPath: 'chat-media/s1/m1.jpg',
      mediaMimetype: 'image/jpeg',
      metadata: { media: { mimetype: 'image/jpeg', archived: true, data: 'QUFB'.repeat(200_000) } },
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('are read on a reader thread before the main thread reads or rewrites them', async () => {
    const { result, timeline } = await mainThreadStatements(ds, () => archive.purgeExpired(Date.now()));

    expect(result).toBe(1);
    const events = timeline.filter(event => /"messages"/.test(event.sql));
    const before = (pattern: RegExp) => {
      const at = events.findIndex(event => !event.op && pattern.test(event.sql));
      expect({ pattern: String(pattern), found: at >= 0 }).toEqual({ pattern: String(pattern), found: true });
      return events[at - 1];
    };
    expect(events[0]).toMatchObject({ op: 'drain' });
    expect(before(/OCTET_LENGTH/)).toMatchObject({ op: 'drain' });
    expect(before(/LIKE/)).toMatchObject({ op: 'drain' });
    expect(before(/^UPDATE "messages" SET "mediaPath"/)).toMatchObject({ op: 'drain' });
  });
});
