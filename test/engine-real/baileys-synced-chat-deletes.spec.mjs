// WhatsApp dates every app-state action and keeps a deleted chat as a `deleteChat` action whose message range names the
// newest message it removed. Through the real library's processSyncAction and event buffer, patched by
// scripts/patch-baileys-sync-actions.js, and the compiled adapter:
//  - a deletion of the sync after a link is applied once that sync ends, which Baileys never emits as chats.delete;
//  - every deletion is dated by the newest message it covered, so a message sent after that one re-creates the chat
//    however late it is delivered, and a chat used since (a newer message, or a later change) is left listed;
//  - a chat so re-created keeps the deletion's date as the floor of its messages;
//  - a mute, archive or deletion made before this device was linked is the account's state, never a change, on the
//    sync of a collection that ran after the link's own (its key arrived late, or the wait for it timed out), while a
//    change the event buffer merged with it is still reported.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAT,
  FakeChatStateStore,
  PEER,
  deliver,
  deliverTogether,
  lib,
  listed,
  quiet,
  startSession,
  until,
  wireMessage,
} from './support/baileys-session.mjs';

const LID = '88888888888888@lid';
// The newest message a deletion covered (epoch seconds), and when the deletion was made (epoch ms).
const COVERED = 1_765_000_000;
const DELETED_AT_MS = (COVERED + 100) * 1000;
const LINKED_SEC = 1_765_500_000;

const text = (id, at, chat = PEER) => wireMessage({ id, chat, at, message: { conversation: `text of ${id}` } });

/** An app-state action as the socket decodes it off the wire. */
function action(index, value) {
  const wire = lib.proto.SyncActionValue.encode(lib.proto.SyncActionValue.fromObject(value)).finish();
  return { index, syncAction: lib.proto.SyncActionData.create({ value: lib.proto.SyncActionValue.decode(wire) }) };
}
const deletion = (chat = PEER, at = DELETED_AT_MS) =>
  action(['deleteChat', chat, '1'], {
    timestamp: at,
    deleteChatAction: { messageRange: { lastMessageTimestamp: COVERED } },
  });
const archive = (archived, at, chat = PEER) =>
  action(['archive', chat], { timestamp: at, archiveChatAction: { archived } });
const mute = (at, chat = PEER) =>
  action(['mute', chat], { timestamp: at, muteAction: { muted: true, muteEndTimestamp: -1 } });

/**
 * A resync as the patched library's resyncAppState runs one: buffered, every mutation through the real processSyncAction
 * (the sync after a link with the account settings), and its end reported however it ends. Waits for the flush.
 */
async function resync(sock, mutations, { initial = false } = {}) {
  const settings = initial ? { accountSettings: sock.authState.creds.accountSettings } : undefined;
  await sock.ev.createBufferedFunction(async () => {
    try {
      for (const mutation of mutations) lib.processSyncAction(mutation, sock.ev, sock.user, settings, quiet);
    } finally {
      sock.ev.emit('openwa.sync-actions.done', { initial });
    }
  })();
  await until(() => !sock.ev.isBuffering(), 'the event buffer to flush');
}

async function session(t, options = {}) {
  const events = [];
  const started = await startSession(t, {
    chatStateStore: new FakeChatStateStore(),
    callbacks: { onChatUpdate: event => events.push(event) },
    ...options,
  });
  return { ...started, events };
}

/** The device was linked at LINKED_SEC, as the pairing stores it in the credentials (read on each open). */
function linked(sock) {
  sock.authState.creds.account = { details: lib.proto.ADVDeviceIdentity.encode({ timestamp: LINKED_SEC }).finish() };
  sock.ev.emit('connection.update', { connection: 'open' });
}

