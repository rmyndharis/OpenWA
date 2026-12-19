import type { DataSource, Repository } from 'typeorm';
import { HookManager } from '../../core/hooks';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { BulkMessageService } from './bulk-message.service';
import { BatchStatus, MessageBatch } from './entities/message-batch.entity';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// A batch keeps the media of its messages inline, ahead of the columns that tell its progress, so a status, a cancel or
// the restart check of an old one reads all of it on the event loop: a reader thread reads the row first.
describe('a message batch row is read on a reader thread before the main thread reads it', () => {
  let ds: DataSource;
  let close: () => Promise<void>;
  let batches: Repository<MessageBatch>;
  let bulk: BulkMessageService;

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([MessageBatch]));
    batches = ds.getRepository(MessageBatch);
    await batches.insert({
      batchId: 'b1',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      messages: [{ chatId: '15550001111@c.us', type: 'image', content: { media: { data: 'QUFB'.repeat(200_000) } } }],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
      currentIndex: 0,
    });
    bulk = new BulkMessageService(batches, new EngineRegistry(), {} as never, new HookManager(), {} as never);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await close();
  });

  const whole = /"MessageBatch"\."messages"/;
  const statusRead = /"MessageBatch"\."progress"/;

  it('warms on a reader thread before reading its status without selecting messages', async () => {
    const { timeline } = await mainThreadStatements(ds, () => bulk.getBatchStatus('s1', 'b1'));

    const at = timeline.findIndex(event => !event.op && statusRead.test(event.sql));
    expect(at).toBeGreaterThan(0);
    expect(timeline[at - 1]).toMatchObject({ op: 'drain' });
    expect(timeline[at].sql).not.toMatch(whole);
  });

  it.each([
    ['its cancel', () => bulk.cancelBatch('s1', 'b1')],
    ['the check of unfinished batches at a start', () => bulk.onApplicationBootstrap()],
    ['the reap of the unfinished batches of a session', () => bulk.reapProcessingBatches('s1', 'a takeover')],
  ])('for %s', async (_what: string, work: () => Promise<unknown>) => {
    const { timeline } = await mainThreadStatements(ds, work);

    const at = timeline.findIndex(event => !event.op && whole.test(event.sql));
    expect(at).toBeGreaterThan(0);
    expect(timeline[at - 1]).toMatchObject({ op: 'drain' });
  });
});
