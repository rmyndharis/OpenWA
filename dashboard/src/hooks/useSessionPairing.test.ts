// The QR / pairing modal polls the QR route every five seconds. A poll that fails and cannot read the
// session's status either must not close the modal: the operator may be in the middle of typing a phone
// number, and the failure is the network's, not the session's.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from '../services/api.ts';

let rtl: typeof import('@testing-library/react');
let useSessionPairing: (typeof import('./useSessionPairing.ts'))['useSessionPairing'];
let sessionApi: (typeof import('../services/api.ts'))['sessionApi'];

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ useSessionPairing } = await import('./useSessionPairing.ts'));
  ({ sessionApi } = await import('../services/api.ts'));
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  rtl.cleanup();
});

const session = { id: 's1', name: 'main', status: 'qr_ready' } as unknown as Session;

/** Opens the modal for `s1`, lets the poll run once with GET /qr failing, and answers the status read as given. */
async function pollOnce(statusRead: () => Promise<Session>): Promise<boolean> {
  const api = sessionApi as unknown as {
    getQR: () => Promise<unknown>;
    get: () => Promise<Session>;
  };
  mock.restoreAll();
  mock.timers.reset();
  mock.method(api, 'getQR', () => Promise.reject(new Error('Failed to fetch')));
  mock.method(api, 'get', statusRead);
  mock.timers.enable({ apis: ['setInterval'] });
  const sessions = [session];
  const { result } = rtl.renderHook(() =>
    useSessionPairing({ sessions, sessionsRef: { current: sessions }, reloadSessions: async () => sessions }),
  );
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  assert.ok(result.current.qrData, 'the modal did not open');
  await rtl.act(async () => {
    mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
  });
  return result.current.qrData !== null;
}

test('the modal stays open when the QR poll and the status read both fail without an answer', async () => {
  assert.equal(await pollOnce(() => Promise.reject(new TypeError('Failed to fetch'))), true);
});

test('the modal stays open when the status read is refused for rate or fails on the server', async () => {
  for (const status of [429, 502]) {
    rtl.cleanup();
    assert.equal(
      await pollOnce(() => Promise.reject(Object.assign(new Error('refused'), { status }))),
      true,
      `a ${status} closed the modal`,
    );
  }
});

test('the modal closes when the session is gone or no longer starting', async () => {
  assert.equal(await pollOnce(() => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))), false);
  rtl.cleanup();
  assert.equal(await pollOnce(() => Promise.resolve({ ...session, status: 'failed' } as Session)), false);
});

test('the modal stays open while the session is still initializing', async () => {
  assert.equal(await pollOnce(() => Promise.resolve({ ...session, status: 'authenticating' } as Session)), true);
});

/**
 * Opens the modal for a session in `status`, runs one poll, and reports the modal and what the poll did. The session
 * read answers `statusRead`; by default it fails without an answer, which keeps the modal as it is.
 */
async function pollWithQr(
  status: string,
  getQR: () => Promise<unknown>,
  statusAtPoll = status,
  statusRead: () => Promise<Session> = () => Promise.reject(new Error('no answer')),
) {
  const api = sessionApi as unknown as { getQR: () => Promise<unknown>; get: () => Promise<Session> };
  mock.restoreAll();
  mock.timers.reset();
  const getQrCalls = mock.method(api, 'getQR', getQR);
  const getCalls = mock.method(api, 'get', statusRead);
  mock.timers.enable({ apis: ['setInterval'] });
  const sessions = [{ ...session, status } as Session];
  const ref = { current: sessions };
  let reloads = 0;
  const { result } = rtl.renderHook(() =>
    useSessionPairing({
      sessions,
      sessionsRef: ref,
      reloadSessions: async () => {
        reloads++;
        return sessions;
      },
    }),
  );
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  assert.ok(result.current.qrData, 'the modal did not open');
  ref.current = [{ ...session, status: statusAtPoll } as Session];
  const callsBefore = getQrCalls.mock.callCount();
  await rtl.act(async () => {
    mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
  });
  return {
    qrData: result.current.qrData,
    pollCalls: getQrCalls.mock.callCount() - callsBefore,
    statusReads: getCalls.mock.callCount(),
    reloads,
  };
}

