import { WwebjsGroups, normalizeWwebjsRequestMethod } from './wwebjs-groups';
import { GroupNotFoundError } from '../../common/errors/group-not-found.error';
import { BaileysGroups, type BaileysGroupsHost } from './baileys-groups';
import { BaileysEvents, type BaileysEventsHost } from './baileys-events';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import type { Client } from 'whatsapp-web.js';
import type { WASocket } from '@whiskeysockets/baileys';
import type { GroupEvent } from '../interfaces/whatsapp-engine.interface';

/**
 * Group membership requests (the join-approval queue of a group the account admins) across both
 * engines. The two upstreams disagree on every shape involved:
 *
 *  - whatsapp-web.js resolves raw page-context store objects — requester wids can arrive as
 *    `{_serialized}` OR `{$1}` (the #747 minifier rename), and `requestMethod` is a PascalCase token.
 *    Approve and reject are the adapter's own page call (see wwebjs-group-people.spec.ts).
 *  - Baileys resolves bare wire attrs — engine-dialect `jid`, snake_case `request_method`, and a
 *    stringly `request_time`; approve/reject resolve `[{status, jid}]` like the participant writes.
 *
 * These tests pin both mappings to the one neutral shape, and pin the batch-guard convention:
 * a caller who NAMED participants gets the membership-write guards (all-failed → refusal, no
 * outcome → refusal), while approve/reject-ALL with an empty queue is a legitimate no-op ([]).
 */

const logger = createLogger('membership-requests.spec');

// ---------------------------------------------------------------------------------------------
// whatsapp-web.js delegate
// ---------------------------------------------------------------------------------------------

type WwebjsClientStub = {
  getChatById: jest.Mock;
  getGroupMembershipRequests: jest.Mock;
};

function makeWwebjsGroups(): { groups: WwebjsGroups; client: WwebjsClientStub } {
  const client: WwebjsClientStub = {
    // The list resolves the group first, like every other group operation in this adapter, so the
    // stub has to answer that lookup or the guard reads it as "no such group".
    getChatById: jest.fn().mockResolvedValue({ isGroup: true }),
    getGroupMembershipRequests: jest.fn(),
  };
  const host = {
    ensureReady: jest.fn(),
    getClient: () => client as unknown as Client,
    logger,
    isPageTransportError: () => false,
    reportIfPageTransportError: jest.fn(),
  } as unknown as WwebjsEngineHost;
  return { groups: new WwebjsGroups(host), client };
}

