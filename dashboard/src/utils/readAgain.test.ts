import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { readAgain } from './readAgain.ts';

const KEY = ['webhooks'];
const moment = () => new Promise(resolve => setTimeout(resolve, 5));

/** A list whose reads are answered by hand, with the rows of when they were asked for. */
function openList() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000, staleTime: 30_000 } } });
  const list = { rows: ['old'] };
  const reads: Array<{ land: () => void; fail: () => void }> = [];
  const observer = new QueryObserver(client, {
    queryKey: KEY,
    queryFn: () => {
      const asked = list.rows;
      return new Promise<string[]>((resolve, reject) =>
        reads.push({ land: () => resolve(asked), fail: () => reject(new Error('refused')) }),
      );
    },
  });
  const close = observer.subscribe(() => undefined);
  return { client, list, reads, close, shown: () => client.getQueryData<string[]>(KEY) };
}

test('several changes made during the first read are due one more read together', async () => {
  const { client, list, reads, close, shown } = openList();
  for (const row of ['one', 'two', 'three']) {
    list.rows = [...list.rows, row];
    void readAgain(client, KEY);
  }
  assert.equal(reads.length, 1, 'a second read was sent beside the first');

  reads[0].land();
  await moment();
  assert.deepEqual(shown(), ['old']);
  assert.equal(reads.length, 2);

  reads[1].land();
  await moment();
  assert.deepEqual(shown(), ['old', 'one', 'two', 'three']);
  assert.equal(reads.length, 2, 'the list was read once more than it had to be');
  assert.equal(client.getQueryState(KEY)?.isInvalidated, false);
  close();
});

test('a list left before its first read landed is read when it is next opened', async () => {
  const { client, reads, close } = openList();
  void readAgain(client, KEY);
  close();
  reads[0].land();
  await moment();
  assert.equal(client.getQueryState(KEY)?.isInvalidated, true);
  assert.equal(reads.length, 1, 'a list nobody looks at was read');
});

test('a list that is there is read at once, and once', async () => {
  const { client, list, reads, close, shown } = openList();
  reads[0].land();
  await moment();
  list.rows = ['new'];
  void readAgain(client, KEY);
  assert.equal(reads.length, 2);
  reads[1].land();
  await moment();
  assert.deepEqual(shown(), ['new']);
  assert.equal(reads.length, 2);
  close();
});

// The gateway records every refusal as a failed authentication.
test('a first read that was refused is not sent again', async () => {
  const { client, reads, close } = openList();
  void readAgain(client, KEY);
  reads[0].fail();
  await moment();
  assert.equal(client.getQueryState(KEY)?.status, 'error');
  assert.equal(reads.length, 1);
  close();
});
