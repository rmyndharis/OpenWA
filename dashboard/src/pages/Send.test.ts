// Render smoke tests for the Fonnte-style Send page (same jsdom + recorded-fetch harness as
// Sessions.test.ts). The cases pin the three behaviours most likely to regress silently: the
// Fonnte field order, the exact unified-send payload built from pipe input, and the scheduled
// batch reschedule wire call.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Session } from '../services/api';
import type { installJsdomGlobals as installJsdomGlobalsFn } from '../test-helpers/jsdom.ts';

const SESSIONS: Session[] = [
  {
    id: 'sess-1',
    name: 'Main Device',
    status: 'ready',
    engineLoaded: true,
    phone: '628111111111',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'sess-2',
    name: 'Backup Device',
    status: 'disconnected',
    engineLoaded: false,
    phone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'sess-3',
    name: 'Third Device',
    status: 'ready',
    engineLoaded: true,
    phone: '6282222222222',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const WA_CONTACTS: Record<string, unknown[]> = {
  'sess-1': [
    { id: '6281234567890@c.us', name: 'Budi WA', number: '6281234567890', isMyContact: true, isBlocked: false },
    { id: '6282198765432@c.us', pushName: 'Siti WA', number: '6282198765432', isMyContact: true, isBlocked: false },
    { id: '6289999999999@c.us', name: 'Stranger WA', number: '6289999999999', isMyContact: false, isBlocked: false },
    { id: '123456@lid', name: 'Lid WA', number: '', isMyContact: true, isBlocked: false },
  ],
  'sess-3': [
    { id: '6283333333333@c.us', name: 'Third Contact', number: '6283333333333', isMyContact: true, isBlocked: false },
  ],
};

const CONTACTS = [
  {
    id: 'contact-1',
    name: 'Budi',
    phone: '6281234567890',
    variables: { var1: 'Jakarta' },
    groupId: 'group-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'contact-2',
    name: 'Sari',
    phone: '6281234567891',
    variables: {},
    groupId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface FetchCall {
  method: string;
  path: string;
  body?: unknown;
}

const fetchCalls: FetchCall[] = [];
const downloads: string[] = [];
// Stage-2 audit controls: transient sessions failure (gate + Retry), a batch-status endpoint
// that always errors (bounded polling), and a failing phonebook-groups query (derived error).
let sessionsFailuresRemaining = 0;
let batchStatusFails = false;
let groupsFail = false;

function resetFetchCalls(): void {
  fetchCalls.length = 0;
  downloads.length = 0;
}

function findFetchCall(method: string, path: string): FetchCall | undefined {
  return fetchCalls.find(call => call.method === method && call.path === path);
}

function installFetchStub(): void {
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const [pathname, queryString = ''] = path.split('?');
    const query = new URLSearchParams(queryString);

    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    fetchCalls.push({ method, path, body });

    if (method === 'GET' && pathname === '/api/sessions') {
      if (sessionsFailuresRemaining > 0) {
        sessionsFailuresRemaining -= 1;
        return Promise.resolve(jsonResponse({ message: 'sessions boom' }, 500));
      }
      return Promise.resolve(jsonResponse(SESSIONS));
    }

    if (method === 'GET' && pathname === '/api/phonebook/groups') {
      if (groupsFail) return Promise.resolve(jsonResponse({ message: 'groups boom' }, 500));
      return Promise.resolve(
        jsonResponse([
          {
            id: 'group-1',
            name: 'VIP',
            contactCount: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]),
      );
    }

    if (method === 'GET' && pathname === '/api/phonebook/contacts') {
      const search = (query.get('search') ?? '').toLowerCase();
      const filtered = CONTACTS.filter(
        contact => !search || contact.name.toLowerCase().includes(search) || contact.phone.includes(search),
      );
      const limit = Number(query.get('limit') ?? filtered.length);
      const offset = Number(query.get('offset') ?? 0);
      return Promise.resolve(jsonResponse({ data: filtered.slice(offset, offset + limit), total: filtered.length }));
    }

    if (method === 'GET' && pathname === '/api/poll-templates') {
      return Promise.resolve(
        jsonResponse([
          {
            id: 'poll-1',
            name: 'Promo Poll',
            message: 'Pilih promo favorit',
            choices: ['Diskon', 'Gratis ongkir'],
            multipleSelect: false,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]),
      );
    }

    if (method === 'GET' && pathname === '/api/recurring-schedules') {
      return Promise.resolve(
        jsonResponse([
          {
            id: 'recurring-1',
            name: 'Weekly Promo',
            period: 'weekly',
            daysOfWeek: [1, 3],
            dayOfMonth: null,
            timeOfDay: '09:00',
            timezone: 'Asia/Jakarta',
            fromDate: null,
            toDate: null,
            enabled: true,
            nextRunAt: '2026-12-07T02:00:00.000Z',
            lastRunAt: null,
            lastBatchIds: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]),
      );
    }

    const templatesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/templates$/);
    if (method === 'GET' && templatesMatch) {
      if (templatesMatch[1] !== 'sess-1') return Promise.resolve(jsonResponse([]));
      return Promise.resolve(
        jsonResponse([
          {
            id: 'template-1',
            sessionId: 'sess-1',
            name: 'Promo Template',
            body: 'Halo {name}',
            header: null,
            footer: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]),
      );
    }

    const groupsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/groups$/);
    if (method === 'GET' && groupsMatch) {
      return Promise.resolve(jsonResponse([{ id: '120363000000000000@g.us', name: 'Grup WA' }]));
    }

    const waContactsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/contacts$/);
    if (method === 'GET' && waContactsMatch) {
      const all = WA_CONTACTS[waContactsMatch[1]] ?? [];
      const limit = Number(query.get('limit') ?? all.length);
      const offset = Number(query.get('offset') ?? 0);
      return Promise.resolve(jsonResponse(all.slice(offset, offset + limit)));
    }

    if (method === 'GET' && pathname === '/api/messages/send/spreadsheet-template') {
      return Promise.resolve(
        new Response(new Uint8Array([80, 75, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        }),
      );
    }

    const batchListMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages\/batch$/);
    if (method === 'GET' && batchListMatch) {
      if (batchListMatch[1] !== 'sess-1') return Promise.resolve(jsonResponse([]));
      return Promise.resolve(
        jsonResponse([
          {
            batchId: 'batch-scheduled-1',
            status: 'scheduled',
            totalMessages: 2,
            progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
            scheduledAt: '2026-12-07T02:00:00.000Z',
            scheduleWindowMinutes: 60,
            createdAt: '2026-12-05T00:00:00.000Z',
            startedAt: null,
            completedAt: null,
          },
        ]),
      );
    }

    if (method === 'POST' && pathname === '/api/messages/send') {
      const withFollowUp = (body as { followUp?: unknown } | undefined)?.followUp !== undefined;
      return Promise.resolve(
        jsonResponse(
          {
            batches: [
              {
                sessionId: 'sess-1',
                batchId: 'batch-1',
                status: 'processing',
                scheduledAt: null,
                targetCount: 1,
              },
            ],
            ...(withFollowUp ? { followUpIds: ['fu-1'] } : {}),
            totalTargets: 1,
          },
          202,
        ),
      );
    }

    if (method === 'GET' && pathname === '/api/sessions/sess-1/messages/batch/batch-1') {
      if (batchStatusFails) return Promise.resolve(jsonResponse({ message: 'status boom' }, 500));
      return Promise.resolve(
        jsonResponse({
          batchId: 'batch-1',
          status: 'completed',
          progress: { total: 1, sent: 1, failed: 0, pending: 0, cancelled: 0 },
          scheduledAt: null,
          scheduleWindowMinutes: 0,
        }),
      );
    }

    const rescheduleMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages\/bulk\/([^/]+)\/reschedule$/);
    if (method === 'POST' && rescheduleMatch) {
      return Promise.resolve(
        jsonResponse({
          batchId: rescheduleMatch[2],
          status: 'scheduled',
          progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
          scheduledAt: (body as { scheduleAt?: string } | undefined)?.scheduleAt ?? null,
          scheduleWindowMinutes: 60,
        }),
      );
    }

    return Promise.resolve(jsonResponse({ message: `unstubbed ${method} ${path}` }, 404));
  };
}

type RTL = typeof import('@testing-library/react');
type RouterModule = typeof import('react-router-dom');
type SendModule = typeof import('./Send.tsx');
type RoleModule = typeof import('../components/RoleProvider.tsx');
type ToastModule = typeof import('../components/Toast.tsx');

let rtl: RTL;
let MemoryRouter: RouterModule['MemoryRouter'];
let Send: SendModule['Send'];
let RoleProvider: RoleModule['RoleProvider'];
let ToastProvider: ToastModule['ToastProvider'];
let installJsdomGlobals: typeof installJsdomGlobalsFn;
let queryClient: QueryClient | undefined;

before(async () => {
  ({ installJsdomGlobals } = await import('../test-helpers/jsdom.ts'));
  await installJsdomGlobals();
  installFetchStub();
  window.localStorage.setItem('openwa_user_role', 'admin');
  // jsdom has no blob URL registry or download navigation; record the anchor instead.
  URL.createObjectURL = () => 'blob:fake';
  URL.revokeObjectURL = () => undefined;
  window.HTMLAnchorElement.prototype.click = function click() {
    downloads.push(this.download);
  };
  await import('../i18n/index.ts');
  rtl = await import('@testing-library/react');
  // Parallel test files share few CPUs in CI-like sandboxes; the default 1s async timeout flakes
  // on first data renders, so give findBy/waitFor more room.
  rtl.configure({ asyncUtilTimeout: 5000 });
  ({ MemoryRouter } = await import('react-router-dom'));
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Send } = await import('./Send.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
  sessionsFailuresRemaining = 0;
  batchStatusFails = false;
  groupsFail = false;
});

function renderSend(route = '/send'): { container: HTMLElement } {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  return rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        RoleProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(MemoryRouter, { initialEntries: [route] }, createElement(Send)),
        ),
      ),
    ),
  );
}

