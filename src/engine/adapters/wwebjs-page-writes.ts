import { type MessageMedia } from 'whatsapp-web.js';
import { EnginePageError } from '../../common/errors/engine-page.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

/** The part of Puppeteer's page the adapter's own page functions need. */
export interface EvaluatePage {
  evaluate<A extends unknown[], R>(fn: (...args: A) => R, ...args: A): Promise<Awaited<R>>;
}

/** One write the adapter runs in the page itself, with the WhatsApp Web job that whatsapp-web.js calls for it. */
export type PageWrite =
  | { kind: 'subject'; chatId: string; subject: string }
  | { kind: 'description'; chatId: string; description: string }
  | { kind: 'picture'; chatId: string; picture: MessageMedia }
  | { kind: 'leave'; chatId: string }
  | { kind: 'property'; chatId: string; property: 'announcement' | 'restrict' | 'member_add_mode'; value: 0 | 1 };

/**
 * What the page answers: the status WhatsApp gave, `'missing'` when the build has no job to run the write with, or
 * `'no-helpers'` when whatsapp-web.js has not installed its helpers (`window.WWebJS`) into the page, which is a page
 * that is reloading. `local` marks a refusal the page decided on its own, from what it knows of the account, before
 * anything was sent.
 */
export type PageWriteAnswer = { status: number; local?: true } | 'missing' | 'no-helpers';

/**
 * Run one group or profile write IN-PAGE through the WhatsApp Web job whatsapp-web.js calls for it, and answer the
 * status WhatsApp gave. The library reads every status as `false` (a refusal), and the adapter read `false` as missing
 * admin rights, so a rate limit (423, 429), a timeout (408) or a server error (5xx), which removed or changed nothing
 * and may pass later, was reported as a 403. The status says which it was.
 *
 * A status is answered however the build reports it: `ServerStatusCodeError` and its Mex subclass carry it as
 * `.status`, the property writes of the current build RESOLVE the response union instead (`SetPropertyResponse*`),
 * and the page refuses a write the account may not make with an `ActionError`, which is a 403 that WhatsApp was never
 * asked for (`local`). Any other answer of the
 * job is the library's own success, and any other failure is rethrown.
 *
 * Every lookup tests the answer and guards the throw: from a page.evaluate Meta's `require` answers `undefined` for a
 * module the page has not defined (its error guard swallows the `ModuleError`), and throws that error only inside a
 * guard or before the page's error setup has run. A document with no `require` at all is a page that is reloading, not
 * a build without the job, so that failure is let through. Nothing is sent when the page cannot run the write. A page without the helper whatsapp-web.js installs for it (`getChat` for
 * a description, a property or a leave, `cropAndResizeImage` for a picture, `window.WWebJS` itself for a subject) is answered
 * `'no-helpers'`, and it is told first: a page that has not been re-injected cannot be judged on its jobs. Otherwise a
 * job the build lacks, or the wid factory or random id it needs, is answered `'missing'`. The library's own call reads
 * the same modules and helpers, so it could not do better and is not run. Self-contained, since Puppeteer ships it to
 * the page as source.
 */
