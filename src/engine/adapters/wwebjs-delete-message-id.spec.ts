import type { Client } from 'whatsapp-web.js';
import { WwebjsMessaging } from './wwebjs-messaging';
import type { WwebjsEngineHost } from './wwebjs-host';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';

/**
 * whatsapp-web.js finds the message to delete by its serialized id or by the bare key id, but keys it by the
 * serialized one. The caller needs that id to clear the stored copy, so the delete resolves it, with the chat the
 * message is stored under as the inbound mapper derives it.
 */
describe('whatsapp-web.js deleteMessage resolves the id the deleted message is keyed by', () => {
  const CHAT = '628111@c.us';
  const SELF = '628000@c.us';
  const KEY = '3EB0AABBCCDDEEFF';
  const FULL = `true_${CHAT}_${KEY}`;

  function messagingWith(
    id: Record<string, unknown>,
    sides = { fromMe: true, from: SELF, to: CHAT },
    phoneOfLid: string | null = null,
  ) {
    const del = jest.fn().mockResolvedValue(undefined);
    const chat = {
      id: { _serialized: id.remote ?? CHAT },
      fetchMessages: jest.fn().mockResolvedValue([{ id, ...sides, delete: del }]),
    };
    // A build without the functions the page call needs: the library's own delete.
    const pupPage = { evaluate: jest.fn().mockResolvedValue('legacy') };
    const client = { getChatById: jest.fn().mockResolvedValue(chat), pupPage };
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as unknown as Client,
      isPageTransportError: () => false,
      reportIfPageTransportError: jest.fn(),
      logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      config: { lidMappingStore: { findPhoneForLid: () => Promise.resolve(phoneOfLid) } },
    } as unknown as WwebjsEngineHost;
    return { messaging: new WwebjsMessaging(host), del };
  }

  it('resolves the serialized id of a message found by its bare key id', async () => {
    const { messaging, del } = messagingWith({ _serialized: FULL, id: KEY });

    await expect(messaging.deleteMessage(CHAT, KEY, false)).resolves.toEqual({ id: FULL, engineChatId: CHAT });
    expect(del).toHaveBeenCalledWith(false);
  });

  it('resolves the serialized id of a message found by it', async () => {
    const { messaging, del } = messagingWith({ _serialized: FULL, id: KEY });

    await expect(messaging.deleteMessage(CHAT, FULL, true)).resolves.toEqual({ id: FULL, engineChatId: CHAT });
    expect(del).toHaveBeenCalledWith(true);
  });

  it('resolves a group message in full, with the participant it carries', async () => {
    const GROUP = '120363000000000001@g.us';
    const group = `false_${GROUP}_${KEY}_628222@c.us`;
    const { messaging } = messagingWith({ _serialized: group, id: KEY }, { fromMe: false, from: GROUP, to: SELF });

    await expect(messaging.deleteMessage(GROUP, KEY, false)).resolves.toEqual({ id: group, engineChatId: GROUP });
  });

  // The move of a chat to the lid renames the keys of its messages and leaves the phone number in `to`, and a stored
  // row can be filed under either: the caller's own name goes along, so the engine reports the other one.
  it.each([
    ['the lid when the caller names the phone number', CHAT, '99887766@lid'],
    ['the phone number when the caller names the lid', '99887766@lid', CHAT],
  ])('reports, for a message sent before its chat moved to the lid, %s', async (_what, asked, reported) => {
    const id = `true_99887766@lid_${KEY}`;
    const { messaging } = messagingWith({ _serialized: id, id: KEY, remote: '99887766@lid' });

    await expect(messaging.deleteMessage(asked, id, false)).resolves.toEqual({ id, engineChatId: reported });
  });

  // A row stored before the move keeps the id of that time, and it is the id the API and the dashboard hand out.
  it.each([
    ['the phone number', CHAT],
    ['the lid', '99887766@lid'],
  ])('finds a message by the id it had before its chat moved, asked for by %s', async (_what, asked) => {
    const id = `true_99887766@lid_${KEY}`;
    const { messaging, del } = messagingWith({ _serialized: id, id: KEY, remote: '99887766@lid' });

    await expect(messaging.deleteMessage(asked, FULL, true)).resolves.toMatchObject({ id });
    expect(del).toHaveBeenCalledWith(true);
  });

  it('finds a message that still has the id it is asked for by in a chat that goes by the lid', async () => {
    const { messaging, del } = messagingWith({ _serialized: FULL, id: KEY, remote: '99887766@lid' });

    await expect(messaging.deleteMessage(CHAT, FULL, true)).resolves.toMatchObject({ id: FULL });
    expect(del).toHaveBeenCalledWith(true);
  });

  /**
   * The copies of one broadcast list message can share a key, so the id of one contact's copy, asked for in the chat of
   * another, must not find the copy there. A message from before the move has the number of its contact at its end. For
   * one that names the lid there too, the number reported for the lid tells.
   */
  describe('told apart from the copy another contact has', () => {
    const lid = '99887766@lid';
    const id = `true_${lid}_${KEY}`;
    const sentTo = (to: string, reported: string | null) =>
      messagingWith({ _serialized: id, id: KEY, remote: lid }, { fromMe: true, from: SELF, to }, reported);

    it.each([
      ['the number at its end', CHAT, null],
      ['that number, also once the lid has another', CHAT, '628777'],
      ['the number reported for the lid', lid, '628111'],
    ])('by %s', async (_what, to, reported) => {
      const { messaging, del } = sentTo(to, reported);

      for (const copy of [`true_111222333@lid_${KEY}`, `true_628999@c.us_${KEY}`]) {
        for (const asked of [CHAT, lid]) {
          await expect(messaging.deleteMessage(asked, copy, true)).rejects.toThrow(MessageNotFoundError);
        }
      }
      expect(del).not.toHaveBeenCalled();

      await expect(messaging.deleteMessage(lid, FULL, true)).resolves.toMatchObject({ id });
      expect(del).toHaveBeenCalledTimes(1);
    });
  });

  it('finds no message by the id of another message, of another direction or of a group', async () => {
    const id = `true_99887766@lid_${KEY}`;
    const { messaging } = messagingWith({ _serialized: id, id: KEY, remote: '99887766@lid' });

    for (const other of [`false_${CHAT}_${KEY}`, `true_${CHAT}_3EB0OTHER`, `true_120363000000000001@g.us_${KEY}`]) {
      await expect(messaging.deleteMessage(CHAT, other, true)).rejects.toThrow(MessageNotFoundError);
    }
  });

  it('reports the channel for a post the account made there on its phone, which comes from the channel', async () => {
    const CHANNEL = '120363000000000002@newsletter';
    const id = `true_${CHANNEL}_${KEY}`;
    const ends = { fromMe: true, from: CHANNEL, to: SELF };
    const { messaging } = messagingWith({ _serialized: id, id: KEY, remote: CHANNEL }, ends);

    await expect(messaging.deleteMessage(CHANNEL, id, true)).resolves.toEqual({ id, engineChatId: CHANNEL });
  });

  it('reads the id of a WhatsApp Web build that renamed the field', async () => {
    const { messaging } = messagingWith({ $1: FULL, id: KEY });

    await expect(messaging.deleteMessage(CHAT, KEY, false)).resolves.toEqual({ id: FULL, engineChatId: CHAT });
  });

  it('resolves no id when the id of the deleted message cannot be read', async () => {
    const { messaging, del } = messagingWith({ id: KEY });

    await expect(messaging.deleteMessage(CHAT, KEY, false)).resolves.toEqual({ id: undefined, engineChatId: CHAT });
    expect(del).toHaveBeenCalledTimes(1);
  });
});