test('renders the Fonnte field order plus scheduled and recurring tables', async () => {
  const { screen } = rtl;
  resetFetchCalls();
  const { container } = renderSend();

  await screen.findByText('Select Target');
  const labels = [...container.querySelectorAll('.send-label')].map(element => element.textContent?.trim());
  assert.deepEqual(labels.slice(0, 10), [
    'Device',
    'Select Target',
    'Delay',
    'Delay To',
    'Attachment (optional)',
    'Limitation',
    'Type Schedule',
    'Message Source',
    'Recurring',
    'Follow Up',
  ]);

  await screen.findByText('batch-sc');
  await screen.findByText('Weekly Promo');
  await screen.findByText(/Weekly on Monday, Wednesday at 09:00/);
});

test('sending pipe input posts the unified-send payload and polls the batch to completion', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.click(screen.getByRole('button', { name: /Select device/ }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Main Device/ }));

  fireEvent.change(screen.getByPlaceholderText(/1 number per line/), {
    target: { value: '081234567890|Budi|Jakarta' },
  });
  fireEvent.change(screen.getByPlaceholderText('Type your message...'), {
    target: { value: 'Halo {name}' },
  });
  fireEvent.click(screen.getByRole('button', { name: /^Send$/ }));

  await waitFor(() => {
    const call = findFetchCall('POST', '/api/messages/send');
    assert.ok(call, 'expected POST /api/messages/send');
    const body = call!.body as Record<string, unknown>;
    assert.deepEqual(body.sessionIds, ['sess-1']);
    assert.equal(body.targetSource, 'input');
    assert.deepEqual(body.targets, [{ phone: '081234567890', name: 'Budi', variables: { var1: 'Jakarta' } }]);
    assert.equal(body.countryCode, '62');
    assert.equal(body.delayMs, 10000);
    assert.deepEqual(body.message, { source: 'input', text: 'Halo {name}' });
    assert.equal(body.simulateTyping, true); // typing always on (anti-ban)
  });

  await screen.findByText('Completed');
});

