import { MessageDirection } from '../message/entities/message.entity';
import { judgeStoredRow, type JudgedRow } from './message-row-judgement';

const ME = '628000@c.us';
const PHONE = '628111@c.us';
const LID = '111222333@lid';
const OTHER = '628999@c.us';
const CHANNEL = '120363000000000002@newsletter';
const OUTGOING = MessageDirection.OUTGOING;

/** An edit of the account's own message, as the engine reports it in `chatId`. */
const editIn = (chatId: string) => ({ kind: 'edit', chatId, fromMe: true }) as const;

/**
 * A whatsapp-web.js id names the chat WhatsApp Web keeps the message in. A row an earlier version stored under another
 * chat takes a change that names that chat where the ends of the message say why the two differ.
 */
describe('a stored row judged by the chat its whatsapp-web.js id names', () => {
  const post: JudgedRow = { chatId: ME, direction: OUTGOING, from: CHANNEL, to: ME };
  const listCopy: JudgedRow = { chatId: PHONE, direction: OUTGOING, from: ME, to: PHONE };
  /** The row as a message hook filed it, with the chat the engine reported then. */
  const moved = (row: JudgedRow): JudgedRow => ({
    ...row,
    chatId: OTHER,
    engineRef: { chatId: row.chatId, direction: OUTGOING },
  });

  it.each<[string, JudgedRow, string]>([
    ['a post the account made in a channel on its phone', post, CHANNEL],
    ['such a post that a hook moved', moved(post), CHANNEL],
    ['the copy of a list message, stored by the number', listCopy, LID],
    ['such a copy that a hook moved', moved(listCopy), LID],
  ])('takes the change of %s', async (_what, row, chatId) => {
    expect(await judgeStoredRow(row, `true_${chatId}_KEY`, editIn(chatId))).toEqual({ reason: null, moved: true });
  });

  it.each<[string, JudgedRow, string, string]>([
    ['another channel', post, CHANNEL, '120363000000000009@newsletter'],
    ['the chat a hook chose', moved(post), CHANNEL, OTHER],
    ['a lid the id does not name', listCopy, LID, '444555666@lid'],
    // An id a hook rewrote: no end of the message is the chat it names.
    ['a chat only its id names', { ...post, from: ME, to: PHONE, chatId: PHONE }, CHANNEL, CHANNEL],
    ['a lid, on a message to somebody else', { ...listCopy, to: OTHER }, LID, LID],
  ])('refuses a change that names %s', async (_what, row, idChat, chatId) => {
    expect(await judgeStoredRow(row, `true_${idChat}_KEY`, editIn(chatId))).toEqual({ reason: 'chat', moved: false });
  });
});
