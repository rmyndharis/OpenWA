import { BadRequestException } from '@nestjs/common';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { USyncQueryResult, WASocket } from '@whiskeysockets/baileys';
import { markNothingSent } from '../../common/errors/engine-not-sent.error';
import { canBePhoneNumber, parseWaId, sendChatId, userPart, whatsappWebBuildsWid } from '../identity/wa-id';
import { guardLookup, withQueryDeadline } from './baileys-query-deadline';

/**
 * Refuses, with a 400 that proves nothing was sent, an id WhatsApp Web builds no wid from, as whatsapp-web.js does on
 * the routes it serves.
 * Baileys hands WhatsApp whatever id it is given, and WhatsApp can leave a request about such an id unanswered. The
 * rule is one of form: an id it accepts can still be one WhatsApp knows nothing of. `handed` is the id as the request
 * would carry it: a chat as a send files it, a person of a list as `toParticipantWid` qualifies them.
 */
export function assertBuildableId(id: string, handed = sendChatId(id)): void {
  if (whatsappWebBuildsWid(handed)) return;
  const phone = parseWaId(handed).kind === 'user';
  const hint = phone ? ': a phone id is the number with its country code in digits, as in 628123456789@c.us' : '';
  throw markNothingSent(new BadRequestException(`${id} is not an id WhatsApp accepts${hint}`));
}

/** The server query that asks which LID WhatsApp holds for a phone. */
export function phoneLidQuery(library: typeof BaileysLib, phone: string) {
  return new library.USyncQuery()
    .withLIDProtocol()
    .withContext('background')
    .withUser(new library.USyncUser().withId(`${phone}@s.whatsapp.net`));
}

/**
 * The `<lid>@lid` a {@link phoneLidQuery} answer names for the phone, or null when it names none. An answer that
 * names the phone twice is not trusted for either.
 */
export function lidOfPhone(result: USyncQueryResult | undefined, phone: string): string | null {
  const matches = result?.list.filter(row => parseWaId(row.id).kind === 'user' && userPart(row.id) === phone);
  const lid = matches?.length === 1 ? matches[0].lid : undefined;
  return typeof lid === 'string' && parseWaId(lid).kind === 'lid' ? `${userPart(lid)}@lid` : null;
}

/**
 * Confirm a phone/LID pair with the public server query, without reading Baileys' signal cache. A query
 * WhatsApp refuses or a connection that closes under it rejects as a 503 (see guardLookup), not a raw 500.
 */
export async function queryLidPhone(
  socket: WASocket,
  library: typeof BaileysLib,
  phone: string,
  lid: string,
  budgetMs: number,
): Promise<boolean> {
  // A phone side that is no number with its country code (a caller's id in national form, or written with a `+`) is
  // not asked about, as a send asks no LID for one: WhatsApp left such a lookup unanswered.
  if (!canBePhoneNumber(phone)) return false;
  const result = await guardLookup(
    withQueryDeadline(
      socket.executeUSyncQuery(phoneLidQuery(library, phone)),
      budgetMs,
      'WhatsApp did not answer the LID identity query in time',
    ),
    'The LID identity query',
  );
  return lidOfPhone(result, phone) === `${lid}@lid`;
}