export async function runWriteInPage(write: PageWrite): Promise<PageWriteAnswer> {
  type Module = Record<string, unknown> | undefined;
  type Call = (...args: unknown[]) => unknown;
  type Union = {
    name?: unknown;
    value?: {
      errorSetPropertyClientErrors?: { value?: { code?: unknown } };
      errorServerErrors?: { value?: { code?: unknown } };
    };
  };
  const w = window as unknown as { require: (m: string) => unknown; WWebJS?: Record<string, unknown> };
  const find = (name: string): Module => {
    try {
      return w.require(name) as Module;
    } catch (err) {
      if (typeof w.require !== 'function') throw err;
      return undefined;
    }
  };
  const call = (mod: Module, name: string): Call | undefined =>
    typeof mod?.[name] === 'function' ? (mod[name] as Call).bind(mod) : undefined;

  const createWid = call(find('WAWebWidFactory'), 'createWid');
  const getChat = call(w.WWebJS, 'getChat');
  const crop = call(w.WWebJS, 'cropAndResizeImage');
  let run: (() => Promise<{ status: number; local?: true }>) | undefined;
  if (createWid) {
    switch (write.kind) {
      case 'subject': {
        const set = call(find('WAWebGroupModifyInfoJob'), 'setGroupSubject');
        if (set) {
          run = async () => {
            await set(createWid(write.chatId), write.subject);
            return { status: 200 };
          };
        }
        break;
      }
      case 'description': {
        const set = call(find('WAWebGroupModifyInfoJob'), 'setGroupDescription');
        const randomHex = call(find('WARandomHex'), 'randomHex');
        if (set && randomHex && getChat) {
          run = async () => {
            const chat = (await getChat(write.chatId, { getAsModel: false })) as { groupMetadata: { descId: unknown } };
            await set({
              desc: write.description === '' ? null : write.description,
              groupWid: createWid(write.chatId),
              newDescId: randomHex(8),
              prevDescId: chat.groupMetadata.descId,
            });
            return { status: 200 };
          };
        }
        break;
      }
      case 'picture': {
        const thumbs = (find('WAWebCollections') as { ProfilePicThumb?: Module } | undefined)?.ProfilePicThumb;
        const known = call(thumbs, 'get');
        const lookup = call(thumbs, 'find');
        const send = call(find('WAWebContactProfilePicThumbBridge'), 'sendSetPicture');
        if (known && lookup && send && crop) {
          run = async () => {
            const thumbnail = await crop(write.picture, { asDataUrl: true, mimetype: 'image/jpeg', size: 96 });
            const profilePic = await crop(write.picture, { asDataUrl: true, mimetype: 'image/jpeg', size: 640 });
            const entry = (known(write.chatId) || (await lookup(write.chatId))) as
              { canSet: () => boolean } | undefined;
            // The page's own copy of the picture says the account may not set it: a refusal, as the library reads it.
            if (!entry?.canSet()) return { status: 403, local: true };
            const res = (await send(createWid(write.chatId), thumbnail, profilePic)) as
              { status?: unknown } | undefined;
            return { status: typeof res?.status === 'number' ? res.status : 403 };
          };
        }
        break;
      }
      case 'leave': {
        // `sendExitGroup`, which the library calls, answers `false` for every refusal; its twin rejects the status.
        const exits = find('WAWebExitGroupAction');
        const exit = call(exits, 'sendExitGroupWithoutToast') ?? call(exits, 'sendExitGroup');
        if (exit && getChat) {
          run = async () => {
            const chat = await getChat(write.chatId, { getAsModel: false });
            return { status: (await exit(chat)) === false ? 403 : 200 };
          };
        }
        break;
      }
      case 'property': {
        const set = call(find('WAWebSetPropertyGroupAction'), 'setGroupProperty');
        if (set && getChat) {
          run = async () => {
            const chat = await getChat(write.chatId, { getAsModel: false });
            const response = (await set(chat, write.property, write.value)) as Union | undefined;
            if (response?.name === 'SetPropertyResponseClientError') {
              return { status: Number(response.value?.errorSetPropertyClientErrors?.value?.code) || 403 };
            }
            if (response?.name === 'SetPropertyResponseServerError') {
              return { status: Number(response.value?.errorServerErrors?.value?.code) || 500 };
            }
            return { status: 200 };
          };
        }
        break;
      }
    }
  }
  if (!run) {
    const helper = write.kind === 'picture' ? crop : write.kind === 'subject' ? w.WWebJS : getChat;
    return helper ? 'missing' : 'no-helpers';
  }
  try {
    return await run();
  } catch (err) {
    const failure = err as { name?: unknown; status?: unknown } | undefined;
    if (failure?.name === 'ActionError') return { status: 403, local: true };
    if (typeof failure?.name === 'string' && failure.name.endsWith('ServerStatusCodeError')) {
      return { status: typeof failure.status === 'number' ? failure.status : 403 };
    }
    throw err;
  }
}

/**
 * What the page answers to a pin or an unpin: whether WhatsApp took it, the status the page gave instead (`local` marks
 * a refusal the page decided on its own, before anything was sent), `'legacy'` when the build's sender still takes the
 * positional arguments whatsapp-web.js passes (the caller then runs the library's own call), or `'missing'` when the
 * build has no sender this can call.
 */
export type PinAnswer = boolean | { status: number; local?: true } | 'legacy' | 'missing';

