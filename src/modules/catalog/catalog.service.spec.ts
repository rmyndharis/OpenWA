import { BadRequestException, HttpException, NotFoundException, NotImplementedException } from '@nestjs/common';
import { CatalogService } from './catalog.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { markNeverWritten, markNothingSent, markOutcomeUnknown } from '../../common/errors/engine-not-sent.error';
import { SSRF_BLOCKED_CLIENT_MESSAGE, SsrfBlockedError } from '../../common/security/ssrf-guard';
import { LoggerService } from '../../common/services/logger.service';
import type { SendPacingService } from '../message/send-pacing.service';
import { HookManager } from '../../core/hooks';
import type {
  IWhatsAppEngine,
  Catalog,
  Product,
  PaginatedProducts,
  MessageResult,
} from '../../engine/interfaces/whatsapp-engine.interface';

const catalog: Catalog = { id: 'cat-1', name: 'Toko Kue', productCount: 2, url: 'https://wa.me/c/628123' };
const product: Product = {
  id: 'prod-1',
  name: 'Brownies',
  price: 25000,
  currency: 'IDR',
  priceFormatted: 'Rp25.000',
  url: 'https://wa.me/p/prod-1/628123',
  isAvailable: true,
};
const page: PaginatedProducts = { products: [product], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } };
const sent: MessageResult = { id: 'wamid.product', timestamp: 1_706_868_000 };

/** No plugin registered: HookManager hands the envelope back unchanged. */
const passThroughHooks = () => ({
  execute: jest.fn((_event: string, data: unknown) => Promise.resolve({ continue: true, data })),
});

