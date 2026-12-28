// A change that got no answer in time can have been made: a second press then stored a rule or a webhook twice, or was
// told that what it deletes does not exist, over a list that still showed the state from before the first.
import '../test-helpers/register-hooks.ts';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery, type UseMutationResult } from '@tanstack/react-query';

type Hooks = typeof import('./queries.ts');

let rtl: typeof import('@testing-library/react');
let hooks: Hooks;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  globalThis.fetch = (() =>
    Promise.reject(new DOMException('The gateway did not answer in time', 'TimeoutError'))) as typeof fetch;
  rtl = await import('@testing-library/react');
  hooks = await import('./queries.ts');
});

const inSession = { sessionId: 's1', id: 'x', instanceId: 'x', data: {}, body: {} };
/** Each mutation with the list it changes; those of a plugin's instances take the plugin. */
const CASES: Array<[hook: keyof Hooks, list: (keys: Hooks['queryKeys']) => readonly unknown[], variables?: unknown]> = [
  ['useStopSessionMutation', keys => keys.sessions, 's1'],
  ['useCreateWebhookMutation', keys => keys.webhooks],
  ['useUpdateWebhookMutation', keys => keys.webhooks],
  ['useDeleteWebhookMutation', keys => keys.webhooks],
  ['useCreateTemplateMutation', keys => keys.templates('s1')],
  ['useUpdateTemplateMutation', keys => keys.templates('s1')],
  ['useDeleteTemplateMutation', keys => keys.templates('s1')],
  ['useCreateAutomationRuleMutation', keys => keys.automationRules('s1')],
  ['useUpdateAutomationRuleMutation', keys => keys.automationRules('s1')],
  ['useDeleteAutomationRuleMutation', keys => keys.automationRules('s1')],
  ['useCreateApiKeyMutation', keys => keys.apiKeys],
  ['useUpdateApiKeyMutation', keys => keys.apiKeys],
  ['useDeleteApiKeyMutation', keys => keys.apiKeys, 'x'],
  ['useRevokeApiKeyMutation', keys => keys.apiKeys, 'x'],
  ['useCreateInstanceMutation', keys => keys.pluginInstances('p1')],
  ['useRegenerateInstanceSecretMutation', keys => keys.pluginInstances('p1'), 'x'],
  ['useUpdateInstanceMutation', keys => keys.pluginInstances('p1')],
  ['useDeleteInstanceMutation', keys => keys.pluginInstances('p1'), 'x'],
];

test('every change has its list read again when no answer to it came', async () => {
  const mutations = Object.keys(hooks).filter(name => /^use.*Mutation$/.test(name));
  assert.deepEqual(CASES.map(([name]) => name).sort(), mutations.sort(), 'a mutation is missing here');
  const stale: string[] = [];
  for (const [name, list, variables = inSession] of CASES) {
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: 1_000 }, mutations: { gcTime: 1_000 } } });
    const key = list(hooks.queryKeys);
    client.setQueryData(key, []);
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const useIt = hooks[name] as unknown as (pluginId: string) => UseMutationResult<unknown, Error, unknown>;
    const { result, unmount } = rtl.renderHook(() => useIt('p1'), { wrapper });
    await rtl.act(() => assert.rejects(result.current.mutateAsync(variables), /did not answer in time/));
    if (!client.getQueryState(key)?.isInvalidated) stale.push(name);
    unmount();
    client.clear();
  }
  assert.deepEqual(stale, []);
});

// The read was sent before the change, and the library takes its landing for the one asked for after it.
test('every change made while its list is first read is in the list once that landed', async () => {
  const missed: string[] = [];
  for (const [name, list, variables = inSession] of CASES) {
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: 1_000 }, mutations: { gcTime: 1_000 } } });
    let rows = ['before'];
    const out: Array<() => void> = [];
    const queryFn = () => {
      const asked = rows;
      return new Promise<string[]>(resolve => out.push(() => resolve(asked)));
    };
    const queryKey = list(hooks.queryKeys);
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const useIt = hooks[name] as unknown as (pluginId: string) => UseMutationResult<unknown, Error, unknown>;
    const { result, unmount } = rtl.renderHook(
      () => {
        useQuery({ queryKey, queryFn, staleTime: 30_000 });
        return useIt('p1');
      },
      { wrapper },
    );
    rows = ['after'];
    await rtl.act(() => assert.rejects(result.current.mutateAsync(variables), /did not answer in time/));
    while (out.length) {
      await rtl.act(async () => {
        out.shift()!();
        await new Promise(resolve => setTimeout(resolve));
      });
    }
    // Read from the cache: the page is told of it a moment later, how much later is up to the machine.
    if (client.getQueryData<string[]>(queryKey)?.[0] !== 'after') missed.push(name);
    unmount();
    client.clear();
  }
  assert.deepEqual(missed, []);
});