/**
 * Pin or unpin a message IN-PAGE through the page's own sender, called the way the running build takes it. whatsapp-web.js
 * calls `WAWebSendPinMessageAction.sendPinInChatMsg(message, action, duration)`, which the builds up to 2.3000.1050403604
 * declare (four positional parameters). The builds from 2.3000.1052565782 take ONE options object, `{ msg, pinType,
 * pinExpiryDurationOption }`, so the library hands the message over as the options, and the sender dies reading the
 * `id` of the undefined message before anything is sent; the library has also replaced `getPinExpiryDuration` by then
 * and puts it back only after a send that worked.
 *
 * The shape is told by the sender's arity. One parameter is the options object, called as the page's own pin dialog
 * calls it: the pin type and the option of the duration are the page's (`Message$PinInChatMessage$Type`,
 * `getPinExpiryOption`), and nothing of the page is replaced. Three or more is the positional shape and answers
 * `'legacy'`. Any other arity, or a build without the sender, the enum, the option mapper or the message collection,
 * answers `'missing'` before anything was sent. The sender resolves the send result when WhatsApp took the pin, resolves
 * nothing for a type it does not know, and throws a plain error when the send did not go through, which is the refusal
 * the library read as `false`; a duration the page has no option for is the same refusal. The sender throws that error
 * for every send the page recorded as failed, a rate limit and a timeout included, and keeps nothing of why, so those
 * cannot be told from a refusal here. Two failures come before the result of the send and carry their own: a chat with a
 * contact the account blocked is refused by the page with a `ContactBlocked` error before anything is sent (answered as
 * a refusal of the page's own), and the group's metadata is read first, which WhatsApp Web asks WhatsApp for again after
 * a reconnect, so that read can reject `ServerStatusCodeError(status)` (answered as that status, a status-less error as
 * 403).
 *
 * Every lookup tests the answer and guards the throw: from a page.evaluate Meta's `require` answers `undefined` for a
 * module the page has not defined, and throws only inside a guard or before the page's error setup has run. A document
 * with no `require` at all is a page that is reloading, not a build without the sender, so that failure is let through.
 * Self-contained, since Puppeteer ships it to the page as source.
 */
export async function pinInPage(messageId: string, pin: boolean, durationSeconds: number): Promise<PinAnswer> {
  type Module = Record<string, unknown> | undefined;
  type Call = (...args: unknown[]) => unknown;
  type Messages = { get?: Call; getMessagesById?: Call } | undefined;
  const w = window as unknown as { require: (m: string) => unknown };
  const find = (name: string): Module => {
    try {
      return w.require(name) as Module;
    } catch (err) {
      if (typeof w.require !== 'function') throw err;
      return undefined;
    }
  };
  const call = (mod: Module, name: string): Call | undefined =>
    typeof mod?.[name] === 'function' ? (mod[name] as Call).bind(mod) : undefined;

  const send = call(find('WAWebSendPinMessageAction'), 'sendPinInChatMsg');
  if (!send) return 'missing';
  if (send.length >= 3) return 'legacy';
  const types = find('WAWebProtobufsE2E.pb')?.Message$PinInChatMessage$Type as Record<string, unknown> | undefined;
  const pinType = types?.[pin ? 'PIN_FOR_ALL' : 'UNPIN_FOR_ALL'];
  const toOption = call(find('WAWebPinMsgConstants'), 'getPinExpiryOption');
  const messages = find('WAWebCollections')?.Msg as Messages;
  const getMessage = call(messages, 'get');
  const findMessages = call(messages, 'getMessagesById');
  if (send.length !== 1 || typeof pinType !== 'number' || (pin && !toOption) || !getMessage) return 'missing';

  // The library's own lookup of the message: the collection first, then the page's store.
  const message =
    getMessage(messageId) ??
    ((await findMessages?.([messageId])) as { messages?: unknown[] } | undefined)?.messages?.[0];
  if (!message) return false;
  try {
    const sent = (await send({
      msg: message,
      pinType,
      pinExpiryDurationOption: pin ? toOption?.(durationSeconds) : undefined,
    })) as { messageSendResult?: unknown } | null | undefined;
    return sent?.messageSendResult === 'OK';
  } catch (err) {
    const failure = err as { name?: unknown; message?: unknown; status?: unknown } | undefined;
    if (
      typeof failure?.message === 'string' &&
      /PinInChat send Error|Unexpeded pin expiry duration/.test(failure.message)
    ) {
      return false;
    }
    if (failure?.name === 'ContactBlocked') return { status: 403, local: true };
    if (typeof failure?.name === 'string' && failure.name.endsWith('ServerStatusCodeError')) {
      return { status: typeof failure.status === 'number' ? failure.status : 403 };
    }
    throw err;
  }
}

