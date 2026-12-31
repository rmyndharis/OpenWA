import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finiteSessionCapacity, isSessionCapacityError } from './sessionCapacity.ts';
import type { SessionStats } from '../services/api.ts';

const base: SessionStats = {
  total: 2,
  active: 1,
  ready: 1,
  disconnected: 1,
  byStatus: {},
  memoryUsage: { heapUsed: 30, heapTotal: 50, rss: 100 },
};

test('capacity follows server reservations rather than saved or ready sessions', () => {
  assert.deepEqual(finiteSessionCapacity({ ...base, maxConcurrentSessions: 1, occupiedSlots: 1 }), {
    limit: 1,
    used: 1,
    full: true,
  });
  assert.deepEqual(finiteSessionCapacity({ ...base, maxConcurrentSessions: 2, occupiedSlots: 0 }), {
    limit: 2,
    used: 0,
    full: false,
  });
  assert.equal(finiteSessionCapacity({ ...base, maxConcurrentSessions: 1, occupiedSlots: 2 })?.full, true);
});

test('scoped, old, unlimited and invalid responses cannot be used to block a start', () => {
  assert.equal(finiteSessionCapacity(undefined), null);
  assert.equal(finiteSessionCapacity(base), null);
  assert.equal(finiteSessionCapacity({ ...base, maxConcurrentSessions: null, occupiedSlots: 1 }), null);
  assert.equal(finiteSessionCapacity({ ...base, maxConcurrentSessions: 1, occupiedSlots: -1 }), null);
});

test('capacity classification is exact and accepts the old 400 response', () => {
  assert.equal(isSessionCapacityError(Object.assign(new Error('limit'), { code: 'SESSION_CAPACITY_REACHED' })), true);
  assert.equal(
    isSessionCapacityError(Object.assign(new Error('Maximum concurrent sessions reached (1)'), { status: 400 })),
    true,
  );
  assert.equal(
    isSessionCapacityError(Object.assign(new Error('Maximum concurrent sessions reached (1)'), { status: 502 })),
    false,
  );
  assert.equal(isSessionCapacityError(new Error('Server not ready')), false);
});