for (const [path, initial] of [
  ['the sync after a link', true],
  ['a later sync', false],
]) {
  test(`${path}: a deleted chat is not listed, and a message sent after the newest one it covered re-creates it`, async t => {
    const { adapter, sock } = await session(t);
    await deliver(sock, text('M1', COVERED));
    assert.ok(await listed(adapter), 'the chat is listed before the sync');

    await resync(sock, [deletion()], { initial });

    assert.equal(await listed(adapter), undefined);
    await deliver(sock, text('M0', COVERED - 10));
    assert.equal(await listed(adapter), undefined, 'a message the deletion covered stays deleted');
    // Sent after the covered message, delivered once the deletion is in, long after it was made.
    await deliver(sock, text('M2', COVERED + 30));
    assert.ok(await listed(adapter));
  });

  test(`${path}: a chat that holds a message newer than the deletion covered stays listed`, async t => {
    const { adapter, sock } = await session(t);
    await deliver(sock, text('M2', COVERED + 60));
    await until(() => adapter.sessionStore.lastInboundMessage(CHAT) !== null, 'M2 to be recorded');

    await resync(sock, [deletion()], { initial });

    assert.ok(await listed(adapter));
    assert.equal(adapter.sessionStore.chatDeletedAt(PEER), null);
  });

  test(`${path}: a message that re-creates a deleted chat leaves the deletion's date as the floor of its messages`, async t => {
    const states = new FakeChatStateStore();
    const { adapter, sock } = await session(t, { chatStateStore: states });
    await deliver(sock, text('M1', COVERED));
    await until(() => adapter.sessionStore.lastInboundMessage(CHAT) !== null, 'M1 to be recorded');
    await resync(sock, [deletion()], { initial });
    assert.equal(await listed(adapter), undefined);

    await deliver(sock, text('M2', COVERED + 30));
    await until(
      () => [...states.rows.values()].some(row => row.deletionFloor === COVERED * 1000),
      'the floor of the deleted chat to be kept',
    );

    assert.ok(await listed(adapter));
    assert.equal(adapter.sessionStore.chatDeletedAt(PEER), COVERED * 1000);
  });

  test(`${path}: a deletion naming the lid of a chat whose messages are filed under its phone`, async t => {
    const { adapter, sock } = await session(t);
    sock.ev.emit('lid-mapping.update', { lid: LID, pn: PEER });
    await deliver(sock, text('M1', COVERED));

    await resync(sock, [deletion(LID)], { initial });
    assert.equal(await listed(adapter), undefined);

    // The same chat, used after the deletion: kept.
    await deliver(sock, text('M2', COVERED + 60));
    await resync(sock, [deletion(LID)], { initial });
    assert.ok(await listed(adapter));
  });

  test(`${path}: a deletion that was taken back deletes nothing, and a mute taken back revives nothing`, async t => {
    const { adapter, sock } = await session(t);
    await deliver(sock, text('M1', COVERED));
    const { REMOVE } = lib.proto.SyncdMutation.SyncdOperation;

    await resync(sock, [{ ...deletion(), operation: REMOVE }], { initial });
    assert.ok(await listed(adapter));

    await resync(sock, [deletion(), { ...mute(DELETED_AT_MS + 1000), operation: REMOVE }], { initial });
    assert.equal(await listed(adapter), undefined);
  });

  test(`${path}: an archive made after the deletion, which syncs after it, leaves the chat listed`, async t => {
    const { adapter, sock } = await session(t);
    await deliver(sock, text('M1', COVERED));

    // regular_high (the deletion) syncs ahead of regular_low (the archive).
    await resync(sock, [deletion(), archive(true, DELETED_AT_MS + 1000)], { initial });

    assert.ok(await listed(adapter));
  });
}

test('the sync after a link weighs its deletions at its own end, not at the end of a resync beside it', async t => {
  const { adapter, sock } = await session(t);
  await deliver(sock, text('M1', COVERED));
  const settings = { accountSettings: sock.authState.creds.accountSettings };
  let syncLowCollection;
  const lowCollection = new Promise(resolve => (syncLowCollection = resolve));

  // regular_high (the deletion) syncs, then a resync of another collection ends while the sync after the link still
  // waits on regular_low, which holds an archive made after the deletion.
  const syncAfterLink = sock.ev.createBufferedFunction(async () => {
    try {
      lib.processSyncAction(deletion(), sock.ev, sock.user, settings, quiet);
      await lowCollection;
      lib.processSyncAction(archive(true, DELETED_AT_MS + 1000), sock.ev, sock.user, settings, quiet);
    } finally {
      sock.ev.emit('openwa.sync-actions.done', { initial: true });
    }
  })();
  sock.ev.emit('openwa.sync-actions.done', { initial: false });
  syncLowCollection();
  await syncAfterLink;
  await until(() => !sock.ev.isBuffering(), 'the event buffer to flush');

  assert.ok(await listed(adapter));
});

test('the sync after a link reports no mute or archive its deletions clear', async t => {
  const { adapter, sock, events } = await session(t);
  await deliver(sock, text('M1', COVERED));
  sock.ev.emit('chats.update', [{ id: PEER, muteEndTime: -1, archived: true }]);
  await until(() => events.length === 1, 'the mute and archive to be reported');

  await resync(sock, [deletion()], { initial: true });

  assert.equal(await listed(adapter), undefined);
  assert.deepEqual(events.slice(1), []);
});

