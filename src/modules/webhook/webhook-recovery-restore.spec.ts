import {
  RECOVERY_MAX_AGE_MS,
  RECOVERY_MAX_RECORD_FAILURES,
  type RecoveryLoss,
  type RecoveryRecord,
} from '../../common/utils/recovery-queue';
import { WebhookDeliveryService } from './webhook-delivery.service';

// Every write a process keeps shares the delivery service's queue. On PostgreSQL a try canceled while a restore of the
// database holds its lock waited for what the restore holds, and counts against nothing however long the restore runs.
describe('the shared recovery queue on PostgreSQL', () => {
  const canceled = (): Error =>
    Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

  afterEach(() => jest.useRealTimers());

  it.each([
    ['holds a write canceled while a restore holds its lock', false, undefined],
    ['gives up a write canceled for longer than it keeps one while none does', true, 'failures'],
  ])('%s', async (_, shared, lost) => {
    jest.useFakeTimers();
    const query = jest.fn().mockResolvedValue([{ shared }]);
    const service = new WebhookDeliveryService(
      { manager: { connection: { options: { type: 'postgres' }, query } } } as never,
      {} as never,
      { get: (_key: string, def?: unknown) => def } as never,
      {} as never,
      {} as never,
    );
    const queue = service.recoveryQueue();
    let lostAs: RecoveryLoss | undefined;
    const record: RecoveryRecord = {
      lane: 'session',
      sessionId: 's1',
      since: Date.now(),
      bytes: () => 1,
      ageCapped: () => false,
      retry: () => Promise.reject(canceled()),
      lost: reason => (lostAs = reason),
    };
    queue.park('status', record);

    await queue.flush();
    jest.setSystemTime(Date.now() + RECOVERY_MAX_AGE_MS + 1);
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(lostAs).toBe(lost);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('pg_try_advisory_xact_lock_shared'), expect.any(Array));
  });
});
