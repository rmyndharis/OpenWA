import { RECOVERY_MAX_RECORDS, type RecoveryLane, type RecoveryQueue } from '../../src/common/utils/recovery-queue';

/** Every lane: the bounds name each one. */
const RECOVERY_LANES = Object.keys(RECOVERY_MAX_RECORDS) as RecoveryLane[];

/**
 * Stops every lane of the queue and its retry timer, as the end of a process does, so no pass of it runs again. A
 * spec's teardown runs no shutdown pass for most lanes, and the timer would otherwise run what a test kept, or what
 * its work still in flight keeps after it, in a later test against that test's stubs.
 */
export const stopRecovery = (queue: RecoveryQueue): void => {
  const internals = queue as unknown as { stopped: Set<RecoveryLane>; timer?: ReturnType<typeof setTimeout> };
  for (const lane of RECOVERY_LANES) internals.stopped.add(lane);
  clearTimeout(internals.timer);
};
