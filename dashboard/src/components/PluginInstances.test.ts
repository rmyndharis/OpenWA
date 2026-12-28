// Render test for the plugin instance manager under the bare `node --test` runner, on the ApiKeys.test.ts
// harness: the edit modal's session scope and the view that shows a freshly minted instance.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

const BASE = '/api/integration/plugins/chatwoot/instances';

const BOUND = {
  id: 'i-1',
  pluginId: 'chatwoot',
  instanceId: 'acct1',
  sessionScope: 'sess-a',
  secret: '***',
  verifyToken: null,
  config: null,
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ingressUrls: [],
};

// The create response is the one place the plaintext secret and an auto-generated verify token appear.
const MINTED = {
  ...BOUND,
  instanceId: 'acct2',
  sessionScope: null,
  secret: 'plain-signing-secret-0123',
  verifyToken: 'auto-verify-token-4567',
};

const calls: { method: string; path: string; body?: unknown }[] = [];
// When set, a create or a secret regenerate answers only once this settles.
let mintGate: Promise<void> | null = null;
// When set, a PATCH update answers only once this settles (and rejects if patchError is set).
let patchGate: Promise<void> | null = null;
let patchError: string | null = null;
// What a request that changes something fails with when it gets no answer: the gateway may have done it or not.
let unanswered: Error | null = null;

function installFetchStub(): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    calls.push({ method, path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (method !== 'GET' && unanswered) return Promise.reject(unanswered);
    if (method === 'GET' && path === BASE) return Promise.resolve(jsonResponse([BOUND]));
    if (method === 'PATCH' && path === `${BASE}/acct1`) {
      return (patchGate ?? Promise.resolve()).then(() =>
        patchError ? jsonResponse({ message: patchError }, 500) : jsonResponse(BOUND),
      );
    }
    if (method === 'POST' && path === BASE) {
      return (mintGate ?? Promise.resolve()).then(() => jsonResponse(MINTED, 201));
    }
    if (method === 'POST' && path === `${BASE}/acct1/regenerate-secret`) {
      return (mintGate ?? Promise.resolve()).then(() => jsonResponse({ ...BOUND, secret: 'regenerated-secret-89ab' }));
    }
    return Promise.resolve(jsonResponse({ message: `unstubbed ${method} ${path}` }, 404));
  }) as typeof fetch;
}

let rtl: typeof import('@testing-library/react');
let PluginInstances: (typeof import('./PluginInstances.tsx'))['PluginInstances'];
let ToastProvider: (typeof import('./Toast.tsx'))['ToastProvider'];
let queryClient: QueryClient | undefined;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  installFetchStub();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ ToastProvider } = await import('./Toast.tsx'));
  ({ PluginInstances } = await import('./PluginInstances.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
  calls.length = 0;
  mintGate = null;
  patchGate = null;
  patchError = null;
  unanswered = null;
});

function renderInstances(onBusyDelta?: (delta: number) => void) {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  return rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ToastProvider, null, createElement(PluginInstances, { pluginId: 'chatwoot', onBusyDelta })),
    ),
  );
}

test('clearing a bound session scope saves the instance for all sessions', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  renderInstances();

  fireEvent.click(await screen.findByTitle('Edit'));
  const scope = (await screen.findByLabelText('Session scope (optional)')) as HTMLInputElement;
  assert.equal(scope.value, 'sess-a');
  fireEvent.change(scope, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(() => {
    const patch = calls.find(c => c.method === 'PATCH');
    assert.ok(patch, 'expected a PATCH');
    assert.equal((patch.body as { sessionScope?: unknown }).sessionScope, null);
  });
});

