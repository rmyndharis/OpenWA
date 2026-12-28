import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';

/**
 * WhatsApp Web answers no chat for most ids it does not know, and throws `No LID for user` for the number of an account
 * it knows no LID of. It looks for a chat it holds before it asks WhatsApp for that LID, so there is none in either
 * case, but the second reached the caller as an opaque 500 on every route that reads a chat or acts on a message in it.
 */
describe('a chat of a number WhatsApp Web knows nothing of', () => {
  const CHAT = '628111000001@c.us';
  const MESSAGE = `true_${CHAT}_3EB0AAAA`;
  // As Puppeteer hands over what WhatsApp Web 2.3000.1060655018 throws.
  const unknownNumber = () =>
    new Error('No LID for user\ns (https://static.whatsapp.net/rsrc.php/v4/yb/r/x.js:85:180)');

  const adapterThatFails = (failure: () => Error): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { client: unknown }).client = {
      pupBrowser: { connected: true },
      pupPage: { isClosed: () => false },
      getChatById: () => Promise.reject(failure()),
      getMessageById: () => Promise.resolve({ fromMe: true, to: '628999@c.us', from: '628111@c.us' }),
    };
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    return adapter;
  };

  type Call = (adapter: WhatsAppWebJsAdapter) => Promise<unknown>;
  const reads: [string, Call][] = [
    ['the history', a => a.getChatHistory(CHAT, 5)],
    ['the labels', a => a.getChatLabels(CHAT)],
  ];
  const onMessage: [string, Call][] = [
    ['the reactions to a message', a => a.getMessageReactions(CHAT, MESSAGE)],
    ['the receipts of a message', a => a.getMessageReceipts(CHAT, MESSAGE)],
    ['the file of a message', a => a.findMessageMedia(CHAT, MESSAGE)],
    ['a reaction', a => a.reactToMessage(CHAT, MESSAGE, '👍')],
    ['a reply', a => a.replyToMessage(CHAT, MESSAGE, 'x')],
    ['a forward', a => a.forwardMessage(CHAT, '628222@c.us', MESSAGE)],
    ['a deletion', a => a.deleteMessage(CHAT, MESSAGE)],
    ['an edit', a => a.editMessage(CHAT, MESSAGE, 'x')],
    ['a star', a => a.starMessage(CHAT, MESSAGE, true)],
    ['a pin', a => a.pinMessage(CHAT, MESSAGE, 86400)],
    ['an unpin', a => a.unpinMessage(CHAT, MESSAGE)],
    ['a vote', a => a.votePoll(CHAT, MESSAGE, ['Yes'])],
  ];

  it.each(reads)('holds nothing in %s', async (_name, call) => {
    await expect(call(adapterThatFails(unknownNumber))).resolves.toEqual([]);
  });

  it.each(onMessage)('has no message for %s', async (_name, call) => {
    await expect(call(adapterThatFails(unknownNumber))).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it.each([...reads, ...onMessage])('leaves any other failure of %s as it is', async (_name, call) => {
    await expect(call(adapterThatFails(() => new Error('something else')))).rejects.toThrow('something else');
  });

  it('reads the same failure in the chat of a group as the failure it is', async () => {
    await expect(adapterThatFails(unknownNumber).getChatHistory('120363000000000001@g.us', 5)).rejects.toThrow(
      'No LID for user',
    );
  });
});
