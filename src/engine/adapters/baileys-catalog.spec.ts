import type { WASocket } from '@whiskeysockets/baileys';
import { BaileysCatalog, BaileysCatalogHost } from './baileys-catalog';
import { Boom } from '@hapi/boom';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';

/**
 * Baileys' query() resolves `undefined` when WhatsApp never answers (it catches its own 60s
 * timeout rather than throwing), and the catalog parsers are null-safe — so an unanswered
 * catalog IQ is byte-identical to a genuinely empty catalog. These tests pin the only thing
 * that can tell the two apart: OpenWA's own deadline.
 */

type SockStub = {
  createOwnCollection: jest.Mock;
  createOwnCatalog: jest.Mock;
  getCollections: jest.Mock;
  productCreate: jest.Mock;
  productUpdate: jest.Mock;
  productDelete: jest.Mock;
  getCatalog: jest.Mock;
};

const never = (): Promise<never> => new Promise<never>(() => undefined);

function build(sock: Partial<SockStub>, budgetMs: number): { catalog: BaileysCatalog; logger: { warn: jest.Mock } } {
  const logger = { warn: jest.fn() };
  const host: BaileysCatalogHost = {
    ensureReady: () => undefined,
    getSocket: () => sock as unknown as WASocket,
    normalizedSelfJid: () => '628177@s.whatsapp.net',
    logger: logger as unknown as BaileysCatalogHost['logger'],
  };
  return { catalog: new BaileysCatalog(host, budgetMs), logger };
}

const product = (id: string) => ({
  id,
  name: `product ${id}`,
  price: 1000,
  currency: 'IDR',
  imageUrls: { requested: 'https://example.test/i.jpg' },
  url: 'https://example.test/p',
  availability: 'in stock',
  retailerId: `r-${id}`,
});