test('the created view shows an auto-generated verify token with a copy button', async () => {
  const { screen, fireEvent, within } = rtl;
  renderInstances();

  fireEvent.click(await screen.findByRole('button', { name: 'Create instance' }));
  fireEvent.change(screen.getByLabelText('Instance ID'), { target: { value: 'acct2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));

  const dialog = await screen.findByRole('dialog', { name: 'Instance created' });
  const token = within(dialog).getByText('auto-verify-token-4567');
  assert.ok(token.closest('.pi-secret')?.querySelector('button'), 'no copy button next to the verify token');
  within(dialog).getByText('Verify token');
  const create = calls.find(c => c.method === 'POST' && c.path === BASE);
  assert.ok(create, 'expected an instance create request');
  assert.equal((create.body as { secret?: string }).secret, undefined);
});

// A created or regenerated secret is shown once, from the answer to that request, by this component. Its dialog closed
// as the request went out, so an Escape or a click elsewhere could close the plugin dialog around it before the answer
// landed, and the secret was never shown while the old one had already stopped working.
for (const flow of ['create', 'regenerate'] as const) {
  test(`the ${flow} dialog stays until its request answers, then shows the new secret`, async () => {
    const { screen, fireEvent } = rtl;
    let release: () => void = () => {};
    mintGate = new Promise<void>(resolve => (release = resolve));
    renderInstances();

    if (flow === 'create') {
      fireEvent.click(await screen.findByRole('button', { name: 'Create instance' }));
      fireEvent.change(screen.getByLabelText('Instance ID'), { target: { value: 'acct2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    } else {
      fireEvent.click(await screen.findByTitle('Regenerate secret'));
      fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    }
    const title = flow === 'create' ? 'Create instance' : 'Regenerate secret';
    // Once the request is under way the dialog is locked: still open, with Cancel and its close button out of reach.
    await rtl.waitFor(() => {
      const dialog = screen.queryByRole('dialog', { name: title });
      assert.ok(dialog, 'the dialog closed with its request in flight');
      const cancel = rtl.within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Cancel' });
      assert.equal(cancel.disabled, true, 'Cancel is live mid-request');
    });
    assert.equal(
      screen.queryByRole('button', { name: 'Close' }) === null,
      true,
      'the close button is live mid-request',
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    assert.ok(screen.queryByRole('dialog', { name: title }), 'Escape closed the dialog mid-request');

    release();
    await screen.findByText(flow === 'create' ? 'plain-signing-secret-0123' : 'regenerated-secret-89ab');
  });
}

test('invalid instance secrets show the matching localized length guidance', async () => {
  const { default: i18n, supportedLanguages } = await import('../i18n/index.ts');
  const { screen, fireEvent } = rtl;
  const errors = [
    ['ASCII over maximum', 'x'.repeat(513), 'common.fieldTooLong', { max: 512, count: 513 }],
    ['padded astral over maximum', `  ${'\u{1F600}'.repeat(513)}  `, 'common.fieldTooLong', { max: 512, count: 513 }],
    ['presentation over maximum', '\u2764\uFE0F'.repeat(513), 'common.fieldTooLong', { max: 512, count: 513 }],
    ['ASCII below minimum', 'x'.repeat(15), 'plugins.instances.errors.invalidSecret', undefined],
    ['astral below minimum', '\u{1F600}'.repeat(8), 'plugins.instances.errors.invalidSecret', undefined],
  ] as const;

  try {
    for (const language of supportedLanguages) {
      await i18n.changeLanguage(language);
      renderInstances();
      fireEvent.click(await screen.findByRole('button', { name: i18n.t('plugins.instances.create') }));
      fireEvent.change(screen.getByLabelText(i18n.t('plugins.instances.form.instanceId')), {
        target: { value: 'acct2' },
      });
      const secret = screen.getByLabelText(i18n.t('plugins.instances.form.secret'));
      for (const [label, value, key, options] of errors) {
        fireEvent.change(secret, { target: { value } });
        fireEvent.click(screen.getByRole('button', { name: i18n.t('common.create') }));
        const expected = i18n.t(key, options ?? {});
        assert.equal(screen.getByText(expected).textContent, expected, `${language}: ${label}`);
        if (key === 'common.fieldTooLong') {
          assert.match(expected, /512/, language);
          assert.match(expected, /513/, language);
          assert.doesNotMatch(expected, /\{\{|\}\}/, language);
        }
        assert.equal(
          calls.some(c => c.method === 'POST' && c.path === BASE),
          false,
          `${language}: ${label}`,
        );
      }
      rtl.cleanup();
      queryClient?.clear();
      calls.length = 0;
    }
  } finally {
    rtl.cleanup();
    queryClient?.clear();
    await i18n.changeLanguage('en');
  }
});

test('the edit modal locks Close, Cancel, Escape, and inputs while an update is pending', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  let release: () => void = () => {};
  patchGate = new Promise<void>(resolve => (release = resolve));
  renderInstances();

  fireEvent.click(await screen.findByTitle('Edit'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Session scope (optional)'), { target: { value: 'sess-b' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

  await waitFor(() => {
    assert.equal(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled, true);
  });
  assert.equal(
    within(dialog).queryByRole('button', { name: 'Close' }) === null,
    true,
    'close button must hide while saving',
  );
  assert.equal((within(dialog).getByLabelText('Session scope (optional)') as HTMLInputElement).disabled, true);
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.ok(screen.queryByRole('dialog'), 'Escape must not close the edit modal while saving');

  release();
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
});

test('a failed edit keeps the modal open with the server error and re-enables Cancel', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  patchError = 'Update rejected by gateway';
  renderInstances();

  fireEvent.click(await screen.findByTitle('Edit'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

  await within(dialog).findByText('Update rejected by gateway');
  assert.equal(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled, false);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
});

// Pressing the button again on a create that did go through says that the ID is taken.
test('the create and edit dialogs say in the chosen language why a change got no answer', async () => {
  const { default: i18n } = await import('../i18n/index.ts');
  const { screen, fireEvent, within } = rtl;
  const late = new DOMException('The gateway did not answer in time', 'TimeoutError');
  const lost = new TypeError('Failed to fetch');
  await i18n.changeLanguage('de');
  try {
    for (const [open, submit, error, reason] of [
      ['plugins.instances.create', 'common.create', late, 'toast.requestTimeout'],
      ['plugins.instances.actions.edit', 'common.save', late, 'toast.requestTimeout'],
      ['plugins.instances.create', 'common.create', lost, 'toast.connectionLost.message'],
      ['plugins.instances.actions.edit', 'common.save', lost, 'toast.connectionLost.message'],
    ] as const) {
      unanswered = error;
      renderInstances();
      fireEvent.click(await screen.findByRole('button', { name: i18n.t(open) }));
      const dialog = await screen.findByRole('dialog');
      const id = within(dialog).queryByLabelText(i18n.t('plugins.instances.form.instanceId'));
      if (id) fireEvent.change(id, { target: { value: 'acct2' } });
      fireEvent.click(within(dialog).getByRole('button', { name: i18n.t(submit) }));

      await within(dialog).findByText(i18n.t(reason));
      rtl.cleanup();
    }
  } finally {
    await i18n.changeLanguage('en');
  }
});

test('an in-flight row toggle disables all sibling row action buttons and Create until it settles', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  let releaseToggle!: () => void;
  patchGate = new Promise<void>(resolve => {
    releaseToggle = resolve;
  });
  renderInstances();

  const toggleBtn = (await screen.findByTitle('Disable')) as HTMLButtonElement;
  const regenBtn = screen.getByTitle('Regenerate secret') as HTMLButtonElement;
  const editBtn = screen.getByTitle('Edit') as HTMLButtonElement;
  const deleteBtn = screen.getByTitle('Delete') as HTMLButtonElement;
  const createBtn = screen.getByRole('button', { name: 'Create instance' }) as HTMLButtonElement;

  fireEvent.click(toggleBtn);

  await waitFor(() => {
    assert.equal(toggleBtn.disabled, true);
    assert.equal(regenBtn.disabled, true);
    assert.equal(editBtn.disabled, true);
    assert.equal(deleteBtn.disabled, true);
    assert.equal(createBtn.disabled, true);
  });

  // Clicking Edit while toggle is pending must not open a concurrent dialog.
  fireEvent.click(editBtn);
  assert.equal(screen.queryByRole('dialog'), null);

  releaseToggle();
  await waitFor(() => {
    assert.equal(toggleBtn.disabled, false);
    assert.equal(regenBtn.disabled, false);
    assert.equal(editBtn.disabled, false);
    assert.equal(deleteBtn.disabled, false);
    assert.equal(createBtn.disabled, false);
  });
});

test('row toggle disables the power button while pending and blocks duplicate rapid clicks', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  let releaseToggle!: () => void;
  patchGate = new Promise<void>(resolve => {
    releaseToggle = resolve;
  });
  renderInstances();

  const toggleBtn = (await screen.findByTitle('Disable')) as HTMLButtonElement;
  assert.equal(toggleBtn.disabled, false);

  // Rapid double-click before React re-renders must issue only one PATCH.
  rtl.act(() => {
    fireEvent.click(toggleBtn);
    fireEvent.click(toggleBtn);
  });
  await waitFor(() => assert.equal(toggleBtn.disabled, true));
  fireEvent.click(toggleBtn);

  const patchCalls = calls.filter(c => c.method === 'PATCH' && c.path === `${BASE}/acct1`);
  assert.equal(patchCalls.length, 1, 'duplicate toggle clicks while pending must be ignored');

  releaseToggle();
  await waitFor(() => assert.equal(toggleBtn.disabled, false));
});

test('rapid double-click on Regenerate Secret fires only one API call and disables row actions while pending', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  let releaseMint!: () => void;
  mintGate = new Promise<void>(resolve => {
    releaseMint = resolve;
  });
  const deltas: number[] = [];
  renderInstances(delta => deltas.push(delta));

  fireEvent.click(await screen.findByTitle('Regenerate secret'));
  const dialog = await screen.findByRole('dialog', { name: 'Regenerate secret' });
  const confirmBtn = within(dialog).getByRole('button', { name: 'Regenerate' }) as HTMLButtonElement;

  rtl.act(() => {
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
  });

  await waitFor(() => assert.equal(confirmBtn.disabled, true));
  assert.equal((screen.getByTitle('Disable') as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByTitle('Edit') as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByTitle('Delete') as HTMLButtonElement).disabled, true);

  const regenCalls = calls.filter(c => c.method === 'POST' && c.path === `${BASE}/acct1/regenerate-secret`);
  assert.equal(regenCalls.length, 1, 'rapid double-click on Regenerate Secret must fire only one request');
  assert.deepEqual(deltas, [1]);

  releaseMint();
  await screen.findByText('regenerated-secret-89ab');
  assert.deepEqual(deltas, [1, -1]);
});

test('rapid double-click on Create fires only one API call and balances onBusyDelta on unmount', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  let releaseMint!: () => void;
  mintGate = new Promise<void>(resolve => {
    releaseMint = resolve;
  });
  const deltas: number[] = [];
  const view = renderInstances(delta => deltas.push(delta));

  fireEvent.click(await screen.findByRole('button', { name: 'Create instance' }));
  const dialog = await screen.findByRole('dialog', { name: 'Create instance' });
  fireEvent.change(within(dialog).getByLabelText('Instance ID'), { target: { value: 'acct2' } });
  const createBtn = within(dialog).getByRole('button', { name: 'Create' }) as HTMLButtonElement;

  rtl.act(() => {
    fireEvent.click(createBtn);
    fireEvent.click(createBtn);
  });

  await waitFor(() => assert.equal(createBtn.disabled, true));
  const createCalls = calls.filter(c => c.method === 'POST' && c.path === BASE);
  assert.equal(createCalls.length, 1, 'rapid double-click on Create must fire only one request');
  assert.deepEqual(deltas, [1]);

  // Unmounting mid-flight must balance the busy delta immediately and not double-decrement when settled later.
  view.unmount();
  assert.deepEqual(deltas, [1, -1]);

  releaseMint();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(deltas, [1, -1]);
});

test('the one-time minted secret modal ignores Escape and backdrop clicks and closes only via its explicit Close button', async () => {
  const { screen, fireEvent, within } = rtl;
  renderInstances();

  fireEvent.click(await screen.findByRole('button', { name: 'Create instance' }));
  fireEvent.change(screen.getByLabelText('Instance ID'), { target: { value: 'acct2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));

  const dialog = await screen.findByRole('dialog', { name: 'Instance created' });
  within(dialog).getByText('plain-signing-secret-0123');
  // Header close button is hidden; only the explicit footer Close button exists.
  const closeButtons = within(dialog).getAllByRole('button', { name: 'Close' });
  assert.equal(closeButtons.length, 1);

  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.mouseDown(document.querySelector('.modal-overlay') as HTMLElement);
  assert.ok(screen.queryByRole('dialog', { name: 'Instance created' }), 'minted secret modal dismissed prematurely');

  fireEvent.click(closeButtons[0]);
  assert.equal(screen.queryByRole('dialog', { name: 'Instance created' }) === null, true);
});
