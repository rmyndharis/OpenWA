import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EnginePageError } from '../../common/errors/engine-page.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';

/**
 * WhatsApp Web's creation of a channel rejects with the status WhatsApp gave, and whatsapp-web.js folded every one into a
 * text, which the adapter read as a refusal: a timeout or a server error, after which the channel may exist, was a 403
 * that says it does not. The Mex subclass of that error, the form a refusal takes, was rethrown and so a bare 500, and a
 * channel answered without its invite link died on a TypeError after it had been made.
 *
 * The page below answers as build 2.3000.1060655018 does, read off its scripts.
 */
describe('the creation of a channel on whatsapp-web.js', () => {
  const CHANNEL = '120363401234567890@newsletter';
  const g = globalThis as unknown as { window?: unknown };

  afterEach(() => {
    delete g.window;
  });

  const statusError = (status: unknown, name = 'ServerStatusCodeError') =>
    Object.assign(new Error(`status ${String(status)}`), { name, status });
  const created = { idJid: CHANNEL, newsletterInviteLinkMetadataMixin: { inviteCode: 'ABC123' } };

  /** An adapter on a page whose creation job answers `answer`, an Error being what it rejects with. */
  const adapterOn = (answer: unknown, enabled = true) => {
    const createNewsletterQuery = jest.fn(() =>
      answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
    );
    const modules: Record<string, unknown> = {
      WAWebNewsletterGatingUtils: { isNewsletterCreationEnabled: () => enabled },
      WAWebNewsletterCreateQueryJob: { createNewsletterQuery },
    };
    g.window = { require: (name: string) => modules[name] };
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = {
      pupPage: {
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
    };
    return { adapter, createNewsletterQuery };
  };

  it('answers the channel with its invite code', async () => {
    const { adapter, createNewsletterQuery } = adapterOn(created);

    await expect(adapter.createChannel('Product updates', 'Release notes')).resolves.toEqual({
      id: CHANNEL,
      name: 'Product updates',
      description: 'Release notes',
      inviteCode: 'ABC123',
    });
    expect(createNewsletterQuery).toHaveBeenCalledWith({
      name: 'Product updates',
      description: 'Release notes',
      picture: null,
    });
  });

  it('leaves out the description the caller did not give', async () => {
    const { adapter, createNewsletterQuery } = adapterOn(created);

    await expect(adapter.createChannel('x')).resolves.toEqual({ id: CHANNEL, name: 'x', inviteCode: 'ABC123' });
    expect(createNewsletterQuery).toHaveBeenCalledWith({ name: 'x', description: null, picture: null });
  });

  it('answers a channel WhatsApp gave no invite link for', async () => {
    const { adapter } = adapterOn({ idJid: CHANNEL, newsletterInviteLinkMetadataMixin: null });

    await expect(adapter.createChannel('x')).resolves.toEqual({ id: CHANNEL, name: 'x' });
  });

  describe.each(['ServerStatusCodeError', 'MexServerStatusCodeError'])('a %s', name => {
    it.each([400, 401, 403, 406])('is a refusal that names the status %i', async status => {
      const attempt = adapterOn(statusError(status, name)).adapter.createChannel('x');

      await expect(attempt).rejects.toBeInstanceOf(EngineRefusedError);
      await expect(attempt).rejects.toThrow(String(status));
    });

    // A 503 is what clients repeat, and the page has already repeated a 429 and a 500 itself.
    it.each([408, 423, 429, 500, 503])('of %i says that the channel may exist, as a 500', async status => {
      const error: unknown = await adapterOn(statusError(status, name))
        .adapter.createChannel('x')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(EnginePageError);
      expect((error as EnginePageError).getStatus()).toBe(500);
      expect((error as EnginePageError).message).toMatch(new RegExp(`${status}.*channel, which may exist`));
    });
  });

  it('is a refusal for a status error that carries none', async () => {
    await expect(adapterOn(statusError(undefined)).adapter.createChannel('x')).rejects.toBeInstanceOf(
      EngineRefusedError,
    );
  });

  it('keeps a failure that is no answer of WhatsApp', async () => {
    const failure = new Error('the request never settled');

    await expect(adapterOn(failure).adapter.createChannel('x')).rejects.toBe(failure);
  });

  it.each([
    ['nothing', null],
    ['no id', { newsletterInviteLinkMetadataMixin: { inviteCode: 'ABC123' } }],
  ])('is a refusal when the answer holds %s', async (_label, answer) => {
    await expect(adapterOn(answer).adapter.createChannel('x')).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it('is a refusal, with nothing sent, where the account may not create one', async () => {
    const { adapter, createNewsletterQuery } = adapterOn(created, false);
    const attempt = adapter.createChannel('x');

    await expect(attempt).rejects.toBeInstanceOf(EngineRefusedError);
    await expect(attempt).rejects.toThrow(/not enabled/);
    expect(createNewsletterQuery).not.toHaveBeenCalled();
  });

  it('is the retryable 409 on a page that is still loading', async () => {
    const { adapter } = adapterOn(created);
    g.window = {};

    await expect(adapter.createChannel('x')).rejects.toBeInstanceOf(EnginePageReloadingError);
  });
});
