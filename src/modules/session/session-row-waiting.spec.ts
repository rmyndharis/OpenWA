import type { Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { RecoveryQueue, recoveryQueueOptions } from '../../common/utils/recovery-queue';
import { stopRecovery } from '../../../test/helpers/recovery-queue';
import type { Session } from './entities/session.entity';
import { type KeptRowWrite, SessionRows } from './session-row-park';

const canceled = (): Error =>
  Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

// A kept write tried while a live write of its column is under way could land over it: the queue passes it by,
// untried, and its tries are timed on as if that pass had not come.
describe('SessionRows, a kept write and a live write of its column', () => {
  const queues: RecoveryQueue[] = [];
  // A queue still keeping the write would try it again on its timer, after the file has ended.
  afterEach(() => queues.splice(0).forEach(stopRecovery));

  function kept(claim?: { stands: boolean }) {
    const update = jest.fn().mockRejectedValue(canceled());
    const queue = new RecoveryQueue({
      ...recoveryQueueOptions(true, 60_000),
      baseDelayMs: 600_000,
      capDelayMs: 600_000,
    });
    queues.push(queue);
    const rows = new SessionRows({
      repository: { update } as unknown as Repository<Session>,
      queue,
      ownership: claim ? { nodeId: 'n1', captureClaim: () => () => claim.stands } : undefined,
      logger: createLogger('SessionRows'),
      announce: () => undefined,
    });
    rows.keep('s1', { field: 'status', moves: [[null, 'READY']], owners: claim ? ['n1'] : undefined }, canceled());
    return { update, queue, rows, record: queue.get('session', 's1:status') as KeptRowWrite };
  }

  it('waits, untried, until that live write is answered', async () => {
    const { update, queue, rows, record } = kept();
    const live = rows.begin('s1', 'status');

    expect(record.waiting()).toBe(true);
    await queue.flush();
    expect(update).not.toHaveBeenCalled();

    live.end();
    expect(record.waiting()).toBe(false);
    await queue.flush();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('does not wait once the claim it was written under ended, so the next try lets it go', async () => {
    const claim = { stands: true };
    const { update, queue, rows, record } = kept(claim);
    rows.begin('s1', 'status');
    claim.stands = false;

    expect(record.waiting()).toBe(false);
    await queue.flush();
    expect(queue.size).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });
});
