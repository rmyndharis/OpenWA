import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ContactService } from './contact.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { WwebjsContacts } from '../../engine/adapters/wwebjs-contacts';
import type { WwebjsEngineHost } from '../../engine/adapters/wwebjs-host';

describe('ContactService', () => {
  const makeService = (engine: Partial<IWhatsAppEngine> | undefined) => {
    const engines = new EngineRegistry();
    if (engine) engines.set('s1', engine as IWhatsAppEngine);
    return new ContactService(engines);
  };

  it('throws 400 when the session is not started', () => {
    expect(() => makeService(undefined).getContacts('s1')).toThrow(BadRequestException);
  });

  it('getBlockedContacts delegates to the engine and returns the bare id list', async () => {
    const getBlockedContacts = jest.fn().mockResolvedValue(['628111@c.us']);
    await expect(makeService({ getBlockedContacts }).getBlockedContacts('s1')).resolves.toEqual(['628111@c.us']);
    expect(getBlockedContacts).toHaveBeenCalledTimes(1);
  });

  it('getBlockedContacts throws 400 when the session is not started', () => {
    expect(() => makeService(undefined).getBlockedContacts('s1')).toThrow(BadRequestException);
  });

  it('listContacts returns the whole set, unwindowed', async () => {
    const big = Array.from({ length: 1500 }, (_, i) => ({ id: `${i}@c.us` }));
    const getContacts = jest.fn().mockResolvedValue(big);
    await expect(makeService({ getContacts }).listContacts('s1')).resolves.toHaveLength(1500);
    expect(() => makeService(undefined).listContacts('s1')).toThrow(BadRequestException);
  });

  it('caps an unbounded contacts list at the default limit (1000)', async () => {
    const big = Array.from({ length: 1500 }, (_, i) => ({ id: `${i}@c.us` }));
    const getContacts = jest.fn().mockResolvedValue(big);
    await expect(makeService({ getContacts }).getContacts('s1')).resolves.toHaveLength(1000);
  });

  it('applies limit/offset to the contacts list', async () => {
    const big = Array.from({ length: 50 }, (_, i) => ({ id: `${i}@c.us` }));
    const getContacts = jest.fn().mockResolvedValue(big);
    const page = (await makeService({ getContacts }).getContacts('s1', { limit: 5, offset: 10 })) as { id: string }[];
    expect(page).toHaveLength(5);
    expect(page[0].id).toBe('10@c.us');
  });

  it('maps a missing contact to 404', async () => {
    const svc = makeService({ getContactById: jest.fn().mockResolvedValue(null) });
    await expect(svc.getContactById('s1', 'c404')).rejects.toBeInstanceOf(NotFoundException);
  });

  // whatsapp-web.js refuses an id that repeats the `.0` agent suffix, a Meta-hosted id and a bare number, which the
  // write routes take as the account they name; a picture batch still answers under the ids it was asked about.
  it.each([' 628111.0.0@C.US', '628111@hosted', '628111'])(
    'reads a contact and its picture under the account %p names, as the write routes do',
    async written => {
      const getContactById = jest.fn().mockResolvedValue({ id: '628111@c.us' });
      const getProfilePicture = jest.fn().mockResolvedValue('https://pps.example/a.jpg');
      const svc = makeService({ getContactById, getProfilePicture });

      await svc.getContactById('s1', written);
      await svc.getProfilePicture('s1', written);
      const batch = await svc.getProfilePictures('s1', [written]);

      expect(getContactById).toHaveBeenCalledWith('628111@c.us');
      expect(getProfilePicture.mock.calls).toEqual([['628111@c.us'], ['628111@c.us']]);
      expect(batch).toEqual({ [written]: 'https://pps.example/a.jpg' });
    },
  );

  it('delegates getNumberId to the engine (canonical JID resolution)', async () => {
    const getNumberId = jest.fn().mockResolvedValue('628123@c.us');
    await expect(makeService({ getNumberId }).getNumberId('s1', '628123')).resolves.toBe('628123@c.us');
    expect(getNumberId).toHaveBeenCalledWith('628123');
  });

  it('delegates resolveContactPhone to the engine', async () => {
    const resolveContactPhone = jest.fn().mockResolvedValue('628123456789');
    await expect(makeService({ resolveContactPhone }).resolveContactPhone('s1', '123@lid')).resolves.toBe(
      '628123456789',
    );
    expect(resolveContactPhone).toHaveBeenCalledWith('123@lid');
  });

  describe('getContactLid', () => {
    it('delegates to the engine', async () => {
      const getContactLid = jest.fn().mockResolvedValue('123@lid');
      await expect(makeService({ getContactLid }).getContactLid('s1', '628123456789')).resolves.toBe('123@lid');
      expect(getContactLid).toHaveBeenCalledWith('628123456789');
    });

    it('lets a failed lookup through: unlike resolveContactPhone, a null here would claim "no lid"', async () => {
      const failure = new EngineTransportError('WhatsApp did not answer the LID lookup');
      const svc = makeService({ getContactLid: jest.fn().mockRejectedValue(failure) });
      await expect(svc.getContactLid('s1', '628123456789')).rejects.toBe(failure);
    });

    it('throws 400 when the session is not started', () => {
      expect(() => makeService(undefined).getContactLid('s1', '628123456789')).toThrow(BadRequestException);
    });

    // The digits of a privacy id or a group id are no phone number: the engines keep nothing but digits, so the
    // id would be looked up as a stranger's number and answer null, or that stranger's LID.
    it.each([
      '234767895240796@lid',
      '120363021234567890@g.us',
      '123456789@newsletter',
      'status@broadcast',
      '6281@c.us@c.us',
    ])('refuses %s with 400 before an engine is asked', id => {
      const getContactLid = jest.fn();

      expect(() => makeService({ getContactLid }).getContactLid('s1', id)).toThrow(BadRequestException);
      expect(getContactLid).not.toHaveBeenCalled();
    });

    it.each(['628123456789', '+62 812-3456-7890', '628123456789@c.us', '628123456789@s.whatsapp.net', 'abc'])(
      'hands %s to the engine, which keeps its digits',
      async typed => {
        const getContactLid = jest.fn().mockResolvedValue(null);

        await expect(makeService({ getContactLid }).getContactLid('s1', typed)).resolves.toBeNull();
        expect(getContactLid).toHaveBeenCalledWith(typed);
      },
    );
  });

  // WhatsApp answers no picture lookup for its own account: the request ran out its time and ended in a 503.
  it.each(['0@c.us', '0@s.whatsapp.net', ' 0@c.us '])(
    "answers no picture for WhatsApp's own account (%s) without a lookup",
    async written => {
      const getProfilePicture = jest.fn();
      await expect(makeService({ getProfilePicture }).getProfilePicture('s1', written)).resolves.toBeNull();
      expect(getProfilePicture).not.toHaveBeenCalled();
      expect(() => makeService(undefined).getProfilePicture('s1', written)).toThrow(BadRequestException);
    },
  );

  it("leaves WhatsApp's own account out of a batch lookup and answers the other ids", async () => {
    const getProfilePicture = jest.fn().mockResolvedValue('https://pps/1.jpg');
    const out = await makeService({ getProfilePicture }).getProfilePictures('s1', ['0@c.us', '628100000001@c.us']);
    expect(out).toEqual({ '0@c.us': null, '628100000001@c.us': 'https://pps/1.jpg' });
    expect(getProfilePicture.mock.calls).toEqual([['628100000001@c.us']]);
  });

  // An id WhatsApp Web's id rule refuses is malformed. WhatsApp left the lookup for most such ids unanswered, so the
  // request waited out its time: 30 seconds and a 503 on Baileys, where whatsapp-web.js refused the id.
  it.each([
    '00@c.us',
    '1@c.us',
    '08123456789@c.us',
    '08123456789',
    '+628123456789@c.us',
    '+62 812-3456-7890',
    '0@lid',
    '1234567890123456@lid',
    '0@g.us',
    '0@newsletter',
    '628123456789@nowhere',
    '0',
    'abc',
  ])('refuses the picture of %s, a malformed id, with 400 and without a lookup', async written => {
    const getProfilePicture = jest.fn();
    const lookup = makeService({ getProfilePicture }).getProfilePicture('s1', written);
    await expect(lookup).rejects.toBeInstanceOf(BadRequestException);
    await expect(lookup).rejects.toThrow('is not an id WhatsApp accepts');
    expect(getProfilePicture).not.toHaveBeenCalled();
  });

  it.each(['08123456789@c.us', '08123456789', '+62 812-3456-7890'])(
    'tells the caller of %s how a phone id is written',
    async written => {
      const lookup = makeService({ getProfilePicture: jest.fn() }).getProfilePicture('s1', written);
      await expect(lookup).rejects.toThrow('the number with its country code in digits');
    },
  );

  it.each(['0@lid', '0@g.us', '628123456789@nowhere'])(
    'says nothing of phone ids to the caller of %s',
    async written => {
      const lookup = makeService({ getProfilePicture: jest.fn() }).getProfilePicture('s1', written);
      await expect(lookup).rejects.toThrow(new BadRequestException(`${written} is not an id WhatsApp accepts`));
    },
  );

  // The refusal must not reach an id the lookup exists to serve.
  it.each([
    ['628123456789', '628123456789@c.us'],
    [' 628123456789@C.US ', '628123456789@c.us'],
    ['628123456789@s.whatsapp.net', '628123456789@c.us'],
    ['628123456789:5@c.us', '628123456789@c.us'],
    ['123456789012345@lid', '123456789012345@lid'],
    ['120363165619688042@g.us', '120363165619688042@g.us'],
    ['628123456789-1500000000@g.us', '628123456789-1500000000@g.us'],
    ['120363165619688042@newsletter', '120363165619688042@newsletter'],
    ['status@broadcast', 'status@broadcast'],
    ['13135550002@bot', '13135550002@bot'],
    // The rule reads a host in lower case, and an id of no known kind reaches the engine as it is written.
    ['13135550002@BOT', '13135550002@BOT'],
  ])('still asks the engine for the picture of %s', async (written, asked) => {
    const getProfilePicture = jest.fn().mockResolvedValue('https://pps/1.jpg');
    await expect(makeService({ getProfilePicture }).getProfilePicture('s1', written)).resolves.toBe(
      'https://pps/1.jpg',
    );
    expect(getProfilePicture.mock.calls).toEqual([[asked]]);
  });

  it('answers such an id as no picture in a batch lookup, at once, and the other ids as usual', async () => {
    const getProfilePicture = jest.fn().mockResolvedValue('https://pps/1.jpg');
    const others = Array.from({ length: 9 }, (_, i) => `${628100000000 + i}@c.us`);
    const out = await makeService({ getProfilePicture }).getProfilePictures('s1', ['00@c.us', ...others]);
    expect(out).toEqual({ '00@c.us': null, ...Object.fromEntries(others.map(id => [id, 'https://pps/1.jpg'])) });
    expect(getProfilePicture.mock.calls).toEqual(others.map(id => [id]));
  });

  it('batch-resolves profile pictures, nulling per-id failures without aborting', async () => {
    const getProfilePicture = jest
      .fn()
      .mockResolvedValueOnce('https://pps/1.jpg')
      .mockRejectedValueOnce(new Error('no picture'))
      .mockResolvedValueOnce('https://pps/3.jpg');
    const out = await makeService({ getProfilePicture }).getProfilePictures('s1', [
      '628100000001@c.us',
      '628100000002@c.us',
      '628100000003@c.us',
    ]);
    expect(out).toEqual({
      '628100000001@c.us': 'https://pps/1.jpg',
      '628100000002@c.us': null,
      '628100000003@c.us': 'https://pps/3.jpg',
    });
  });

  // Not ready is a fact about the session, not about one avatar: a 200 with every picture null would
  // be cached by the dashboard as "nobody has a picture" for the whole stale window.
  it('fails the whole batch with 409 when the engine is not ready, without starting further chunks', async () => {
    const getProfilePicture = jest.fn().mockRejectedValue(new EngineNotReadyError());
    const ids = Array.from({ length: 12 }, (_, i) => `${628100000000 + i}@c.us`);
    const batch = makeService({ getProfilePicture }).getProfilePictures('s1', ids);
    await expect(batch).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(batch).rejects.toMatchObject({ status: 409 });
    expect(getProfilePicture).toHaveBeenCalledTimes(5);
  });

  it('still nulls a single id whose lookup fails with a transport error', async () => {
    const getProfilePicture = jest
      .fn()
      .mockRejectedValueOnce(new EngineTransportError('query stalled'))
      .mockResolvedValueOnce('https://pps/2.jpg');
    const out = await makeService({ getProfilePicture }).getProfilePictures('s1', [
      '628100000001@c.us',
      '628100000002@c.us',
    ]);
    expect(out).toEqual({ '628100000001@c.us': null, '628100000002@c.us': 'https://pps/2.jpg' });
  });

  it('ignores ids beyond the 50-id batch cap', async () => {
    const getProfilePicture = jest.fn().mockResolvedValue(null);
    const ids = Array.from({ length: 60 }, (_, i) => `${628100000000 + i}@c.us`);
    const out = await makeService({ getProfilePicture }).getProfilePictures('s1', ids);
    expect(Object.keys(out)).toHaveLength(50);
    expect(getProfilePicture).toHaveBeenCalledTimes(50);
  });

  it('runs batch lookups at most 5 concurrently', async () => {
    let active = 0;
    let maxActive = 0;
    const getProfilePicture = jest.fn().mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(r => setImmediate(r));
      active -= 1;
      return null;
    });
    const ids = Array.from({ length: 12 }, (_, i) => `${628100000000 + i}@c.us`);
    await makeService({ getProfilePicture }).getProfilePictures('s1', ids);
    expect(maxActive).toBeLessThanOrEqual(5);
  });

  it('yields null (not a stalled batch) when an engine lookup hangs past the per-id deadline', async () => {
    const getProfilePicture = jest
      .fn()
      .mockResolvedValueOnce('https://pps/1.jpg')
      .mockImplementationOnce(() => new Promise(() => undefined)); // never settles
    jest.useFakeTimers();
    try {
      const out = makeService({ getProfilePicture }).getProfilePictures('s1', [
        '628100000001@c.us',
        '628100000002@c.us',
      ]);
      await jest.advanceTimersByTimeAsync(8000);
      await expect(out).resolves.toEqual({ '628100000001@c.us': 'https://pps/1.jpg', '628100000002@c.us': null });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['resolve', 'reject'] as const)(
    'stops later avatar chunks after a timeout and handles a late %s',
    async outcome => {
      jest.useFakeTimers();
      let active = 0;
      let peak = 0;
      let calls = 0;
      const getProfilePicture = jest.fn().mockImplementation(() => {
        active += 1;
        peak = Math.max(peak, active);
        const call = ++calls;
        if (call > 5) return Promise.resolve(null).finally(() => active--);
        return new Promise<string | null>((resolve, reject) => {
          setTimeout(() => {
            if (outcome === 'reject' && call === 1) reject(new Error('lookup failed'));
            else resolve('https://pps/picture.jpg');
          }, 9000);
        }).finally(() => active--);
      });
      const ids = Array.from({ length: 6 }, (_, i) => String(628100000000 + i) + '@c.us');
      try {
        const result = makeService({ getProfilePicture }).getProfilePictures('s1', ids);
        await jest.advanceTimersByTimeAsync(8000);
        await expect(result).resolves.toEqual(Object.fromEntries(ids.slice(0, 5).map(id => [id, null])));
        expect(active).toBe(5);
        await jest.advanceTimersByTimeAsync(1000);
        expect(active).toBe(0);
        expect(getProfilePicture).toHaveBeenCalledTimes(5);
        expect(peak).toBeLessThanOrEqual(5);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        await jest.advanceTimersByTimeAsync(30000);
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    },
  );

  it('preserves not-ready when other lookups in the chunk time out', async () => {
    jest.useFakeTimers();
    const getProfilePicture = jest
      .fn()
      .mockRejectedValueOnce(new EngineNotReadyError())
      .mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(null), 9000)));
    try {
      const result = makeService({ getProfilePicture })
        .getProfilePictures(
          's1',
          Array.from({ length: 6 }, (_, i) => String(628100000000 + i) + '@c.us'),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(8000);
      expect(await result).toBeInstanceOf(EngineNotReadyError);
      expect(getProfilePicture).toHaveBeenCalledTimes(5);
      await jest.advanceTimersByTimeAsync(1000);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      await jest.advanceTimersByTimeAsync(30000);
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  describe('block/unblock reject ids that do not name a person', () => {
    // whatsapp-web.js's Contact.block()/unblock() return false for a group id (nothing blocked,
    // answered 200 "blocked"). Both engines share this 400 guard.
    it.each([
      ['blockContact', (svc: ContactService) => svc.blockContact('s1', '120363000000000000@g.us')],
      ['unblockContact', (svc: ContactService) => svc.unblockContact('s1', '120363000000000000@g.us')],
      ['blockContact (newsletter)', (svc: ContactService) => svc.blockContact('s1', '1200000000@newsletter')],
      ['blockContact (broadcast)', (svc: ContactService) => svc.blockContact('s1', '1200000000@broadcast')],
      ['blockContact (status)', (svc: ContactService) => svc.blockContact('s1', 'status@broadcast')],
      ['blockContact (free text)', (svc: ContactService) => svc.blockContact('s1', 'hello@c.us')],
      ['blockContact (leading 0)', (svc: ContactService) => svc.blockContact('s1', '08123456789')],
      ['unblockContact (leading 0)', (svc: ContactService) => svc.unblockContact('s1', '08123456789@c.us')],
    ])('%s refuses the id with a 400 before the engine is called', (_name, call) => {
      const blockContact = jest.fn();
      const unblockContact = jest.fn();
      const svc = makeService({ blockContact, unblockContact });
      expect(() => call(svc)).toThrow(BadRequestException);
      expect(blockContact).not.toHaveBeenCalled();
      expect(unblockContact).not.toHaveBeenCalled();
    });

    /**
     * A Meta-hosted id names the same account as its plain twin, so the write must reach the engine
     * rather than be refused. It is neutralized on the way there: whatsapp-web.js knows no `@hosted`
     * domain, so forwarding the suffix verbatim would fail inside the page instead of blocking anyone.
     */
    it('accepts a Meta-hosted id and hands the engine the neutral dialect', async () => {
      const blockContact = jest.fn().mockResolvedValue(undefined);
      const unblockContact = jest.fn().mockResolvedValue(undefined);
      const svc = makeService({ blockContact, unblockContact });

      await svc.blockContact('s1', '628123456789@hosted');
      await svc.unblockContact('s1', '12345678901234567890@hosted.lid');

      expect(blockContact).toHaveBeenCalledWith('628123456789@c.us');
      expect(unblockContact).toHaveBeenCalledWith('12345678901234567890@lid');
    });

    /**
     * Neutralizing covers the raw-protocol dialect too, which used to reach the engine verbatim.
     * That is a round trip, not a loss: the Baileys adapter hands the jid to `updateBlockStatus`,
     * which starts with `jidNormalizedUser` and turns `@c.us` straight back into `@s.whatsapp.net`.
     * whatsapp-web.js, which has no such dialect, gets the form it actually understands.
     */
    it('hands the engine the neutral dialect for a raw-protocol id', async () => {
      const blockContact = jest.fn().mockResolvedValue(undefined);
      const svc = makeService({ blockContact });

      await svc.blockContact('s1', '628123456789@s.whatsapp.net');

      expect(blockContact).toHaveBeenCalledWith('628123456789@c.us');
    });

    /**
     * A privacy-id contact has no phone number at all, and the blocklist READ answers those ids
     * verbatim (Baileys maps each blocked jid through toNeutralJid, which leaves an unresolved lid
     * as `<lid>@lid`; whatsapp-web.js returns the wid as-is). Refusing them here made the ids the
     * API itself hands out unusable for the matching write, so a privacy-id contact could be listed
     * as blocked and never unblocked. Blocking acts on the identity, not on an addressbook row, so
     * neither engine needs a phone here: Baileys passes the jid straight to updateBlockStatus, and
     * whatsapp-web.js only short-circuits (`return false`) for a group.
     */
    it.each([
      ['blockContact', (svc: ContactService) => svc.blockContact('s1', '159442138038327@lid')],
      ['unblockContact', (svc: ContactService) => svc.unblockContact('s1', '159442138038327@lid')],
    ])('%s forwards a privacy id (@lid) to the engine unchanged', async (_name, call) => {
      const blockContact = jest.fn().mockResolvedValue(undefined);
      const unblockContact = jest.fn().mockResolvedValue(undefined);
      await call(makeService({ blockContact, unblockContact }));
      const called = blockContact.mock.calls.length ? blockContact : unblockContact;
      expect(called).toHaveBeenCalledWith('159442138038327@lid');
    });

    it('accepts every id shape the blocklist read can return', async () => {
      // The read half answers ids only, so whatever it lists must be feedable back to unblock.
      const getBlockedContacts = jest.fn().mockResolvedValue(['628123@c.us', '159442138038327@lid']);
      const unblockContact = jest.fn().mockResolvedValue(undefined);
      const svc = makeService({ getBlockedContacts, unblockContact });
      for (const id of await svc.getBlockedContacts('s1')) {
        await svc.unblockContact('s1', id);
      }
      expect(unblockContact).toHaveBeenCalledWith('628123@c.us');
      expect(unblockContact).toHaveBeenCalledWith('159442138038327@lid');
    });

    it('qualifies a bare number and forwards it to the engine as a @c.us id', async () => {
      const blockContact = jest.fn().mockResolvedValue(undefined);
      await makeService({ blockContact }).blockContact('s1', '628123');
      expect(blockContact).toHaveBeenCalledWith('628123@c.us');
    });

    it('still allows a normal phone-based contact id through to the engine', async () => {
      const unblockContact = jest.fn().mockResolvedValue(undefined);
      await makeService({ unblockContact }).unblockContact('s1', '628123@c.us');
      expect(unblockContact).toHaveBeenCalledWith('628123@c.us');
    });
  });

  describe('addressbook writes reject a privacy id', () => {
    // The lid's digits are NOT a phone number (see the note on
    // MessageService.resolveJidCandidates). whatsapp-web.js takes a bare NUMBER for the
    // addressbook, so an unguarded @lid would be stored as if it were a real phone —
    // silently creating an entry for a number that does not exist.
    it.each([
      ['upsertContact', (svc: ContactService) => svc.upsertContact('s1', '159442138038327@lid', 'Ada')],
      ['deleteContact', (svc: ContactService) => svc.deleteContact('s1', '159442138038327@lid')],
    ])('%s refuses an @lid contact id with a 400', (_name, call) => {
      const upsertContact = jest.fn();
      const deleteContact = jest.fn();
      const svc = makeService({ upsertContact, deleteContact });
      expect(() => call(svc)).toThrow(BadRequestException);
      expect(upsertContact).not.toHaveBeenCalled();
      expect(deleteContact).not.toHaveBeenCalled();
    });

    it('still allows a normal phone-based contact id through to the engine', async () => {
      const upsertContact = jest.fn().mockResolvedValue(undefined);
      await makeService({ upsertContact }).upsertContact('s1', '628123@c.us', 'Ada', 'Lovelace');
      expect(upsertContact).toHaveBeenCalledWith('628123@c.us', 'Ada', 'Lovelace');
    });

    // UpsertContactDto lets a JSON null through (@IsOptional skips it). A default parameter ignores null, so
    // the whatsapp-web.js delegate's `lastName = ''` never applied and the page-side save received null.
    it.each([undefined, null])('hands the engine no last name for lastName %p', async lastName => {
      const upsertContact = jest.fn().mockResolvedValue(undefined);
      await makeService({ upsertContact }).upsertContact('s1', '628123@c.us', 'Ada', lastName as string | undefined);
      expect(upsertContact).toHaveBeenCalledWith('628123@c.us', 'Ada', undefined);
    });

    it('reaches the whatsapp-web.js save with an empty last name when the body sent null', async () => {
      const save = jest.fn().mockResolvedValue(undefined);
      const host = {
        ensureReady: jest.fn(),
        getClient: () => ({ saveOrEditAddressbookContact: save }),
        isPageTransportError: () => false,
        reportIfPageTransportError: jest.fn(),
        logger: { debug: jest.fn() },
      } as unknown as WwebjsEngineHost;
      const contacts = new WwebjsContacts(host);
      const svc = makeService({
        upsertContact: (id: string, first: string, last?: string) => contacts.upsertContact(id, first, last),
      });
      await svc.upsertContact('s1', '628123@c.us', 'Ada', null as unknown as string);
      expect(save).toHaveBeenCalledWith('628123', 'Ada', '');
    });

    // Same hazard as the lid, different ids: a group/newsletter/broadcast id also carries digits
    // that would be stored as a phone number for a contact that does not exist.
    it.each(['120363000000000000@g.us', '120363000000000000@newsletter', 'status@broadcast'])(
      'refuses the non-person id %s with a 400',
      id => {
        const upsertContact = jest.fn();
        const svc = makeService({ upsertContact });
        expect(() => svc.upsertContact('s1', id, 'Ada')).toThrow(BadRequestException);
        expect(upsertContact).not.toHaveBeenCalled();
      },
    );

    /**
     * The guard checked the JID DOMAIN only: `parseWaId(id).kind === 'user'` holds for anything
     * ending in `@c.us` / `@s.whatsapp.net` whatever its user-part. So free text reached the engine
     * and the caller was told the contact was saved — while the three sibling surfaces on the same
     * shapes (group participants, channel admin, message mentions) reject exactly these strings
     * through isAddressableParticipant, which also requires the user-part to be numeric.
     */
    it.each([
      ['free text', 'NOT A USER@c.us'],
      ['letters', 'abc@c.us'],
      ['an empty user-part', '@c.us'],
      ['the engine dialect with free text', 'abc@s.whatsapp.net'],
    ])('refuses %s without reaching the engine', (_label, id) => {
      const upsertContact = jest.fn();
      const deleteContact = jest.fn();
      const svc = makeService({ upsertContact, deleteContact });

      expect(() => svc.upsertContact('s1', id, 'Ada')).toThrow(BadRequestException);
      expect(() => svc.deleteContact('s1', id)).toThrow(BadRequestException);
      expect(upsertContact).not.toHaveBeenCalled();
      expect(deleteContact).not.toHaveBeenCalled();
    });

    // Negative twin: the ids this route exists to serve must still pass.
    it.each([
      ['a phone jid', '628123456789@c.us'],
      ['the engine dialect', '628123456789@s.whatsapp.net'],
      ['a bare number', '628123456789'],
    ])('still accepts %s', async (_label, id) => {
      const upsertContact = jest.fn().mockResolvedValue(undefined);
      await makeService({ upsertContact }).upsertContact('s1', id, 'Ada');
      expect(upsertContact).toHaveBeenCalled();
    });
  });

  describe('one engine read per walk', () => {
    const contactsOf = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}@c.us` }));
    const walk = async (svc: ContactService, sessionId = 's1') => {
      const ids: string[] = [];
      for (let offset = 0; ; offset += 1000) {
        const page = (await svc.getContacts(sessionId, { limit: 1000, offset })) as { id: string }[];
        ids.push(...page.map(c => c.id));
        if (page.length < 1000) return ids;
      }
    };

    it('reads the engine once for every page of one walk, and afresh for the next walk', async () => {
      const getContacts = jest.fn().mockResolvedValue(contactsOf('62', 5000));
      const svc = makeService({ getContacts });
      expect(new Set(await walk(svc)).size).toBe(5000);
      expect(getContacts).toHaveBeenCalledTimes(1);
      await walk(svc);
      expect(getContacts).toHaveBeenCalledTimes(2);
    });

    it("never serves one session's listing to another session", async () => {
      const engines = new EngineRegistry();
      const first = { getContacts: jest.fn().mockResolvedValue(contactsOf('62', 5000)) };
      const second = { getContacts: jest.fn().mockResolvedValue(contactsOf('63', 1500)) };
      engines.set('s1', first as unknown as IWhatsAppEngine);
      engines.set('s2', second as unknown as IWhatsAppEngine);
      const svc = new ContactService(engines);
      await svc.getContacts('s1', { offset: 0 });
      const page = (await svc.getContacts('s2', { offset: 1000 })) as { id: string }[];
      expect(second.getContacts).toHaveBeenCalledTimes(1);
      expect(page).toHaveLength(500);
      expect(page.every(c => c.id.startsWith('63'))).toBe(true);
    });

    it('reads afresh once the engine it came from was retired, and answers 400 while none runs', async () => {
      const engines = new EngineRegistry();
      const getContacts = jest.fn().mockResolvedValue(contactsOf('62', 1500));
      const engine = { getContacts } as unknown as IWhatsAppEngine;
      engines.set('s1', engine);
      const svc = new ContactService(engines);
      await svc.getContacts('s1', { offset: 0 });
      engines.delete('s1');
      expect(() => svc.getContacts('s1', { offset: 1000 })).toThrow(BadRequestException);
      // The same engine object registered again: only the retire notification can drop the listing.
      engines.set('s1', engine);
      await svc.getContacts('s1', { offset: 1000 });
      expect(getContacts).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['upsertContact', (svc: ContactService) => svc.upsertContact('s1', '628123@c.us', 'Ada')],
      ['deleteContact', (svc: ContactService) => svc.deleteContact('s1', '628123@c.us')],
      ['blockContact', (svc: ContactService) => svc.blockContact('s1', '628123@c.us')],
      ['unblockContact', (svc: ContactService) => svc.unblockContact('s1', '628123@c.us')],
    ])('a %s call makes the next page read afresh, even when it fails', async (method, write) => {
      const getContacts = jest.fn().mockResolvedValue(contactsOf('62', 5000));
      const engine: Partial<Record<string, jest.Mock>> = { getContacts, [method]: jest.fn().mockResolvedValue(true) };
      const svc = makeService(engine as Partial<IWhatsAppEngine>);
      await svc.getContacts('s1', { offset: 0 });
      await write(svc);
      await svc.getContacts('s1', { offset: 1000 });
      expect(getContacts).toHaveBeenCalledTimes(2);

      // A timed-out write may still have been applied, so a failure drops the listing too.
      engine[method] = jest.fn().mockRejectedValue(new Error('timed out'));
      await expect(write(svc)).rejects.toThrow('timed out');
      await svc.getContacts('s1', { offset: 2000 });
      expect(getContacts).toHaveBeenCalledTimes(3);
    });
  });

  describe('resolveContactPhone error contract', () => {
    it('propagates the 400 when the session is not started (getEngine is outside the swallow)', async () => {
      const svc = makeService(undefined);
      await expect(svc.resolveContactPhone('s1', '123@lid')).rejects.toThrow('Session is not started');
    });

    it('propagates an HttpException from the engine (409 not-ready keeps its retry guidance)', async () => {
      const svc = makeService({
        resolveContactPhone: jest.fn().mockRejectedValue(new ConflictException('Session is not connected')),
      });
      await expect(svc.resolveContactPhone('s1', '123@lid')).rejects.toBeInstanceOf(ConflictException);
    });

    it('returns null for a non-HTTP lookup failure (dead page), preserving the route contract', async () => {
      const svc = makeService({
        resolveContactPhone: jest.fn().mockRejectedValue(new Error('Protocol error: Target closed')),
      });
      await expect(svc.resolveContactPhone('s1', '123@lid')).resolves.toBeNull();
    });
  });
});
