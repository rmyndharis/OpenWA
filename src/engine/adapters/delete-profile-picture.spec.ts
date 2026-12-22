import { Boom } from '@hapi/boom';
import type { WASocket } from '@whiskeysockets/baileys';
import type { Client } from 'whatsapp-web.js';
import { BaileysContacts, type BaileysContactsHost } from './baileys-contacts';
import { WwebjsProfile } from './wwebjs-profile';
import { deleteGroupPictureInPage } from './wwebjs-groups';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

/**
 * Delete the account's OWN profile picture, the fourth of the §29.5.3 backlog.
 *
 * whatsapp-web.js sends the request in the page, as the removal of a group's picture does, and answers by the status
 * WhatsApp gave (wwebjs-profile-picture-delete.spec.ts runs the page job against the library's own page code). The
 * library's `Client.deleteProfilePicture(): Promise<boolean>` reads every status as `false`, which left a rate limit or
 * a server error reading as a refusal, and asks WhatsApp only when the page's own copy of the picture allows it.
 *
 * Baileys resolves `void` and has no refusal signal at all, so it reports success whenever the
 * write is acknowledged. Its `removeProfilePicture` takes a JID and is already wired for
 * `deleteGroupPicture`; the own-account call is the same symbol with the self JID, which is why
 * an unknown self JID has to fail loudly rather than silently target nothing.
 */

const logger = createLogger('delete-profile-picture.spec');