test('a poll refreshes the QR code while the session waits for a scan', async () => {
  const outcome = await pollWithQr('qr_ready', () => Promise.resolve({ qrCode: 'NEW-CODE', status: 'qr_ready' }));
  assert.equal(outcome.pollCalls, 1);
  assert.equal(outcome.qrData?.qrCode, 'NEW-CODE');
});

test('a poll that learns the session is ready closes the modal and reloads the list', async () => {
  let reads = 0;
  const outcome = await pollWithQr('qr_ready', () =>
    Promise.resolve(++reads === 1 ? { qrCode: 'FIRST', status: 'qr_ready' } : { qrCode: '', status: 'ready' }),
  );
  assert.equal(outcome.qrData, null);
  assert.ok(outcome.reloads >= 1);
});

test('opening the QR modal for a session whose eager QR read reports ready closes and reloads immediately', async () => {
  const api = sessionApi as unknown as { getQR: () => Promise<unknown> };
  mock.restoreAll();
  mock.method(api, 'getQR', () => Promise.resolve({ qrCode: '', status: 'ready' }));
  const sessions = [session];
  let reloads = 0;
  const { result } = rtl.renderHook(() =>
    useSessionPairing({
      sessions,
      sessionsRef: { current: sessions },
      reloadSessions: async () => {
        reloads += 1;
        return sessions;
      },
    }),
  );
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  assert.equal(result.current.qrData, null);
  assert.equal(reloads, 1);
});

test('no QR is requested before the engine has produced one', async () => {
  const outcome = await pollWithQr(
    'initializing',
    () => Promise.reject(new Error('400')),
    'initializing',
    () => Promise.resolve({ ...session, status: 'initializing' } as Session),
  );
  assert.equal(outcome.statusReads, 1);
  assert.equal(outcome.pollCalls, 0);
  assert.equal(outcome.reloads, 0);
  assert.ok(outcome.qrData, 'the modal stays open while the engine prepares a code');
});

// The status the page holds moves only with a push or a list read, and a key that blocks events:read gets no push at
// all. The poll reads the session itself, so the modal still learns that a code exists.
test('a poll whose held status is short of qr_ready reads the session and fetches the code it has', async () => {
  const outcome = await pollWithQr(
    'initializing',
    () => Promise.resolve({ qrCode: 'FRESH-CODE', status: 'qr_ready' }),
    'initializing',
    () => Promise.resolve({ ...session, status: 'qr_ready' } as Session),
  );
  assert.equal(outcome.statusReads, 1);
  assert.equal(outcome.pollCalls, 1);
  assert.equal(outcome.qrData?.qrCode, 'FRESH-CODE');
  // The card's Show QR follows the list, which is read again for the status that moved.
  assert.equal(outcome.reloads, 1);
});

test('a poll whose session read finds the session linked or failed closes the modal and reloads the list', async () => {
  for (const status of ['ready', 'failed']) {
    rtl.cleanup();
    const outcome = await pollWithQr(
      'initializing',
      () => Promise.reject(new Error('the code is not asked for')),
      'initializing',
      () => Promise.resolve({ ...session, status } as Session),
    );
    assert.equal(outcome.pollCalls, 0, status);
    assert.equal(outcome.qrData, null, `a ${status} session kept the modal open`);
    assert.equal(outcome.reloads, 1, status);
  }
});

// The page keeps the modal through a reconnect the engine runs itself (its disconnect handler blanks the code and
// closes the modal only for a session with no engine), so the poll's own read must not close it there either.
test('a poll whose session read finds the engine still loaded through a drop keeps the modal', async () => {
  for (const status of ['disconnected', 'action_required']) {
    rtl.cleanup();
    const outcome = await pollWithQr(
      status,
      () => Promise.reject(new Error('the code is not asked for')),
      status,
      () => Promise.resolve({ ...session, status, engineLoaded: true } as Session),
    );
    assert.ok(outcome.qrData, `a ${status} session with its engine closed the modal`);
    assert.equal(outcome.pollCalls, 0, status);
    assert.equal(outcome.reloads, 0, status);
  }
});