test('adding buttons posts them with the input message and caps at three', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.click(screen.getByRole('button', { name: /Select device/ }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Main Device/ }));

  fireEvent.change(screen.getByPlaceholderText(/1 number per line/), {
    target: { value: '081234567890|Budi|Jakarta' },
  });
  fireEvent.change(screen.getByPlaceholderText('Type your message...'), {
    target: { value: 'Halo {{name}}, lanjut?' },
  });

  fireEvent.click(screen.getByRole('button', { name: /Add button/ }));
  fireEvent.change(screen.getByLabelText('Button 1'), { target: { value: 'Ya, lanjut' } });
  fireEvent.click(screen.getByRole('button', { name: /Add button/ }));
  fireEvent.change(screen.getByLabelText('Button 2'), { target: { value: 'Tidak' } });
  fireEvent.change(screen.getByPlaceholderText('Small text under the message'), { target: { value: '— Tim' } });

  // Third button is allowed; a fourth is not offered.
  fireEvent.click(screen.getByRole('button', { name: /Add button/ }));
  fireEvent.change(screen.getByLabelText('Button 3'), { target: { value: 'Nanti' } });
  assert.equal(screen.queryByRole('button', { name: /Add button/ }), null);

  fireEvent.click(screen.getByRole('button', { name: /^Send$/ }));

  await waitFor(() => {
    const call = findFetchCall('POST', '/api/messages/send');
    assert.ok(call, 'expected POST /api/messages/send');
    const body = call!.body as Record<string, unknown>;
    assert.deepEqual(body.message, {
      source: 'input',
      text: 'Halo {{name}}, lanjut?',
      buttons: [{ text: 'Ya, lanjut' }, { text: 'Tidak' }, { text: 'Nanti' }],
      footer: '— Tim',
    });
    assert.equal(body.file, undefined);
  });
});

