import { MessageDirection } from '../message/entities/message.entity';
import { judgeStoredRow, type JudgedRow } from './message-row-judgement';

const ME = '628000@c.us';
const PHONE = '628111@c.us';
const LID = '111222333@lid';
const OTHER = '628999@c.us';
const OTHER_LID = '444555666@lid';
const CHANNEL = '120363000000000002@newsletter';
const { INCOMING, OUTGOING } = MessageDirection;

/** An edit of the message `id`, as the engine reports it in `chatId`. */
const edit = (id: string, chatId: string) => ({ kind: 'edit', chatId, fromMe: id.startsWith('true_') }) as const;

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
    ['one that a hook moved and gave another receiver', { ...moved(post), to: OTHER }, CHANNEL],
    ['one moved before the chat the engine reported was kept', { ...post, chatId: OTHER }, CHANNEL],
    ['the copy of a list message, stored by the number', listCopy, LID],
    ['such a copy that a hook moved', moved(listCopy), LID],
  ])('takes the change of %s', async (_what, row, chatId) => {
    const id = `true_${chatId}_KEY`;
    expect(await judgeStoredRow(row, id, edit(id, chatId))).toEqual({ reason: null, moved: true });
  });

  it.each<[string, JudgedRow, string, string]>([
    ['another channel', post, `true_${CHANNEL}_KEY`, '120363000000000009@newsletter'],
    ['the chat a hook chose', moved(post), `true_${CHANNEL}_KEY`, OTHER],
    ['a lid the id does not name', listCopy, `true_${LID}_KEY`, OTHER_LID],
    // An id a hook rewrote: no end of the message is the chat it names.
    ['a channel only its id names', listCopy, `true_${CHANNEL}_KEY`, CHANNEL],
    ['a lid, on a message to another lid', { ...listCopy, chatId: OTHER_LID, to: OTHER_LID }, `true_${LID}_KEY`, LID],
    ['a lid, on a message to a number it was not filed by', { ...listCopy, to: OTHER }, `true_${LID}_KEY`, LID],
    [
      'a lid, on a received message a hook filed with the account',
      { chatId: ME, direction: INCOMING, from: PHONE, to: ME },
      `false_${LID}_KEY`,
      LID,
    ],
    // With the chat the engine reported kept, an end a hook rewrote with the id counts no more than the id.
    ['a chat a hook wrote in the id and `to`', { ...moved(listCopy), to: OTHER }, `true_${OTHER}_KEY`, OTHER],
    [
      'a channel a hook wrote in the id and `from` of a received message',
      { chatId: OTHER, direction: INCOMING, from: CHANNEL, to: ME, engineRef: { chatId: PHONE, direction: INCOMING } },
      `false_${CHANNEL}_KEY`,
      CHANNEL,
    ],
    // `from` names the chat of a channel post alone. On any other own message it is the account.
    ['the chat of the account with itself, on a message to a contact', listCopy, `true_${ME}_KEY`, ME],
  ])('refuses a change that names %s', async (_what, row, id, chatId) => {
    expect(await judgeStoredRow(row, id, edit(id, chatId))).toEqual({ reason: 'chat', moved: false });
  });
});
