import { randomInt } from 'node:crypto';
import type { Product as BaileysProduct, WASocket } from '@whiskeysockets/baileys';
import {
  Catalog,
  CatalogProductCreate,
  PaginatedProducts,
  Product,
  ProductQueryOptions,
} from '../interfaces/whatsapp-engine.interface';
import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { withQueryDeadline } from './baileys-query-deadline';
import { wmexRefusalCode } from './baileys-channels';
import { mapServerRefusal } from './baileys-groups';
import { type createLogger } from '../../common/services/logger.service';

/**
 * Catalog-domain operations extracted from BaileysAdapter (#905). makeBusinessSocket already
 * exposes getCatalog/getCollections — these are adapter mappings, not library workarounds.
 * The adapter keeps the public methods as thin forwarders and injects this narrow host surface
 * via closures, so the delegate never touches lifecycle state directly.
 */
export interface BaileysCatalogHost {
  ensureReady(): void;
  /** Post-ensureReady socket handle — call host.ensureReady() first. */
  getSocket(): WASocket;
  readonly logger: ReturnType<typeof createLogger>;
  normalizedSelfJid(): string;
}

/** Fetch page size for the catalog walk; larger pages mean fewer round trips to WhatsApp. */
const CATALOG_PAGE_SIZE = 50;

// Baileys passes WhatsApp's integer thousandths through unchanged. OpenWA uses currency units.
const PRICE_SCALE = 1000;

/**
 * Whole-request budget for a catalog read, spent across every page of the walk rather than
 * per query. Anchored to MEDIA_DOWNLOAD_TIMEOUT_MS (inbound-media-cap.ts), this repo's existing
 * number for one bounded network round trip over WhatsApp. It must stay below Baileys'
 * defaultQueryTimeoutMs (60s) to be observable at all, and below session.proxyTimeoutMs so a
 * multi-node deployment does not race two deadlines.
 */
export const CATALOG_QUERY_BUDGET_MS = 30_000;

/** GraphQL's "Item not found": the account has no catalog. */
const NO_CATALOG = 2498052;

function missingCatalog(error: unknown): boolean {
  const errors = (error as { data?: { errors?: Array<{ code?: number }> } } | null)?.data?.errors;
  return Array.isArray(errors) && errors.length > 0 && errors.every(e => e?.code === NO_CATALOG);
}

/**
 * The code a catalog read was refused with, or undefined for a failure to ask. The library asks WhatsApp for the
 * business's access token first and then reads over Facebook's GraphQL API (Socket/business-graphql.js), so a refusal is
 * an error node (a numeric `data`), a GraphQL answer (`data: { httpStatus, errors }`), or a token the business has to
 * recover on the phone (`data: { email }`).
 */
function catalogRefusalCode(error: unknown): number | undefined {
  const { data, output } = error as {
    data?: { httpStatus?: number; errors?: Array<{ code?: number }>; email?: string } | null;
    output?: { statusCode?: number };
  };
  if (missingCatalog(error)) return 404;
  return data?.httpStatus !== undefined || data?.email !== undefined ? output?.statusCode : wmexRefusalCode(error);
}

export class BaileysCatalog {
  private createInFlight = false;
  constructor(
    private readonly host: BaileysCatalogHost,
    private readonly budgetMs: number = CATALOG_QUERY_BUDGET_MS,
  ) {}

