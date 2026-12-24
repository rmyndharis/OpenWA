import type { Client } from 'whatsapp-web.js';
import { WwebjsGroups, readInviteCodeInPage } from './wwebjs-groups';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';

/**
 * Both group reads reported a dead page and then rethrew the raw Puppeteer error, so the caller got
 * HTTP 500 while both routes document 503 (session.controller.ts:446 for the list,
 * group.controller.ts:304 for the membership queue). The list route's own wording says the status
 * exists so a caller is never handed an empty list for a query that never ran; on whatsapp-web.js it
 * could not be produced at all, while Baileys has answered it since baileys-group-list.spec.ts:28.
 */
const logger = createLogger('wwebjs-group-transport-death.spec');

describe('group reads distinguish a dead page from an ordinary failure', () => {
  const transportError = new Error('Protocol error (Runtime.callFunctionOn): Target closed');

  function makeGroups(op: string, reject: unknown): { groups: WwebjsGroups; reportIfPageTransportError: jest.Mock } {
    const client = {
      info: {},
      // requireGroupChat runs before the guarded read, so it must resolve a real group.
      getChatById: jest.fn().mockResolvedValue({ isGroup: true }),
      pupPage: {
        evaluate: op === 'getGroups' ? jest.fn().mockRejectedValue(reject) : jest.fn().mockResolvedValue([]),
      },
      getGroupMembershipRequests:
        op === 'getGroupMembershipRequests' ? jest.fn().mockRejectedValue(reject) : jest.fn().mockResolvedValue([]),
    };
    const reportIfPageTransportError = jest.fn();
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as unknown as Client,
      isPageTransportError: (error: unknown) => error === transportError,
      reportIfPageTransportError,
      logger,
    } as unknown as WwebjsEngineHost;
    return { groups: new WwebjsGroups(host), reportIfPageTransportError };
  }

  const call = (groups: WwebjsGroups, op: string): Promise<unknown> =>
    ({
      getGroups: () => groups.getGroups(),
      getGroupMembershipRequests: () => groups.getGroupMembershipRequests('628123@g.us'),
    })[op]!();

  const OPS = ['getGroups', 'getGroupMembershipRequests'];

  it.each(OPS)('%s answers a dead page with the 503 its route documents', async op => {
    const { groups, reportIfPageTransportError } = makeGroups(op, transportError);

    await expect(call(groups, op)).rejects.toThrow(EngineTransportError);
    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, op);
  });

  // Negative twin: an ordinary page-side failure must still surface untouched, so the fix cannot
  // simply relabel every failure as a retryable 503.
  it.each(OPS)('%s still propagates an ordinary failure unchanged', async op => {
    const refusal = new Error('Evaluation failed: group not found');
    const { groups, reportIfPageTransportError } = makeGroups(op, refusal);

    await expect(call(groups, op)).rejects.toBe(refusal);
    expect(reportIfPageTransportError).not.toHaveBeenCalled();
  });
});

/**
 * The group writes looked the chat up and then called it with no page classification at all, so a
 * dead page answered an opaque 500 and never fed the liveness path, while their routes document 503.
 * The lookup and the converging writes now answer 503 with the death signal; the writes that do not
 * converge report the death and keep their status, so a retrying client cannot apply them twice.
 */
