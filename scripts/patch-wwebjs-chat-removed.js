/**
 * Make whatsapp-web.js report a deleted chat without bringing it back.
 *
 * WhatsApp Web removes a chat from its Chat collection when the chat is deleted, on the phone or through this
 * gateway, and whatsapp-web.js hands the removed model to Node for `chat_removed`. Its handler then looked the chat
 * up again with getChatById, whose page function finds no chat under that id any more and calls
 * findOrCreateLatestChat, which creates it again: every deleted chat came back as an empty chat that getChats lists
 * with no timestamp. The handler now builds the Chat from the model it was handed, which is the removed chat as it
 * was, its mute and archive included.
 *
 * Exact and self-disabling, like the other patchers: an unknown shape fails the production image build instead of
 * shipping without the fix, and the patch stands down once the installed tree carries the line itself.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_WWJS = path.join(__dirname, '..', 'node_modules', 'whatsapp-web.js');
const CLIENT_PATH = path.join('src', 'Client.js');
const HEAD = "            'onRemoveChatEvent',\n            async (chat) => {\n";
// The archive handler looks its chat up the same way, and must: that chat still exists. Only this one is anchored.
const ANCHOR = `${HEAD}                const _chat = await this.getChatById(chat.id);\n`;
const FIX = `${HEAD}                const _chat = chat ? ChatFactory.create(this, chat) : undefined;\n`;

function occurrences(source, needle) {
  return source.split(needle).length - 1;
}

function applyBackport(wwjsDir = DEFAULT_WWJS) {
  const clientFile = path.join(wwjsDir, CLIENT_PATH);
  if (!fs.existsSync(clientFile)) {
    throw new Error(`whatsapp-web.js Client.js not found at ${clientFile}`);
  }

  const source = fs.readFileSync(clientFile, 'utf8');
  const anchorCount = occurrences(source, ANCHOR);
  const fixCount = occurrences(source, FIX);

  if (anchorCount === 0 && fixCount === 1) {
    return { skipped: true, reason: 'installed whatsapp-web.js already reports a removed chat from its model' };
  }
  if (anchorCount !== 1 || fixCount !== 0) {
    throw new Error(
      `unsupported Client.js shape (anchors: ${anchorCount}, fixes: ${fixCount}); ` +
        're-evaluate the chat_removed backport against the installed whatsapp-web.js',
    );
  }

  writeFileAtomic(clientFile, source.replace(ANCHOR, () => FIX));
  return { skipped: false, note: 'chat_removed reports the removed chat without creating it again' };
}

/**
 * The stand-down branch above as a predicate, for the startup guard (engine-patch-status.ts).
 * Unreadable reads as applied: a tree we cannot inspect is not evidence of a broken one.
 */
function isApplied(wwjsDir = DEFAULT_WWJS) {
  try {
    const source = fs.readFileSync(path.join(wwjsDir, CLIENT_PATH), 'utf8');
    return occurrences(source, ANCHOR) === 0 && occurrences(source, FIX) === 1;
  } catch {
    return true;
  }
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyBackport();
    console.log(`patch-wwebjs-chat-removed: ${result.skipped ? `skipped: ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-wwebjs-chat-removed: skipped: ${error.message}`);
      return;
    }
    console.error(`patch-wwebjs-chat-removed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = { applyBackport, isApplied, ANCHOR, FIX };