  /**
   * Spend part of one request-wide budget on a single query, and say so when it runs out. A refusal
   * ({@link catalogRefusalCode}) becomes an HTTP one rather than a raw 500, and any other failure a 503.
   * A 404 (item-not-found) on the first query means the account has no catalog, which the routes answer as
   * an empty body, so it resolves `empty` instead. Without `empty` (a later page of the walk) the 404
   * stays a refusal, so a walk that breaks halfway fails rather than returning a short list.
   */
  private async bounded<T>(work: () => Promise<T>, deadline: number, empty?: T): Promise<T> {
    try {
      return await withQueryDeadline(
        mapServerRefusal(
          'Reading the catalog',
          () =>
            work().catch((error: unknown) => {
              if (empty !== undefined && catalogRefusalCode(error) === 404) return empty;
              throw error;
            }),
          catalogRefusalCode,
        ),
        deadline - Date.now(),
        'WhatsApp did not answer the catalog query in time',
      );
    } catch (error) {
      if (error instanceof HttpException && !(error instanceof EngineTransportError)) throw error;
      // Baileys' own "timed out waiting for message" warn is silent at the default
      // BAILEYS_LOG_LEVEL, so without this line the 503 has no explanation anywhere. The message
      // tells a spent budget apart from a rate limit WhatsApp answered or an API that is out of reach.
      this.host.logger.warn('Catalog query got no usable answer', {
        budgetMs: this.budgetMs,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && error.cause instanceof Error ? { cause: error.cause.message } : {}),
      });
      throw error instanceof EngineTransportError ? error : new EngineTransportError('The catalog could not be read');
    }
  }

  /** Post-ensureReady socket handle. */
  private sock(expected?: WASocket): WASocket {
    this.host.ensureReady();
    const socket = this.host.getSocket();
    if (expected && socket !== expected) throw new EngineNotReadyError();
    return socket;
  }

  /**
   * Baileys' getCatalog returns products + cursor only; the catalog metadata our Catalog type
   * expects is synthesized from the first collection (the only named grouping the library
   * exposes). A business without collections has no catalog to describe — null.
   *
   * getCollections sends one limit (default 51) as both collection_limit and item_limit, so
   * productCount counts at most 51 products. Raising it would also raise the collection count fetched.
   */
  private async readCollections() {
    this.host.ensureReady();
    const jid = this.host.normalizedSelfJid();
    const { collections } = await this.bounded(() => this.sock().getCollections(jid), Date.now() + this.budgetMs, {
      collections: [],
    });
    return { collections, jid };
  }

  async getCatalogCollections() {
    const { collections } = await this.readCollections();
    return collections.map(({ id, name }) => ({ id, name }));
  }

  createCatalogCollection(name: string, productIds: string[]) {
    return this.mutate('Creating the catalog collection', async (socket, deadline) => {
      const owned = new Set((await this.fetchAllProducts(socket, deadline)).map(product => product.id));
      if (productIds.some(id => !owned.has(id))) throw new NotFoundException('Product not found in this catalog');
      if (Date.now() >= deadline) throw new EngineTransportError('Catalog lookup exceeded the request budget');
      const current = this.sock(socket) as WASocket & {
        createOwnCollection(name: string, ids: string[], session: string): Promise<unknown>;
      };
      const id = await current.createOwnCollection(name, productIds, String(randomInt(2 ** 31)));
      if (typeof id !== 'string' || !id) throw new EngineTransportError('WhatsApp did not confirm collection creation');
      return { id, name };
    });
  }

  async getCatalog(): Promise<Catalog | null> {
    const { collections, jid } = await this.readCollections();
    const first = collections[0];
    if (!first) {
      return null;
    }
    const phone = jid.split('@')[0];
    return {
      id: first.id,
      name: first.name,
      productCount: first.products.length,
      url: `https://wa.me/c/${phone}`,
    };
  }

  async getProducts(options: ProductQueryOptions = {}): Promise<PaginatedProducts> {
    const all = (await this.fetchAllProducts()).map(mapProduct);
    const page = options.page ?? 1;
    const limit = options.limit ?? 20;
    return {
      products: all.slice((page - 1) * limit, page * limit),
      pagination: {
        page,
        limit,
        total: all.length,
        totalPages: Math.ceil(all.length / limit),
      },
    };
  }

  /** Serialize native writes per linked socket. Hold the gate until even an abandoned request settles. */
  private async mutate<T>(operation: string, work: (socket: WASocket, deadline: number) => Promise<T>): Promise<T> {
    const socket = this.sock();
    if (this.createInFlight) throw new ConflictException('A catalog mutation is already in progress');
    this.createInFlight = true;
    const deadline = Date.now() + this.budgetMs;
    const pending = Promise.resolve()
      .then(() => work(socket, deadline))
      .finally(() => {
        this.createInFlight = false;
      });
    try {
      return await withQueryDeadline(
        mapServerRefusal(operation, () => pending, catalogRefusalCode),
        this.budgetMs,
        'WhatsApp did not confirm the catalog change; refresh before attempting another mutation',
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new EngineTransportError('Catalog change outcome is unknown; refresh before attempting another mutation');
    }
  }

  private async ownProduct(socket: WASocket, id: string, deadline: number): Promise<BaileysProduct> {
    const product = (await this.fetchAllProducts(socket, deadline)).find(p => p.id === id);
    if (!product) throw new NotFoundException('Product not found in the connected account catalog');
    if (Date.now() >= deadline) throw new EngineTransportError('Catalog lookup exceeded the request budget');
    this.sock(socket);
    return product;
  }

  private confirmedProduct(product: BaileysProduct): Product {
    if (!product.id) throw new EngineTransportError('WhatsApp did not return the product id');
    return mapProduct(product);
  }

  createProduct(input: CatalogProductCreate): Promise<Product> {
    return this.mutate('Creating the catalog product', async (socket, deadline) => {
      // Probe before uploading. An empty page is an existing catalog, and a generic 404
      // is not evidence that we should create one. Never replay a product mutation.
      const current = () => {
        if (Date.now() >= deadline) throw new EngineTransportError('Catalog setup exceeded the request budget');
        return this.sock(socket) as WASocket & { createOwnCatalog(): Promise<boolean> };
      };
      try {
        await current().getCatalog({ jid: this.host.normalizedSelfJid(), limit: 1 });
      } catch (error) {
        if (!missingCatalog(error)) throw error;
        if (!(await current().createOwnCatalog())) {
          throw new EngineTransportError('WhatsApp did not confirm catalog creation; refresh before trying again');
        }
      }
      return this.confirmedProduct(
        await current().productCreate({
          name: input.name,
          description: input.description ?? '',
          price: Math.round(input.price * PRICE_SCALE),
          currency: input.currency,
          retailerId: input.retailerId,
          url: input.url,
          originCountryCode: input.originCountryCode,
          images: input.images,
        }),
      );
    });
  }

  updateProduct(id: string, input: Omit<CatalogProductCreate, 'originCountryCode'>): Promise<Product> {
    return this.mutate('Updating the catalog product', async (socket, deadline) => {
      const existing = await this.ownProduct(socket, id, deadline);
      // These references come exclusively from the fresh own-account read, never the request.
      const { originalImageUrls } = existing as BaileysProduct & { originalImageUrls?: unknown[] };
      if (!input.images.length && (!originalImageUrls?.length || originalImageUrls.some(url => typeof url !== 'string' || !url))) {
        throw new ConflictException('Could not retain all product photos. Refresh or provide replacement photos.');
      }
      return this.confirmedProduct(
        await socket.productUpdate(id, {
          name: input.name,
          description: input.description ?? '',
          price: Math.round(input.price * PRICE_SCALE),
          currency: input.currency,
          retailerId: input.retailerId,
          url: input.url,
          isHidden: existing.isHidden,
          images: input.images,
          ...(!input.images.length && { originalImageUrls }),
        }),
      );
    });
  }

  deleteProduct(id: string): Promise<void> {
    return this.mutate('Deleting the catalog product', async (socket, deadline) => {
      await this.ownProduct(socket, id, deadline);
      const result = await socket.productDelete([id]);
      if (result.deleted !== 1)
        throw new EngineTransportError('WhatsApp did not confirm deletion; refresh the catalog');
    });
  }

  async getProduct(productId: string, expected?: WASocket): Promise<Product | null> {
    const found = (await this.fetchAllProducts(expected)).find(p => p.id === productId);
    return found ? mapProduct(found) : null;
  }

  /**
   * Walks the whole cursor chain on every call (no cursor cache), so page N costs the full
   * catalog. WhatsApp caps catalogs at ~500 products; if profiling shows the walk matters, cache
   * pages keyed by cursor and serve offsets from the cache.
   *
   * The budget is computed once and shared by every page: a per-query deadline would multiply by
   * the page count, making a ten-page walk slower than the 60s stall it replaces.
   */
  private async fetchAllProducts(
    expected?: WASocket,
    deadline = Date.now() + this.budgetMs,
  ): Promise<BaileysProduct[]> {
    const sock = this.sock(expected);
    const jid = this.host.normalizedSelfJid();
    const products: BaileysProduct[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bounded(
        () => this.sock(sock).getCatalog({ jid, limit: CATALOG_PAGE_SIZE, cursor }),
        deadline,
        cursor === undefined ? { products: [], nextPageCursor: undefined } : undefined,
      );
      this.sock(sock);
      products.push(...page.products);
      // A server echoing back the cursor it was handed would otherwise spin this loop until the
      // process runs out of heap — the accumulator grows on every pass.
      if (page.nextPageCursor === cursor) {
        break;
      }
      cursor = page.nextPageCursor;
    } while (cursor);
    return products;
  }
}

/**
 * Map Baileys' product node onto the engine-neutral Product: priceFormatted is synthesized
 * (Baileys carries only price + currency), the imageUrls map collapses to its first URL, and
 * availability is the library's 'in stock' literal.
 */
function mapProduct(p: BaileysProduct): Product {
  const price = p.price / PRICE_SCALE;
  return {
    id: p.id,
    name: p.name,
    description: p.description || undefined,
    // The library reads a product without a price as 0 with no currency.
    ...((p.price || p.currency) && { price, priceFormatted: formatPrice(price, p.currency) }),
    ...(p.currency && { currency: p.currency }),
    imageUrl: Object.values(p.imageUrls ?? {})[0] || undefined,
    url: p.url ?? '',
    isAvailable: p.availability === 'in stock',
    retailerId: p.retailerId,
  };
}

function formatPrice(price: number, currency: string | undefined): string {
  if (!currency) return new Intl.NumberFormat('en').format(price);
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).format(price);
  } catch {
    // Unknown/invalid ISO currency code — Intl throws RangeError; fall back to a plain pair.
    return `${currency} ${price}`;
  }
}
