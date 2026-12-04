import type { Client } from 'whatsapp-web.js';
import { WwebjsContacts } from './wwebjs-contacts';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

const logger = createLogger('wwebjs-contact-lookups.spec');
const PROTOCOL_TIMEOUT = new Error(
  "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
);

function setup(client: Record<string, jest.Mock>) {
  const host = {
    ensureReady: jest.fn(),
    getClient: () => client as unknown as Client,
    isPageTransportError: () => false,
    reportIfPageTransportError: jest.fn(),
    logger,
  } as unknown as WwebjsEngineHost;
  return new WwebjsContacts(host);
}

describe('WwebjsContacts.resolveContactPhone', () => {
  // getContactLidAndPhone asks WhatsApp whether a phone number exists when the page holds no LID for it. That is
  // the check `GET contacts/check/{number}` reserves for OPERATOR keys, and this route is open to every key.
  it.each(['628123456789@c.us', '628123456789@s.whatsapp.net', '628123456789:5@c.us', '628123456789.0@c.us'])(
    'answers %s from the id and never asks the page',
    async id => {
      const getContactLidAndPhone = jest.fn();

      await expect(setup({ getContactLidAndPhone }).resolveContactPhone(id)).resolves.toBe('628123456789');
      expect(getContactLidAndPhone).not.toHaveBeenCalled();
    },
  );

  it.each(['120363021234567890@g.us', '123456789@newsletter', 'status@broadcast', 'not-an-id'])(
    'answers null for %s, which names no phone, without asking the page',
    async id => {
      const getContactLidAndPhone = jest.fn();

      await expect(setup({ getContactLidAndPhone }).resolveContactPhone(id)).resolves.toBeNull();
      expect(getContactLidAndPhone).not.toHaveBeenCalled();
    },
  );

  it('still asks the page about a privacy id, the one thing it needs the page for', async () => {
    const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid', pn: '628111@c.us' }]);

    await expect(setup({ getContactLidAndPhone }).resolveContactPhone('159442138038327@lid')).resolves.toBe('628111');
    expect(getContactLidAndPhone).toHaveBeenCalledWith(['159442138038327@lid']);
  });

  // WhatsApp Web builds a wid from an id in lower case only, and threw on the id as written. A device suffix goes, as a
  // send's does, so the account it names is asked about.
  it.each(['159442138038327@LID', ' 159442138038327@lid ', '159442138038327:5@lid', '159442138038327:abc@LID'])(
    'asks the page about %j as the privacy id it builds a wid from',
    async id => {
      const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid', pn: '628111@c.us' }]);

      await expect(setup({ getContactLidAndPhone }).resolveContactPhone(id)).resolves.toBe('628111');
      expect(getContactLidAndPhone).toHaveBeenCalledWith(['159442138038327@lid']);
    },
  );

  // The page throws on an id it builds no wid from; answered null here, as the route answers any failed lookup.
  it.each(['1234567890123456@lid', '01234@lid', '01234:5@lid'])(
    'answers null for %j, a privacy id whose account WhatsApp Web refuses, without asking the page',
    async id => {
      const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid', pn: '628111@c.us' }]);

      await expect(setup({ getContactLidAndPhone }).resolveContactPhone(id)).resolves.toBeNull();
      expect(getContactLidAndPhone).not.toHaveBeenCalled();
    },
  );

  it('answers null for a privacy id the page holds no phone for', async () => {
    const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid' }]);

    await expect(setup({ getContactLidAndPhone }).resolveContactPhone('159442138038327@lid')).resolves.toBeNull();
  });
});