test('an API delete is dated by the message it was keyed to', async t => {
  const { adapter, sock } = await session(t, {
    socket: {
      // As appPatch echoes an own write when emitOwnEvents is on: the patch it built, through processSyncAction.
      async chatModify(mod, jid) {
        const patch = lib.chatModificationToAppPatch(mod, jid);
        const value = { ...patch.syncAction, timestamp: Date.now() };
        lib.processSyncAction(action(patch.index, value), this.ev, this.user, undefined, quiet);
      },
    },
  });
  await deliver(sock, text('M1', COVERED));
  await until(() => adapter.sessionStore.lastInboundMessage(CHAT) !== null, 'M1 to be recorded');

  assert.equal(await adapter.deleteChat(CHAT), true);
  assert.equal(await listed(adapter), undefined);
  assert.equal(adapter.sessionStore.chatDeletedAt(PEER), COVERED * 1000);
  await deliver(sock, text('M2', COVERED + 1));
  assert.ok(await listed(adapter));
});

test('a later sync of a collection takes a mute and archive made before the link as the account state', async t => {
  const { adapter, sock, events } = await session(t);
  linked(sock);
  await deliver(sock, text('M1', COVERED));

  await resync(sock, [mute((LINKED_SEC - 60) * 1000), archive(true, (LINKED_SEC - 60) * 1000)]);

  assert.deepEqual(events, []);
  assert.deepEqual((({ muted, archived }) => ({ muted, archived }))(await listed(adapter)), {
    muted: true,
    archived: true,
  });
  // A change made after the link is one.
  await resync(sock, [archive(false, (LINKED_SEC + 60) * 1000)]);
  assert.deepEqual(events, [{ chatId: CHAT, muted: true, muteExpiration: 0, archived: false }]);
});

for (const [label, at, reported] of [
  ['before', (LINKED_SEC - 60) * 1000, false],
  ['after', (LINKED_SEC + 60) * 1000, true],
]) {
  test(`a later sync reports the cleared state of a deletion made ${label} the link only if made after it`, async t => {
    const { adapter, sock, events } = await session(t);
    linked(sock);
    await deliver(sock, text('M1', COVERED));
    sock.ev.emit('chats.update', [{ id: PEER, archived: true }]);
    await until(() => events.length === 1, 'the archive to be reported');

    await resync(sock, [deletion(PEER, at)]);
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(await listed(adapter), undefined);
    assert.deepEqual(events.slice(1), reported ? [{ chatId: CHAT, muted: false, archived: false }] : []);
  });
}

test('a deletion is dated by the newer of the last message and the last system message it covered', async t => {
  for (const initial of [true, false]) {
    const { adapter, sock } = await session(t);
    // The newest item the deletion covered is a system message (a group notice), newer than its last message.
    await deliver(sock, text('M1', COVERED));
    const range = { lastMessageTimestamp: COVERED - 20, lastSystemMessageTimestamp: COVERED };

    await resync(
      sock,
      [action(['deleteChat', PEER, '1'], { timestamp: DELETED_AT_MS, deleteChatAction: { messageRange: range } })],
      {
        initial,
      },
    );

    assert.equal(await listed(adapter), undefined);
    assert.equal(adapter.sessionStore.chatDeletedAt(PEER), COVERED * 1000);
    await deliver(sock, text('M0', COVERED - 10));
    assert.equal(await listed(adapter), undefined, 'a message older than the system message stays deleted');
  }
});

test('a message that unarchives a chat in the flush that replays its archive made before the link is reported', async t => {
  const { adapter, sock, events } = await session(t, { unarchiveChats: true });
  linked(sock);
  await deliver(sock, text('M1', COVERED));
  sock.ev.emit('chats.update', [{ id: PEER, archived: true }]);
  await until(() => events.length === 1, 'the archive to be reported');

  // One flush: a later sync replays the account's archive, then a message unarchives the chat, and the buffer merges
  // the two updates into one.
  sock.ev.buffer();
  lib.processSyncAction(archive(true, (LINKED_SEC - 60) * 1000), sock.ev, sock.user, undefined, quiet);
  await deliverTogether(sock, [text('M2', COVERED + 60)], { flush: false });
  sock.ev.flush();
  await until(() => events.length === 2, 'the unarchive to be reported');

  assert.deepEqual(events.slice(1), [{ chatId: CHAT, muted: false, archived: false }]);
  assert.equal((await listed(adapter)).archived, false);
});

test('a later sync reports a change made after the link that the buffer merged with the account state', async t => {
  const { adapter, sock, events } = await session(t);
  linked(sock);
  await deliver(sock, text('M1', COVERED));

  // An archive made after the link comes ahead of the account's mute in one resync.
  await resync(sock, [archive(true, (LINKED_SEC + 60) * 1000), mute((LINKED_SEC - 60) * 1000)]);
  await until(() => events.length === 1, 'the archive to be reported');

  assert.deepEqual(events, [{ chatId: CHAT, muted: true, muteExpiration: 0, archived: true }]);
  assert.equal((await listed(adapter)).archived, true);
});