/** What {@link changeMessageInPage} does with one message the page holds. */
export type MessageChange = 'revoke' | 'delete' | 'star' | 'unstar';

/**
 * What the page answers: `'done'`, `'refused'` when WhatsApp Web does not let the account make the change (nothing was
 * sent), `'unknown'` when it holds no such message, `{ failed }` with what it said of a change it did not complete, or
 * `'legacy'` when the build has no function this can call (the caller then runs the library's own call).
 */
export type MessageChangeAnswer = 'done' | 'refused' | 'unknown' | 'legacy' | { failed: string };

/**
 * Delete, star or unstar a message IN-PAGE through the functions WhatsApp Web's own menus end in. whatsapp-web.js
 * calls `Cmd.sendRevokeMsgs`, `sendDeleteMsgs`, `sendStarMsgs` and `sendUnstarMsgs`, which only raise an event for the
 * page's toasts and return nothing, so a change that failed read as done. And while one runs in a chat, WhatsApp Web
 * drops the next of the same kind there and answers it with the outcome of the first, so of several deletions sent
 * together only one took place.
 *
 * Each call therefore waits for the one that runs in the chat (`chat.promises`), and reads its own answer. Between the
 * last look at that and the call nothing may be awaited: two waiting calls wake together, and the second has to see
 * the first. A message that went while its deletion waited was deleted by the one in front.
 *
 * What is asked is what the library asks: a revoke when the account may revoke the message, else a deletion for this
 * account alone, with the media. A channel post has a revoke of its own, which nothing drops. The revoke answers a send
 * result per message (`ERROR_CANCELLED` is a post the page would not send a revoke for), the deletion the number of
 * messages it removed, 0 after a server error. A star that failed throws.
 *
 * Every lookup tests the answer and guards the throw, as in {@link pinInPage}. Self-contained, since Puppeteer ships it
 * to the page as source.
 */
export async function changeMessageInPage(messageId: string, change: MessageChange): Promise<MessageChangeAnswer> {
  type Module = Record<string, unknown> | undefined;
  type Call = (...args: unknown[]) => unknown;
  type Held = { id: { remote: unknown }; type?: unknown };
  type Chat = { promises?: Record<string, unknown> };
  const w = window as unknown as { require: (m: string) => unknown };
  const find = (name: string): Module => {
    try {
      return w.require(name) as Module;
    } catch (err) {
      if (typeof w.require !== 'function') throw err;
      return undefined;
    }
  };
  const call = (mod: Module, name: string): Call | undefined =>
    typeof mod?.[name] === 'function' ? (mod[name] as Call).bind(mod) : undefined;

  const collections = find('WAWebCollections') as { Msg?: Module; Chat?: Module } | undefined;
  const getMessage = call(collections?.Msg, 'get');
  const findMessages = call(collections?.Msg, 'getMessagesById');
  const getChat = call(collections?.Chat, 'get');
  const findChat = call(collections?.Chat, 'find');
  const sends = find('WAWebChatSendMessages');
  const revoke = call(sends, 'sendRevokeMsgs');
  const remove = call(sends, 'sendDeleteMsgs');
  const star = call(sends, 'sendStarMsgs');
  const revokePost = call(find('WAWebNewsletterRevokeMsgAction'), 'sendNewsletterRevokeMsgs');
  const isChannel = call(find('WAWebChatGetters'), 'getIsNewsletter');
  const may = find('WAWebMsgActionCapability');
  const canRevokeOwn = call(may, 'canSenderRevokeMsg');
  const canRevokeAsAdmin = call(may, 'canAdminRevokeMsg');
  const canStar = call(may, 'canStarMsg');
  if (!getMessage || !findMessages || !getChat || !findChat || !revoke || !remove || !star) return 'legacy';
  if (!revokePost || !isChannel || !canRevokeOwn || !canRevokeAsAdmin || !canStar) return 'legacy';

  const starring = change === 'star' || change === 'unstar';
  let waitedFor: unknown;
  for (;;) {
    const message = (getMessage(messageId) ??
      ((await findMessages([messageId])) as { messages?: unknown[] } | undefined)?.messages?.[0]) as Held | undefined;
    // Gone, or turned into the notice of its own deletion, while this call waited: the one in front deleted it.
    if (waitedFor && !starring && (!message || (change === 'revoke' && message.type === 'revoked'))) return 'done';
    if (!message) return 'unknown';
    const chat = (getChat(message.id.remote) ?? (await findChat(message.id.remote))) as Chat;
    const revokes = change === 'revoke' && Boolean(canRevokeOwn(message) || canRevokeAsAdmin(message));
    const running = chat.promises?.[starring ? 'sendStarMsgs' : revokes ? 'sendRevokeMsgs' : 'sendDeleteMsgs'];
    // A build that left a settled promise there would have this loop spin for ever: one promise is waited for once.
    if (running && running !== waitedFor) {
      waitedFor = running;
      await Promise.resolve(running).catch(() => undefined);
      continue;
    }
    if (starring) {
      if (!canStar(message)) return 'refused';
      try {
        await star(chat, [message], change === 'star');
      } catch (err) {
        return { failed: String(err) };
      }
      return 'done';
    }
    const record = { type: 'message', list: [message] };
    if (!revokes) {
      return (await remove({ chat_: chat, clearMedia: true, record })) === 1
        ? 'done'
        : { failed: 'nothing was deleted' };
    }
    const answers = (await (isChannel(chat) ? revokePost(chat, [message], true) : revoke(chat, record, true))) as
      { messageSendResult?: unknown }[] | undefined;
    const result = String(answers?.[0]?.messageSendResult);
    return result === 'OK' ? 'done' : result === 'ERROR_CANCELLED' ? 'refused' : { failed: result };
  }
}