test('a poll whose session read finds no engine behind the session closes the modal', async () => {
  for (const status of ['disconnected', 'action_required', 'created']) {
    rtl.cleanup();
    const outcome = await pollWithQr(
      'initializing',
      () => Promise.reject(new Error('the code is not asked for')),
      'initializing',
      () => Promise.resolve({ ...session, status, engineLoaded: false } as Session),
    );
    assert.equal(outcome.qrData, null, `a ${status} session with no engine kept the modal open`);
    assert.equal(outcome.reloads, 1, status);
  }
});

test('a poll whose session read gets no answer, or a refusal for rate, keeps the modal and asks nothing more', async () => {
  for (const failure of [new TypeError('Failed to fetch'), Object.assign(new Error('refused'), { status: 429 })]) {
    rtl.cleanup();
    const outcome = await pollWithQr(
      'initializing',
      () => Promise.reject(new Error('the code is not asked for')),
      'initializing',
      () => Promise.reject(failure),
    );
    assert.equal(outcome.pollCalls, 0);
    assert.ok(outcome.qrData, `${failure.message} closed the modal`);
    assert.equal(outcome.reloads, 0);
  }
});

test('a session that became ready closes the modal without a request', async () => {
  const outcome = await pollWithQr('qr_ready', () => Promise.resolve({ qrCode: 'X', status: 'qr_ready' }), 'ready');
  assert.equal(outcome.pollCalls, 0);
  assert.equal(outcome.qrData, null);
});

// A QR read refused with 403 (a key blocked from sessions:pair, or one whose blocklist the gateway can no longer read)
// is final, while the session read beside it still answers. Asked again every 5 s, each refusal would be audited as a
// failed authentication, and the modal would spin with no reason given.
const refusal = Object.assign(new Error('API key is blocked from this capability (sessions:pair)'), { status: 403 });

function renderRefusedQr(getQR: () => Promise<unknown>) {
  const api = sessionApi as unknown as { getQR: () => Promise<unknown>; get: () => Promise<Session> };
  mock.restoreAll();
  mock.timers.reset();
  const getQrCalls = mock.method(api, 'getQR', getQR);
  mock.method(api, 'get', () => Promise.resolve(session));
  mock.timers.enable({ apis: ['setInterval'] });
  const refused: string[] = [];
  const sessions = [session];
  const hook = rtl.renderHook(() =>
    useSessionPairing({
      sessions,
      sessionsRef: { current: sessions },
      reloadSessions: async () => sessions,
      onQrRefused: message => refused.push(message),
    }),
  );
  const tick = () =>
    rtl.act(async () => {
      mock.timers.tick(5000);
      await new Promise(resolve => setImmediate(resolve));
    });
  return { ...hook, getQrCalls, refused, tick };
}

test('a QR read refused with 403 when the modal opens closes it and hands on the gateway reason', async () => {
  const { result, getQrCalls, refused, tick } = renderRefusedQr(() => Promise.reject(refusal));
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  assert.equal(result.current.qrData, null, 'the modal stayed open');
  assert.deepEqual(refused, [refusal.message]);
  await tick();
  assert.equal(getQrCalls.mock.callCount(), 1, 'the refused code was asked for again');
});

test('a QR poll refused with 403 stops polling, closes the modal and hands on the gateway reason', async () => {
  let reads = 0;
  const { result, getQrCalls, refused, tick } = renderRefusedQr(() =>
    ++reads === 1 ? Promise.resolve({ qrCode: 'FIRST', status: 'qr_ready' }) : Promise.reject(refusal),
  );
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  assert.equal(result.current.qrData?.qrCode, 'FIRST');
  await tick();
  assert.equal(result.current.qrData, null, 'the modal stayed open');
  assert.deepEqual(refused, [refusal.message]);
  await tick();
  await tick();
  assert.equal(getQrCalls.mock.callCount(), 2, 'the refused code was asked for again');
});