describe('group writes classify a dead page', () => {
  const transportError = new Error('Protocol error (Runtime.callFunctionOn): Target closed');
  const GROUP = '628123@g.us';
  const IMAGE = { data: 'aGVsbG8=', mimetype: 'image/png' };

  type ChatMethods = Record<string, jest.Mock>;

  function makeGroups(chat: ChatMethods | Promise<never>, clientMethods: Record<string, unknown> = {}) {
    const client = {
      info: {},
      getChatById:
        chat instanceof Promise ? jest.fn(() => chat) : jest.fn().mockResolvedValue({ isGroup: true, ...chat }),
      // The page has no job for the invite code, so that read is the library's own call through the chat. A row about
      // the page call overrides it.
      pupPage: {
        evaluate: jest.fn((fn: unknown) => Promise.resolve(fn === readInviteCodeInPage ? 'missing' : undefined)),
      },
      ...clientMethods,
    };
    const reportIfPageTransportError = jest.fn();
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as unknown as Client,
      isPageTransportError: (error: unknown) => error === transportError,
      reportIfPageTransportError,
      logger,
      config: {},
    } as unknown as WwebjsEngineHost;
    return { groups: new WwebjsGroups(host), reportIfPageTransportError };
  }

  // [public op, chat method it calls, invocation]: what still runs the library's own call, which only the invite code
  // read falls back to where the page has no job for it. The group writes are sent in-page (below).
  const CONVERGING: [string, string, (g: WwebjsGroups) => Promise<unknown>][] = [
    ['getGroupInviteCode', 'getInviteCode', g => g.getGroupInviteCode(GROUP)],
  ];
  // The requests about people are sent in-page too, and are answered person by person.
  const NON_CONVERGING: [string, string, (g: WwebjsGroups) => Promise<unknown>][] = [
    ['addParticipants', 'pupPage.evaluate', g => g.addParticipants(GROUP, ['628111@c.us'])],
    ['removeParticipants', 'pupPage.evaluate', g => g.removeParticipants(GROUP, ['628111@c.us'])],
    ['promoteParticipants', 'pupPage.evaluate', g => g.promoteParticipants(GROUP, ['628111@c.us'])],
    ['demoteParticipants', 'pupPage.evaluate', g => g.demoteParticipants(GROUP, ['628111@c.us'])],
    [
      'approveGroupMembershipRequests',
      'pupPage.evaluate',
      g => g.approveGroupMembershipRequests(GROUP, ['628111@c.us']),
    ],
    ['rejectGroupMembershipRequests', 'pupPage.evaluate', g => g.rejectGroupMembershipRequests(GROUP, ['628111@c.us'])],
  ];

  // The group writes are sent in-page, where the page has the job, and converge when repeated.
  const GROUP_WRITES: [string, (g: WwebjsGroups) => Promise<unknown>][] = [
    ['setGroupSubject', g => g.setGroupSubject(GROUP, 's')],
    ['setGroupDescription', g => g.setGroupDescription(GROUP, 'd')],
    ['setGroupMessagesAdminsOnly', g => g.setGroupMessagesAdminsOnly(GROUP, true)],
    ['setGroupInfoAdminsOnly', g => g.setGroupInfoAdminsOnly(GROUP, true)],
    ['setGroupMemberAddMode', g => g.setGroupMemberAddMode(GROUP, 'admins')],
    ['setGroupPicture', g => g.setGroupPicture(GROUP, IMAGE)],
    ['leaveGroup', g => g.leaveGroup(GROUP)],
  ];
  // The invite code is read in-page too.
  const PAGE_WRITES: [string, (g: WwebjsGroups) => Promise<unknown>][] = [
    ...GROUP_WRITES,
    ['getGroupInviteCode', g => g.getGroupInviteCode(GROUP)],
  ];

  // revokeGroupInviteCode runs its write in-page through pupPage.evaluate, not a chat method.
  const REVOKE: [string, string, (g: WwebjsGroups) => Promise<unknown>] = [
    'revokeGroupInviteCode',
    'pupPage.evaluate',
    g => g.revokeGroupInviteCode(GROUP),
  ];

  // deleteGroupPicture sends its request in-page as well, and converges when repeated.
  const DELETE_PICTURE: [string, string, (g: WwebjsGroups) => Promise<unknown>] = [
    'deleteGroupPicture',
    'pupPage.evaluate',
    g => g.deleteGroupPicture(GROUP),
  ];

  const GROUP_WRITES_IN_PAGE = GROUP_WRITES.map(
    ([op, run]): [string, string, (g: WwebjsGroups) => Promise<unknown>] => [op, 'pupPage.evaluate', run],
  );

  it.each([...CONVERGING, ...GROUP_WRITES_IN_PAGE, ...NON_CONVERGING, REVOKE, DELETE_PICTURE])(
    '%s answers a dead page during the group lookup with 503 before calling %s',
    async (op, _method, run) => {
      const lookup = Promise.reject(transportError);
      lookup.catch(() => undefined);
      const { groups, reportIfPageTransportError } = makeGroups(lookup);

      // The lookup rejects before a chat exists, so no write method can have run.
      await expect(run(groups)).rejects.toThrow(EngineTransportError);
      expect(reportIfPageTransportError).toHaveBeenCalledTimes(1);
      expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, op);
    },
  );

  it.each(CONVERGING)('%s answers a dead page in %s with 503 and reports it', async (op, method, run) => {
    const { groups, reportIfPageTransportError } = makeGroups({
      [method]: jest.fn().mockRejectedValue(transportError),
    });

    await expect(run(groups)).rejects.toThrow(EngineTransportError);
    expect(reportIfPageTransportError).toHaveBeenCalledTimes(1);
    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, op);
  });

  it.each(PAGE_WRITES)('%s answers a dead page in the page call with 503 and reports it', async (op, run) => {
    const { groups, reportIfPageTransportError } = makeGroups(
      {},
      { pupPage: { evaluate: jest.fn().mockRejectedValue(transportError) } },
    );

    await expect(run(groups)).rejects.toThrow(EngineTransportError);
    expect(reportIfPageTransportError).toHaveBeenCalledTimes(1);
    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, op);
  });

  it.each(PAGE_WRITES)('%s leaves an ordinary failure in the page call untouched', async (_op, run) => {
    const failure = new Error('Evaluation failed: x');
    const { groups } = makeGroups({}, { pupPage: { evaluate: jest.fn().mockRejectedValue(failure) } });

    await expect(run(groups)).rejects.toBe(failure);
  });

  it.each(NON_CONVERGING)('%s reports a dead page in %s but keeps the raw error', async (op, _method, run) => {
    const { groups, reportIfPageTransportError } = makeGroups(
      {},
      { pupPage: { evaluate: jest.fn().mockRejectedValue(transportError) } },
    );

    await expect(run(groups)).rejects.toBe(transportError);
    expect(reportIfPageTransportError).toHaveBeenCalledTimes(1);
    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, op);
  });

  // The lookup in front of the write is a read: a page that did not answer it in time was asked for nothing else.
  it.each(NON_CONVERGING)('%s answers a lookup that timed out as not sent', async (_op, _method, run) => {
    const lookup = Promise.reject(
      new Error("Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting"),
    );
    lookup.catch(() => undefined);

    await expect(run(makeGroups(lookup).groups)).rejects.toBeInstanceOf(EngineNotSentError);
  });

  it('revokeGroupInviteCode reports a dead page in its write but keeps the raw error', async () => {
    const { groups, reportIfPageTransportError } = makeGroups(
      {},
      { pupPage: { evaluate: jest.fn().mockRejectedValue(transportError) } },
    );

    await expect(groups.revokeGroupInviteCode(GROUP)).rejects.toBe(transportError);
    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, 'revokeGroupInviteCode');
  });

  it('deleteGroupPicture answers a dead page in its request with 503 and reports it', async () => {
    const { groups, reportIfPageTransportError } = makeGroups(
      {},
      { pupPage: { evaluate: jest.fn().mockRejectedValue(transportError) } },
    );

    await expect(groups.deleteGroupPicture(GROUP)).rejects.toThrow(EngineTransportError);
    expect(reportIfPageTransportError).toHaveBeenCalledTimes(1);
    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, 'deleteGroupPicture');
  });

  it('deleteGroupPicture leaves an ordinary failure of its request untouched and unreported', async () => {
    const failure = new Error('Evaluation failed: x');
    const { groups, reportIfPageTransportError } = makeGroups(
      {},
      { pupPage: { evaluate: jest.fn().mockRejectedValue(failure) } },
    );

    await expect(groups.deleteGroupPicture(GROUP)).rejects.toBe(failure);
    expect(reportIfPageTransportError).not.toHaveBeenCalled();
  });

  it('revokeGroupInviteCode leaves an ordinary failure untouched', async () => {
    const failure = new Error('Evaluation failed: x');
    const { groups } = makeGroups({}, { pupPage: { evaluate: jest.fn().mockRejectedValue(failure) } });

    await expect(groups.revokeGroupInviteCode(GROUP)).rejects.toBe(failure);
  });

  it.each(CONVERGING)('%s leaves an ordinary failure in %s untouched and unreported', async (_op, method, run) => {
    const failure = new Error('Evaluation failed: x');
    const { groups, reportIfPageTransportError } = makeGroups({ [method]: jest.fn().mockRejectedValue(failure) });

    await expect(run(groups)).rejects.toBe(failure);
    expect(reportIfPageTransportError).not.toHaveBeenCalled();
  });

  // reportPageDeath hands every failure to the host, whose own classifier ignores an ordinary one.
  it.each(NON_CONVERGING)('%s leaves an ordinary failure in %s untouched', async (_op, _method, run) => {
    const failure = new Error('Evaluation failed: x');
    const { groups } = makeGroups({}, { pupPage: { evaluate: jest.fn().mockRejectedValue(failure) } });

    await expect(run(groups)).rejects.toBe(failure);
  });

  it('preserves the underlying EngineTransportError as cause when readBeforeWrite wraps it as EngineNotSentError', async () => {
    const { groups } = makeGroups(Promise.reject(transportError));

    const err = await groups.addParticipants(GROUP, ['628111@c.us']).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EngineNotSentError);
    expect((err as Error).cause).toBeInstanceOf(EngineTransportError);
    expect(((err as Error).cause as Error).message).toBe((err as Error).message);
  });
});
