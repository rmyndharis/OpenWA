/**
 * How far a part of the chat history is unpacked, downloaded or inside the message, through the REAL library as
 * scripts/patch-baileys-history-size.js leaves it. The limit is passed in, so nothing here unpacks 256 MB.
 *
 * Needs the install-time patches applied (npm install runs them). No network: globalThis.fetch is replaced.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';

const lib = await import('@whiskeysockets/baileys');
const { HistorySync } = lib.proto;

const LIMIT = 1024 * 1024;
const PEER = '6281111111111@s.whatsapp.net';
const part = pushname => {
  const names = HistorySync.fromObject({ syncType: 'PUSH_NAME', pushnames: [{ id: PEER, pushname }] });
  return deflateSync(HistorySync.encode(names).finish());
};
const NORMAL = part('Alice');
const HUGE = part('a'.repeat(8 * LIMIT));
const DAMAGED = Buffer.from('no history');

const inline = initialHistBootstrapInlinePayload => ({ initialHistBootstrapInlinePayload });

/**
 * The part as a file on WhatsApp's media host. With `onRelease` the file does not end, and `onRelease` is called once
 * the reader lets go of it.
 */
async function downloaded(t, bytes, onRelease) {
  const { encFilePath, mediaKey } = await lib.encryptedStream(bytes, 'md-msg-hist');
  const file = new Uint8Array(await readFile(encFilePath));
  await rm(encFilePath);
  const start = controller => {
    controller.enqueue(file);
    if (!onRelease) controller.close();
  };
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ start, cancel: onRelease })));
  return { directPath: '/v/history.enc', mediaKey };
}

/** Bounded, so what never comes fails here instead of holding the lane. */
const within = promise =>
  Promise.race([promise, new Promise(resolve => setTimeout(resolve, 5_000, 'still waiting').unref())]);
const read = notification =>
  within(lib.downloadAndProcessHistorySyncNotification(notification, {}, undefined, undefined, LIMIT));
const tooLarge = error => error.output?.statusCode === 413;

test('a downloaded part that unpacks past the limit is refused, and its download is let go', async t => {
  assert.ok(HUGE.length < LIMIT / 10);
  let onRelease;
  const released = new Promise(resolve => (onRelease = () => resolve('released')));
  await assert.rejects(read(await downloaded(t, HUGE, onRelease)), tooLarge);
  assert.equal(await within(released), 'released');
});

test('a part inside the message that unpacks past the limit is refused', async () => {
  await assert.rejects(read(inline(HUGE)), tooLarge);
});

test('a part within the limit is read, downloaded and inside the message', async t => {
  for (const notification of [await downloaded(t, NORMAL), inline(NORMAL)]) {
    assert.deepEqual((await read(notification)).contacts, [{ id: PEER, notify: 'Alice' }]);
  }
});

test('a damaged part keeps its own error, downloaded and inside the message', async t => {
  for (const notification of [await downloaded(t, DAMAGED), inline(DAMAGED)]) {
    await assert.rejects(read(notification), { code: 'Z_DATA_ERROR' });
  }
});

test('a caller that names no limit, as the library itself, is given one of 256 MB', () => {
  assert.equal(lib.HISTORY_MAX_INFLATED_BYTES, 256 * 1024 * 1024);
  // The length of a function counts its parameters up to the first with a default.
  assert.equal(lib.downloadHistory.length, 3);
  assert.equal(lib.downloadAndProcessHistorySyncNotification.length, 4);
});
