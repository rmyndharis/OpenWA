import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';

/**
 * whatsapp-web.js reads the membership requests from the page's own store, which is empty for a non-admin, so an account
 * without the right got an empty list where the routes document 403 and Baileys answers it. A member change is refused
 * the same way. The account's own entry in the group's participant list decides up front.
 * Only a member that is neither admin nor superadmin is refused: an account the list does not name goes ahead.
 */
describe('whatsapp-web.js group admin writes and reads for an account that is not an admin', () => {
  const GROUP = '120363000000000001@g.us';
  const SELF = '628000000001@c.us';
  const MEMBER = '628111222333@c.us';

  function setup(self: { isAdmin: boolean; isSuperAdmin: boolean } | null) {
    const participants = [{ id: { _serialized: MEMBER, user: '628111222333' }, isAdmin: false, isSuperAdmin: false }];
    if (self) participants.push({ id: { _serialized: SELF, user: '628000000001' }, ...self });
    const evaluate = jest.fn().mockResolvedValue({ people: [{ id: MEMBER, status: 200 }] });
    const getGroupMembershipRequests = jest.fn().mockResolvedValue([]);
    const chat = { id: { _serialized: GROUP }, isGroup: true, participants };
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = {
      info: { wid: { _serialized: SELF, user: '628000000001' } },
      getChatById: jest.fn().mockResolvedValue(chat),
      getGroupMembershipRequests,
      pupPage: { evaluate },
    };
    return { adapter, evaluate, getGroupMembershipRequests };
  }

  const ops = ['removeParticipants', 'promoteParticipants', 'demoteParticipants'] as const;

  it.each(ops)('%s refuses a member that is not an admin with 403, before the page is asked', async op => {
    const { adapter, evaluate } = setup({ isAdmin: false, isSuperAdmin: false });

    await expect(adapter[op](GROUP, [MEMBER])).rejects.toBeInstanceOf(EngineRefusedError);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('refuses the membership requests read for a member that is not an admin', async () => {
    const { adapter, getGroupMembershipRequests } = setup({ isAdmin: false, isSuperAdmin: false });

    await expect(adapter.getGroupMembershipRequests(GROUP)).rejects.toBeInstanceOf(EngineRefusedError);
    expect(getGroupMembershipRequests).not.toHaveBeenCalled();
  });

  // Approving or rejecting reads the same store, so for a non-admin it would answer that nothing is pending, or that the
  // named person has no request.
  it.each([
    ['approveGroupMembershipRequests', undefined],
    ['approveGroupMembershipRequests', [MEMBER]],
    ['rejectGroupMembershipRequests', undefined],
    ['rejectGroupMembershipRequests', [MEMBER]],
  ] as const)('%s of %j refuses a member that is not an admin, before the page is asked', async (op, named) => {
    const { adapter, evaluate } = setup({ isAdmin: false, isSuperAdmin: false });

    await expect(adapter[op](GROUP, named && [...named])).rejects.toBeInstanceOf(EngineRefusedError);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('lets an admin approve every pending request', async () => {
    const { adapter, evaluate } = setup({ isAdmin: true, isSuperAdmin: false });

    await expect(adapter.approveGroupMembershipRequests(GROUP)).resolves.toEqual([
      expect.objectContaining({ id: MEMBER, success: true }),
    ]);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an admin', { isAdmin: true, isSuperAdmin: false }],
    ['a superadmin', { isAdmin: false, isSuperAdmin: true }],
    ['not named in the participant list', null],
  ])('lets %s go ahead', async (_case, self) => {
    const { adapter, evaluate, getGroupMembershipRequests } = setup(self);

    await expect(adapter.removeParticipants(GROUP, [MEMBER])).resolves.toEqual([
      expect.objectContaining({ id: MEMBER, success: true }),
    ]);
    await expect(adapter.getGroupMembershipRequests(GROUP)).resolves.toEqual([]);
    expect(evaluate).toHaveBeenCalled();
    expect(getGroupMembershipRequests).toHaveBeenCalledTimes(1);
  });
});
