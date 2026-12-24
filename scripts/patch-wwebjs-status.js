/**
 * Repair status posting on whatsapp-web.js, which current WhatsApp Web builds have broken in two
 * independent places, and make a status or channel post answer what became of it. The two faults
 * were confirmed on a live account against the stock library with none of this project's code involved.
 *
 * 1. Ranking-gating guard. Every status message is built with
 *    `window.require('WAWebStatusGatingUtils').canCheckStatusRankingPosterGating()` as
 *    `cannotBeRanked`. That helper is gone from current WhatsApp Web builds, so the call threw
 *    before the message was ever sent — text, image, video and voice alike. The replacement calls
 *    the helper when it is there and falls back to `false` (the pre-gating meaning) when it is not,
 *    keeping behaviour intact wherever the API still exists rather than assuming it is gone
 *    everywhere.
 *
 * 2. Media send signature. `sendStatusMediaMsgAction` no longer accepts the positional
 *    `(msg, mediaUpdate)` pair; it takes a single options object and builds the message itself,
 *    so the old call dies inside WhatsApp Web's bundle with
 *    `Cannot read properties of undefined (reading 'id')`. The replacement is adopted from the
 *    open upstream fix (wwebjs/whatsapp-web.js#201816): pass
 *    `{ mediaMsgData, beforeSend, funnelContext }`. The upstream PR also hardcodes
 *    `cannotBeRanked: false`; the guard above is kept instead because it preserves the live call on
 *    builds that still provide the helper.
 *
 *    Neither action throws when the post fails: both resolve `{ messageSendResult, msg }`, and the
 *    library read nothing of it, so a status nobody received was reported as posted. Nor is the model
 *    the library built the message that gets posted: a text is given an id of its own, and either is
 *    keyed by the account's LID, so the id handed out deleted nothing. The message the action answers
 *    is returned instead.
 *
 * 3. Channel post answer. `sendNewsletterMessageJob` resolves `success: false` with WhatsApp's code
 *    for a post it refused. The library marked the message sent all the same and returned it. The
 *    replacement marks it failed, as WhatsApp Web's own composer does, and throws the code.
 *
 * Each transform is deliberately exact and self-disabling: an unknown shape fails the build
 * instead of silently shipping without the fix, matching the sibling patchers. The two edits of
 * the media repair are all-or-nothing — applying one without the other would leave the injected
 * code referencing a variable that no longer exists — and the file is written once, after every
 * group has been resolved, so a refused transform never leaves a half-patched tree behind.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_WWJS = path.join(__dirname, '..', 'node_modules', 'whatsapp-web.js');
const UTILS_PATH = path.join('src', 'util', 'Injected', 'Utils.js');

const GATING_FIND = `                    cannotBeRanked: window
                        .require('WAWebStatusGatingUtils')
                        .canCheckStatusRankingPosterGating(),`;

const GATING_REPLACE = `                    cannotBeRanked: (() => {
                        // WAWebStatusGatingUtils.canCheckStatusRankingPosterGating is absent from
                        // current WhatsApp Web builds; calling it unguarded threw before the status
                        // was sent, breaking every status type. false is the pre-gating meaning.
                        try {
                            const gating = window.require('WAWebStatusGatingUtils');
                            return typeof gating?.canCheckStatusRankingPosterGating === 'function'
                                ? gating.canCheckStatusRankingPosterGating()
                                : false;
                        } catch {
                            return false;
                        }
                    })(),`;

const MEDIA_DATA_FIND = `            const mediaUpdate = (data) =>
                window.require('WAWebMediaUpdateMsg')(data, mediaOptions);`;

const MEDIA_DATA_REPLACE = `            const mediaMsgData = {
                ...message,
                from: from,
                to: chat.id,
                author: from,
            };`;

const MEDIA_SEND_FIND = `            await window
                .require('WAWebSendStatusMsgAction')
                [
                    isMedia
                        ? 'sendStatusMediaMsgAction'
                        : 'sendStatusTextMsgAction'
                ](...(isMedia ? [msg, mediaUpdate] : [statusOptions]));

            return msg;`;

const mediaSend = (assign, answer) => `            ${assign}await window
                .require('WAWebSendStatusMsgAction')
                [
                    isMedia
                        ? 'sendStatusMediaMsgAction'
                        : 'sendStatusTextMsgAction'
                ](
                    ...(isMedia
                        ? [
                              {
                                  mediaMsgData,
                                  beforeSend: async () => {},
                                  funnelContext: undefined,
                              },
                          ]
                        : [statusOptions]),
                );

${answer}`;

// An object is thrown rather than an Error, whose reason patch-wwebjs-send-error.js would not carry
// to the caller. A build that answers nothing keeps the model the library built.
const MEDIA_SEND_REPLACE = mediaSend(
  'const sent = ',
  `            if (sent?.messageSendResult && sent.messageSendResult !== 'OK') {
                throw {
                    name: 'StatusNotPosted',
                    message: 'WhatsApp Web answered ' + sent.messageSendResult,
                };
            }
            return (
                sent?.msg ??
                (isMedia
                    ? new (window.require('WAWebCollections').Msg.modelClass)(
                          mediaMsgData,
                      )
                    : msg)
            );`,
);

/** The replacement of earlier releases, which read nothing of the answer. */
const MEDIA_SEND_LEGACY = mediaSend(
  '',
  `            return isMedia
                ? new (window.require('WAWebCollections').Msg.modelClass)(
                      mediaMsgData,
                  )
                : msg;`,
);

