import { EventEmitter } from 'events';
import { BadRequestException } from '@nestjs/common';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus, type MediaInput } from '../interfaces/whatsapp-engine.interface';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { sendChatId } from '../identity/wa-id';

/**
 * WhatsApp Web builds a wid from every id it is handed, and throws on one its validator refuses. The page bundle is
 * minified, so the throw reached the caller as a 500 with no message, and a send counted it against the account. The
 * adapter refuses such an id with a 400 before anything reaches WhatsApp Web, on every method that takes one.
 */
describe('whatsapp-web.js ids WhatsApp Web builds no wid from', () => {
  const PHONE = '6281234567890@c.us';
  const GROUP = '120363000000000000@g.us';
  const CHANNEL = '120363401234567890@newsletter';
  const MEDIA: MediaInput = { mimetype: 'image/png', data: 'iVBORw0KGgo=' };

  const PERSON = ['1012345678@c.us', '+6281234567890@c.us', '62 81234567890@c.us', '1234567890123456@lid', '01234@lid'];
  const CHAT = [...PERSON, 'abc@g.us', 'abc@newsletter', '628123@nohost'];
  const GROUPS = ['abc@g.us', '0120363000000000000@g.us'];
  const CHANNELS = ['abc@newsletter', '0@newsletter'];

  let reached: string[];

  /** A client and page on which reaching any method is recorded and fails. */
  function recording(name: string, own: Record<string, unknown> = {}): object {
    return new Proxy(Object.assign(new EventEmitter(), own), {
      get(target, prop, receiver): unknown {
        if (typeof prop === 'symbol' || prop in target) return Reflect.get(target, prop, receiver) as unknown;
        return () => {
          reached.push(`${name}.${prop}`);
          throw new Error(`${name}.${prop} reached`);
        };
      },
    });
  }

  function ready(client: Record<string, unknown> = {}): WhatsAppWebJsAdapter {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { client: unknown }).client = recording('client', {
      pupPage: recording('page'),
      pupBrowser: recording('browser'),
      ...client,
    });
    return adapter;
  }

  beforeEach(() => {
    reached = [];
  });

  const outcome = async (call: Promise<unknown>): Promise<unknown> => {
    try {
      await call;
      return 'resolved';
    } catch (error) {
      return error;
    }
  };

  type Call = (adapter: WhatsAppWebJsAdapter, id: string) => Promise<unknown>;
  const rows = (ids: string[], calls: Record<string, Call>): Array<[string, string, Call]> =>
    Object.entries(calls).flatMap(([name, call]) => ids.map((id): [string, string, Call] => [name, id, call]));

  const CASES = [
    ...rows(CHAT, {
      sendTextMessage: (a, id) => a.sendTextMessage(id, 'hi'),
      sendImageMessage: (a, id) => a.sendImageMessage(id, MEDIA),
      sendVideoMessage: (a, id) => a.sendVideoMessage(id, MEDIA),
      sendAudioMessage: (a, id) => a.sendAudioMessage(id, MEDIA),
      sendDocumentMessage: (a, id) => a.sendDocumentMessage(id, MEDIA),
      sendStickerMessage: (a, id) => a.sendStickerMessage(id, MEDIA),
      sendLocationMessage: (a, id) => a.sendLocationMessage(id, { latitude: 1, longitude: 2 }),
      sendContactMessage: (a, id) => a.sendContactMessage(id, { name: 'A', number: '6281234567890' }),
      sendPollMessage: (a, id) => a.sendPollMessage(id, { name: 'Q', options: ['a', 'b'] }),
      replyToMessage: (a, id) => a.replyToMessage(id, 'Q1', 'hi'),
      'forwardMessage from': (a, id) => a.forwardMessage(id, PHONE, 'M1'),
      'forwardMessage to': (a, id) => a.forwardMessage(PHONE, id, 'M1'),
      reactToMessage: (a, id) => a.reactToMessage(id, 'M1', 'x'),
      getMessageReactions: (a, id) => a.getMessageReactions(id, 'M1'),
      getMessageReceipts: (a, id) => a.getMessageReceipts(id, 'M1'),
      findMessageMedia: (a, id) => a.findMessageMedia(id, 'M1'),
      getChatHistory: (a, id) => a.getChatHistory(id, 10),
      starMessage: (a, id) => a.starMessage(id, 'M1', true),
      pinMessage: (a, id) => a.pinMessage(id, 'M1', 86400),
      unpinMessage: (a, id) => a.unpinMessage(id, 'M1'),
      votePoll: (a, id) => a.votePoll(id, 'P1', ['a']),
      deleteMessage: (a, id) => a.deleteMessage(id, 'M1', true),
      editMessage: (a, id) => a.editMessage(id, 'M1', 'b'),
      getChatLabels: (a, id) => a.getChatLabels(id),
      addLabelToChat: (a, id) => a.addLabelToChat(id, '1'),
      removeLabelFromChat: (a, id) => a.removeLabelFromChat(id, '1'),
      sendSeen: (a, id) => a.sendSeen(id),
      muteChat: (a, id) => a.muteChat(id, null),
      pinChat: (a, id) => a.pinChat(id, true),
      archiveChat: (a, id) => a.archiveChat(id, true),
      clearChatMessages: (a, id) => a.clearChatMessages(id),
      markUnread: (a, id) => a.markUnread(id),
      deleteChat: (a, id) => a.deleteChat(id),
      sendChatState: (a, id) => a.sendChatState(id, 'typing'),
    }),
    ...rows(PERSON, {
      getContactById: (a, id) => a.getContactById(id),
      getProfilePicture: (a, id) => a.getProfilePicture(id),
      blockContact: (a, id) => a.blockContact(id),
      unblockContact: (a, id) => a.unblockContact(id),
      upsertContact: (a, id) => a.upsertContact(id, 'A'),
      deleteContact: (a, id) => a.deleteContact(id),
      getContactStatus: (a, id) => a.getContactStatus(id),
      'sendTextMessage mention': (a, id) => a.sendTextMessage(PHONE, 'hi', [PHONE, id]),
      'replyToMessage mention': (a, id) => a.replyToMessage(PHONE, 'Q1', 'hi', [id]),
      'editMessage mention': (a, id) => a.editMessage(PHONE, 'M1', 'b', [id]),
      'sendImageMessage mention': (a, id) => a.sendImageMessage(PHONE, { ...MEDIA, mentions: [id] }),
      'sendVideoMessage mention': (a, id) => a.sendVideoMessage(PHONE, { ...MEDIA, mentions: [id] }),
      'sendAudioMessage mention': (a, id) => a.sendAudioMessage(PHONE, { ...MEDIA, mentions: [id] }),
      'sendDocumentMessage mention': (a, id) => a.sendDocumentMessage(PHONE, { ...MEDIA, mentions: [id] }),
      'sendStickerMessage mention': (a, id) => a.sendStickerMessage(PHONE, { ...MEDIA, mentions: [id] }),
      'createGroup participant': (a, id) => a.createGroup('G', [PHONE, id]),
      'addParticipants participant': (a, id) => a.addParticipants(GROUP, [id]),
      'removeParticipants participant': (a, id) => a.removeParticipants(GROUP, [id]),
      'promoteParticipants participant': (a, id) => a.promoteParticipants(GROUP, [id]),
      'demoteParticipants participant': (a, id) => a.demoteParticipants(GROUP, [id]),
      'approveGroupMembershipRequests participant': (a, id) => a.approveGroupMembershipRequests(GROUP, [id]),
      'rejectGroupMembershipRequests participant': (a, id) => a.rejectGroupMembershipRequests(GROUP, [id]),
      'demoteChannelAdmin user': (a, id) => a.demoteChannelAdmin(CHANNEL, id),
      'transferChannelOwnership new owner': (a, id) => a.transferChannelOwnership(CHANNEL, id),
    }),
    ...rows(GROUPS, {
      getGroupInfo: (a, id) => a.getGroupInfo(id),
      addParticipants: (a, id) => a.addParticipants(id, [PHONE]),
      removeParticipants: (a, id) => a.removeParticipants(id, [PHONE]),
      promoteParticipants: (a, id) => a.promoteParticipants(id, [PHONE]),
      demoteParticipants: (a, id) => a.demoteParticipants(id, [PHONE]),
      leaveGroup: (a, id) => a.leaveGroup(id),
      setGroupSubject: (a, id) => a.setGroupSubject(id, 's'),
      setGroupDescription: (a, id) => a.setGroupDescription(id, 'd'),
      getGroupInviteCode: (a, id) => a.getGroupInviteCode(id),
      revokeGroupInviteCode: (a, id) => a.revokeGroupInviteCode(id),
      setGroupMessagesAdminsOnly: (a, id) => a.setGroupMessagesAdminsOnly(id, true),
      setGroupInfoAdminsOnly: (a, id) => a.setGroupInfoAdminsOnly(id, true),
      setGroupMemberAddMode: (a, id) => a.setGroupMemberAddMode(id, 'admins'),
      setGroupPicture: (a, id) => a.setGroupPicture(id, MEDIA),
      deleteGroupPicture: (a, id) => a.deleteGroupPicture(id),
      getGroupMembershipRequests: (a, id) => a.getGroupMembershipRequests(id),
      approveGroupMembershipRequests: (a, id) => a.approveGroupMembershipRequests(id),
      rejectGroupMembershipRequests: (a, id) => a.rejectGroupMembershipRequests(id),
    }),
    ...rows(CHANNELS, {
      getChannelById: (a, id) => a.getChannelById(id),
      unsubscribeFromChannel: (a, id) => a.unsubscribeFromChannel(id),
      getChannelMessages: (a, id) => a.getChannelMessages(id),
      deleteChannel: (a, id) => a.deleteChannel(id),
      muteChannel: (a, id) => a.muteChannel(id, true),
      demoteChannelAdmin: (a, id) => a.demoteChannelAdmin(id, PHONE),
      transferChannelOwnership: (a, id) => a.transferChannelOwnership(id, PHONE),
    }),
  ];

  it.each(CASES)('%s refuses %j with a 400 before anything reaches WhatsApp Web', async (_name, id, call) => {
    const error = await outcome(call(ready(), id));

    expect(error).toBeInstanceOf(BadRequestException);
    expect(provesNothingSent(error)).toBe(true);
    expect(reached).toEqual([]);
  });

  // A send hands the engine the id it is filed under (sendChatId), without what follows a `:`. One whose account or
  // group WhatsApp Web refuses is still refused once that is gone.
  it.each([
    '0812345678:5@c.us',
    '+6281234567890:abc@C.US',
    '1234567890123456:5@lid',
    '01234:abc@lid',
    'abc:5@g.us',
    'abc:5@newsletter',
  ])('refuses a send to %j, as the gateway files it, with a 400', async id => {
    const error = await outcome(ready().sendTextMessage(sendChatId(id), 'hello'));

    expect(error).toBeInstanceOf(BadRequestException);
    expect(reached).toEqual([]);
  });

  // `.0` written again is still the account's agent: the send goes to the account, as it is filed.
  it.each(['6281234567890.0.0@c.us', '6281234567890.0.0.0@C.US', '484848484848.0.0.0@lid'])(
    'lets a send to %j through as the account it names',
    async id => {
      await outcome(ready().sendTextMessage(sendChatId(id), 'hello'));

      expect(reached.length).toBeGreaterThan(0);
    },
  );

  // The control: an id the page builds a wid from gets past the guard and reaches the client.
  it.each([
    ['sendSeen', (a: WhatsAppWebJsAdapter) => a.sendSeen(PHONE)],
    ['getGroupInfo', (a: WhatsAppWebJsAdapter) => a.getGroupInfo(GROUP)],
    ['getChannelById', (a: WhatsAppWebJsAdapter) => a.getChannelById(CHANNEL)],
    [
      'addParticipants',
      (a: WhatsAppWebJsAdapter) => a.addParticipants(GROUP, ['6281234567890', '123456789012345@lid']),
    ],
  ])('lets %s through with ids the page builds', async (_name, call) => {
    await outcome(call(ready()));

    expect(reached.length).toBeGreaterThan(0);
  });

  const PHONE_FORM = ': a phone id is the number with its country code in digits, as in 628123456789@c.us';

  // The phone id form helps only where a phone id was meant: a group, privacy or channel id is refused without it, and
  // so is an id with no server on a route that takes any chat id, where it may name a group or a channel.
  it.each([
    ['abc@g.us', ''],
    ['01234@lid', ''],
    ['abc@newsletter', ''],
    ['628123@nohost', ''],
    ['120363401234567890', ''],
    ['+6281234567890@c.us', PHONE_FORM],
    ['+6281234567890@C.US', PHONE_FORM],
    ['1012345678@s.whatsapp.net', PHONE_FORM],
  ])('refuses %j naming the phone id form only for a phone id', async (id, hint) => {
    const error = await outcome(ready().sendSeen(id));

    expect((error as BadRequestException).message).toBe(`${id} is not an id WhatsApp accepts${hint}`);
  });

  it.each(['0812345', '+6281234567890@C.US'])('names the phone id form for the participant %j', async id => {
    const error = await outcome(ready().addParticipants(GROUP, [id]));

    expect((error as BadRequestException).message).toBe(`${id} is not an id WhatsApp accepts${PHONE_FORM}`);
  });

  it('hands the page an id in the lower case it builds a wid from', async () => {
    const getChatById = jest.fn().mockResolvedValue({ sendSeen: jest.fn().mockResolvedValue(true) });

    await expect(ready({ getChatById }).sendSeen(' 6281234567890@C.US ')).resolves.toBe(true);

    expect(getChatById).toHaveBeenCalledWith(PHONE);
  });
});
