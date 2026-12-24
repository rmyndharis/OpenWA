/** A change to the members of a group, by the name WhatsApp Web's own action has for it. */
export type MemberChange = 'removeParticipants' | 'promoteParticipants' | 'demoteParticipants';

/** A request about people in a group, which WhatsApp answers person by person. `ids: null` is every pending request. */
export type PeopleRequest =
  | { kind: 'createGroup'; title: string; ids: string[] }
  | { kind: 'addParticipants' | MemberChange; groupId: string; ids: string[] }
  | { kind: 'Approve' | 'Reject'; groupId: string; ids: string[] | null };

/**
 * What became of one person: the status WhatsApp gave, or none when it did not say. `local` marks one the page decided
 * without asking WhatsApp, `refused` one whose whole request WhatsApp refused, so that the status is not about the
 * person, and `invited` one who was sent a private invitation in place of being added.
 */
export interface PersonAnswer {
  id: string;
  status?: number;
  local?: true;
  refused?: true;
  invited?: boolean;
}

/**
 * What the page answers: the people, and in `refused` the status of a request WhatsApp refused as a whole (`local` when
 * the page refused it itself, `unsent` when it was a lookup ahead of the change, which was then not sent). `'missing'`
 * and `'no-helpers'` are those of {@link PageWriteAnswer}: nothing was sent.
 */
export type PeopleAnswer =
  | { people: PersonAnswer[]; refused?: number; local?: true; unsent?: boolean; groupId?: string }
  | 'missing'
  | 'no-helpers';

/**
 * Create a group, or change who is in one, IN-PAGE through the jobs WhatsApp Web itself uses for it, and answer what
 * WhatsApp said of each person. The library drops most of that: a removal, promotion or demotion WhatsApp refused
 * resolved `{ status: 200 }`, a refused add became a 400 and a refused create a text without its status, and an
 * approval that failed half way answered an empty list. It also asks for the wrong thing: `createGroup` hands the job
 * `announce` and `restrict` as settings while the job reads them as "everyone may", so a new group let only its admins
 * write, and a person given as a LID went out with the LID as the phone number, for which WhatsApp refuses the whole
 * group. An add was refused for every account that is no admin, also in a group where all members may add.
 *
 * Everybody is named in one request, as the page does it. The library sent an add or an answer to a join request person
 * by person, and of adds that follow each other within a second WhatsApp refuses those after the first (`429`), so only
 * the first people were added.
 *
 * A failure that carries no status is no answer and is let through. Self-contained, since Puppeteer ships it to the
 * page as source.
 */