const CHANNEL_FIND = `            if (sendChannelMsgResponse.success) {
                msg.t = sendChannelMsgResponse.ack.t;
                msg.serverId = sendChannelMsgResponse.serverId;
            }
            msg.updateAck(1, true);`;

// A plain Error, which patch-wwebjs-send-error.js hands over as it is: the adapter reads the code
// from this text (refusedChannelPost in wwebjs-messaging.ts).
const CHANNEL_REPLACE = `            if (!sendChannelMsgResponse.success) {
                msg.updateAck(-1, true);
                throw new Error(
                    'channel post refused: ' + sendChannelMsgResponse.ack?.error,
                );
            }
            msg.t = sendChannelMsgResponse.ack.t;
            msg.serverId = sendChannelMsgResponse.serverId;
            msg.updateAck(1, true);`;

/**
 * The independently skippable units. A group is applied only when every edit's `find` is present
 * exactly once and none of its `replace`s are, and skipped only when the mirror holds — anything
 * else is an upstream shape this patcher was not written for, and it must refuse loudly.
 */
const GROUPS = [
  {
    name: 'status ranking-gating guard',
    edits: [{ find: GATING_FIND, replace: GATING_REPLACE }],
  },
  {
    name: 'media status send repair',
    edits: [
      { find: MEDIA_DATA_FIND, replace: MEDIA_DATA_REPLACE },
      { find: MEDIA_SEND_FIND, replace: MEDIA_SEND_REPLACE },
    ],
  },
  {
    name: 'channel post answer',
    edits: [{ find: CHANNEL_FIND, replace: CHANNEL_REPLACE }],
  },
];

function occurrences(source, needle) {
  return source.split(needle).length - 1;
}

/** Rewind the media repair of an earlier release to the upstream text; any other tree is returned as it is. */
function normalizeLegacy(source) {
  if (occurrences(source, MEDIA_SEND_LEGACY) !== 1) return source;
  return source.replace(MEDIA_SEND_LEGACY, () => MEDIA_SEND_FIND).replace(MEDIA_DATA_REPLACE, () => MEDIA_DATA_FIND);
}

/**
 * Every group's stand-down branch as one predicate, for the startup guard
 * (engine-patch-status.ts). The groups apply independently, so a tree carrying one and not the
 * other is a reachable state and reads as NOT applied: half the repair is still a broken send.
 * Unreadable reads as applied, since a tree we cannot inspect is not evidence of a broken one.
 */
function isApplied(wwjsDir = DEFAULT_WWJS) {
  try {
    const source = fs.readFileSync(path.join(wwjsDir, UTILS_PATH), 'utf8');
    return GROUPS.every((group) =>
      group.edits.every((edit) => occurrences(source, edit.find) === 0 && occurrences(source, edit.replace) === 1),
    );
  } catch {
    return true;
  }
}

function applyStatusPatches(wwjsDir = DEFAULT_WWJS) {
  const utilsFile = path.join(wwjsDir, UTILS_PATH);
  if (!fs.existsSync(utilsFile)) {
    throw new Error(`whatsapp-web.js Utils.js not found at ${utilsFile}`);
  }

  let source = normalizeLegacy(fs.readFileSync(utilsFile, 'utf8'));
  const applied = [];
  const skipped = [];

  for (const group of GROUPS) {
    const finds = group.edits.map((edit) => occurrences(source, edit.find));
    const replaces = group.edits.map((edit) => occurrences(source, edit.replace));

    if (finds.every((count) => count === 0) && replaces.every((count) => count === 1)) {
      skipped.push(group.name);
      continue;
    }
    if (finds.every((count) => count === 1) && replaces.every((count) => count === 0)) {
      for (const edit of group.edits) {
        source = source.replace(edit.find, () => edit.replace);
      }
      applied.push(group.name);
      continue;
    }
    throw new Error(
      `unsupported Utils.js shape for the ${group.name} ` +
        `(unpatched: ${finds.join(',')}, patched: ${replaces.join(',')}); ` +
        're-evaluate this transform against the installed whatsapp-web.js',
    );
  }

  if (applied.length) {
    writeFileAtomic(utilsFile, source);
  }
  return { applied, skipped };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const { applied, skipped } = applyStatusPatches();
    const report = [
      ...applied.map((name) => `applied ${name}`),
      ...skipped.map((name) => `skipped ${name} (already present)`),
    ].join('; ');
    console.log(`patch-wwebjs-status: ${report}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-wwebjs-status: skipped — ${error.message}`);
      return;
    }
    console.error(`patch-wwebjs-status: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = {
  applyStatusPatches,
  isApplied,
  GROUPS,
  GATING_FIND,
  GATING_REPLACE,
  MEDIA_DATA_FIND,
  MEDIA_DATA_REPLACE,
  MEDIA_SEND_FIND,
  MEDIA_SEND_REPLACE,
  MEDIA_SEND_LEGACY,
  CHANNEL_FIND,
  CHANNEL_REPLACE,
};
