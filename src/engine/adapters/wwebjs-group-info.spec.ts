import type { Client } from 'whatsapp-web.js';
import { WwebjsGroups } from './wwebjs-groups';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';

/**
 * getGroupInfo reads a whatsapp-web.js GroupChat, whose accessors do not match the neutral contract:
 * `createdAt` is a getter returning a Date (GroupChat#createdAt), there is no `isAnnounce` at all, and
 * `isReadOnly` is overwritten with the group's announce setting (`WWebJS.getChatModel` in Injected/Utils.js). These pin the
 * fields to what the Baileys mapper reports for the same group.
 */
const logger = createLogger('wwebjs-group-info.spec');

const SELF = '628111@c.us';
const OTHER = '628222@c.us';

function makeGroups(chat: Record<string, unknown>, info: unknown = { wid: { _serialized: SELF } }): WwebjsGroups {
  const client = {
    info,
    getChatById: jest
      .fn()
      .mockResolvedValue({ id: { _serialized: '120363@g.us' }, name: 'Team', isGroup: true, ...chat }),
  };
  const host = {
    ensureReady: jest.fn(),
    getClient: () => client as unknown as Client,
    logger,
  } as unknown as WwebjsEngineHost;
  return new WwebjsGroups(host);
}

const participant = (id: string, isAdmin: boolean): Record<string, unknown> => ({
  id: { _serialized: id, user: id.split('@')[0] },
  isAdmin,
  isSuperAdmin: false,
});

describe('WwebjsGroups.getGroupInfo', () => {
  it('reports createdAt in Unix seconds, not the Date the GroupChat getter builds', async () => {
    const groupMetadata = { creation: 1718900000 };
    const info = await makeGroups({
      groupMetadata,
      participants: [],
      // The real getter: new Date(creation * 1000), which serialises as an ISO string.
      get createdAt() {
        return new Date(groupMetadata.creation * 1000);
      },
    }).getGroupInfo('120363@g.us');

    expect(info?.createdAt).toBe(1718900000);
  });

  it('omits createdAt when the metadata carries no creation time', async () => {
    const info = await makeGroups({ groupMetadata: {}, participants: [] }).getGroupInfo('120363@g.us');

    expect(info?.createdAt).toBeUndefined();
  });

  // WA Web's own isReadOnly is the announce setting, so an admin of an announce-only group was told
  // they could not post, while isAnnounce (absent on GroupChat) always read false.
  it('lets an admin of an announce-only group post', async () => {
    const info = await makeGroups({
      groupMetadata: { announce: true },
      isReadOnly: true,
      participants: [participant(SELF, true), participant(OTHER, false)],
    }).getGroupInfo('120363@g.us');

    expect(info).toMatchObject({ isAnnounce: true, isReadOnly: false, announce: true });
  });

  it('reports a non-admin of an announce-only group as read-only', async () => {
    const info = await makeGroups({
      groupMetadata: { announce: true },
      isReadOnly: true,
      participants: [participant(SELF, false), participant(OTHER, true)],
    }).getGroupInfo('120363@g.us');

    expect(info).toMatchObject({ isAnnounce: true, isReadOnly: true });
  });

  it('reports an open group as writable for everyone', async () => {
    const info = await makeGroups({
      groupMetadata: { announce: false },
      participants: [participant(SELF, false)],
    }).getGroupInfo('120363@g.us');

    expect(info).toMatchObject({ isAnnounce: false, isReadOnly: false });
  });

  // WhatsApp Web's own rule for a group nothing can be sent to (WAWebChatGroupUtils): it ended, or the account is
  // no longer in it. The library overwrites that flag too, so an open group read as writable in both states.
  describe('a group the account cannot post in whatever its announce setting', () => {
    const lid = (user: string): Record<string, unknown> => ({
      id: { _serialized: `${user}@lid`, user },
      isAdmin: false,
      isSuperAdmin: false,
    });

    it.each([
      [
        'it ended, whatever roster it last had',
        { terminated: true },
        [participant(SELF, true), participant(OTHER, false)],
      ],
      ['it ended and was a community', { terminated: true, isParentGroup: true }, [participant(OTHER, true)]],
      ['the account left it and its roster is empty', {}, []],
      ['the account left it, a community, and its roster is empty', { isParentGroup: true }, []],
      ['the account left it and its roster names only others', {}, [participant(OTHER, true)]],
    ])('reports a group as read-only once %s', async (_state, groupMetadata, participants) => {
      const info = await makeGroups({ groupMetadata, participants }).getGroupInfo('120363@g.us');

      expect(info).toMatchObject({ isAnnounce: false, isReadOnly: true });
    });

    it('reports an empty roster as read-only while the id of the account is not known yet', async () => {
      const info = await makeGroups({ groupMetadata: {}, participants: [] }, {}).getGroupInfo('120363@g.us');

      expect(info).toMatchObject({ isReadOnly: true });
    });

    it.each([
      // A lid roster and no lid known for the account: a roster that does not name it proves nothing.
      ['a roster of lids while the lid of the account is unknown', {}, [lid('777888999'), lid('111222333')]],
      // WhatsApp Web exempts a community's own group, whose roster names the admins and not the members.
      [
        'the roster of a community, which does not name its members',
        { isParentGroup: true },
        [participant(OTHER, true)],
      ],
      ['a roster with an entry that cannot be read', {}, [participant(OTHER, true), { id: {}, isAdmin: false }]],
      ['a group whose roster has not loaded', {}, undefined],
    ])('keeps a group writable on %s', async (_state, groupMetadata, participants) => {
      const info = await makeGroups({ groupMetadata, participants }).getGroupInfo('120363@g.us');

      expect(info).toMatchObject({ isReadOnly: false });
    });
  });
});
