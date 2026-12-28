import '../test-helpers/register-hooks.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TFunction } from 'i18next';

// The key stands for its translation.
const t = ((key: string) => key) as unknown as TFunction;
const LOST = 'toast.connectionLost.message';
const LATE = 'toast.requestTimeout';

test('what a failed request says is worded for the reader, and any other reason is left as it is', async () => {
  const { REQUEST_TIMEOUT_MESSAGE } = await import('../services/api.ts');
  const { wordRequestError } = await import('./timeoutText.ts');
  // The gateway's own answer when it cannot read the catalog.
  const catalog = 'Failed to fetch plugin catalog: Upstream returned HTTP 404';
  const upstream = 'Upstream answered HTTP 502 for the media URL';
  for (const [text, worded] of [
    ['Failed to fetch', LOST],
    ['Failed to fetch (gateway.example.com)', LOST],
    ['NetworkError when attempting to fetch resource.', LOST],
    ['Load failed', LOST],
    ['HTTP 502', LOST],
    ['HTTP 503', LOST],
    [REQUEST_TIMEOUT_MESSAGE, LATE],
    [`Import failed: ${REQUEST_TIMEOUT_MESSAGE}`, `Import failed: ${LATE}`],
    ...['HTTP 504', 'download failed with status 404', upstream, catalog].map(own => [own, own]),
  ]) {
    assert.equal(wordRequestError(text, t), worded, text);
  }
});