test('rescheduling a scheduled batch posts the new ISO start time', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  renderSend();

  const batchCell = await screen.findByText('batch-sc');
  const row = batchCell.closest('tr') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Reschedule' }));
  fireEvent.change(within(row).getByLabelText(/Reschedule batch-scheduled-1/), {
    target: { value: '2027-01-08T09:00' },
  });
  fireEvent.click(within(row).getByRole('button', { name: 'Save' }));

  await waitFor(() => {
    const call = findFetchCall('POST', '/api/sessions/sess-1/messages/bulk/batch-scheduled-1/reschedule');
    assert.ok(call, 'expected a reschedule POST');
    assert.deepEqual(call!.body, { scheduleAt: new Date('2027-01-08T09:00').toISOString() });
  });
});

test('enabling Follow Up posts the followUp attachment and reports the created follow ups', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.click(screen.getByRole('button', { name: /Select device/ }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Main Device/ }));
  fireEvent.change(screen.getByPlaceholderText(/1 number per line/), {
    target: { value: '081234567890|Budi' },
  });
  fireEvent.change(screen.getByPlaceholderText('Type your message...'), {
    target: { value: 'Halo {name}' },
  });

  const followUpGroup = screen.getByRole('radiogroup', { name: 'Follow Up' });
  fireEvent.click(within(followUpGroup).getByRole('radio', { name: 'On' }));
  fireEvent.change(screen.getByLabelText('Delay (hours)'), { target: { value: '2.5' } });
  fireEvent.change(screen.getByLabelText('Follow-up message'), { target: { value: 'Sudah dicek promonya?' } });

  fireEvent.click(screen.getByRole('button', { name: /^Send$/ }));

  await waitFor(() => {
    const call = findFetchCall('POST', '/api/messages/send');
    assert.ok(call, 'expected POST /api/messages/send');
    const body = call!.body as Record<string, unknown>;
    assert.deepEqual(body.followUp, { delayHours: 2.5, message: 'Sudah dicek promonya?' });
  });

  await screen.findByText(/1 follow-up\(s\) created/);
  assert.ok(screen.getByRole('link', { name: 'View follow ups' }));
});

test('WhatsApp contacts source is bound to the chosen session and switching clears the selection', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.change(screen.getByLabelText('Select Target'), { target: { value: 'waContacts' } });

  // Only sess-1 address-book contacts with a dialable number appear; the panel names its session.
  await screen.findByText('Budi WA');
  screen.getByText('WhatsApp contacts — Main Device');
  assert.equal(screen.queryByText('Stranger WA'), null);
  assert.equal(screen.queryByText('Lid WA'), null);
  assert.equal(screen.queryByText('Third Contact'), null);

  fireEvent.click(screen.getByRole('checkbox', { name: /Budi WA/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /Siti WA/ }));
  await screen.findByText('2 contact(s) selected');

  // Switching the source session reloads that session's contacts only and clears prior picks.
  fireEvent.change(screen.getByLabelText('Session'), { target: { value: 'sess-3' } });
  await screen.findByText('Third Contact');
  screen.getByText('WhatsApp contacts — Third Device');
  assert.equal(screen.queryByText('Budi WA'), null);
  await screen.findByText('0 contact(s) selected');

  // Search filters within the current session's list.
  fireEvent.change(screen.getByPlaceholderText('Search WhatsApp contact'), { target: { value: 'zzz' } });
  await screen.findByText('No WhatsApp contacts found for this session');
  fireEvent.change(screen.getByPlaceholderText('Search WhatsApp contact'), { target: { value: '' } });
  await screen.findByText('Third Contact');

  fireEvent.click(screen.getByRole('checkbox', { name: /Third Contact/ }));
  await screen.findByText('1 contact(s) selected');

  fireEvent.click(screen.getByRole('button', { name: /Select device/ }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Main Device/ }));
  fireEvent.change(screen.getByPlaceholderText('Type your message...'), { target: { value: 'Halo {name}' } });
  fireEvent.click(screen.getByRole('button', { name: /^Send$/ }));

  await waitFor(() => {
    const call = findFetchCall('POST', '/api/messages/send');
    assert.ok(call, 'expected POST /api/messages/send');
    const body = call!.body as Record<string, unknown>;
    assert.equal(body.targetSource, 'waContacts');
    assert.deepEqual(body.waContacts, { sessionId: 'sess-3', contactIds: ['6283333333333@c.us'] });
  });
});

