import '../test-helpers/register-hooks.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
test('health and worker status are independent, preview precedes approval', async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const rtl = await import('@testing-library/react');
  const { Operations } = await import('./Operations.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const paths: string[] = [];
  globalThis.fetch = async input => {
    const path = String(input);
    paths.push(path);
    if (path.endsWith('/local'))
      return Response.json({
        outbox: true,
        at: Date.now(),
        rss: 211,
        engineReady: 0,
        container: null,
        limit: null,
        pressure: 'normal',
        cpuPercent: null,
        heap: 77,
        uptime: 100,
        reconnects: 1,
        loops: 0,
        ready: 1,
        stopped: 0,
        attention: 0,
        messages: { delivered: 2, read: 3 },
      });
    if (path.endsWith('/peers')) return Response.json([{ id: 'trust', at: null, rss: null, ready: null }]);
    if (path.endsWith('/workflows'))
      return Response.json({ routes: [{ name: 'buyer', version: 1, workspace: 'office' }], jobs: [], live: false });
    if (path.endsWith('/preview'))
      return Response.json({
        body: 'Sewing report',
        recipient: '••••1234',
        workspace: 'office',
        version: 1,
        confirm: 'mock',
      });
    if (path.endsWith('/approve')) return Response.json({ id: 'pilot' });
    throw Error('Unexpected request');
  };
  try {
    rtl.render(createElement(QueryClientProvider, { client }, createElement(Operations)));
    await rtl.screen.findByText('5 delivered or read');
    await rtl.screen.findByText(/0 ready ·/);
    assert.equal(
      paths.some(p => p.endsWith('peers')),
      false,
    );
    rtl.fireEvent.click(rtl.screen.getByText('Check instances'));
    await rtl.screen.findByText('trust');
    assert.equal(rtl.screen.queryByText('Stop'), null);
    rtl.fireEvent.click(rtl.screen.getByText('Scheduled messages'));
    await rtl.screen.findByText('office / buyer · v1');
    for (const [label, value] of [
      ['Approved route', 'buyer'],
      ['Report reference', 'run1'],
      ['Schedule (IST)', '2027-01-01T12:00'],
      ['Message or Excel summary', 'report'],
    ]) {
      rtl.fireEvent.change(rtl.screen.getByLabelText(label, { exact: false }), { target: { value } });
    }
    rtl.fireEvent.click(rtl.screen.getByText('Preview message'));
    await rtl.screen.findByText('Sewing report');
    assert.equal(
      paths.some(p => p.endsWith('/approve')),
      false,
    );
    rtl.fireEvent.click(rtl.screen.getByText('Approve and schedule'));
    await rtl.screen.findByText('Scheduled job pilot');
  } finally {
    rtl.cleanup();
    client.clear();
  }
});