describe('WwebjsGroups membership requests', () => {
  it('normalises the PascalCase request-method tokens and reports unknown ones as undefined', () => {
    expect(normalizeWwebjsRequestMethod('InviteLink')).toBe('invite_link');
    expect(normalizeWwebjsRequestMethod('NonAdminAdd')).toBe('non_admin_add');
    expect(normalizeWwebjsRequestMethod('LinkedGroupJoin')).toBe('linked_group_join');
    expect(normalizeWwebjsRequestMethod('SomethingNew')).toBeUndefined();
    expect(normalizeWwebjsRequestMethod(undefined)).toBeUndefined();
  });

  // Every other group operation resolves the chat first; this list did not, so an unknown id or a
  // non-group jid answered 200 with an empty array, which reads as "no pending requests" rather than
  // "no such group". Baileys answers the refusal for the same call.
  it('refuses an id that is not a group instead of answering an empty list', async () => {
    const { groups, client } = makeWwebjsGroups();
    client.getChatById.mockResolvedValue({ isGroup: false });
    await expect(groups.getGroupMembershipRequests('628111@c.us')).rejects.toBeInstanceOf(GroupNotFoundError);
    expect(client.getGroupMembershipRequests).not.toHaveBeenCalled();
  });

  it('lists membership requests, reading both wid spellings and dropping unreadable requesters', async () => {
    const { groups, client } = makeWwebjsGroups();
    client.getGroupMembershipRequests.mockResolvedValue([
      {
        id: { _serialized: '628111@c.us' },
        addedBy: { $1: '628222@c.us' }, // the #747 rename spelling
        requestMethod: 'InviteLink',
        t: 1754700000,
      },
      {
        id: {}, // unreadable requester wid: no addressable id to report
        addedBy: { _serialized: '628333@c.us' },
        requestMethod: 'NonAdminAdd',
        t: 1754700001,
      },
    ]);

    const result = await groups.getGroupMembershipRequests('120363@g.us');

    expect(client.getGroupMembershipRequests).toHaveBeenCalledWith('120363@g.us');
    expect(result).toEqual([
      {
        participantId: '628111@c.us',
        addedById: '628222@c.us',
        method: 'invite_link',
        requestedAt: 1754700000,
      },
    ]);
  });

  it('omits optional fields the store did not report rather than defaulting them', async () => {
    const { groups, client } = makeWwebjsGroups();
    client.getGroupMembershipRequests.mockResolvedValue([{ id: '628111@c.us', requestMethod: 'Unknowable' }]);

    const result = await groups.getGroupMembershipRequests('120363@g.us');

    expect(result).toEqual([{ participantId: '628111@c.us' }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Baileys delegate
// ---------------------------------------------------------------------------------------------

type BaileysSockStub = {
  groupRequestParticipantsList: jest.Mock;
  groupRequestParticipantsUpdate: jest.Mock;
};

/** The lookups of a person's other id. */
type LookupStub = { phoneOfLid: jest.Mock; lidOfPhone: jest.Mock };

function makeBaileysGroups(): { groups: BaileysGroups; sock: BaileysSockStub; lookups: LookupStub } {
  const sock: BaileysSockStub = {
    groupRequestParticipantsList: jest.fn(),
    groupRequestParticipantsUpdate: jest.fn(),
  };
  const lookups: LookupStub = {
    phoneOfLid: jest.fn().mockResolvedValue(null),
    lidOfPhone: jest.fn().mockResolvedValue(null),
  };
  const host: BaileysGroupsHost = {
    ...lookups,
    ensureReady: jest.fn(),
    sessionProxyUrl: () => undefined,
    getSocket: () => sock as unknown as WASocket,
    logger,
    toNeutralJid: jid => jid.replace('@s.whatsapp.net', '@c.us'),
    toEngineJid: jid => jid.replace('@c.us', '@s.whatsapp.net'),
    normalizedSelfJid: () => '628999@c.us',
    addLidMappings: jest.fn(),
    loadLib: jest.fn(),
    newChangeId: jest.fn(),
  };
  return { groups: new BaileysGroups(host), sock, lookups };
}

describe('BaileysGroups membership requests', () => {
  it.each([
    ['listing', (g: BaileysGroups) => g.getGroupMembershipRequests('120363@g.us')],
    ['acting on every pending request', (g: BaileysGroups) => g.approveGroupMembershipRequests('120363@g.us')],
    [
      'acting on named requesters',
      (g: BaileysGroups) => g.rejectGroupMembershipRequests('120363@g.us', ['628111@c.us']),
    ],
  ])('answers GroupNotFoundError when WhatsApp reports the group gone (404) while %s', async (_n, call) => {
    const { groups, sock } = makeBaileysGroups();
    const gone = Object.assign(new Error('item-not-found'), { data: 404 });
    sock.groupRequestParticipantsList.mockRejectedValue(gone);
    sock.groupRequestParticipantsUpdate.mockRejectedValue(gone);
    await expect(call(groups)).rejects.toBeInstanceOf(GroupNotFoundError);
  });

  it('lists membership requests, neutralising jids and parsing the stringly wire attrs', async () => {
    const { groups, sock } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([
      { jid: '628111@s.whatsapp.net', request_method: 'invite_link', request_time: '1754700000' },
      { jid: '628222@s.whatsapp.net', request_method: 'brand_new_token', request_time: 'soon' },
      { request_method: 'invite_link' }, // no jid: nothing addressable to report
    ]);

    const result = await groups.getGroupMembershipRequests('120363@g.us');

    expect(sock.groupRequestParticipantsList).toHaveBeenCalledWith('120363@g.us');
    expect(result).toEqual([
      { participantId: '628111@c.us', method: 'invite_link', requestedAt: 1754700000 },
      { participantId: '628222@c.us' },
    ]);
  });

  it.each([['approve' as const], ['reject' as const]])(
    '%ss named requesters in the engine dialect and maps the per-jid statuses',
    async action => {
      const { groups, sock } = makeBaileysGroups();
      sock.groupRequestParticipantsList.mockResolvedValue([
        { jid: '628222@s.whatsapp.net' },
        { jid: '628111@s.whatsapp.net' },
      ]);
      sock.groupRequestParticipantsUpdate.mockResolvedValue([
        { status: '200', jid: '628111@s.whatsapp.net' },
        { status: '403', jid: '628222@s.whatsapp.net' },
      ]);

      const method = action === 'approve' ? 'approveGroupMembershipRequests' : 'rejectGroupMembershipRequests';
      const result = await groups[method]('120363@g.us', ['628111@c.us', '628222@c.us']);

      expect(sock.groupRequestParticipantsUpdate).toHaveBeenCalledWith(
        '120363@g.us',
        ['628111@s.whatsapp.net', '628222@s.whatsapp.net'],
        action,
      );
      expect(result).toEqual([
        { id: '628111@c.us', success: true, status: 200 },
        { id: '628222@c.us', success: false, status: 403 },
      ]);
    },
  );

  // One such person can fail the whole approval: WhatsApp answered it with a server error.
  it.each([['approveGroupMembershipRequests' as const], ['rejectGroupMembershipRequests' as const]])(
    '%s leaves a person who has no request pending out of the request',
    async method => {
      const { groups, sock, lookups } = makeBaileysGroups();
      sock.groupRequestParticipantsList.mockResolvedValue([
        { jid: '111@lid', phone_number: '628111@s.whatsapp.net' },
        { jid: '333@lid', phone_number: '628333@s.whatsapp.net' },
      ]);
      sock.groupRequestParticipantsUpdate.mockImplementation((_group: string, jids: string[]) =>
        Promise.resolve(jids.map(jid => ({ status: '200', jid }))),
      );

      await expect(groups[method]('120363@g.us', ['628222', '628111', '333@lid', '444@lid'])).resolves.toEqual([
        { id: '628222@c.us', success: false, status: 404 },
        { id: '628111@c.us', success: true, status: 200 },
        { id: '333@lid', success: true, status: 200 },
        { id: '444@lid', success: false, status: 404 },
      ]);
      expect(sock.groupRequestParticipantsUpdate.mock.calls).toEqual([
        ['120363@g.us', ['111@lid', '333@lid'], method.startsWith('approve') ? 'approve' : 'reject'],
      ]);
      // The list tells both ids of everybody, so nobody else has to be asked.
      expect(lookups.lidOfPhone).not.toHaveBeenCalled();
      expect(lookups.phoneOfLid).not.toHaveBeenCalled();
    },
  );

  it('refuses, and acts on nobody, when no NAMED requester has a request pending', async () => {
    const { groups, sock } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([]);

    const err = await groups.approveGroupMembershipRequests('120363@g.us', ['628111@c.us']).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EngineRefusedError);
    expect((err as Error).message).toContain('628111@c.us (404)');
    expect(sock.groupRequestParticipantsUpdate).not.toHaveBeenCalled();
  });

  it('finds a request listed by a LID alone for a person named by phone number', async () => {
    const { groups, sock, lookups } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([{ jid: '111@lid', username: 'site.a' }]);
    sock.groupRequestParticipantsUpdate.mockResolvedValue([{ status: '200', jid: '111@lid' }]);
    // The second number is not on WhatsApp.
    lookups.lidOfPhone.mockImplementation((id: string) => Promise.resolve(id === '628111@c.us' ? '111@lid' : null));

    await expect(groups.approveGroupMembershipRequests('120363@g.us', ['628111', '628222'])).resolves.toEqual([
      { id: '628111@c.us', success: true, status: 200 },
      { id: '628222@c.us', success: false, status: 404 },
    ]);
    expect(sock.groupRequestParticipantsUpdate).toHaveBeenCalledWith('120363@g.us', ['111@lid'], 'approve');
  });

  it('finds a request listed by phone number for a LID, and asks about one whose number is not known', async () => {
    const { groups, sock, lookups } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([{ jid: '628111@s.whatsapp.net' }]);
    sock.groupRequestParticipantsUpdate.mockResolvedValue([
      { status: '200', jid: '628111@s.whatsapp.net' },
      { status: '404', jid: '333@lid' },
    ]);
    const phones: Record<string, string> = { '111@lid': '628111', '222@lid': '628222' };
    lookups.phoneOfLid.mockImplementation((lid: string) => Promise.resolve(phones[lid] ?? null));

    await expect(
      groups.approveGroupMembershipRequests('120363@g.us', ['111@lid', '222@lid', '333@lid']),
    ).resolves.toEqual([
      { id: '111@lid', success: true, status: 200 },
      { id: '222@lid', success: false, status: 404 },
      { id: '333@lid', success: false, status: 404 },
    ]);
    expect(sock.groupRequestParticipantsUpdate).toHaveBeenCalledWith(
      '120363@g.us',
      ['628111@s.whatsapp.net', '333@lid'],
      'approve',
    );
  });

  it('does not take the request of another LID, listed with the number of the one named, for theirs', async () => {
    const { groups, sock, lookups } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([
      { jid: '999@lid', phone_number: '628111@s.whatsapp.net' },
      { jid: '628333@s.whatsapp.net' },
    ]);
    sock.groupRequestParticipantsUpdate.mockResolvedValue([{ status: '200', jid: '628333@s.whatsapp.net' }]);
    lookups.phoneOfLid.mockResolvedValue('628111');

    await expect(groups.approveGroupMembershipRequests('120363@g.us', ['111@lid', '628333@c.us'])).resolves.toEqual([
      { id: '111@lid', success: false, status: 404 },
      { id: '628333@c.us', success: true, status: 200 },
    ]);
    expect(sock.groupRequestParticipantsUpdate).toHaveBeenCalledWith(
      '120363@g.us',
      ['628333@s.whatsapp.net'],
      'approve',
    );
  });

  it('throws EngineRefusedError when every NAMED requester failed', async () => {
    const { groups, sock } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([{ jid: '628111@s.whatsapp.net' }]);
    sock.groupRequestParticipantsUpdate.mockResolvedValue([{ status: '403', jid: '628111@s.whatsapp.net' }]);

    await expect(groups.approveGroupMembershipRequests('120363@g.us', ['628111@c.us'])).rejects.toBeInstanceOf(
      EngineRefusedError,
    );
  });

  it('throws EngineRefusedError when NAMED requesters produced no outcome at all', async () => {
    const { groups, sock } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([{ jid: '628111@s.whatsapp.net' }]);
    sock.groupRequestParticipantsUpdate.mockResolvedValue([]);

    await expect(groups.rejectGroupMembershipRequests('120363@g.us', ['628111@c.us'])).rejects.toBeInstanceOf(
      EngineRefusedError,
    );
  });

  it('approve-all lists the pending queue first and acts on exactly those requesters', async () => {
    const { groups, sock } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([
      { jid: '628111@s.whatsapp.net', request_method: 'invite_link', request_time: '1' },
      { jid: '628222@s.whatsapp.net', request_method: 'invite_link', request_time: '2' },
    ]);
    sock.groupRequestParticipantsUpdate.mockResolvedValue([
      { status: '200', jid: '628111@s.whatsapp.net' },
      { status: '200', jid: '628222@s.whatsapp.net' },
    ]);

    const result = await groups.approveGroupMembershipRequests('120363@g.us');

    expect(sock.groupRequestParticipantsUpdate).toHaveBeenCalledWith(
      '120363@g.us',
      ['628111@s.whatsapp.net', '628222@s.whatsapp.net'],
      'approve',
    );
    expect(result).toHaveLength(2);
  });

  it('approve-all on an empty queue resolves [] without issuing the update at all', async () => {
    const { groups, sock } = makeBaileysGroups();
    sock.groupRequestParticipantsList.mockResolvedValue([]);

    await expect(groups.approveGroupMembershipRequests('120363@g.us')).resolves.toEqual([]);

    expect(sock.groupRequestParticipantsUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Baileys 'group.join-request' event mapping
// ---------------------------------------------------------------------------------------------

describe('BaileysEvents.handleGroupJoinRequest', () => {
  function makeEvents(): { events: BaileysEvents; onGroupEvent: jest.Mock } {
    const onGroupEvent = jest.fn();
    const host = {
      logger,
      toNeutralJid: (jid: string) => jid.replace('@s.whatsapp.net', '@c.us'),
      getOnGroupEvent: () => onGroupEvent,
    } as unknown as BaileysEventsHost;
    return { events: new BaileysEvents(host), onGroupEvent };
  }

  it('maps a created join request to a neutral join_request GroupEvent, preferring the pn twins', () => {
    const { events, onGroupEvent } = makeEvents();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1782000000_000);
    try {
      events.handleGroupJoinRequest({
        id: '120363@g.us',
        author: '111@lid',
        authorPn: '628111@s.whatsapp.net',
        participant: '222@lid',
        participantPn: '628222@s.whatsapp.net',
        action: 'created',
        method: 'invite_link',
      });
    } finally {
      now.mockRestore();
    }

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    const event = (onGroupEvent.mock.calls as Array<[GroupEvent]>)[0][0];
    expect(event).toEqual({
      kind: 'join_request',
      groupId: '120363@g.us',
      actorId: '628111@c.us',
      participantIds: ['628222@c.us'],
      timestamp: 1782000000, // the Baileys event is undated: stamped at receipt
    });
  });

  it('keeps the requester as the participant when no author is reported (a self-request)', () => {
    const { events, onGroupEvent } = makeEvents();

    events.handleGroupJoinRequest({
      id: '120363@g.us',
      participant: '628222@s.whatsapp.net',
      action: 'created',
      method: 'invite_link',
    });

    const event = (onGroupEvent.mock.calls as Array<[GroupEvent]>)[0][0];
    expect(event).toMatchObject({
      kind: 'join_request',
      groupId: '120363@g.us',
      participantIds: ['628222@c.us'],
    });
    expect(event.actorId).toBeUndefined();
  });

  it.each(['revoked', 'rejected'])('drops action %s — only the request being MADE is an event', action => {
    const { events, onGroupEvent } = makeEvents();

    events.handleGroupJoinRequest({
      id: '120363@g.us',
      author: '628111@s.whatsapp.net',
      participant: '628222@s.whatsapp.net',
      action,
      method: 'invite_link',
    });

    expect(onGroupEvent).not.toHaveBeenCalled();
  });

  it('drops a request without a group id or participant — nothing addressable to report', () => {
    const { events, onGroupEvent } = makeEvents();

    events.handleGroupJoinRequest({ id: '120363@g.us', action: 'created', method: 'invite_link' });
    events.handleGroupJoinRequest({ participant: '628222@s.whatsapp.net', action: 'created', method: 'invite_link' });

    expect(onGroupEvent).not.toHaveBeenCalled();
  });
});