describe('WwebjsContacts lookups that outrun the protocol budget', () => {
  it('answers a timed-out LID lookup with the 503 the route documents, not the raw timeout', async () => {
    const contacts = setup({ getContactLidAndPhone: jest.fn().mockRejectedValue(PROTOCOL_TIMEOUT) });

    await expect(contacts.getContactLid('628123456789')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('answers a timed-out number check with a 503 on both entry points', async () => {
    const contacts = setup({ getNumberId: jest.fn().mockRejectedValue(PROTOCOL_TIMEOUT) });

    await expect(contacts.getNumberId('628123456789')).rejects.toBeInstanceOf(EngineTransportError);
    await expect(contacts.checkNumberExists('628123456789')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('answers a timed-out blocklist read with the 503 its route documents', async () => {
    const contacts = setup({ getBlockedContacts: jest.fn().mockRejectedValue(PROTOCOL_TIMEOUT) });

    await expect(contacts.getBlockedContacts()).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('leaves an ordinary page failure as the failure it is', async () => {
    const refusal = new Error('Evaluation failed: lookup refused');
    const contacts = setup({
      getContactLidAndPhone: jest.fn().mockRejectedValue(refusal),
      getNumberId: jest.fn().mockRejectedValue(refusal),
    });

    await expect(contacts.getContactLid('628123456789')).rejects.toBe(refusal);
    await expect(contacts.getNumberId('628123456789')).rejects.toBe(refusal);
  });
});

// WhatsApp Web throws on such digits before it asks anything, and the route answered a bare 500.
describe('WwebjsContacts lookups of digits that can be no phone number', () => {
  it.each(['08123456789', '08123456789@c.us', '1234', '1'.repeat(21), '1012345678', '1012345678@c.us'])(
    'answers %s as not registered without asking the page',
    async typed => {
      const getNumberId = jest.fn().mockRejectedValue(new Error('t'));
      const contacts = setup({ getNumberId });

      await expect(contacts.lookupNumberId(typed)).resolves.toBeNull();
      await expect(contacts.getNumberId(typed)).resolves.toBeNull();
      await expect(contacts.checkNumberExists(typed)).resolves.toBe(false);
      expect(getNumberId).not.toHaveBeenCalled();
    },
  );

  // A plugin's number check takes any string, and the digits of a group, channel or privacy id make some stranger's
  // number, which the page was asked about.
  it.each([
    '120363401234567890@g.us',
    '120363401234567890@newsletter',
    '159442138038327@lid',
    '159442138038327@LID',
    '159442138038327:99@hosted.lid',
    '6281234567890@nohost',
    // An agent other than `.0` is not the account, and the digits of the whole user part are another number.
    '6281234567890.1@c.us',
  ])('answers %s, an id that names no phone, as not registered without asking the page', async id => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '6281234567890@c.us' });
    const contacts = setup({ getNumberId });

    await expect(contacts.checkNumberExists(id)).resolves.toBe(false);
    await expect(contacts.getNumberId(id)).resolves.toBeNull();
    expect(getNumberId).not.toHaveBeenCalled();
  });

  it.each(['6281234567890.1@c.us', '6281234567890.1:5@s.whatsapp.net'])(
    'answers %s, which names an agent other than .0, with no phone or LID, without asking the page',
    async id => {
      const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid', pn: id }]);
      const contacts = setup({ getContactLidAndPhone });

      await expect(contacts.resolveContactPhone(id)).resolves.toBeNull();
      await expect(contacts.getContactLid(id)).resolves.toBeNull();
      expect(getContactLidAndPhone).not.toHaveBeenCalled();
    },
  );

  // WhatsApp Web builds a wid from digits only; a plugin's typed number reached the page as written and died there.
  it.each([
    '+62 812-3456-7890',
    '6281234567890@s.whatsapp.net',
    '6281234567890:5@c.us',
    '6281234567890@C.US',
    '6281234567890.0@c.us',
  ])('asks the page about the digits of %s', async typed => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '6281234567890@c.us' });

    await expect(setup({ getNumberId }).checkNumberExists(typed)).resolves.toBe(true);
    expect(getNumberId).toHaveBeenCalledWith('6281234567890');
  });

  // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`: the digits of the whole user part are another number.
  it('asks the LID lookup about the number of a phone id with the .0 agent suffix', async () => {
    const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid' }]);

    await expect(setup({ getContactLidAndPhone }).getContactLid('6281234567890.0@c.us')).resolves.toBe(
      '159442138038327@lid',
    );
    expect(getContactLidAndPhone).toHaveBeenCalledWith(['6281234567890@c.us']);
  });

  it('answers the number of a phone id with the .0 agent suffix when the lid it reaches holds no phone', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid' }]);

    await expect(setup({ getNumberId, getContactLidAndPhone }).getNumberId('6281234567890.0@c.us')).resolves.toBe(
      '6281234567890@c.us',
    );
  });

  it('still answers a session that is not ready with its own error', async () => {
    const notReady = new Error('not ready');
    const contacts = setup({ getNumberId: jest.fn() });
    (contacts as unknown as { host: { ensureReady: jest.Mock } }).host.ensureReady.mockImplementation(() => {
      throw notReady;
    });

    await expect(contacts.lookupNumberId('08123456789')).rejects.toBe(notReady);
  });
});