/**
 * Wait IN-PAGE for the change that runs in a chat, then answer whether the chat is as asked. `Client.archiveChat`,
 * `pinChat` and `markChatUnread` of whatsapp-web.js raise an event and return, tens of milliseconds before WhatsApp Web
 * has stored the change. An opposite change asked in between was compared with the state before the first, found nothing
 * to do and was dropped, and both were answered as done. The running change is in `chat.promises` from the event on; one
 * that fails leaves the chat as it was, which is what this reads. Self-contained, since Puppeteer ships it as source.
 */
export async function chatSettledInPage(
  chatId: string,
  field: 'archive' | 'pin' | 'unreadCount',
  wanted: boolean,
): Promise<boolean> {
  type Running = { setArchive?: { promise: unknown }; setPin?: { promise: unknown }; markUnread?: unknown };
  type Chat = { promises?: Running; archive?: unknown; pin?: unknown; unreadCount?: unknown } | null | undefined;
  const w = window as unknown as {
    WWebJS: { getChat: (id: string, options: { getAsModel: boolean }) => Promise<Chat> };
  };
  const chat = await w.WWebJS.getChat(chatId, { getAsModel: false });
  const running = chat?.promises;
  await Promise.allSettled([running?.setArchive?.promise, running?.setPin?.promise, running?.markUnread]);
  return Boolean(chat?.[field]) === wanted;
}

/** A reaction to a channel post, or the texts of the options chosen in its poll. */
export type ChannelAnswer = { emoji: string } | { options: string[] };

/**
 * React to a channel post or vote in its poll IN-PAGE, and answer the send result of WhatsApp Web. In a chat both throw
 * what was not sent; for a channel they answer it, and whatsapp-web.js drops that answer. `'OK'` is the only success:
 * `'ERROR_CANCELLED'` is one WhatsApp Web did not send (an emoji the channel does not allow), nothing at all is an
 * account whose channel reactions are switched off, and anything else one WhatsApp did not take. A post without its
 * server id, which arrives shortly after the account made it, is `'NO_SERVER_ID'` before anything is sent. `'unknown'`
 * is a post the page does not hold, and `'legacy'` a build without the function (the caller then runs the library's own
 * call). Every lookup tests the answer and guards the throw, as in {@link pinInPage}. Self-contained, since Puppeteer
 * ships it to the page as source.
 */