interface QrReplyPlan {
  path: string;
  answer: Response | Promise<Response>;
  method?: string;
}

function qrReply(code: string): Response {
  return new Response(JSON.stringify({ qrCode: code, status: 'qr_ready' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function pendingQrReply(): { promise: Promise<Response>; resolve: (reply: Response) => void } {
  let resolve!: (reply: Response) => void;
  const promise = new Promise<Response>(accept => {
    resolve = accept;
  });
  return { promise, resolve };
}

function planQrReplies(...plans: QrReplyPlan[]): void {
  mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const plan = plans.shift();
    assert.ok(plan, `No response planned for ${String(input)}`);
    assert.equal(new URL(String(input), 'http://localhost').pathname, plan.path);
    assert.equal(init?.method ?? 'GET', plan.method ?? 'GET');
    return Promise.resolve(plan.answer);
  });
}

const settleQrReply = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
};

function renderQrVisit() {
  mock.timers.enable({ apis: ['setInterval'] });
  const sessions = [session, { ...session, id: 's2', name: 'second' }];
  return rtl.renderHook(() =>
    useSessionPairing({
      sessions,
      sessionsRef: { current: sessions },
      reloadSessions: async () => sessions,
    }),
  );
}

test('a QR reply from an earlier visit cannot replace the reopened session code', async () => {
  const old = pendingQrReply(),
    current = pendingQrReply();
  planQrReplies(
    { path: '/api/sessions/s1/qr', answer: old.promise },
    { path: '/api/sessions/s1/qr', answer: current.promise },
  );
  const { result } = renderQrVisit();
  let first!: Promise<void>, second!: Promise<void>;
  await rtl.act(async () => {
    first = result.current.handleShowQR('s1');
    await settleQrReply();
  });
  rtl.act(() => result.current.handleCloseQRModal());
  await rtl.act(async () => {
    second = result.current.handleShowQR('s1');
    await settleQrReply();
  });
  await rtl.act(async () => {
    current.resolve(qrReply('CURRENT'));
    await second;
  });
  assert.equal(result.current.qrData?.qrCode, 'CURRENT');
  await rtl.act(async () => {
    old.resolve(qrReply('RETIRED'));
    await first;
  });
  assert.equal(result.current.qrData?.qrCode, 'CURRENT');
});

test('a newer QR push is kept when an older GET answers', async () => {
  const old = pendingQrReply();
  planQrReplies({ path: '/api/sessions/s1/qr', answer: old.promise });
  const { result } = renderQrVisit();
  let opening!: Promise<void>;
  await rtl.act(async () => {
    opening = result.current.handleShowQR('s1');
    await settleQrReply();
  });
  rtl.act(() => result.current.applyQrPush({ sessionId: 's1', qrCode: 'PUSH' }));
  await rtl.act(async () => {
    old.resolve(qrReply('GET'));
    await opening;
  });
  assert.equal(result.current.qrData?.qrCode, 'PUSH');
});

for (const status of [200, 404]) {
  test(`an earlier poll status ${status} cannot close a reopened session modal`, async () => {
    const old = pendingQrReply();
    const temporaryFailure = new Response(JSON.stringify({ message: 'Temporary failure' }), { status: 503 });
    planQrReplies(
      { path: '/api/sessions/s1/qr', answer: qrReply('FIRST') },
      { path: '/api/sessions/s1/qr', answer: temporaryFailure },
      { path: '/api/sessions/s1', answer: old.promise },
      { path: '/api/sessions/s1/qr', answer: qrReply('REOPENED') },
    );
    const { result } = renderQrVisit();
    await rtl.act(async () => {
      await result.current.handleShowQR('s1');
    });
    await rtl.act(async () => {
      mock.timers.tick(5000);
      await settleQrReply();
    });
    rtl.act(() => result.current.handleCloseQRModal());
    await rtl.act(async () => {
      await result.current.handleShowQR('s1');
    });
    await rtl.act(async () => {
      old.resolve(
        new Response(JSON.stringify(status === 200 ? { ...session, status: 'failed' } : { message: 'Gone' }), {
          status,
        }),
      );
      await settleQrReply();
    });
    assert.equal(result.current.qrData?.qrCode, 'REOPENED');
  });
}

for (const firstToAnswer of ['older', 'newer']) {
  test(`concurrent QR reads keep the latest answer when ${firstToAnswer} resolves first`, async () => {
    const older = pendingQrReply(),
      newer = pendingQrReply();
    planQrReplies(
      { path: '/api/sessions/s1/qr', answer: older.promise },
      { path: '/api/sessions/s1/qr', answer: newer.promise },
    );
    const { result } = renderQrVisit();
    let opening!: Promise<void>;
    await rtl.act(async () => {
      opening = result.current.handleShowQR('s1');
      await settleQrReply();
    });
    await rtl.act(async () => {
      mock.timers.tick(5000);
      await settleQrReply();
    });
    await rtl.act(async () => {
      if (firstToAnswer === 'older') older.resolve(qrReply('OLDER'));
      else newer.resolve(qrReply('NEWER'));
      await settleQrReply();
    });
    await rtl.act(async () => {
      if (firstToAnswer === 'older') newer.resolve(qrReply('NEWER'));
      else older.resolve(qrReply('OLDER'));
      await opening;
      await settleQrReply();
    });
    assert.equal(result.current.qrData?.qrCode, 'NEWER');
  });
}

test('an old QR read cannot change a modal opened for another session', async () => {
  const old = pendingQrReply();
  planQrReplies(
    { path: '/api/sessions/s1/qr', answer: old.promise },
    { path: '/api/sessions/s2/qr', answer: qrReply('SECOND') },
  );
  const { result } = renderQrVisit();
  let first!: Promise<void>;
  await rtl.act(async () => {
    first = result.current.handleShowQR('s1');
    await settleQrReply();
  });
  rtl.act(() => result.current.handleCloseQRModal());
  await rtl.act(async () => {
    await result.current.handleShowQR('s2');
  });
  await rtl.act(async () => {
    old.resolve(qrReply('FIRST'));
    await first;
  });
  assert.equal(result.current.qrData?.sessionId, 's2');
  assert.equal(result.current.qrData?.qrCode, 'SECOND');
});

test('phone pairing keeps its visit generation when a QR push arrives', async () => {
  const old = pendingQrReply(),
    current = pendingQrReply();
  planQrReplies(
    { path: '/api/sessions/s1/qr', answer: qrReply('FIRST') },
    { path: '/api/sessions/s1/pairing-code', method: 'POST', answer: old.promise },
    { path: '/api/sessions/s1/qr', answer: qrReply('SECOND') },
    { path: '/api/sessions/s1/pairing-code', method: 'POST', answer: current.promise },
  );
  const { result } = renderQrVisit();
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  rtl.act(() => {
    result.current.selectPairingTab(true);
    result.current.setPhoneNumber('15550000001');
  });
  let first!: Promise<void>, second!: Promise<void>;
  await rtl.act(async () => {
    first = result.current.handleGeneratePairingCode();
    await settleQrReply();
  });
  rtl.act(() => result.current.handleCloseQRModal());
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  rtl.act(() => {
    result.current.selectPairingTab(true);
    result.current.setPhoneNumber('15550000002');
  });
  await rtl.act(async () => {
    second = result.current.handleGeneratePairingCode();
    await settleQrReply();
  });
  rtl.act(() => result.current.applyQrPush({ sessionId: 's1', qrCode: 'NEW-QR' }));
  await rtl.act(async () => {
    current.resolve(new Response(JSON.stringify({ pairingCode: 'NEW-PAIR', status: 'qr_ready' })));
    await second;
  });
  await rtl.act(async () => {
    old.resolve(new Response(JSON.stringify({ pairingCode: 'OLD-PAIR', status: 'qr_ready' })));
    await first;
  });
  assert.equal(result.current.pairingCode, 'NEW-PAIR');
  assert.equal(result.current.requestingPairing, false);
});

test('dismissQrForSession with onlyIfBlank keeps an active modal visit intact when a QR code is present', async () => {
  const refreshed = pendingQrReply();
  planQrReplies(
    { path: '/api/sessions/s1/qr', answer: qrReply('FIRST') },
    { path: '/api/sessions/s1/qr', answer: refreshed.promise },
  );
  const { result } = renderQrVisit();
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  assert.equal(result.current.qrData?.qrCode, 'FIRST');

  // Start a poll, then attempt a blank-only dismiss while a scannable QR is already displayed.
  await rtl.act(async () => {
    mock.timers.tick(5000);
    await settleQrReply();
  });
  rtl.act(() => result.current.dismissQrForSession('s1', true));
  assert.equal(result.current.qrData?.qrCode, 'FIRST');

  await rtl.act(async () => {
    refreshed.resolve(qrReply('SECOND'));
    await settleQrReply();
  });
  assert.equal(result.current.qrData?.qrCode, 'SECOND');
});

test('same-tick duplicate handleGeneratePairingCode calls fire only one pairing-code request', async () => {
  const pending = pendingQrReply();
  let pairingPosts = 0;
  mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/sessions/s1/qr') return Promise.resolve(qrReply('FIRST'));
    if (path === '/api/sessions/s1/pairing-code' && init?.method === 'POST') {
      pairingPosts += 1;
      return pending.promise;
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  });
  const sessions = [session];
  const { result } = rtl.renderHook(() =>
    useSessionPairing({ sessions, sessionsRef: { current: sessions }, reloadSessions: async () => sessions }),
  );
  await rtl.act(async () => {
    await result.current.handleShowQR('s1');
  });
  rtl.act(() => {
    result.current.selectPairingTab(true);
    result.current.setPhoneNumber('15550000001');
  });
  let first!: Promise<void>;
  let second!: Promise<void>;
  await rtl.act(async () => {
    first = result.current.handleGeneratePairingCode();
    second = result.current.handleGeneratePairingCode();
    await settleQrReply();
  });
  assert.equal(pairingPosts, 1);
  await rtl.act(async () => {
    pending.resolve(new Response(JSON.stringify({ pairingCode: '12345678', status: 'qr_ready' })));
    await Promise.all([first, second]);
  });
  assert.equal(result.current.pairingCode, '12345678');
});