export async function askAboutPeopleInPage(request: PeopleRequest): Promise<PeopleAnswer> {
  type Module = Record<string, unknown> | undefined;
  type Call = (...args: unknown[]) => unknown;
  type Wid = { server?: unknown; toString(): string };
  type Member = { id: Wid; isAdmin?: boolean };
  type Group = {
    name?: string;
    formattedTitle?: string;
    groupMetadata?: { participants?: { get: (id: string) => Member | undefined } };
  };
  /** A person to answer for. One WhatsApp is asked about has `ids`, the spellings it may name them by. */
  type Row = PersonAnswer & { ids?: string[] };
  /** What WhatsApp said of a person, by phone or by LID, whichever the group uses. */
  type Told = { ids: unknown[]; status: unknown; invited?: boolean };
  const w = window as unknown as { require?: (m: string) => unknown; WWebJS?: Record<string, unknown> };
  const find = (name: string): Module => {
    try {
      return w.require?.(name) as Module;
    } catch {
      return undefined;
    }
  };
  const call = (mod: unknown, name: string): Call | undefined => {
    const fn = (mod as Module)?.[name];
    return typeof fn === 'function' ? (fn as Call).bind(mod) : undefined;
  };

  const getChat = call(w.WWebJS, 'getChat');
  // A document that a reload has just opened has no helpers yet.
  if (!getChat) return 'no-helpers';

  const createWid = call(find('WAWebWidFactory'), 'createWid') as ((id: string) => Wid) | undefined;
  const phoneOf = call(find('WAWebApiContact'), 'getPhoneNumber') as ((lid: Wid) => Wid | undefined) | undefined;
  const lidOf = call(find('WAWebApiContact'), 'getCurrentLid') as ((phone: Wid) => Wid | undefined) | undefined;
  const query = call(find('WAWebQueryExistsJob'), 'queryWidExists');
  if (!createWid || !query) return 'missing';
  const refresh = call(find('WAWebGroupQueryJob'), 'queryAndUpdateGroupMetadataById');
  const groupOf = async (id: string): Promise<Group> => (await getChat(id, { getAsModel: false })) as Group;
  /** The status in a failure, which WhatsApp's refusal has and the page's own refusal (`ActionError`) stands for. */
  const statusOf = (err: unknown): number | undefined => {
    const failure = err as { name?: unknown; status?: unknown } | undefined;
    const status = failure?.name === 'ActionError' ? 403 : Number(failure?.status);
    return status >= 400 ? status : undefined;
  };
  /** One request about everybody in `rows` who has ids. A refused one is told of each of them. */
  const askOnce = async (rows: Row[], send: () => Promise<Told[]>): Promise<PeopleAnswer> => {
    // Named field by field: a row also carries an object of the page, which cannot leave the page.
    const tell = (answerFor: (ids: string[]) => Omit<PersonAnswer, 'id'>): PersonAnswer[] =>
      rows.map(({ id, status, local, ids }) => ({ id, ...(ids ? answerFor(ids) : { status, local }) }));
    if (!rows.some(row => row.ids)) return { people: tell(() => ({})) };
    try {
      const told = await send();
      const people = tell(ids => {
        const answer = told.find(each => each.ids.some(id => ids.includes(String(id))));
        return answer ? { status: Number(answer.status), invited: answer.invited } : {};
      });
      return { people };
    } catch (err) {
      const refused = statusOf(err);
      if (!refused) throw err;
      return { refused, people: tell(() => ({ status: refused, refused: true })) };
    }
  };
  /** The number the page holds for a LID, which it keeps after it learned that the number is another LID's by now. */
  const numberOfLid = (lid: Wid) => {
    const phone = phoneOf?.(lid);
    const holder = phone && lidOf?.(phone);
    return !holder || String(holder) === String(lid) ? phone : undefined;
  };
  const numberOf = (wid: Wid) => (wid.server === 'lid' ? numberOfLid(wid) : wid);
  /**
   * Ask WhatsApp who is behind an id. It adds people by phone number and refuses a whole request that names somebody by
   * a LID alone, so a person whose number the page does not know is not asked for.
   */
  const lookUp = async (id: string): Promise<Row & { phone?: Wid }> => {
    const wid = createWid(id);
    const found = ((await query(numberOf(wid) ?? wid)) as { wid?: Wid } | null | undefined)?.wid;
    if (!found) return { id, status: 404, local: true };
    // The number the page held for a LID has passed to another account, which is who the number would bring in.
    if (wid.server === 'lid' && found.server === 'lid' && String(found) !== String(wid)) {
      return { id, status: 400, local: true };
    }
    // The answer has told the page the number as WhatsApp writes it, which is not always as the caller does.
    const phone = numberOf(found) ?? numberOf(wid);
    return phone ? { id, phone, ids: [String(phone), String(found)] } : { id, status: 400, local: true };
  };
  /** One after the other, since each is a question to WhatsApp. */
  const lookUpAll = async (ids: string[]) => {
    const rows: Awaited<ReturnType<typeof lookUp>>[] = [];
    for (const id of ids) rows.push(await lookUp(id));
    const phones = new Map(rows.flatMap(({ phone }) => (phone ? [[String(phone), phone] as const] : [])));
    return { rows, asked: [...phones.values()].map(phoneNumber => ({ phoneNumber })) };
  };
  const bothIds = (wid: Wid) =>
    [wid, wid.server === 'lid' ? numberOfLid(wid) : lidOf?.(wid)].filter(Boolean).map(String);
  /** Find somebody by the ids the page knows them by, else by those WhatsApp answers. */
  const findBy = async <T>(id: string, by: (ids: string[]) => T | undefined): Promise<T | undefined> =>
    by(bothIds(createWid(id))) ?? by((await lookUp(id)).ids ?? []);

  let unsent = true;
  try {
    switch (request.kind) {
      case 'createGroup': {
        const create = call(find('WAWebGroupCreateJob'), 'createGroup');
        if (!create) return 'missing';
        const { asked } = await lookUpAll(request.ids);
        const settings = {
          title: request.title,
          // Everyone may write and edit the info, and admins add people: what WhatsApp gives a group by itself.
          announce: true,
          restrict: true,
          memberAddMode: false,
          membershipApprovalMode: false,
          ephemeralDuration: 0,
          addressingModeOverride: 'lid',
        };
        unsent = false;
        const made = (await create(settings, asked)) as { wid?: Wid; participants?: { wid: Wid; error?: unknown }[] };
        return {
          groupId: made.wid && String(made.wid),
          people: (made.participants ?? []).map(({ wid, error }) => ({
            id: String(wid),
            status: Number(error ?? 200),
          })),
        };
      }

      case 'addParticipants': {
        const add = call(find('WAWebGroupModifyParticipantsJob'), 'addGroupParticipants');
        if (!refresh || !add) return 'missing';
        await refresh({ id: request.groupId });
        const chat = await groupOf(request.groupId);
        const mayAdd = call(chat.groupMetadata?.participants, 'canAdd') ?? call(chat, 'iAmAdmin');
        if (!mayAdd?.()) return { people: [], refused: 403, local: true };
        const group = createWid(request.groupId);
        type Added = { userWid: Wid; code: unknown; invite_code?: unknown; invite_code_exp?: unknown };
        // The builds that keep this function here take the positional arguments whatsapp-web.js passes. On a later one
        // a person who can only be invited is a 403 of their own.
        const invite = call(find('WAWebChatSendMessages'), 'sendGroupInviteMessage');
        const sendInvitation = async (to: Wid, { invite_code, invite_code_exp }: Added): Promise<boolean> => {
          // Only a person who can be invited comes with a code.
          if (!invite || !invite_code) return false;
          call((find('WAWebCollections') as { Contact?: unknown } | undefined)?.Contact, 'gadd')?.(to, {
            silent: true,
          });
          const person = await getChat(String(to), { getAsModel: false });
          if (!person) return false;
          const sent = (await invite(
            person,
            request.groupId,
            chat.formattedTitle || chat.name,
            invite_code,
            String(invite_code_exp),
            '',
            await call(w.WWebJS, 'getProfilePicThumbToBase64')?.(group),
          )) as { messageSendResult?: unknown } | undefined;
          return sent?.messageSendResult === 'OK';
        };
        const { rows, asked } = await lookUpAll(request.ids);
        return await askOnce(rows, async () => {
          const answer = (await add(group, asked)) as {
            participants: Added[];
            invitedOutContacts?: { phoneNumberWid: unknown }[];
          };
          // A number that is not on WhatsApp is answered apart from the others.
          const told: Told[] = (answer.invitedOutContacts ?? []).map(each => ({
            ids: [each.phoneNumberWid],
            status: 404,
          }));
          for (const each of answer.participants) {
            const phone = rows.find(row => row.ids?.includes(String(each.userWid)))?.phone;
            // The others are in the group by now, so an invitation that fails is about this person alone.
            const invited = phone ? await sendInvitation(phone, each).catch(() => false) : false;
            told.push({ ids: [each.userWid], status: each.code, invited });
          }
          return told;
        });
      }

      case 'Approve':
      case 'Reject': {
        const act = call(find('WAWebGroupMembershipRequestsActionJob'), 'membershipApprovalRequestAction');
        const stored = call(find('WAWebApiMembershipApprovalRequestStore'), 'getMembershipApprovalRequests');
        if (!refresh || !act || !stored) return 'missing';
        await refresh({ id: request.groupId });
        const group = createWid(request.groupId);
        const pending = ((await stored(group)) as { id: Wid }[]).map(each => each.id);
        const rows: (Row & { wid?: Wid })[] = [];
        for (const id of request.ids ?? pending.map(String)) {
          const wid = await findBy(id, ids => pending.find(each => bothIds(each).some(one => ids.includes(one))));
          // One person with no request pending can fail the whole approval: WhatsApp answered 500 to one.
          rows.push(wid ? { id, wid, ids: bothIds(wid) } : { id, status: 404, local: true });
        }
        const asked = [...new Set(rows.flatMap(({ wid }) => wid ?? []))].map(wid => {
          const phoneNumber = numberOf(wid);
          return phoneNumber ? { phoneNumber } : { lid: wid };
        });
        return await askOnce(rows, async () => {
          const answers = (await act(group, asked, request.kind)) as {
            wid: unknown;
            phoneNumber?: unknown;
            error?: { value?: { error?: unknown } } | null;
          }[];
          return answers.map(({ wid, phoneNumber, error }) => ({
            ids: [wid, phoneNumber],
            status: error?.value?.error ?? 200,
          }));
        });
      }

      default: {
        const act = call(find('WAWebModifyParticipantsGroupAction'), request.kind);
        if (!act) return 'missing';
        const chat = await groupOf(request.groupId);
        const members = chat.groupMetadata?.participants;
        const may = call(
          members,
          { removeParticipants: 'canRemove', promoteParticipants: 'canPromote', demoteParticipants: 'canDemote' }[
            request.kind
          ],
        );
        const rows: (Row & { member?: Member })[] = [];
        for (const id of request.ids) {
          const member = await findBy(id, ids => ids.map(each => members?.get(each)).find(Boolean));
          if (!member) rows.push({ id, status: 404, local: true });
          // The page refuses a change to what already holds, and refuses everyone named with it.
          else if (
            request.kind !== 'removeParticipants' &&
            Boolean(member.isAdmin) === (request.kind === 'promoteParticipants')
          ) {
            rows.push({ id, status: 200, local: true });
          } else if (may && !may(member)) rows.push({ id, status: 403, local: true });
          else rows.push({ id, member, ids: bothIds(member.id) });
        }
        const asked = [...new Set(rows.flatMap(row => row.member ?? []))];
        return await askOnce(rows, async () => {
          const answer = (await act(chat, asked)) as
            { participants?: { userWid: unknown; code: unknown }[] } | undefined;
          // A build that answers no list at all has only said that it took the request.
          return answer?.participants
            ? answer.participants.map(each => ({ ids: [each.userWid], status: each.code }))
            : rows.map(row => ({ ids: row.ids ?? [], status: 200 }));
        });
      }
    }
  } catch (err) {
    const refused = statusOf(err);
    if (!refused) throw err;
    return { people: [], refused, unsent };
  }
}