export async function answerChannelPostInPage(messageId: string, answer: ChannelAnswer): Promise<string | undefined> {
  type Module = Record<string, unknown> | undefined;
  type Call = (...args: unknown[]) => unknown;
  type Post = { serverId?: unknown; pollOptions: { name: string; localId: unknown }[] };
  const w = window as unknown as { require: (m: string) => unknown };
  const find = (name: string): Module => {
    try {
      return w.require(name) as Module;
    } catch (err) {
      if (typeof w.require !== 'function') throw err;
      return undefined;
    }
  };
  const call = (mod: Module, name: string): Call | undefined =>
    typeof mod?.[name] === 'function' ? (mod[name] as Call).bind(mod) : undefined;

  const posts = find('WAWebCollections')?.Msg as Module;
  const getPost = call(posts, 'get');
  const findPosts = call(posts, 'getMessagesById');
  const send =
    'emoji' in answer
      ? call(find('WAWebSendReactionMsgAction'), 'sendReactionToMsg')
      : call(find('WAWebNewsletterSendVoteMsgAction'), 'sendVote');
  if (!getPost || !findPosts || !send) return 'legacy';

  const post = (getPost(messageId) ??
    ((await findPosts([messageId])) as { messages?: unknown[] } | undefined)?.messages?.[0]) as Post | undefined;
  if (!post) return 'unknown';
  if (post.serverId == null) return 'NO_SERVER_ID';
  if ('emoji' in answer) {
    return ((await send(post, answer.emoji)) as { messageSendResult?: string } | undefined)?.messageSendResult;
  }
  const chosen = post.pollOptions.filter(option => answer.options.includes(option.name));
  return (await send(post, new Set(chosen.map(option => option.localId)))) as string;
}

/** What the page answers to {@link changeLabelInPage}: `'done'`, or why the chat is as it was. */
export type LabelChangeAnswer = 'done' | 'no-chat' | 'personal' | 'no-label' | 'failed';

/**
 * Put one label on a chat or take one off IN-PAGE, and wait until WhatsApp Web has stored it.
 * `Client.addOrRemoveLabels` of whatsapp-web.js replaces the whole set of a chat, so a change of one label read the set
 * first, and it ends in `Label.addOrRemoveLabels`, which answers nothing on the current builds: the next change could
 * read the set before the last one was in it, and undo that one. `addOrRemoveLabelsWithResult` answers when the change
 * is stored, and `null` for one that was not; on a build without it the function the library calls is the one to ask.
 * `'personal'` is an account without WhatsApp Business, as the library tells it. Self-contained, since Puppeteer ships
 * it to the page as source.
 */
export async function changeLabelInPage(chatId: string, labelId: string, add: boolean): Promise<LabelChangeAnswer> {
  type Change = (labels: { id: string; type: 'add' | 'remove' }[], chats: unknown[]) => unknown;
  type Labels = { get: (id: string) => unknown; addOrRemoveLabels: Change; addOrRemoveLabelsWithResult?: Change };
  const w = window as unknown as {
    require: (name: string) => unknown;
    WWebJS: { getChat: (id: string, options: { getAsModel: boolean }) => Promise<{ labels?: string[] } | null> };
  };
  // A number WhatsApp Web knows no LID of throws, once it was found among no chat.
  const chat = await w.WWebJS.getChat(chatId, { getAsModel: false }).catch((err: unknown) => {
    if (String(err).includes('No LID for user')) return null;
    throw err;
  });
  if (!chat) return 'no-chat';
  const { Conn } = w.require('WAWebConnModel') as { Conn: { platform?: string } };
  if (Conn.platform !== 'smba' && Conn.platform !== 'smbi') return 'personal';
  const { Label } = w.require('WAWebCollections') as { Label: Labels };
  if (!add && !chat.labels?.includes(labelId)) return 'done';
  if (add && !Label.get(labelId)) return 'no-label';
  const change = (Label.addOrRemoveLabelsWithResult ?? Label.addOrRemoveLabels).bind(Label);
  return (await change([{ id: labelId, type: add ? 'add' : 'remove' }], [chat])) === null ? 'failed' : 'done';
}