describe('WwebjsProfile.deleteProfilePicture', () => {
  const OWN = '628000000001@c.us';

  /** A client whose page answers the delete with `answer`. */
  function clientAnswering(answer: number | 'missing') {
    return { info: { wid: { _serialized: OWN } }, pupPage: { evaluate: jest.fn().mockResolvedValue(answer) } };
  }

  function makeProfile(client: unknown): WwebjsProfile {
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as Client,
      logger,
    } as unknown as WwebjsEngineHost;
    return new WwebjsProfile(host);
  }

  it('a confirmed delete resolves, and the page job is asked for the account itself', async () => {
    const client = clientAnswering(200);
    await expect(makeProfile(client).deleteProfilePicture()).resolves.toBeUndefined();
    expect(client.pupPage.evaluate).toHaveBeenCalledTimes(1);
    expect(client.pupPage.evaluate).toHaveBeenCalledWith(deleteGroupPictureInPage, OWN);
  });

  it('reports a status WhatsApp refused with as a refusal', async () => {
    await expect(makeProfile(clientAnswering(403)).deleteProfilePicture()).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it('reports a rate limit as the retryable failure it is', async () => {
    await expect(makeProfile(clientAnswering(429)).deleteProfilePicture()).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('answers 501 for a page without the job', async () => {
    await expect(makeProfile(clientAnswering('missing')).deleteProfilePicture()).rejects.toBeInstanceOf(
      EngineNotSupportedError,
    );
  });
});

describe('BaileysContacts.deleteProfilePicture', () => {
  const never = (): Promise<never> => new Promise<never>(() => undefined);

  function makeContacts(
    sock: Record<string, jest.Mock>,
    opts: { selfJid?: string; budgetMs?: number } = {},
  ): BaileysContacts {
    const host = {
      ensureReady: () => undefined,
      getSocket: () => sock as unknown as WASocket,
      logger,
      normalizedSelfJid: () => (opts.selfJid === undefined ? '628177@s.whatsapp.net' : opts.selfJid),
      sessionProxyUrl: () => undefined,
      listContacts: () => [],
      findContact: () => null,
      resolvePhone: () => null,
      listChats: () => [],
      lastMessage: () => null,
      toEngineJid: (j: string) => j,
      toNeutralJid: (j: string) => j,
    } as unknown as BaileysContactsHost;
    return new BaileysContacts(host, opts.budgetMs ?? 500);
  }

  it("removes the picture for the account's OWN jid", async () => {
    const removeProfilePicture = jest.fn().mockResolvedValue(undefined);
    await expect(makeContacts({ removeProfilePicture }).deleteProfilePicture()).resolves.toBeUndefined();
    expect(removeProfilePicture).toHaveBeenCalledWith('628177@s.whatsapp.net');
  });

  // Mirrors setProfilePicture: an unknown self JID must fail loudly. Passing an empty string would
  // send the removal at nothing while the endpoint reported success.
  it('fails with EngineNotReadyError when the own JID is not known yet', async () => {
    const removeProfilePicture = jest.fn().mockResolvedValue(undefined);
    const rejection = makeContacts({ removeProfilePicture }, { selfJid: '' }).deleteProfilePicture();
    await expect(rejection).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(rejection).rejects.toThrow(/own JID/i);
    expect(removeProfilePicture).not.toHaveBeenCalled();
  });

  it('reports an unconfirmed write rather than resolving on a silent socket', async () => {
    const contacts = makeContacts({ removeProfilePicture: jest.fn(never) }, { budgetMs: 15 });
    await expect(contacts.deleteProfilePicture()).rejects.toBeInstanceOf(EngineTransportError);
  });

  const ONE_PIXEL_PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  it('setProfilePicture fails with EngineNotReadyError when the own JID is not known yet', async () => {
    const updateProfilePicture = jest.fn().mockResolvedValue(undefined);
    const rejection = makeContacts({ updateProfilePicture }, { selfJid: '' }).setProfilePicture({
      mimetype: 'image/png',
      data: ONE_PIXEL_PNG,
    });
    await expect(rejection).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(rejection).rejects.toThrow(/own JID/i);
    expect(updateProfilePicture).not.toHaveBeenCalled();
  });

  it.each([
    ['setProfileStatus', 'updateProfileStatus', (c: BaileysContacts) => c.setProfileStatus('Busy')],
    [
      'setProfilePicture',
      'updateProfilePicture',
      (c: BaileysContacts) => c.setProfilePicture({ mimetype: 'image/png', data: ONE_PIXEL_PNG }),
    ],
    ['deleteProfilePicture', 'removeProfilePicture', (c: BaileysContacts) => c.deleteProfilePicture()],
  ] as const)('%s maps server IQ refusal, throttle, and timeout codes', async (_name, method, call) => {
    const refused = jest.fn().mockRejectedValue(new Boom('not-authorized', { data: 403 }));
    await expect(call(makeContacts({ [method]: refused }))).rejects.toBeInstanceOf(EngineRefusedError);

    const throttled = jest.fn().mockRejectedValue(new Boom('rate-overlimit', { data: 429 }));
    await expect(call(makeContacts({ [method]: throttled }))).rejects.toBeInstanceOf(EngineThrottledError);

    const timedOut = jest.fn().mockRejectedValue(new Boom('request-timeout', { data: 408 }));
    await expect(call(makeContacts({ [method]: timedOut }))).rejects.toBeInstanceOf(EngineTransportError);
  });

  // Baileys changes the status text through a GraphQL query, whose refusals carry no numeric code in `data`.
  it.each([
    [
      'a GraphQL error',
      new Boom('GraphQL server error: Forbidden', { statusCode: 403, data: { message: 'Forbidden' } }),
      EngineRefusedError,
    ],
    [
      'a GraphQL rate limit',
      new Boom('GraphQL server error: rate limited', { statusCode: 429, data: { message: 'rate limited' } }),
      EngineThrottledError,
    ],
    [
      'a result other than SUCCESS',
      new Boom('Failed to update profile status', { statusCode: 400, data: { result: 'FAILURE' } }),
      EngineRefusedError,
    ],
  ])('setProfileStatus maps %s', async (_label, failure, expected) => {
    const updateProfileStatus = jest.fn().mockRejectedValue(failure);
    await expect(makeContacts({ updateProfileStatus }).setProfileStatus('Busy')).rejects.toBeInstanceOf(expected);
  });

  it('setProfileStatus leaves an answer it cannot read as it is', async () => {
    const failure = new Boom('Failed to update text status, unexpected response structure.', {
      statusCode: 400,
      data: { tag: 'iq', attrs: {} },
    });
    const updateProfileStatus = jest.fn().mockRejectedValue(failure);
    await expect(makeContacts({ updateProfileStatus }).setProfileStatus('Busy')).rejects.toBe(failure);
  });
});