test('calling handleShowQR after unmount does not issue a QR request', async () => {
  let qrCalls = 0;
  mock.method(globalThis, 'fetch', (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/sessions/s1/qr') qrCalls += 1;
    return Promise.resolve(qrReply('LATE'));
  });
  const sessions = [session];
  const { result, unmount } = rtl.renderHook(() =>
    useSessionPairing({ sessions, sessionsRef: { current: sessions }, reloadSessions: async () => sessions }),
  );
  unmount();
  await result.current.handleShowQR('s1');
  assert.equal(qrCalls, 0);
});

for (const [error, reason] of [
  [new DOMException('The gateway did not answer in time', 'TimeoutError'), 'toast.requestTimeout'],
  [new TypeError('Failed to fetch'), 'toast.connectionLost.message'],
] as const) {
  test(`a pairing code request that fails with "${error.message}" shows the reason in the chosen language`, async () => {
    mock.method(globalThis, 'fetch', (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'POST' ? Promise.reject(error) : Promise.resolve(qrReply('FIRST')),
    );
    const sessions = [session];
    const { result } = rtl.renderHook(() =>
      useSessionPairing({ sessions, sessionsRef: { current: sessions }, reloadSessions: async () => sessions }),
    );
    await rtl.act(async () => {
      await result.current.handleShowQR('s1');
    });
    rtl.act(() => {
      result.current.selectPairingTab(true);
      result.current.setPhoneNumber('15550000001');
    });
    await rtl.act(async () => {
      await result.current.handleGeneratePairingCode();
    });
    const { default: i18n } = await import('../i18n/index.ts');
    assert.equal(result.current.pairingError, i18n.t(reason));
  });
}