/**
 * Put on record IN-PAGE who gets the revoke of a status posted before this session was linked. WhatsApp Web sends a
 * status revoke to the receivers it has on record for the post. It records them for a post it sends or sees sent, but of
 * one that came with the history it knows only those who read it, so the revoke left the status with everyone else and
 * was still answered `OK`.
 *
 * The record is the one WhatsApp Web makes for a post of the account's other devices, taken from the status audience as
 * it is set now (nothing says what it was at the time of the post), and it adds to the receivers already there. The
 * minute allows for a post the linking itself overlapped. A post after that keeps its own record, which may be narrower
 * than the audience of today. A build that does not say when it was linked records for every post.
 *
 * A page that has not loaded the account's statuses yet, as right after a start, loads them first: until then the
 * library sends no revoke, and does not say so.
 *
 * Answers `false` when the receivers are known to be missing and the build cannot record them: nothing was sent, and
 * the revoke would not reach them. An id that is not a status of the account is left to the library's own answer.
 * Every lookup tests the answer and guards the throw, as in {@link pinInPage}. Self-contained, since Puppeteer ships it
 * to the page as source.
 */
export async function recordStatusReceiversInPage(statusId: string): Promise<boolean> {
  type Module = Record<string, unknown> | undefined;
  type Call = (...args: unknown[]) => unknown;
  type Held = { id: { fromMe?: boolean; remote: { isStatus: () => boolean } }; t: number };
  const w = window as unknown as { require: (m: string) => unknown };
  const find = (name: string): Module => {
    try {
      return w.require(name) as Module;
    } catch (err) {
      if (typeof w.require !== 'function') throw err;
      return undefined;
    }
  };
  const call = (mod: Module, name: string): Call | undefined =>
    typeof mod?.[name] === 'function' ? (mod[name] as Call).bind(mod) : undefined;

  const messages = find('WAWebCollections')?.Msg as Module;
  const status = (call(messages, 'get')?.(statusId) ??
    ((await call(messages, 'getMessagesById')?.([statusId])) as { messages?: unknown[] } | undefined)
      ?.messages?.[0]) as Held | undefined;
  if (!status?.id.fromMe || !status.id.remote.isStatus()) return true;
  const statuses = find('WAWebCollections')?.Status as Module;
  if (!call(statuses, 'getMyStatus')?.()) await call(statuses, 'sync')?.();

  const linkedAt = call(find('WAWebUserPrefsMultiDevice'), 'getPairingTimestamp')?.();
  if (typeof linkedAt === 'number' && status.t > linkedAt + 60) return true;
  const record = call(find('WAWebStatusDBMessageInfo'), 'updatePeerStatusReceiptInfo');
  if (!record) return typeof linkedAt !== 'number';
  // `false`: not an offline post, whose record would wait for a later batch.
  await record(status.id, false);
  return true;
}

/** What a failed write says, with the wording each write gives its own refusal. */
export interface WriteOutcome {
  /** What was asked of WhatsApp, as "the subject change for group G". */
  request: string;
  /** What a rate limit or a server error leaves, as "changed nothing". */
  nothing: string;
  /** The refusal, given the status WhatsApp refused with, or `local` when the page refused it without asking WhatsApp. */
  refused: (status: number, local: boolean) => string;
}

/** The statuses a request may pass on a later try: a timeout, a rate limit and a server error. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 423 || status === 429 || status >= 500;
}

/**
 * Settle the status WhatsApp answered to a write the adapter sent itself: 2xx is done; 408, 423, 429 and 5xx are a
 * retryable failure (a 503), since a timeout, a rate limit or a server error means nothing was applied and the same
 * request may pass a moment later; any other code is the refusal (a 403).
 */
export function settleWriteStatus(status: number, outcome: WriteOutcome, local = false): void {
  if (status >= 200 && status < 300) return;
  if (isRetryableStatus(status)) {
    const detail = `WhatsApp answered ${status} to ${outcome.request} and ${outcome.nothing}. Retry after a pause.`;
    throw status === 429 ? new EngineThrottledError(detail) : new EngineTransportError(detail);
  }
  throw new EngineRefusedError(outcome.refused(status, local));
}

/**
 * The answer to a create that failed in a way which does not say whether it was made. A 500 and not a 503, because
 * clients repeat a 503 and a repeat could make a second one.
 */
export function maybeCreated(what: string, status: number): EnginePageError {
  const message = `WhatsApp answered ${status} to the creation of ${what}, which may exist`;
  return new EnginePageError({ name: 'ServerStatusCodeError', message }, new Error(message));
}