test('WhatsApp contacts source shows a clear empty state for a disconnected session', async () => {
  const { screen, fireEvent } = rtl;
  resetFetchCalls();
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.change(screen.getByLabelText('Select Target'), { target: { value: 'waContacts' } });
  await screen.findByText('Budi WA');

  fireEvent.change(screen.getByLabelText('Session'), { target: { value: 'sess-2' } });
  await screen.findByText(/This session is not connected/);
  assert.equal(screen.queryByText('Budi WA'), null);
  // No contacts request is made for a session that is not connected.
  assert.equal(
    fetchCalls.some(call => call.path.startsWith('/api/sessions/sess-2/contacts')),
    false,
  );
});

test('spreadsheet source offers the example template download in XLSX and CSV', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.change(screen.getByLabelText('Select Target'), { target: { value: 'spreadsheet' } });
  await screen.findByText(/Columns: name, phone, var1, var2/);

  fireEvent.click(screen.getByRole('button', { name: /Download example \(XLSX\)/ }));
  await waitFor(() => {
    assert.ok(findFetchCall('GET', '/api/messages/send/spreadsheet-template?format=xlsx'));
    assert.deepEqual(downloads, ['send-spreadsheet-template.xlsx']);
  });

  fireEvent.click(screen.getByRole('button', { name: /Download example \(CSV\)/ }));
  await waitFor(() => {
    assert.ok(findFetchCall('GET', '/api/messages/send/spreadsheet-template?format=csv'));
    assert.deepEqual(downloads, ['send-spreadsheet-template.xlsx', 'send-spreadsheet-template.csv']);
  });
});

test('routes replace Message Tester with Send and the import accepts XLSX', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const appSource = readFileSync(join(here, '..', 'App.tsx'), 'utf8');
  const layoutSource = readFileSync(join(here, '..', 'components', 'Layout.tsx'), 'utf8');
  const sendSource = readFileSync(join(here, 'Send.tsx'), 'utf8');
  const apiSource = readFileSync(join(here, '..', 'services', 'api.ts'), 'utf8');

  assert.ok(appSource.includes('path="send"'));
  assert.ok(appSource.includes('path="message-tester" element={<Navigate to="/send" replace />}'));
  assert.ok(!appSource.includes('MessageTester'));
  assert.ok(layoutSource.includes("to: '/send'"));
  assert.ok(!layoutSource.includes('/message-tester'));
  assert.ok(!appSource.includes('/chats') && !layoutSource.includes('/chats'));
  assert.ok(sendSource.includes('accept=".xlsx,.csv,.txt"'));
  assert.ok(apiSource.includes("'/messages/send'"));
});

test('a failed sessions load shows an error with Retry instead of the no-devices state', async () => {
  const { screen, fireEvent } = rtl;
  resetFetchCalls();
  sessionsFailuresRemaining = 1;
  renderSend();

  await screen.findByText('Could not load sessions.');
  assert.equal(screen.queryByText(/No sessions found/), null, 'the no-devices state showed for a load failure');

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('Select Target');
});

test('batch status polling stops with a message after consecutive status errors', async () => {
  const { screen, fireEvent } = rtl;
  resetFetchCalls();
  batchStatusFails = true;
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.click(screen.getByRole('button', { name: /Select device/ }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Main Device/ }));
  fireEvent.change(screen.getByPlaceholderText(/1 number per line/), {
    target: { value: '081234567890|Budi|Jakarta' },
  });
  fireEvent.change(screen.getByPlaceholderText('Type your message...'), {
    target: { value: 'Halo {name}' },
  });
  fireEvent.click(screen.getByRole('button', { name: /^Send$/ }));

  // Five consecutive error rounds (immediate poll + 2s intervals) must stop the loop and say so.
  await screen.findByText(/Stopped checking batch status: status boom/, undefined, { timeout: 20_000 });
  const statusCalls = () =>
    fetchCalls.filter(call => call.method === 'GET' && call.path.includes('/messages/batch/batch-1')).length;
  assert.equal(statusCalls(), 5, 'polling did not stop after five error rounds');

  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(statusCalls(), 5, 'polling resumed after the error stop');
});

test('a failed groups query shows a retryable error in the group target instead of an empty list', async () => {
  const { screen, fireEvent } = rtl;
  resetFetchCalls();
  groupsFail = true;
  renderSend();

  await screen.findByText('Select Target');
  fireEvent.change(screen.getByLabelText(/Select Target/), { target: { value: 'group' } });

  await screen.findByText('Could not load this data.');
  groupsFail = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

  await screen.findByRole('option', { name: /VIP/ });
});
