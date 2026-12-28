/**
 * The compiled adapter over the library's REAL socket, which dials a local server that never answers the handshake, with
 * stanzas handed to the socket's own handlers. Only the Signal encryption is replaced: an `enc` node carries its message
 * in the clear. For what the library does between a stanza and its events, which ./baileys-session.mjs leaves out.
 *
 * Runs over dist/, so it needs `npm run build` first. No WhatsApp account, no traffic beyond the loopback.
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FakeChatStateStore, lib, memoryMessageStore, quiet, until } from './baileys-session.mjs';

const require = createRequire(import.meta.url);
const { writeRandomPadMax16 } = await import('@whiskeysockets/baileys/lib/Utils/generics.js');
const { makeLibSignalRepository } = await import('@whiskeysockets/baileys/lib/Signal/libsignal.js');
const { BaileysAdapter } = require('../../../dist/engine/adapters/baileys.adapter.js');
const { WebSocketServer } = require('ws');

const ME = '6280000000000:3@s.whatsapp.net';
const MY_LID = '99999999999999:3@lid';

/** An incoming `<message>` stanza carrying `message`. */
export function messageNode(attrs, message, extra = []) {
  const bytes = lib.proto.Message.encode(lib.proto.Message.fromObject(message)).finish();
  return {
    tag: 'message',
    attrs: { type: 'text', t: String(Math.floor(Date.now() / 1000)), notify: 'Bob', ...attrs },
    content: [
      { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(writeRandomPadMax16(bytes)) },
      ...extra,
    ],
  };
}

/**
 * Starts a linked session. `from` is a session returned earlier: this one opens its auth folder and stores, as the same
 * session does after a restart. `callbacks` are engine callbacks besides the ones collected here.
 */
export async function startSocketSession(t, from, callbacks = {}) {
  const authDir = from?.authDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-socket-'));
  const stops = from?.stops ?? [];
  if (!from) {
    t.after(async () => {
      for (const stop of stops) await stop(true);
      fs.rmSync(authDir, { recursive: true, force: true });
    });
  }
  const messageStore = from?.messageStore ?? memoryMessageStore();
  const chatStateStore = from?.chatStateStore ?? new FakeChatStateStore();
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.on('listening', resolve));

  const adapter = new BaileysAdapter({ sessionId: 's1', dbSessionId: 'db-s1', authDir, messageStore, chatStateStore });
  if (!from) {
    const details = lib.proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1_700_000_000, keyIndex: 1 }).finish();
    fs.mkdirSync(adapter.authPath, { recursive: true });
    fs.writeFileSync(
      path.join(adapter.authPath, 'creds.json'),
      JSON.stringify(
        {
          ...lib.initAuthCreds(),
          me: { id: ME, lid: MY_LID, name: 'Gateway' },
          account: { details },
          accountSyncCounter: 1,
        },
        lib.BufferJSON.replacer,
      ),
    );
  }

  let sock;
  const written = [];
  let cachedRoster = [{ id: '11111111111111@lid' }];
  adapter.lifecycle.lib = {
    ...lib,
    default: config => {
      sock = lib.default({
        ...config,
        waWebSocketUrl: `ws://127.0.0.1:${server.address().port}`,
        // The library writes the text of each stanza it sends to its trace log.
        logger: {
          ...quiet,
          level: 'trace',
          trace: entry => {
            if (entry?.msg === 'xml send') written.push(entry.xml);
          },
        },
        // Everyone has one device and a group one other member, so a send asks for neither.
        userDevicesCache: {
          // 7.3.1 keys device rosters by full normalized JID, not just the digits.
          mget: keys => Object.fromEntries(keys.map(key => {
            const jid = lib.jidDecode(key);
            return [key, [{ user: jid.user, server: jid.server, device: 0 }]];
          })),
          mset: () => undefined,
        },
        cachedGroupMetadata: async id => ({ id, participants: cachedRoster, addressingMode: 'lid' }),
        connectTimeoutMs: 10_000,
        // Nothing answers a query here, and one left waiting would hold the process until it times out.
        defaultQueryTimeoutMs: 500,
        makeSignalRepository: (auth, logger) =>
          Object.assign(
            makeLibSignalRepository(auth, logger, async () => []),
            {
              decryptMessage: async ({ ciphertext }) => ciphertext,
              encryptMessage: async ({ data }) => ({ type: 'msg', ciphertext: data }),
              encryptGroupMessage: async ({ data }) => ({ ciphertext: data, senderKeyDistributionMessage: data }),
              validateSession: async () => ({ exists: true }),
              migrateSession: async () => ({ migrated: 0 }),
            },
          ),
      });
      return Object.assign(sock, {
        groupFetchAllParticipating: async () => ({}),
        resyncAppState: async () => undefined,
      });
    },
  };

  const received = [];
  const answers = [];
  const calls = [];
  await adapter.initialize({
    onMessage: message => received.push(message),
    onEventResponse: response => answers.push(response.responseMessageId),
    onCall: call => calls.push(call),
    ...callbacks,
  });
  await until(() => sock?.ws?.isOpen, 'the socket to open');
  sock.ev.flush();
  sock.ev.emit('connection.update', { connection: 'open' });

  let stopped = false;
  const stop = async testOver => {
    if (stopped) return;
    stopped = true;
    // A stop leaves the timers of the library's waits running, the longest for five minutes; a broken connection does not.
    if (testOver) sock.ws.emit('error', new Error('the test is over'));
    await adapter.destroy();
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
  };
  stops.push(stop);

  /** Hands a stanza to the socket, as it does with one it received. */
  const inject = node => sock.ws.emit(`CB:${node.tag}`, node);
  /** Hands the socket the server's answer to the message it sent under `id`, which it raises by that id first. */
  const acknowledge = (id, attrs = {}) => {
    const node = { tag: 'ack', attrs: { class: 'message', id, ...attrs } };
    sock.ws.emit(`TAG:${id}`, node);
    sock.ws.emit('CB:ack,class:message', node);
  };
  /** Waits for `condition`, letting go of what the library's event buffer holds meanwhile. */
  const settled = (condition, what) =>
    until(() => {
      sock.ev.flush();
      return condition();
    }, what);

  return {
    adapter,
    sock,
    received,
    answers,
    calls,
    written,
    setCachedRoster: jids => { cachedRoster = jids.map(id => ({ id })); },
    inject,
    acknowledge,
    settled,
    stop,
    stops,
    authDir,
    messageStore,
    chatStateStore,
  };
}
