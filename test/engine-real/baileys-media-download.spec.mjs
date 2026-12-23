/**
 * How an inbound media download is stopped, through the REAL library's download stream.
 *
 * The adapter stops a download past its deadline or its size cap by aborting the signal it hands downloadMediaMessage
 * and destroying the stream it got back (downloadInboundMediaCapped). Two things in the library make that work: the
 * signal reaches fetch, so a request still waiting for its response is dropped, and the body is joined to the
 * decrypting stream with pipeline, so destroying that stream releases the body and an error the body raises afterwards
 * reaches no one. Until 7.0.2 install-time patches added both; the library carries them itself now.
 *
 * No network: globalThis.fetch is replaced, and the first case hands the request to a local server that never answers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const lib = await import('@whiskeysockets/baileys');
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** An image on WhatsApp's media host. Nothing is decrypted to the end, so any 32 bytes serve as its key. */
const IMAGE = {
  key: { id: 'MEDIA1', remoteJid: '6281111111111@s.whatsapp.net', fromMe: false },
  message: {
    imageMessage: {
      url: 'https://mmg.whatsapp.net/v/t62.7118-24/media.enc',
      directPath: '/v/t62.7118-24/media.enc',
      mediaKey: Buffer.alloc(32, 7).toString('base64'),
      mimetype: 'image/jpeg',
    },
  },
};

/** Resolves `value` after `ms`, without holding the process open. */
const after = (ms, value) => new Promise(resolve => setTimeout(resolve, ms, value).unref());

test('the signal handed to the download reaches fetch, and aborting it rejects the download and drops the request', async t => {
  let received;
  let closed;
  const requestReceived = new Promise(resolve => (received = resolve));
  const requestClosed = new Promise(resolve => (closed = resolve));
  // Takes the request and never answers it: only the signal can end the wait.
  const server = createServer(req => {
    req.on('close', () => closed('closed'));
    received();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const realFetch = globalThis.fetch;
  let init;
  globalThis.fetch = (_url, options) => {
    init = options;
    return realFetch(`http://127.0.0.1:${server.address().port}/media.enc`, options);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });

  const abort = new AbortController();
  const message = lib.proto.WebMessageInfo.fromObject(IMAGE);
  const download = lib.downloadMediaMessage(message, 'stream', { options: { signal: abort.signal } });
  download.catch(() => undefined);
  await requestReceived;

  assert.equal(init?.signal, abort.signal);
  abort.abort();
  // Bounded, so a signal that never reached fetch fails here instead of holding the lane until it times out.
  const outcome = await Promise.race([
    download.then(
      () => 'resolved',
      error => error?.name,
    ),
    after(2_000, 'still waiting'),
  ]);
  assert.equal(outcome, 'AbortError');
  assert.equal(await Promise.race([requestClosed, after(2_000, 'open')]), 'closed');
});

/**
 * Run in a process of its own, so an error nobody listens to ends that process and not the runner: the reader gives up
 * on the stream (the adapter destroys it at its deadline or its size cap), then the connection drops.
 */
const ABANDON = `
const lib = await import('@whiskeysockets/baileys');
let body;
let released = false;
globalThis.fetch = async () =>
  new Response(
    new ReadableStream({
      start(controller) {
        body = controller;
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        released = true;
      },
    }),
  );
const message = lib.proto.WebMessageInfo.fromObject(JSON.parse(process.argv[1]));
const stream = await lib.downloadMediaMessage(message, 'stream', { options: {} });
stream.destroy();
await new Promise(resolve => setTimeout(resolve, 20));
body.error(new TypeError('terminated'));
await new Promise(resolve => setTimeout(resolve, 50));
console.log(JSON.stringify({ released }));
`;

test('a download stream destroyed before its body fails releases the body, and the failure reaches no one', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', ABANDON, JSON.stringify(IMAGE)], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20_000,
  });

  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').pop()), { released: true });
});