describe('CatalogService', () => {
  const makeService = (
    engine: Partial<IWhatsAppEngine> | undefined,
    pacing?: { assertSendAllowed: jest.Mock },
    hookManager = passThroughHooks(),
  ) => {
    const engines = new EngineRegistry();
    if (engine) engines.set('s1', engine as IWhatsAppEngine);
    const sendPacing = {
      handOver: jest.fn((_: string, send: () => unknown) => send()),
      assertSendAllowed: jest.fn().mockResolvedValue(undefined),
      recordSendSuccess: jest.fn(),
      recordSendFailure: jest.fn(),
      // The stored write of a pairing, which a send must not wait for.
      rememberResolvedNumber: jest.fn(() => new Promise<void>(() => undefined)),
      noteResolvedNumber: jest.fn(),
      ...pacing,
    };
    return {
      svc: new CatalogService(
        engines,
        sendPacing as unknown as SendPacingService,
        hookManager as unknown as HookManager,
      ),
      pacing: sendPacing,
      hookManager,
    };
  };

  describe('catalog reads', () => {
    it.each(['getCatalog', 'getProducts', 'getProduct'] as const)(
      'rejects with 404 for %s when the session is not started',
      async method => {
        const { svc } = makeService(undefined);
        const promise =
          method === 'getProduct'
            ? svc.getProduct('s1', 'prod-1')
            : method === 'getProducts'
              ? svc.getProducts('s1')
              : svc.getCatalog('s1');
        await expect(promise).rejects.toBeInstanceOf(NotFoundException);
      },
    );

    it('delegates getCatalog to the engine and returns its answer (null when the account has none)', async () => {
      const getCatalog = jest.fn().mockResolvedValue(catalog);
      const { svc } = makeService({ getCatalog });
      await expect(svc.getCatalog('s1')).resolves.toBe(catalog);

      getCatalog.mockResolvedValue(null);
      await expect(svc.getCatalog('s1')).resolves.toBeNull();
    });

    it('delegates getProducts with the requested page window', async () => {
      const getProducts = jest.fn().mockResolvedValue(page);
      const { svc } = makeService({ getProducts });
      await expect(svc.getProducts('s1', 3, 50)).resolves.toBe(page);
      expect(getProducts).toHaveBeenCalledWith({ page: 3, limit: 50 });
    });

    it('defaults getProducts to the first page of 20', async () => {
      const getProducts = jest.fn().mockResolvedValue(page);
      await makeService({ getProducts }).svc.getProducts('s1');
      expect(getProducts).toHaveBeenCalledWith({ page: 1, limit: 20 });
    });

    it('delegates getProduct and passes an unknown id through as null (not a 404)', async () => {
      const getProduct = jest.fn().mockResolvedValue(null);
      await expect(makeService({ getProduct }).svc.getProduct('s1', 'prod-404')).resolves.toBeNull();
      expect(getProduct).toHaveBeenCalledWith('prod-404');
    });

    it('propagates an engine failure instead of reporting an empty catalog', async () => {
      const down = new NotImplementedException('catalog query unanswered');
      const getCatalog = jest.fn().mockRejectedValue(down);
      await expect(makeService({ getCatalog }).svc.getCatalog('s1')).rejects.toBe(down);
    });
  });

  describe('product-message sends', () => {
    it('rejects with 404 for sendProduct when the session is not started', async () => {
      const { svc } = makeService(undefined);
      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('paces a product send BEFORE it reaches the engine', async () => {
      const order: string[] = [];
      const pacing = {
        assertSendAllowed: jest.fn().mockImplementation(() => {
          order.push('pace');
          return Promise.resolve();
        }),
      };
      const sendProduct = jest.fn().mockImplementation(() => {
        order.push('send');
        return Promise.resolve(sent);
      });
      const { svc } = makeService({ sendProduct }, pacing);

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1', 'Back in stock!')).resolves.toEqual(sent);
      expect(order).toEqual(['pace', 'send']);
      expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1', '628123@c.us', { untilSettled: true });
      expect(sendProduct).toHaveBeenCalledWith('628123@c.us', 'prod-1', 'Back in stock!');
    });

    // Baileys reads a group by its exact server, and sent one written `@G.US` as a one-to-one message.
    it('paces and sends a product to a group written in upper case under the id WhatsApp writes', async () => {
      const sendProduct = jest.fn().mockResolvedValue(sent);
      const { svc, pacing } = makeService({ sendProduct });

      await svc.sendProduct('s1', '120363401234567890@G.US', 'prod-1');

      // Pacing also reads the chat's history under the id as written, where an earlier version filed its sends.
      expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1', '120363401234567890@g.us', {
        untilSettled: true,
        writtenAs: '120363401234567890@G.US',
      });
      expect(sendProduct).toHaveBeenCalledWith('120363401234567890@g.us', 'prod-1', undefined);
    });

    // A product card is a chat send like any other, so a moderation plugin that polices every chat
    // send must be able to stop it too.
    it('answers the id and the time of the message, and nothing else the engine result names', async () => {
      // The engine names the number WhatsApp resolved for the row a send stores; this route stores none.
      const sendProduct = jest
        .fn()
        .mockResolvedValue({ id: 'OUT-1', timestamp: 1_700_000_101, resolvedChatId: '551187654321@c.us' });
      const { svc, pacing } = makeService({ sendProduct });

      await expect(svc.sendProduct('s1', '5511987654321@c.us', 'prod-1')).resolves.toStrictEqual({
        id: 'OUT-1',
        timestamp: 1_700_000_101,
      });
      // Pacing is told all the same, so the next send to the written id is not read as a new conversation.
      expect(pacing.noteResolvedNumber.mock.calls).toEqual([['s1', '5511987654321@c.us', '551187654321@c.us']]);
    });

    it('answers a delivered send while pacing is still storing the number it went to', async () => {
      const sendProduct = jest
        .fn()
        .mockResolvedValue({ id: 'OUT-1', timestamp: 1_700_000_101, resolvedChatId: '551187654321@c.us' });
      const { svc } = makeService({ sendProduct });
      // A write a restore holds never answers here; the send's own steps all settle before the next turn.
      const nextTurn = new Promise(resolve => setImmediate(() => resolve('still waiting')));

      await expect(Promise.race([svc.sendProduct('s1', '5511987654321@c.us', 'prod-1'), nextTurn])).resolves.toEqual({
        id: 'OUT-1',
        timestamp: 1_700_000_101,
      });
    });

    it('offers the product send to message:sending and sends nothing when a plugin vetoes it', async () => {
      const hookManager = { execute: jest.fn().mockResolvedValue({ continue: false }) };
      const sendProduct = jest.fn().mockResolvedValue(sent);
      const { svc, pacing } = makeService({ sendProduct }, undefined, hookManager);

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1', 'Back in stock!')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        {
          sessionId: 's1',
          type: 'product',
          input: { chatId: '628123@c.us', productId: 'prod-1', body: 'Back in stock!' },
        },
        { sessionId: 's1', source: 'CatalogService' },
      );
      expect(sendProduct).not.toHaveBeenCalled();
      expect(pacing.recordSendFailure).not.toHaveBeenCalled();
    });

    it('sends the gated productId and body, but always to the requested chat', async () => {
      const hookManager = {
        execute: jest.fn().mockResolvedValue({
          continue: true,
          data: { input: { chatId: 'other@c.us', productId: 'prod-2', body: 'Rewritten' } },
        }),
      };
      const sendProduct = jest.fn().mockResolvedValue(sent);
      const { svc } = makeService({ sendProduct }, undefined, hookManager);

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1', 'Back in stock!')).resolves.toEqual(sent);
      expect(sendProduct).toHaveBeenCalledWith('628123@c.us', 'prod-2', 'Rewritten');
    });

    it.each([
      ['a non-string productId', { productId: 42 }],
      ['an empty productId', { productId: '' }],
      ['a non-string body', { productId: 'prod-1', body: { text: 'x' } }],
    ])('refuses with 400 when a plugin returns %s', async (_label, input) => {
      const hookManager = { execute: jest.fn().mockResolvedValue({ continue: true, data: { input } }) };
      const sendProduct = jest.fn().mockResolvedValue(sent);
      const { svc } = makeService({ sendProduct }, undefined, hookManager);

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1')).rejects.toBeInstanceOf(BadRequestException);
      expect(sendProduct).not.toHaveBeenCalled();
    });

    it('refuses on pacing before the plugin gate is consulted', async () => {
      const pacing = { assertSendAllowed: jest.fn().mockRejectedValue(new HttpException('paced', 429)) };
      const sendProduct = jest.fn();
      const { svc, hookManager } = makeService({ sendProduct }, pacing);

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1')).rejects.toMatchObject({ status: 429 });
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(sendProduct).not.toHaveBeenCalled();
    });

    // A product send writes no row of its own, so one that provably never went out must stop counting
    // against the pacing caps at once; one whose outcome is unknown may still be echoed, and stays held.
    it.each([
      ['a plugin vetoes it', { veto: true }, true],
      ['the session is not started', { noEngine: true }, true],
      ['the engine cannot send products', { engineError: new EngineNotSupportedError('sendProduct') }, true],
      ['the engine fails with an unknown outcome', { engineError: new Error('socket closed') }, false],
      [
        'the engine answers not-ready before it handed the message over',
        { engineError: markNothingSent(new EngineNotReadyError()) },
        true,
      ],
      [
        'the engine answers not-ready after it attempted the send',
        { engineError: markOutcomeUnknown(new EngineNotReadyError()) },
        false,
      ],
    ])('when %s, releases its pacing admission: %p', async (_label, setup, released) => {
      const {
        veto = false,
        noEngine = false,
        engineError,
      } = setup as {
        veto?: boolean;
        noEngine?: boolean;
        engineError?: Error;
      };
      const release = jest.fn();
      const pacing = { assertSendAllowed: jest.fn().mockResolvedValue(release) };
      const hookManager = veto ? { execute: jest.fn().mockResolvedValue({ continue: false }) } : passThroughHooks();
      const sendProduct = jest.fn().mockRejectedValue(engineError);
      const { svc } = makeService(noEngine ? undefined : { sendProduct }, pacing, hookManager);

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1')).rejects.toBeDefined();
      // Held otherwise for a window from the engine's answer, while the own-send echo may still land.
      expect(release.mock.calls).toEqual([[!released]]);
    });

    it('frees its place in the hour when the message was never written, and keeps its admission', async () => {
      const release = jest.fn();
      const pacing = { assertSendAllowed: jest.fn().mockResolvedValue(release) };
      const sendProduct = jest.fn().mockRejectedValue(markNeverWritten(new Error('forbidden')));
      const { svc } = makeService({ sendProduct }, pacing, passThroughHooks());

      await expect(svc.sendProduct('s1', '120363000000000000@g.us', 'prod-1')).rejects.toThrow('forbidden');
      expect(release.mock.calls).toEqual([[true], []]);
    });

    // No row exists until the own-send echo, after the engine call, which a catalog query and an image
    // fetch can stretch past the hold window: the admission is held until the engine returns.
    it('holds its pacing admission until the engine call returns', async () => {
      const release = jest.fn();
      const pacing = { assertSendAllowed: jest.fn().mockResolvedValue(release) };
      let settledDuringSend = -1;
      const sendProduct = jest.fn().mockImplementation(() => {
        settledDuringSend = release.mock.calls.length;
        return Promise.resolve(sent);
      });
      const { svc, pacing: governor } = makeService({ sendProduct }, pacing, passThroughHooks());

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1')).resolves.toEqual(sent);
      // Through the governor, so the minimum gap counts from this call.
      expect(governor.handOver).toHaveBeenCalledWith('s1', expect.any(Function));
      expect(settledDuringSend).toBe(0);
      expect(release.mock.calls).toEqual([[true]]);
    });

    it('propagates an engine failure from sendProduct', async () => {
      const down = new Error('socket closed');
      const sendProduct = jest.fn().mockRejectedValue(down);
      await expect(makeService({ sendProduct }).svc.sendProduct('s1', '628123@c.us', 'prod-1')).rejects.toBe(down);
    });

    it('reports the engine outcome of a product send to the pacing breaker', async () => {
      const sendProduct = jest.fn().mockResolvedValue(sent);
      const { svc, pacing } = makeService({ sendProduct });
      await svc.sendProduct('s1', '628123@c.us', 'prod-1');
      expect(pacing.recordSendSuccess).toHaveBeenCalledWith('s1');

      const refused = new EngineRefusedError('refused');
      sendProduct.mockRejectedValue(refused);
      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1')).rejects.toBe(refused);
      expect(pacing.recordSendFailure).toHaveBeenCalledWith('s1');
    });

    it('does not feed a client-fault or unsupported refusal to the breaker', async () => {
      const sendProduct = jest
        .fn()
        .mockRejectedValueOnce(new NotFoundException('Product not found'))
        .mockRejectedValueOnce(new EngineNotSupportedError('sendProduct'));
      const { svc, pacing } = makeService({ sendProduct });
      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-404')).rejects.toBeInstanceOf(NotFoundException);
      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1')).rejects.toBeInstanceOf(EngineNotSupportedError);
      expect(pacing.recordSendFailure).not.toHaveBeenCalled();
    });

    it('maps SsrfBlockedError from engine.sendProduct to a generic 400, logs the refusal, and releases pacing', async () => {
      const detail = 'Host img.internal resolves to a blocked internal address: 169.254.169.254';
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
      const release = jest.fn();
      const sendProduct = jest.fn().mockRejectedValue(new SsrfBlockedError(detail));
      const { svc, pacing } = makeService({ sendProduct }, { assertSendAllowed: jest.fn().mockResolvedValue(release) });

      try {
        const error = await svc.sendProduct('s1', '628123@c.us', 'prod-1').catch((err: unknown) => err);
        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getStatus()).toBe(400);
        expect((error as BadRequestException).message).toBe(SSRF_BLOCKED_CLIENT_MESSAGE);
        expect(JSON.stringify((error as BadRequestException).getResponse())).not.toContain('169.254.169.254');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(detail));
        expect(release.mock.calls).toEqual([[false]]);
        expect(pacing.recordSendFailure).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    // A JSON null body passes the DTO (IsOptional) and, with no plugin installed, the gate hands the
    // caller's own envelope back. It must send like an absent body, not fail as a plugin's bad output.
    it('sends a null body as no body when no plugin is installed', async () => {
      const sendProduct = jest.fn().mockResolvedValue(sent);
      const { svc } = makeService({ sendProduct }, undefined, new HookManager() as never);

      await expect(svc.sendProduct('s1', '628123@c.us', 'prod-1', null as unknown as string)).resolves.toEqual(sent);

      expect(sendProduct).toHaveBeenCalledWith('628123@c.us', 'prod-1', undefined);
    });
  });
});
