import { isChannelJid } from '../../engine/identity/wa-id';
import { MessageDirection } from '../message/entities/message.entity';
import {
  mutationTargetsForeignRowPersisted,
  type MutationSource,
  type StoredMessageRef,
} from './message-mutation-guard';

/** A stored row as it is read to judge a change, with its `from` and `to`, which a hook can have rewritten too. */
export type JudgedRow = StoredMessageRef & { from?: string; to?: string };

/** whatsapp-web.js names a message `<fromMe>_<chat>_<key>`, with the chat the engine keeps it in. */
const WWEBJS_ID_CHAT = /^(true|false)_([^_]+@(?:c\.us|g\.us|lid|broadcast|newsletter))_/;

/**
 * The ref a whatsapp-web.js id names, for a row stored before engine refs were kept, which a hook may have filed
 * under another chat. Only where the `from` (incoming) or `to` (own) of the row names that chat too, so an id a hook
 * rewrote adds no chat, but for the one case below.
 *
 * Earlier versions took the `to` of an own message for its chat, in the engine ref of one a hook moved as well. Two
 * kinds are kept in another: a post the account made in a channel on its phone goes to the account and has the channel
 * in its `from`, and a message can go to the number of a contact kept under the lid, one from before the move or the
 * copy of a list message sent from the phone. Nothing in the row says whose lid that is, so on a message filed by its
 * number an id a hook rewrote to another contact's lid adds that chat.
 *
 * Null for any other row with an engine ref, for an id that names no chat, and on a message with an author for a
 * one-to-one chat: a group sender picks the id on Baileys, and could name their own chat.
 */
const idNamedRef = (row: JudgedRow, waMessageId: string): StoredMessageRef | null => {
  const named = WWEBJS_ID_CHAT.exec(waMessageId);
  if (!named) return null;
  const fromMe = named[1] === 'true';
  const chatId = named[2];
  const isPost = fromMe && isChannelJid(chatId) && row.from === chatId;
  const isFiledByNumber =
    fromMe && chatId.endsWith('@lid') && row.to?.endsWith('@c.us') && row.to === (row.engineRef ?? row).chatId;
  const isEnd = (fromMe ? row.to : row.from) === chatId;
  if (!isPost && !isFiledByNumber && (row.engineRef || !isEnd)) return null;
  if (row.author && !chatId.endsWith('@g.us')) return null;
  return { chatId, direction: fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING, author: row.author };
};

/**
 * Why a change must not touch the stored row under `waMessageId` (null when it may). `moved` says the row took it
 * for what the engine reported of a message a hook filed elsewhere (its engine ref, or the chat its id names), so
 * its pending deliveries carry the filed chat.
 */
export async function judgeStoredRow(
  row: JudgedRow,
  waMessageId: string,
  source: MutationSource,
  resolveLid?: (jid: string) => Promise<string | null>,
): Promise<{ reason: 'chat' | 'direction' | 'author' | null; moved: boolean }> {
  const reason = await mutationTargetsForeignRowPersisted(row, source, resolveLid);
  if (!reason) return { reason, moved: Boolean(row.engineRef) };
  const named = idNamedRef(row, waMessageId);
  if (named && !(await mutationTargetsForeignRowPersisted(named, source, resolveLid))) {
    return { reason: null, moved: true };
  }
  return { reason, moved: false };
}

/** Build a self-consistent revoke MutationSource from a message's StoredMessageRef. */
export const revokeSourceFor = (ref: StoredMessageRef): MutationSource => ({
  kind: 'revoke',
  chatId: ref.chatId,
  fromMe: ref.direction === MessageDirection.OUTGOING,
  author: ref.author ?? undefined,
});

/** Extract a StoredMessageRef from a webhook delivery payload, or null when fields are missing. */
const outboxPayloadToRef = (payload: Record<string, unknown>): StoredMessageRef | null => {
  const chatId = typeof payload.chatId === 'string' && payload.chatId.length > 0 ? payload.chatId : null;
  if (!chatId || typeof payload.fromMe !== 'boolean') return null;
  const author =
    typeof payload.author === 'string' && payload.author.length > 0
      ? payload.author
      : typeof payload.sender === 'string' && payload.sender.length > 0
        ? payload.sender
        : undefined;
  return {
    chatId,
    direction: payload.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
    author,
  };
};

/**
 * Whether a copy a delivery holds (an outbox row, a kept failure payload) is the message a change names, by the same
 * foreign-row rule a stored row is judged by. A payload carries the message as a handler filed it: `filed`, the
 * row's own ref once its engine ref accepted the change, also matches. A payload that names no chat matches only
 * with `allowUnverifiedFallback`.
 */
export function outboxPayloadPredicate(
  source: MutationSource,
  resolveLid?: (jid: string) => Promise<string | null>,
  allowUnverifiedFallback = false,
  filed?: MutationSource,
): (payload: Record<string, unknown>, engineRef?: StoredMessageRef | null) => Promise<boolean> {
  return async (payload: Record<string, unknown>, engineRef?: StoredMessageRef | null): Promise<boolean> => {
    // A copy whose delivery kept what the engine reported (a handler filed the message elsewhere) is judged by that
    // alone, as a row with an engine ref is: never by the chat the handler chose, and so also with no row to read.
    if (engineRef) return (await mutationTargetsForeignRowPersisted(engineRef, source, resolveLid)) === null;
    const ref = outboxPayloadToRef(payload);
    if (!ref) return allowUnverifiedFallback;
    if ((await mutationTargetsForeignRowPersisted(ref, source, resolveLid)) === null) return true;
    return filed !== undefined && (await mutationTargetsForeignRowPersisted(ref, filed, resolveLid)) === null;
  };
}