describe('BaileysCatalog deadline', () => {
  it('rejects getCatalog when WhatsApp never answers the collections query', async () => {
    const { catalog } = build({ getCollections: jest.fn(never) }, 20);
    await expect(catalog.getCatalog()).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('rejects getProducts when WhatsApp never answers the catalog query', async () => {
    const { catalog } = build({ getCatalog: jest.fn(never) }, 20);
    await expect(catalog.getProducts()).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('spends ONE budget across the whole page walk, not one per page', async () => {
    // Each page costs ~30ms against a 70ms budget: a per-call deadline would let the walk run
    // forever, a shared one must give up on the third page.
    const getCatalog = jest.fn(
      () =>
        new Promise(resolve => {
          setTimeout(
            () => resolve({ products: [product('a')], nextPageCursor: `c${getCatalog.mock.calls.length}` }),
            30,
          );
        }),
    );
    const { catalog } = build({ getCatalog }, 70);

    await expect(catalog.getProducts()).rejects.toBeInstanceOf(EngineTransportError);
    expect(getCatalog.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('stops walking when the server repeats a cursor instead of advancing', async () => {
    const getCatalog = jest.fn(({ cursor }: { cursor?: string }) =>
      Promise.resolve({ products: [product(cursor ?? 'first')], nextPageCursor: 'stuck' }),
    );
    const { catalog } = build({ getCatalog }, 500);

    const page = await catalog.getProducts();
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(page.pagination.total).toBe(2);
  });

  it('logs the expiry so the operator can see why the request failed', async () => {
    const { catalog, logger } = build({ getCollections: jest.fn(never) }, 20);
    await expect(catalog.getCatalog()).rejects.toBeInstanceOf(EngineTransportError);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('BaileysCatalog answers within the deadline', () => {
  it('still reports a genuinely empty catalog as null, not an error', async () => {
    const { catalog } = build({ getCollections: jest.fn().mockResolvedValue({ collections: [] }) }, 500);
    await expect(catalog.getCatalog()).resolves.toBeNull();
  });

  it('still reports a genuinely empty product list as an empty page, not an error', async () => {
    const { catalog } = build(
      { getCatalog: jest.fn().mockResolvedValue({ products: [], nextPageCursor: undefined }) },
      500,
    );
    await expect(catalog.getProducts()).resolves.toEqual({
      products: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
  });

  it('maps a populated catalog unchanged', async () => {
    const { catalog } = build(
      {
        getCollections: jest.fn().mockResolvedValue({
          collections: [{ id: 'col-1', name: 'Default', products: [product('a'), product('b')] }],
        }),
      },
      500,
    );
    await expect(catalog.getCatalog()).resolves.toEqual({
      id: 'col-1',
      name: 'Default',
      productCount: 2,
      url: 'https://wa.me/c/628177',
    });
  });
});

describe('BaileysCatalog server refusals', () => {
  // assertNodeErrorFree turns an <error code="..."> answer into a Boom carrying the numeric code.
  const refusal = (code: number) => new Boom('refused', { data: code });

  it('maps a refused collections query to EngineRefusedError instead of a raw Boom', async () => {
    const { catalog } = build({ getCollections: jest.fn().mockRejectedValue(refusal(403)) }, 500);
    await expect(catalog.getCatalog()).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it('reads item-not-found as an account with no catalog, as the routes document', async () => {
    const { catalog } = build(
      {
        getCollections: jest.fn().mockRejectedValue(refusal(404)),
        getCatalog: jest.fn().mockRejectedValue(refusal(404)),
      },
      500,
    );
    await expect(catalog.getCatalog()).resolves.toBeNull();
    await expect(catalog.getProduct('a')).resolves.toBeNull();
    await expect(catalog.getProducts()).resolves.toMatchObject({ products: [], pagination: { total: 0 } });
  });

  it('fails a walk that hits item-not-found after the first page instead of truncating it', async () => {
    const getCatalog = jest
      .fn()
      .mockResolvedValueOnce({ products: [product('a')], nextPageCursor: 'c1' })
      .mockRejectedValueOnce(refusal(404));
    const { catalog } = build({ getCatalog }, 500);
    await expect(catalog.getProducts()).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it('answers a dropped connection with a retryable 503, not a refusal', async () => {
    const closed = new Boom('Connection Closed', { statusCode: 428 });
    const { catalog } = build({ getCatalog: jest.fn().mockRejectedValue(closed) }, 500);
    await expect(catalog.getProducts()).rejects.toBeInstanceOf(EngineTransportError);
  });

  // Socket/business-graphql.js: the HTTP status and GraphQL's own error list, seen live for an account with no catalog.
  const graphQl = (httpStatus: number, ...codes: number[]) =>
    new Boom('GraphQL server error', {
      statusCode: httpStatus >= 400 ? httpStatus : 400,
      data: { httpStatus, errors: codes.map(code => ({ code, message: 'A server error field_exception occured.' })) },
    });

  it("reads GraphQL's item-not-found as an account with no catalog", async () => {
    const fail = jest.fn().mockRejectedValue(graphQl(200, 2498052));
    const { catalog } = build({ getCollections: fail, getCatalog: fail }, 500);
    await expect(catalog.getCatalog()).resolves.toBeNull();
    await expect(catalog.getProducts()).resolves.toMatchObject({ products: [], pagination: { total: 0 } });
  });

  it.each([
    ['a GraphQL error', graphQl(200, 100)],
    ['item-not-found beside another error', graphQl(200, 2498052, 100)],
    ['an HTTP refusal without a body', graphQl(400)],
    [
      'a token the phone has to recover first',
      new Boom('recovery is required', { statusCode: 403, data: { email: 'owner@example.test' } }),
    ],
    [
      'a refusal over w:mex, where the library is not patched',
      new Boom('GraphQL server error: Bad Request', {
        statusCode: 400,
        data: { message: 'Bad Request', extensions: { error_code: 400 } },
      }),
    ],
  ])('maps %s to EngineRefusedError', async (_name, error) => {
    const { catalog } = build({ getCatalog: jest.fn().mockRejectedValue(error) }, 500);
    const refused = await catalog.getProducts().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(EngineRefusedError);
    expect((refused as Error).message).not.toContain('owner@example.test');
  });

  it.each([
    ['a server error', graphQl(502)],
    ['an unreachable API', Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED') })],
    ['a token nonce that never came', new Boom('Timed out waiting for the nonce', { statusCode: 408 })],
    ['a token answer it cannot read', new Boom('Unexpected business nonce response', { statusCode: 500, data: {} })],
  ])('answers %s with a 503 and logs why', async (_name, error) => {
    const { catalog, logger } = build({ getCatalog: jest.fn().mockRejectedValue(error) }, 500);
    await expect(catalog.getProducts()).rejects.toBeInstanceOf(EngineTransportError);
    expect(logger.warn).toHaveBeenCalledWith(
      'Catalog query got no usable answer',
      expect.objectContaining({ error: (error as Error).message }),
    );
  });

  it('answers a rate limit with the throttled 503', async () => {
    const { catalog } = build({ getCatalog: jest.fn().mockRejectedValue(graphQl(429)) }, 500);
    await expect(catalog.getProducts()).rejects.toBeInstanceOf(EngineThrottledError);
  });
});

describe('native catalog mutation', () => {
  it('creates a collection only when every selected product belongs to the linked business', async () => {
    const getCatalog = jest.fn().mockResolvedValue({ products: [product('one'), product('two')] });
    const createOwnCollection = jest.fn().mockResolvedValueOnce('c1').mockResolvedValueOnce(undefined);
    const { catalog } = build({ getCatalog, createOwnCollection }, 500);
    await expect(catalog.createCatalogCollection('Set', ['one', 'foreign'])).rejects.toMatchObject({ status: 404 });
    expect(createOwnCollection).not.toHaveBeenCalled();
    await expect(catalog.createCatalogCollection('Set', ['two', 'one'])).resolves.toEqual({ id: 'c1', name: 'Set' });
    expect(createOwnCollection).toHaveBeenCalledWith('Set', ['two', 'one'], expect.stringMatching(/^\d+$/));
    await expect(catalog.createCatalogCollection('Other', ['one'])).rejects.toBeInstanceOf(EngineTransportError);
  });

  const input = { name: 'Mug', price: 50, currency: 'MAD', images: [Buffer.from('photo')] };
  it('round-trips 100 MAD through WhatsApp integer thousandths', async () => {
    const productCreate = jest.fn().mockResolvedValue({ ...product('created'), price: 100_000, currency: 'MAD' });
    const getCatalog = jest.fn().mockResolvedValue({ products: [] });
    const { catalog } = build({ getCatalog, productCreate }, 500);
    await expect(catalog.createProduct({ ...input, price: 100 })).resolves.toMatchObject({
      id: 'created',
      price: 100,
      currency: 'MAD',
    });
    expect(productCreate).toHaveBeenCalledWith(expect.objectContaining({ ...input, price: 100_000 }));
  });
  const missing = new Boom('missing', { data: { httpStatus: 200, errors: [{ code: 2498052 }] } });
  it('initializes a missing catalog before submitting the first product exactly once', async () => {
    const getCatalog = jest.fn().mockRejectedValue(missing);
    const createOwnCatalog = jest.fn().mockResolvedValue(true);
    const productCreate = jest.fn().mockResolvedValue(product('first'));
    const { catalog } = build({ getCatalog, createOwnCatalog, productCreate }, 500);
    await expect(catalog.createProduct(input)).resolves.toMatchObject({ id: 'first' });
    expect(createOwnCatalog).toHaveBeenCalledTimes(1);
    expect(productCreate).toHaveBeenCalledTimes(1);
  });
  it('does not upload a product without confirmation or initialize on a generic 404', async () => {
    const getCatalog = jest.fn().mockRejectedValueOnce(missing).mockRejectedValueOnce(new Boom('404', { data: 404 }));
    const createOwnCatalog = jest.fn().mockResolvedValue(false);
    const productCreate = jest.fn();
    const { catalog } = build({ getCatalog, createOwnCatalog, productCreate }, 500);
    await expect(catalog.createProduct(input)).rejects.toBeInstanceOf(EngineTransportError);
    await expect(catalog.createProduct(input)).rejects.toBeInstanceOf(EngineRefusedError);
    expect(createOwnCatalog).toHaveBeenCalledTimes(1);
    expect(productCreate).not.toHaveBeenCalled();
  });
  it('retains the complete photo set and refuses to save an incomplete set', async () => {
    const originalImageUrls = ['https://cdn.example/one', 'https://cdn.example/two'];
    const getCatalog = jest.fn()
      .mockResolvedValueOnce({ products: [{ ...product('id'), originalImageUrls }] })
      .mockResolvedValueOnce({ products: [{ ...product('id'), originalImageUrls: [originalImageUrls[0], null] }] });
    const productUpdate = jest.fn().mockResolvedValue(product('id'));
    const { catalog } = build({ getCatalog, productUpdate }, 500);
    await catalog.updateProduct('id', { ...input, images: [] });
    expect(productUpdate).toHaveBeenCalledWith('id', expect.objectContaining({ originalImageUrls }));
    await expect(catalog.updateProduct('id', { ...input, images: [] })).rejects.toMatchObject({ status: 409 });
    expect(productUpdate).toHaveBeenCalledTimes(1);
  });

  it('updates only an existing own-account product, preserving visibility', async () => {
    const productUpdate = jest.fn().mockResolvedValue(product('id'));
    const getCatalog = jest.fn().mockResolvedValue({ products: [{ ...product('id'), isHidden: true }] });
    const { catalog } = build({ getCatalog, productUpdate }, 500);
    await expect(catalog.updateProduct('id', { ...input, price: 1.005 })).resolves.toMatchObject({ id: 'id' });
    expect(productUpdate).toHaveBeenCalledWith('id', expect.objectContaining({ ...input, price: 1005, isHidden: true }));
    await expect(catalog.updateProduct('other', input)).rejects.toMatchObject({ status: 404 });
    expect(productUpdate).toHaveBeenCalledTimes(1);
  });
  it('deletes exactly one owned product and requires explicit confirmation from WhatsApp', async () => {
    const productDelete = jest.fn().mockResolvedValueOnce({ deleted: 1 }).mockResolvedValueOnce({ deleted: 0 });
    const getCatalog = jest.fn().mockResolvedValue({ products: [product('id')] });
    const { catalog } = build({ getCatalog, productDelete }, 500);
    await expect(catalog.deleteProduct('other')).rejects.toMatchObject({ status: 404 });
    expect(productDelete).not.toHaveBeenCalled();
    await expect(catalog.deleteProduct('id')).resolves.toBeUndefined();
    expect(productDelete).toHaveBeenCalledWith(['id']);
    await expect(catalog.deleteProduct('id')).rejects.toBeInstanceOf(EngineTransportError);
  });
  it('does not retry a timed-out create or permit an overlapping mutation', async () => {
    const productCreate = jest.fn(never);
    const { catalog } = build({ productCreate, getCatalog: jest.fn().mockResolvedValue({ products: [] }) }, 20);
    await expect(catalog.createProduct(input)).rejects.toBeInstanceOf(EngineTransportError);
    await expect(catalog.createProduct(input)).rejects.toMatchObject({ status: 409 });
    expect(productCreate).toHaveBeenCalledTimes(1);
  });
});
