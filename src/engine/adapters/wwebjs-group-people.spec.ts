import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EnginePageError } from '../../common/errors/engine-page.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';

// The library's own page code, which installs `window.WWebJS`: the adapter reads a person's two ids through it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils') as { LoadUtils: () => void };

/**
 * WhatsApp answers a request about people in a group person by person, and whatsapp-web.js drops most of the answer.
 * The page below behaves as build 2.3000.1060671616 does, read off its scripts and off a linked account: the create job
 * reads `announce` and `restrict` as "everyone may"; the member action refuses everyone when it may not change one of
 * them (`ActionError`); an add and a member change resolve `{ status: 207, participants: [{ userWid, code }] }` with
 * the ids the group uses, which are LIDs, whichever id was asked about; an add answers a number that is not on WhatsApp
 * in a list of its own; and a request WhatsApp refused rejects with `ServerStatusCodeError`. Of adds that follow each
 * other within a second WhatsApp refuses those after the first (429), and it refuses an add that names somebody by a
 * LID alone (400) and an approval of a number that is not on WhatsApp, which has no request pending (500).
 */
describe('people in a group on whatsapp-web.js', () => {
  const GROUP = '120363000000000001@g.us';
  const [ANA, BUDI, CICI] = ['628111000001@c.us', '628111000002@c.us', '628111000003@c.us'];
  /** CICI's number as a caller may write it, where WhatsApp writes it otherwise. */
  const CICI_OTHERWISE = '6208111000003@c.us';
  const UNREGISTERED = '628111000009@c.us';
  const HIDDEN = '111000000000077@lid';
  const OWN = '628000000001@c.us';
  const LIDS: Record<string, string> = { [ANA]: '1001@lid', [BUDI]: '1002@lid', [CICI]: '1003@lid', [OWN]: '1000@lid' };
  const g = globalThis as unknown as { window?: Record<string, unknown> & { WWebJS?: Record<string, unknown> } };

  class Wid {
    constructor(readonly _serialized: string) {}
    get server() {
      return this._serialized.split('@')[1];
    }
    toString() {
      return this._serialized;
    }
  }
  const lidOf = (id: string) => LIDS[id] ?? id;
  const phoneOf = (id: string) => Object.keys(LIDS).find(phone => LIDS[phone] === id);
  const statusError = (status: number) =>
    Object.assign(new Error('refused'), { name: 'ServerStatusCodeError', status });
  const lost = new Error('the connection to WhatsApp closed');
  /** What the page answers one person: a code of their own, or a place outside the list of those it dealt with. */
  type Reply = number | 'unregistered' | 'invite only' | 'unnamed';

  interface Page {
    admin?: boolean;
    addMode?: 'admin_add' | 'all_member_add';
    admins?: string[];
    /** People the page does not let the account change. */
    untouchable?: string[];
    /** A page that does not say whom it lets the account change. */
    silentRights?: boolean;
    /** Per person, by phone or LID: 200 when not named. */
    replies?: Record<string, Reply>;
    /** What a request answers as a whole, in place of one answer per person. */
    whole?: Error | object;
    pending?: string[];
    /** People of whom the page does not know that a number and a LID are both theirs. */
    unmet?: string[];
    /** A LID the page takes for the holder of a number, by that number, which WhatsApp gives to another LID by now. */
    stale?: Record<string, string>;
    /** A LID the page still holds a number for, by that number, though it knows the number as another LID's by now. */
    passed?: Record<string, string>;
    /** Members the group lists by phone number, as a group that does not address by LID does. */
    listedByNumber?: string[];
    /** What WhatsApp answers every question about who is behind an id: a failure, or a LID without its number. */
    lookUp?: Error | 'LID only';
    /** The invitation sender the library calls, which current builds no longer have. */
    invite?: jest.Mock;
    without?: string[];
    withoutHelpers?: boolean;
  }

  function open(page: Page = {}) {
    const replyTo = (id: string): Reply => page.replies?.[id] ?? page.replies?.[phoneOf(id) ?? ''] ?? 200;
    const sent: Record<string, unknown>[] = [];
    const wid = (id: string) => new Wid(id);
    const whole = () => (page.whole instanceof Error ? Promise.reject(page.whole) : Promise.resolve(page.whole));
    const memberIds = [ANA, BUDI, CICI, OWN];
    const listedAs = (id: string) => ((page.listedByNumber ?? []).includes(id) ? id : lidOf(id));
    const members = new Map(
      memberIds.map(id => [
        listedAs(id),
        { id: wid(listedAs(id)), isAdmin: (page.admins ?? []).includes(id), isSuperAdmin: false },
      ]),
    );
    type Member = { id: Wid; isAdmin: boolean };
    const may = (member: Member) => !(page.untouchable ?? []).some(id => lidOf(id) === String(member.id));
    const participants = {
      get: (id: string) => members.get(id),
      canAdd: () => page.admin !== false || page.addMode === 'all_member_add',
    };
    const rights = {
      canRemove: may,
      canPromote: (member: Member) => may(member) && !member.isAdmin,
      canDemote: (member: Member) => may(member) && member.isAdmin,
    };
    const model = {
      id: wid(GROUP),
      name: 'Team',
      iAmAdmin: () => page.admin !== false,
      groupMetadata: {
        participants: page.silentRights ? participants : { ...participants, ...rights },
      },
    };
    const change = (kind: string, permitted: (member: Member) => boolean) => (_chat: unknown, asked: Member[]) => {
      if (asked.some(member => !permitted(member))) {
        return Promise.reject(Object.assign(new Error('Could not perform action.'), { name: 'ActionError' }));
      }
      sent.push({ kind, people: asked.map(member => String(member.id)) });
      if (page.whole) return whole();
      return Promise.resolve({
        status: 207,
        participants: asked.map(member => ({ userWid: member.id, code: `${replyTo(String(member.id)) as number}` })),
      });
    };
    const isMet = (phone: string) => phone in LIDS && !(page.unmet ?? []).includes(phone);
    type Named = { lid?: Wid; phoneNumber?: Wid };
    const names = (people: Named[]) => people.map(({ lid, phoneNumber }) => String(lid ?? phoneNumber));
    const modules: Record<string, unknown> = {
      WAWebWidFactory: { createWid: wid },
      WAWebApiContact: {
        getCurrentLid: (of: Wid) => {
          const taken = Object.keys(page.stale ?? {}).find(lid => page.stale?.[lid] === String(of));
          return taken ? wid(taken) : isMet(String(of)) ? wid(LIDS[String(of)]) : undefined;
        },
        getPhoneNumber: (of: Wid) => {
          const phone = page.stale?.[String(of)] ?? page.passed?.[String(of)] ?? phoneOf(String(of));
          return phone && isMet(phone) ? wid(phone) : undefined;
        },
      },
      WAWebQueryExistsJob: {
        // WhatsApp answers the LID of a number, tells the number of a LID where it may, and has every LID exist.
        queryWidExists: jest.fn((of: Wid) => {
          if (page.lookUp instanceof Error) return Promise.reject(page.lookUp);
          const asked = String(of) === CICI_OTHERWISE ? CICI : String(of);
          if (!page.lookUp) page.unmet = (page.unmet ?? []).filter(id => ![id, LIDS[id]].includes(asked));
          return Promise.resolve(asked === UNREGISTERED ? null : { wid: wid(lidOf(asked)) });
        }),
      },
      WAWebGroupQueryJob: { queryAndUpdateGroupMetadataById: jest.fn().mockResolvedValue(undefined) },
      WAWebChatSendMessages: page.invite ? { sendGroupInviteMessage: page.invite } : {},
      WAWebCollections: { Contact: { gadd: jest.fn() } },
      WAWebModifyParticipantsGroupAction: {
        removeParticipants: change('remove', rights.canRemove),
        promoteParticipants: change('promote', rights.canPromote),
        demoteParticipants: change('demote', rights.canDemote),
      },
      WAWebGroupCreateJob: {
        createGroup: (settings: Record<string, unknown>, people: Named[]) => {
          sent.push({
            title: settings.title,
            onlyAdminsWrite: !settings.announce,
            onlyAdminsEditInfo: !settings.restrict,
            onlyAdminsAdd: settings.memberAddMode === false,
            approval: settings.membershipApprovalMode !== false,
            people: names(people),
          });
          if (page.whole) return whole();
          return Promise.resolve({
            wid: wid(GROUP),
            participants: [OWN, ...names(people)].map(id => ({
              wid: wid(lidOf(id)),
              error: replyTo(id) === 200 ? null : replyTo(id),
            })),
          });
        },
      },
      WAWebGroupModifyParticipantsJob: {
        addGroupParticipants: (_group: Wid, people: Named[]) => {
          if (sent.some(request => request.kind === 'add')) return Promise.reject(statusError(429));
          sent.push({ kind: 'add', people: names(people) });
          if (page.whole) return whole();
          if (people.some(person => !person.phoneNumber)) return Promise.reject(statusError(400));
          const isOut = (id: string) => replyTo(id) === 'unregistered';
          const participants = names(people).flatMap(id => {
            const reply = replyTo(id);
            if (isOut(id) || reply === 'unnamed') return [];
            const code = reply === 'invite only' ? { code: '403', invite_code: 'INVITECODE' } : { code: String(reply) };
            const invite_code_exp = reply === 'invite only' ? '1999999999' : undefined;
            return [{ userWid: wid(lidOf(id)), username: null, subCode: {}, ...code, invite_code_exp }];
          });
          const invitedOutContacts = names(people)
            .filter(isOut)
            .map(id => ({ phoneNumberWid: wid(id), code: '403' }));
          return Promise.resolve({ status: 207, participants, invitedOutContacts });
        },
      },
      WAWebApiMembershipApprovalRequestStore: {
        getMembershipApprovalRequests: () => Promise.resolve((page.pending ?? []).map(id => ({ id: wid(id) }))),
      },
      WAWebGroupMembershipRequestsActionJob: {
        membershipApprovalRequestAction: (_group: Wid, people: Named[], kind: 'Approve' | 'Reject') => {
          sent.push({ kind: kind.toLowerCase(), people: names(people) });
          if (page.whole) return whole();
          const isPending = (id: string) => (page.pending ?? []).some(each => lidOf(each) === lidOf(id));
          if (!names(people).every(isPending)) return Promise.reject(statusError(500));
          const answered = names(people).filter(id => replyTo(id) !== 'unnamed');
          return Promise.resolve(
            answered.map(id => ({
              wid: wid(lidOf(id)),
              error: replyTo(id) === 200 ? null : { name: 'ParticipantError', value: { error: String(replyTo(id)) } },
            })),
          );
        },
      },
    };
    for (const name of page.without ?? []) delete modules[name];
    // From a page.evaluate Meta's `require` answers `undefined` for a module the page has not defined.
    g.window = { require: (name: string) => modules[name] };
    if (!page.withoutHelpers) {
      LoadUtils();
      g.window.WWebJS!.getChat = (id: string) => Promise.resolve(id === GROUP ? model : { id: wid(id) });
      g.window.WWebJS!.getProfilePicThumbToBase64 = () => Promise.resolve('THUMB');
    }

    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = {
      info: { wid: { _serialized: OWN, user: '628000000001' } },
      getChatById: jest.fn().mockResolvedValue({ id: { _serialized: GROUP }, isGroup: true, participants: [] }),
      pupPage: {
        evaluate: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
          Promise.resolve()
            .then(() => fn(...args))
            // What Puppeteer hands back is a copy without the fields that have no value.
            .then(answer => (answer === undefined ? undefined : (JSON.parse(JSON.stringify(answer)) as unknown))),
      },
    };
    return { adapter, sent };
  }

  afterEach(() => {
    delete g.window;
    jest.restoreAllMocks();
  });

  const REFUSALS: [number, new (...args: never[]) => Error][] = [
    [401, EngineRefusedError],
    [403, EngineRefusedError],
    [404, EngineRefusedError],
    [429, EngineThrottledError],
    [500, EngineTransportError],
    [503, EngineTransportError],
  ];

  // The page knows nobody by such a number, so the person would be no member, or have no request pending.
  it.each<[string, (adapter: WhatsAppWebJsAdapter) => Promise<unknown>, string]>([
    ['createGroup', a => a.createGroup('Team', [CICI_OTHERWISE, CICI]), CICI],
    ['addParticipants', a => a.addParticipants(GROUP, [CICI_OTHERWISE, CICI]), CICI],
    ['removeParticipants', a => a.removeParticipants(GROUP, [CICI_OTHERWISE, CICI]), LIDS[CICI]],
    ['approveGroupMembershipRequests', a => a.approveGroupMembershipRequests(GROUP, [CICI_OTHERWISE, CICI]), CICI],
  ])('%s knows a person by a number WhatsApp writes otherwise', async (_op, run, named) => {
    const { adapter, sent } = open({ pending: [LIDS[CICI]], unmet: [CICI] });

    await run(adapter);

    expect(sent.map(request => request.people)).toEqual([[named]]);
  });

  // A create that may have gone through is a 500, and what may have gone out keeps its budget and its Idempotency-Key.
  it.each([
    [403, EngineRefusedError],
    [429, EngineThrottledError],
    [408, EngineTransportError],
    [500, EngineTransportError],
  ])('proves that nothing was sent when WhatsApp answers a lookup with %i', async (status, type) => {
    const { adapter, sent } = open({ lookUp: statusError(status) });

    for (const run of [() => adapter.createGroup('Team', [ANA]), () => adapter.addParticipants(GROUP, [ANA])]) {
      const error: unknown = await run().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(type);
      expect(provesNothingSent(error)).toBe(true);
    }
    expect(sent).toEqual([]);
  });

  describe('createGroup', () => {
    it('makes a group everyone may write in and describe, as WhatsApp does by itself', async () => {
      const { adapter, sent } = open();

      await expect(adapter.createGroup('Team', [ANA])).resolves.toEqual({
        id: GROUP,
        name: 'Team',
        participantsCount: 2,
        isAdmin: true,
      });
      expect(sent).toEqual([
        {
          title: 'Team',
          onlyAdminsWrite: false,
          onlyAdminsEditInfo: false,
          onlyAdminsAdd: true,
          approval: false,
          people: [ANA],
        },
      ]);
    });

    it('counts the people WhatsApp added, and leaves out a number that is not on WhatsApp', async () => {
      const { adapter, sent } = open({ replies: { [BUDI]: 403 } });

      await expect(adapter.createGroup('Team', [ANA, BUDI, UNREGISTERED])).resolves.toMatchObject({
        participantsCount: 2,
      });
      expect(sent[0].people).toEqual([ANA, BUDI]);
    });

    it('names a person given as a LID by their phone number, and leaves out one without a known number', async () => {
      const { adapter, sent } = open();

      await expect(adapter.createGroup('Team', [LIDS[ANA], HIDDEN])).resolves.toMatchObject({ participantsCount: 2 });
      expect(sent[0].people).toEqual([ANA]);
    });

    // The create goes by the number too, so it would put in whoever holds that number now.
    it.each([['stale'], ['passed']] as const)(
      'leaves out a LID whose number is another LID by now (%s to the page)',
      async how => {
        const { adapter, sent } = open({ [how]: { '1999@lid': ANA } });

        await expect(adapter.createGroup('Team', ['1999@lid', BUDI])).resolves.toMatchObject({ participantsCount: 2 });
        expect(sent[0].people).toEqual([BUDI]);
      },
    );

    it.each([
      [403, EngineRefusedError],
      [429, EngineThrottledError],
      // A client repeats a 503, and the group may be there.
      [408, EnginePageError],
      [500, EnginePageError],
      [503, EnginePageError],
    ])('answers a create WhatsApp refused with %i by that status', async (status, type) => {
      const { adapter } = open({ whole: statusError(status) });

      const attempt = adapter.createGroup('Team', [ANA]);

      await expect(attempt).rejects.toBeInstanceOf(type);
      await expect(attempt).rejects.toThrow(String(status));
    });

    it('keeps the error of a create WhatsApp did not answer, since the group may exist', async () => {
      await expect(open({ whole: lost }).adapter.createGroup('Team', [ANA])).rejects.toBe(lost);
    });

    it.each([[{ participants: [] }], [{ wid: {}, participants: [] }]])(
      'answers no placeholder for a group id that cannot be read',
      async whole => {
        await expect(open({ whole }).adapter.createGroup('Team', [ANA])).rejects.toThrow(/id could not be read/);
      },
    );
  });

  describe('addParticipants', () => {
    it('names everybody in one request, and answers each with what WhatsApp said of them', async () => {
      const { adapter, sent } = open({ replies: { [BUDI]: 409, [CICI]: 'unregistered' } });

      await expect(adapter.addParticipants(GROUP, [ANA, BUDI, CICI, UNREGISTERED])).resolves.toEqual([
        { id: ANA, success: true, status: 200, message: 'The participant was added successfully' },
        { id: BUDI, success: false, status: 409, message: 'The participant is already a group member' },
        { id: CICI, success: false, status: 404, message: 'The phone number is not registered on WhatsApp' },
        { id: UNREGISTERED, success: false, status: 404, message: 'The phone number is not registered on WhatsApp' },
      ]);
      expect(sent).toEqual([{ kind: 'add', people: [ANA, BUDI, CICI] }]);
    });

    it.each(REFUSALS)('answers an add WhatsApp refused with %i by that status', async (status, type) => {
      const { adapter } = open({ whole: statusError(status) });

      const attempt = adapter.addParticipants(GROUP, [ANA, BUDI, UNREGISTERED]);

      await expect(attempt).rejects.toBeInstanceOf(type);
      await expect(attempt).rejects.toThrow(String(status));
    });

    it('does not take a code about one person for a refused request', async () => {
      const { adapter } = open({ replies: { [ANA]: 408, [BUDI]: 500 } });

      await expect(adapter.addParticipants(GROUP, [ANA, BUDI])).rejects.toBeInstanceOf(EngineRefusedError);
    });

    it('does not call a person refused whom an admin still has to let in', async () => {
      const { adapter } = open({ admin: false, addMode: 'all_member_add', replies: { [ANA]: 421 } });

      await expect(adapter.addParticipants(GROUP, [ANA])).resolves.toEqual([
        { id: ANA, success: false, status: 421, message: expect.stringContaining('once an admin approves') as string },
      ]);
    });

    it('keeps the error of an add WhatsApp did not answer', async () => {
      await expect(open({ whole: lost }).adapter.addParticipants(GROUP, [ANA, BUDI])).rejects.toBe(lost);
    });

    it('does not call a person added whom the answer does not name', async () => {
      const { adapter } = open({ replies: { [BUDI]: 'unnamed' } });

      const results = await adapter.addParticipants(GROUP, [ANA, BUDI]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        [ANA, true, 200],
        [BUDI, false, undefined],
      ]);
    });

    it('adds a person given as a LID by phone number, and names nobody twice', async () => {
      const { adapter, sent } = open({ unmet: [BUDI] });
      const { queryWidExists } = (g.window!.require as (name: string) => { queryWidExists: jest.Mock })(
        'WAWebQueryExistsJob',
      );

      const results = await adapter.addParticipants(GROUP, [LIDS[ANA], ANA, LIDS[BUDI]]);

      expect(results.map(({ id, success }) => [id, success])).toEqual([
        [LIDS[ANA], true],
        [ANA, true],
        [LIDS[BUDI], true],
      ]);
      expect(sent).toEqual([{ kind: 'add', people: [ANA, BUDI] }]);
      // Whether somebody is on WhatsApp is a question about their number: every LID exists.
      expect(queryWidExists.mock.calls.map(([of]) => String(of))).toEqual([ANA, ANA, LIDS[BUDI]]);
    });

    it('adds a person by the number given when WhatsApp tells only a LID for it', async () => {
      const { adapter, sent } = open({ unmet: [ANA], lookUp: 'LID only' });

      await expect(adapter.addParticipants(GROUP, [ANA])).resolves.toMatchObject([{ id: ANA, success: true }]);
      expect(sent).toEqual([{ kind: 'add', people: [ANA] }]);
    });

    // The add goes by the number, so it would bring in whoever holds that number now.
    it('leaves out a LID whose number WhatsApp names another LID for', async () => {
      const { adapter, sent } = open({ stale: { '1999@lid': ANA } });

      await expect(adapter.addParticipants(GROUP, ['1999@lid', BUDI])).resolves.toEqual([
        expect.objectContaining({ id: '1999@lid', success: false, status: 400 }),
        expect.objectContaining({ id: BUDI, success: true, status: 200 }),
      ]);
      expect(sent).toEqual([{ kind: 'add', people: [BUDI] }]);
    });

    it('leaves out a LID whose number the page knows as another LID by now, and does not ask by that number', async () => {
      const { adapter, sent } = open({ passed: { '1999@lid': ANA } });
      const { queryWidExists } = (g.window!.require as (name: string) => { queryWidExists: jest.Mock })(
        'WAWebQueryExistsJob',
      );

      await expect(adapter.addParticipants(GROUP, ['1999@lid', BUDI])).resolves.toEqual([
        expect.objectContaining({ id: '1999@lid', success: false, status: 400 }),
        expect.objectContaining({ id: BUDI, success: true, status: 200 }),
      ]);
      expect(sent).toEqual([{ kind: 'add', people: [BUDI] }]);
      expect(queryWidExists.mock.calls.map(([of]) => String(of))).toEqual(['1999@lid', BUDI]);
    });

    // WhatsApp refuses the whole request that names somebody by a LID alone, the others with it.
    it('leaves a LID whose phone number is not known out of the request', async () => {
      const { adapter, sent } = open();

      await expect(adapter.addParticipants(GROUP, [HIDDEN, ANA])).resolves.toEqual([
        {
          id: HIDDEN,
          success: false,
          status: 400,
          message: 'WhatsApp adds a participant by phone number, and this session does not know the one behind this id',
        },
        expect.objectContaining({ id: ANA, success: true, status: 200 }),
      ]);
      expect(sent).toEqual([{ kind: 'add', people: [ANA] }]);
      await expect(adapter.addParticipants(GROUP, [HIDDEN, UNREGISTERED])).rejects.toBeInstanceOf(EngineRefusedError);
      expect(sent).toHaveLength(1);
    });

    // The library sent the invitation through a function that current builds of WhatsApp Web export elsewhere and with
    // other arguments. The call failed in the middle of the batch, so it is made only where the function is.
    it('answers 403 for a person who can only be invited, and goes on with the others', async () => {
      const { adapter } = open({ replies: { [ANA]: 'invite only' } });

      await expect(adapter.addParticipants(GROUP, [ANA, BUDI])).resolves.toEqual([
        {
          id: ANA,
          success: false,
          status: 403,
          message: 'The participant can be added by sending private invitation only',
        },
        expect.objectContaining({ id: BUDI, success: true, status: 200 }),
      ]);
      await expect(open({ replies: { [ANA]: 'invite only' } }).adapter.addParticipants(GROUP, [ANA])).rejects.toThrow(
        `${ANA} (403)`,
      );
    });

    it('sends the invitation on a build that has the function, which is a success', async () => {
      const invite = jest.fn().mockResolvedValue({ messageSendResult: 'OK' });
      const { adapter } = open({ invite, replies: { [ANA]: 'invite only', [BUDI]: 403 } });

      const results = await adapter.addParticipants(GROUP, [ANA, BUDI]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        [ANA, true, 403],
        [BUDI, false, 403],
      ]);
      expect(results[0].message).toMatch(/invitation, which was sent/);
      expect(invite.mock.calls).toEqual([
        [{ id: new Wid(ANA) }, GROUP, 'Team', 'INVITECODE', '1999999999', '', 'THUMB'],
      ]);
    });

    it('keeps the 403 of an invitation that was not delivered', async () => {
      const invite = jest.fn().mockResolvedValue({ messageSendResult: 'ERROR_UNKNOWN' });
      const { adapter } = open({ invite, replies: { [ANA]: 'invite only' } });

      await expect(adapter.addParticipants(GROUP, [ANA])).rejects.toBeInstanceOf(EngineRefusedError);
      expect(invite).toHaveBeenCalledTimes(1);
    });

    it('tells who was added when an invitation fails', async () => {
      const invite = jest.fn().mockRejectedValue(lost);
      const { adapter } = open({ invite, replies: { [ANA]: 'invite only' } });

      const results = await adapter.addParticipants(GROUP, [ANA, BUDI]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        [ANA, false, 403],
        [BUDI, true, 200],
      ]);
    });

    it('lets a member who is no admin add where the group lets every member add', async () => {
      const { adapter } = open({ admin: false, addMode: 'all_member_add' });

      await expect(adapter.addParticipants(GROUP, [ANA])).resolves.toEqual([
        expect.objectContaining({ id: ANA, success: true }),
      ]);
    });

    it('refuses a member who is no admin where only admins add, and sends nothing', async () => {
      const { adapter, sent } = open({ admin: false, addMode: 'admin_add' });

      const attempt = adapter.addParticipants(GROUP, [ANA]);

      await expect(attempt).rejects.toBeInstanceOf(EngineRefusedError);
      await expect(attempt).rejects.toThrow(/nothing was sent/);
      expect(sent).toEqual([]);
    });
  });

  describe.each([
    ['removeParticipants', 'remove', []],
    ['promoteParticipants', 'promote', []],
    ['demoteParticipants', 'demote', [ANA, BUDI, CICI]],
  ] as const)('%s', (op, kind, admins) => {
    const openFor = (page: Page = {}) => open({ admins: [...admins], ...page });

    it('answers each person with what WhatsApp said of them, whichever id it names them by', async () => {
      const { adapter, sent } = openFor({ replies: { [LIDS[BUDI]]: 403 } });

      const results = await adapter[op](GROUP, [ANA, BUDI, LIDS[CICI]]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        [ANA, true, 200],
        [BUDI, false, 403],
        [LIDS[CICI], true, 200],
      ]);
      expect(sent).toEqual([{ kind, people: [LIDS[ANA], LIDS[BUDI], LIDS[CICI]] }]);
    });

    // A group that does not address by LID lists its members by number, and that member is who holds it now.
    it('does not take the member listed under a number for a LID the number has passed on from', async () => {
      const { adapter, sent } = openFor({ listedByNumber: [ANA], passed: { '1999@lid': ANA } });

      const results = await adapter[op](GROUP, ['1999@lid', BUDI]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        ['1999@lid', false, 404],
        [BUDI, true, 200],
      ]);
      expect(sent).toEqual([{ kind, people: [LIDS[BUDI]] }]);
    });

    it('refuses a change WhatsApp refused for everyone', async () => {
      const { adapter } = openFor({ replies: { [LIDS[ANA]]: 403 } });

      await expect(adapter[op](GROUP, [ANA])).rejects.toBeInstanceOf(EngineRefusedError);
    });

    it.each(REFUSALS)('answers a request WhatsApp refused with %i by that status', async (status, type) => {
      const attempt = openFor({ whole: statusError(status) }).adapter[op](GROUP, [ANA, BUDI]);

      await expect(attempt).rejects.toBeInstanceOf(type);
      await expect(attempt).rejects.toThrow(String(status));
    });

    it('asks WhatsApp only about members, and only once about each', async () => {
      const { adapter, sent } = openFor();

      const results = await adapter[op](GROUP, [UNREGISTERED, ANA, LIDS[ANA], HIDDEN]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        [UNREGISTERED, false, 404],
        [ANA, true, 200],
        [LIDS[ANA], true, 200],
        [HIDDEN, false, 404],
      ]);
      expect(sent).toEqual([{ kind, people: [LIDS[ANA]] }]);
    });

    it('refuses when nobody named is a member, and sends nothing', async () => {
      const { adapter, sent } = openFor();

      await expect(adapter[op](GROUP, [HIDDEN])).rejects.toBeInstanceOf(EngineRefusedError);
      expect(sent).toEqual([]);
    });

    it('changes the others when the page does not let the account change one of them', async () => {
      const { adapter, sent } = openFor({ untouchable: [ANA] });

      const results = await adapter[op](GROUP, [ANA, BUDI]);

      expect(results).toEqual([
        {
          id: ANA,
          success: false,
          status: 403,
          message: 'WhatsApp Web does not let this account change this participant, so WhatsApp was not asked',
        },
        expect.objectContaining({ id: BUDI, success: true, status: 200 }),
      ]);
      expect(sent).toEqual([{ kind, people: [LIDS[BUDI]] }]);
    });

    it('refuses a change the page refused itself', async () => {
      const { adapter, sent } = openFor({ untouchable: [ANA], silentRights: true });

      await expect(adapter[op](GROUP, [ANA])).rejects.toBeInstanceOf(EngineRefusedError);
      expect(sent).toEqual([]);
    });

    it('does not call a person done whom the answer does not name', async () => {
      const whole = { status: 207, participants: [{ userWid: new Wid(LIDS[ANA]), code: '200' }] };

      const results = await openFor({ whole }).adapter[op](GROUP, [ANA, BUDI]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        [ANA, true, 200],
        [BUDI, false, undefined],
      ]);
      await expect(
        openFor({ whole: { status: 207, participants: [] } }).adapter[op](GROUP, [ANA]),
      ).rejects.toBeInstanceOf(EngineRefusedError);
    });

    it('takes the word of a build that answers no list', async () => {
      await expect(openFor({ whole: {} }).adapter[op](GROUP, [ANA])).resolves.toEqual([
        expect.objectContaining({ id: ANA, success: true, status: 200 }),
      ]);
    });

    it('keeps the error of a change WhatsApp did not answer', async () => {
      await expect(openFor({ whole: lost }).adapter[op](GROUP, [ANA])).rejects.toBe(lost);
    });
  });

  it.each([
    ['promoteParticipants', [ANA]],
    ['demoteParticipants', []],
  ] as const)('%s answers 200 for a person who already is as asked, and sends nothing', async (op, admins) => {
    const { adapter, sent } = open({ admins: [...admins] });

    await expect(adapter[op](GROUP, [ANA])).resolves.toEqual([{ id: ANA, success: true, status: 200 }]);
    expect(sent).toEqual([]);
  });

  it.each([
    ['promoteParticipants', [ANA]],
    ['demoteParticipants', [BUDI]],
  ] as const)('%s tells who already is as asked when WhatsApp refuses the others', async (op, admins) => {
    const { adapter } = open({ admins: [...admins], whole: statusError(403) });

    await expect(adapter[op](GROUP, [ANA, BUDI])).resolves.toEqual([
      { id: ANA, success: true, status: 200 },
      { id: BUDI, success: false, status: 403, message: 'WhatsApp refused the request (403)' },
    ]);
  });

  describe.each([
    ['approveGroupMembershipRequests', 'approve', 'Approved successfully'],
    ['rejectGroupMembershipRequests', 'reject', 'Rejected successfully'],
  ] as const)('%s', (op, kind, done) => {
    it('names everybody in one request, and answers each with what WhatsApp said of them', async () => {
      const { adapter, sent } = open({ pending: [LIDS[ANA], LIDS[BUDI], HIDDEN], replies: { [BUDI]: 409 } });

      await expect(adapter[op](GROUP, [ANA, LIDS[BUDI], HIDDEN])).resolves.toEqual([
        { id: ANA, success: true, status: 200, message: done },
        { id: LIDS[BUDI], success: false, status: 409, message: 'ParticipantConflictError' },
        { id: HIDDEN, success: true, status: 200, message: done },
      ]);
      // By phone number, and by the LID alone where the page knows no more, as the page does it.
      expect(sent).toEqual([{ kind, people: [ANA, BUDI, HIDDEN] }]);
    });

    // WhatsApp can refuse the whole request for one person who has none pending, the others with them.
    it('leaves a person who has no request pending out of the request', async () => {
      const { adapter, sent } = open({ pending: [LIDS[ANA]] });

      await expect(adapter[op](GROUP, [BUDI, LIDS[ANA], ANA])).resolves.toEqual([
        { id: BUDI, success: false, status: 404, message: 'ParticipantRequestNotFoundError' },
        { id: LIDS[ANA], success: true, status: 200, message: done },
        { id: ANA, success: true, status: 200, message: done },
      ]);
      expect(sent).toEqual([{ kind, people: [ANA] }]);
      await expect(adapter[op](GROUP, [BUDI])).rejects.toBeInstanceOf(EngineRefusedError);
      expect(sent).toHaveLength(1);
    });

    // The request listed under that number is the one of whoever holds it now.
    it('does not take the request of a number for that of a LID the number has passed on from', async () => {
      const { adapter, sent } = open({ pending: [ANA, BUDI], passed: { '1999@lid': ANA } });

      await expect(adapter[op](GROUP, ['1999@lid', BUDI])).resolves.toEqual([
        { id: '1999@lid', success: false, status: 404, message: 'ParticipantRequestNotFoundError' },
        { id: BUDI, success: true, status: 200, message: done },
      ]);
      expect(sent).toEqual([{ kind, people: [BUDI] }]);
    });

    it('asks WhatsApp for the other id of a person only when the page does not know it', async () => {
      const { adapter, sent } = open({ pending: [ANA, LIDS[BUDI]], unmet: [ANA, BUDI] });
      const { queryWidExists } = (g.window!.require as (name: string) => { queryWidExists: jest.Mock })(
        'WAWebQueryExistsJob',
      );

      await expect(adapter[op](GROUP, [LIDS[BUDI]])).resolves.toHaveLength(1);
      expect(queryWidExists).not.toHaveBeenCalled();
      await expect(adapter[op](GROUP, [LIDS[ANA]])).resolves.toEqual([
        { id: LIDS[ANA], success: true, status: 200, message: done },
      ]);
      expect(queryWidExists).toHaveBeenCalledTimes(1);
      expect(sent.map(request => request.people)).toEqual([[LIDS[BUDI]], [ANA]]);
    });

    it.each(REFUSALS)('answers a request WhatsApp refused with %i by that status', async (status, type) => {
      const page = { pending: [ANA], whole: statusError(status) };

      await expect(open(page).adapter[op](GROUP, [ANA])).rejects.toBeInstanceOf(type);
      await expect(open(page).adapter[op](GROUP)).rejects.toBeInstanceOf(type);
    });

    it('does not call a requester done whom the answer does not name', async () => {
      const { adapter } = open({ pending: [ANA, BUDI], replies: { [BUDI]: 'unnamed' } });

      const results = await adapter[op](GROUP, [ANA, BUDI]);

      expect(results.map(({ id, success, status }) => [id, success, status])).toEqual([
        [ANA, true, 200],
        [BUDI, false, undefined],
      ]);
      await expect(adapter[op](GROUP, [BUDI])).rejects.toBeInstanceOf(EngineRefusedError);
    });

    it('keeps the error of a request WhatsApp did not answer', async () => {
      await expect(open({ pending: [ANA], whole: lost }).adapter[op](GROUP)).rejects.toBe(lost);
    });

    it('takes every pending request when nobody is named, and none is no failure', async () => {
      const { adapter, sent } = open({ pending: [ANA, LIDS[BUDI]], replies: { [ANA]: 409, [BUDI]: 409 } });

      await expect(adapter[op](GROUP)).resolves.toEqual([
        expect.objectContaining({ id: ANA, success: false, status: 409 }),
        expect.objectContaining({ id: LIDS[BUDI], success: false, status: 409 }),
      ]);
      expect(sent).toEqual([{ kind, people: [ANA, BUDI] }]);
      await expect(open().adapter[op](GROUP)).resolves.toEqual([]);
    });
  });

  const OPS: [string, string, (adapter: WhatsAppWebJsAdapter) => Promise<unknown>][] = [
    ['addParticipants', 'WAWebGroupModifyParticipantsJob', a => a.addParticipants(GROUP, [ANA])],
    ['removeParticipants', 'WAWebModifyParticipantsGroupAction', a => a.removeParticipants(GROUP, [ANA])],
    ['promoteParticipants', 'WAWebModifyParticipantsGroupAction', a => a.promoteParticipants(GROUP, [ANA])],
    ['demoteParticipants', 'WAWebModifyParticipantsGroupAction', a => a.demoteParticipants(GROUP, [ANA])],
    [
      'approveGroupMembershipRequests',
      'WAWebGroupMembershipRequestsActionJob',
      a => a.approveGroupMembershipRequests(GROUP, [ANA]),
    ],
    [
      'rejectGroupMembershipRequests',
      'WAWebGroupMembershipRequestsActionJob',
      a => a.rejectGroupMembershipRequests(GROUP, [ANA]),
    ],
  ];

  it.each(OPS)('%s answers 501 on a build without %s', async (op, name, run) => {
    const attempt = run(open({ without: [name] }).adapter);

    await expect(attempt).rejects.toBeInstanceOf(EngineNotSupportedError);
    await expect(attempt).rejects.toThrow(op);
  });

  it.each(OPS)('%s answers the 409 of a reload on a document that has just been opened', async (_op, _name, run) => {
    for (const bare of [false, true]) {
      const { adapter } = open({ withoutHelpers: true });
      if (bare) g.window = {};

      const failure: unknown = await run(adapter).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(EnginePageReloadingError);
      expect(provesNothingSent(failure)).toBe(true);
    }
  });

  // A removal, a promotion and a demotion read the group the page already holds, so no refusal of a read reaches them.
  const READ_FIRST = OPS.filter(([op]) => !op.endsWith('Participants') || op === 'addParticipants');
  it.each(READ_FIRST)('%s answers the status a refused read of the group carries', async (_op, _name, run) => {
    const { adapter } = open();
    (g.window!.require as (name: string) => { queryAndUpdateGroupMetadataById: jest.Mock })(
      'WAWebGroupQueryJob',
    ).queryAndUpdateGroupMetadataById.mockRejectedValue(statusError(429));

    await expect(run(adapter)).rejects.toBeInstanceOf(EngineThrottledError);
  });
});
