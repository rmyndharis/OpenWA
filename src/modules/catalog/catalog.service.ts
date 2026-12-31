import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { CreateCollectionDto } from './dto/create-collection.dto';
import type {
  Catalog,
  Product,
  PaginatedProducts,
  MessageResult,
} from '../../engine/interfaces/whatsapp-engine.interface';
import { SendPacingService, countsTowardSendBreaker, sentNothing } from '../message/send-pacing.service';
import { wasNeverWritten } from '../../common/errors/engine-not-sent.error';
import { HookManager, applySendingGate } from '../../core/hooks';
import { sendChatId } from '../../engine/identity/wa-id';
import { CreateProductDto, UpdateProductDto, CATALOG_IMAGE_MAX_BYTES } from './dto/create-product.dto';
import { clientFacingSsrfError } from '../../common/media/client-facing-ssrf-error';

@Injectable()
export class CatalogService {
  // HookManager comes from the @Global() HooksModule, so no module import is needed.
  constructor(
    private readonly engines: EngineRegistry,
    private readonly pacing: SendPacingService,
    private readonly hookManager: HookManager,
  ) {}

  getCollections(sessionId: string) {
    return this.engines.require(sessionId).getCatalogCollections();
  }

  createCollection(sessionId: string, dto: CreateCollectionDto) {
    return this.engines.require(sessionId).createCatalogCollection(dto.name.trim(), dto.productIds);
  }

  async getCatalog(sessionId: string): Promise<Catalog | null> {
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    return engine.getCatalog();
  }

  async getProducts(sessionId: string, page = 1, limit = 20): Promise<PaginatedProducts> {
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    return engine.getProducts({ page, limit });
  }

  async getProduct(sessionId: string, productId: string): Promise<Product | null> {
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    return engine.getProduct(productId);
  }

  private productInput(dto: CreateProductDto | UpdateProductDto) {
    const { imagesBase64, ...fields } = dto;
    // An omitted set on PUT is represented internally by an empty array. The DTO rejects explicit [].
    const images = (imagesBase64 ?? []).map(encoded => {
      const data = Buffer.from(encoded, 'base64');
      const jpeg = data.length > 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
      const png = data.length > 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      if (data.length > CATALOG_IMAGE_MAX_BYTES || data.toString('base64') !== encoded || (!jpeg && !png)) {
        throw new BadRequestException('Images must be canonical base64 JPEG or PNG files, at most 1 MiB each');
      }
      return data;
    });
    return { ...fields, name: fields.name.trim(), images };
  }

  async createProduct(sessionId: string, dto: CreateProductDto): Promise<Product> {
    const input = this.productInput(dto);
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    return engine.createProduct(input);
  }

  private productId(id: string): string {
    if (!id || id.length > 255 || !/^[A-Za-z0-9_-]+$/.test(id)) throw new BadRequestException('Invalid product id');
    return id;
  }

  async updateProduct(sessionId: string, id: string, dto: UpdateProductDto): Promise<Product> {
    const input = this.productInput(dto);
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    return engine.updateProduct(this.productId(id), input);
  }

  async deleteProduct(sessionId: string, id: string): Promise<void> {
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    return engine.deleteProduct(this.productId(id));
  }

  /**
   * Sending a product is a real outbound chat message, not a catalog read. It does NOT go through
   * MessageService, so this method runs the two pre-send steps every chat send gets: pacing, then the
   * `message:sending` plugin gate (input `{ chatId, productId, body }`, type `product`). A plugin may
   * rewrite `productId` or `body`; a rewritten `chatId` is ignored, because `chatId` is the value the
   * API key's chat scope was checked against. No PENDING row is written up front. On Baileys the
   * own-send echo (MessageProjector.handleOwnSendEcho) persists the OUTGOING row afterwards and fires
   * `message:sent` and `message:persisted`, so the send is counted into the pacing daily cap once
   * that row lands. Until then its pacing admission is held: for as long as the engine call runs, and for
   * the hold window after it returns.
   */
  async sendProduct(sessionId: string, to: string, productId: string, body?: string): Promise<MessageResult> {
    const chatId = sendChatId(to);
    const settle = await this.pacing.assertSendAllowed(
      sessionId,
      chatId,
      to === chatId ? { untilSettled: true } : { untilSettled: true, writtenAs: to },
    );
    let engineAsked = false;
    try {
      const gated = await applySendingGate(
        this.hookManager,
        sessionId,
        'product',
        // The DTO lets a JSON null through as "no body". Normalised here, so the checks below only ever
        // judge what a plugin handed back, never the caller's own input.
        { chatId, productId, body: body ?? undefined },
        'CatalogService',
      );
      const gatedProductId: unknown = gated.productId;
      const gatedBody: unknown = gated.body;
      if (typeof gatedProductId !== 'string' || gatedProductId === '') {
        throw new BadRequestException('A message:sending handler returned an invalid productId');
      }
      if (gatedBody !== undefined && typeof gatedBody !== 'string') {
        throw new BadRequestException('A message:sending handler returned an invalid body');
      }
      const engine = this.engines.require(
        sessionId,
        () => new NotFoundException(`Session ${sessionId} not found or not connected`),
      );
      engineAsked = true;
      const result = await this.recordedSend(sessionId, () => engine.sendProduct(chatId, gatedProductId, gatedBody));
      settle?.(true);
      if (result.resolvedChatId) this.pacing.noteResolvedNumber(sessionId, chatId, result.resolvedChatId);
      // The answer of the route, named field by field: what else the engine result carries (the number WhatsApp
      // resolved, for the row a send stores) is not part of it, and no row is stored here.
      return { id: result.id, timestamp: result.timestamp };
    } catch (error) {
      // No row is written here, so a send that provably never went out gives its pacing admission back.
      // One whose outcome is unknown stays held for a window from now: its own-send echo may still write
      // the row.
      settle?.(engineAsked && !sentNothing(error));
      // Its place in the hour is free, for no message was on its way.
      if (wasNeverWritten(error)) settle?.();
      throw clientFacingSsrfError(error);
    }
  }

  /**
   * Report the engine send's outcome to the pacing breaker, as every other send path does. The pacing
   * check and the session lookup stay outside, so a policy 429 or a 404 never feeds the breaker.
   */
  private async recordedSend(sessionId: string, send: () => Promise<MessageResult>): Promise<MessageResult> {
    try {
      const result = await this.pacing.handOver(sessionId, send);
      this.pacing.recordSendSuccess(sessionId);
      return result;
    } catch (error) {
      if (countsTowardSendBreaker(error)) {
        this.pacing.recordSendFailure(sessionId);
      }
      throw error;
    }
  }
}
