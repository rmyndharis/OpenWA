import { Controller, Get, Post, Put, Delete, HttpCode, Param, Body, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateProductDto, UpdateProductDto } from './dto/create-product.dto';
import { CatalogService } from './catalog.service';
import { CatalogCollectionDto, CreateCollectionDto } from './dto/create-collection.dto';
import { SendProductDto, ProductQueryDto } from './dto/send-product.dto';
import { Capability, ChatScoped, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { CatalogDto, PaginatedProductsDto, ProductDto, ProductMessageResponseDto } from './dto/catalog-response.dto';
import { ENGINE_NOT_READY_409, SEND_503, SESSION_NOT_STARTED_404 } from '../../common/openapi/engine-status-responses';

/** The adapter bounds a catalog read with its own budget rather than reporting an unanswered one as an empty catalog. */
const CATALOG_TIMEOUT_503 =
  'The catalog read got no answer within the request budget, was rate-limited, or could not reach ' +
  'graph.facebook.com. For some accounts WhatsApp never answers, so a retry may not help.';

/** WhatsApp answered the catalog query with an error (other than item-not-found on the first page). */
const CATALOG_REFUSED_403 = 'WhatsApp refused the catalog query.';

@ApiTags('catalog')
@Controller('sessions/:sessionId')
export class CatalogController {
  constructor(private readonly catalogService: CatalogService) {}

  @Capability(ApiKeyCapability.CATALOG_READ)
  @Get('catalog/collections')
  @ApiOperation({ summary: 'List collections in the linked business catalog (Baileys only)' })
  @ApiResponse({ status: 200, type: [CatalogCollectionDto] })
  getCollections(@Param('sessionId') sessionId: string) {
    return this.catalogService.getCollections(sessionId);
  }

  @Capability(ApiKeyCapability.CATALOG_WRITE, ApiKeyCapability.CATALOG_READ)
  @Post('catalog/collections')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Create a collection from products in the linked business catalog (Baileys only)' })
  @ApiResponse({ status: 201, type: CatalogCollectionDto })
  @ApiResponse({ status: 503, description: 'Refresh and check collections before retrying.' })
  createCollection(@Param('sessionId') sessionId: string, @Body() dto: CreateCollectionDto) {
    return this.catalogService.createCollection(sessionId, dto);
  }

  @Capability(ApiKeyCapability.CATALOG_READ)
  @Get('catalog')
  @ApiOperation({ summary: 'Get business catalog info (Baileys engine only)' })
  @ApiResponse({
    status: 200,
    description: 'Catalog summary, or an empty body when the account has no collection to describe.',
    type: CatalogDto,
  })
  @ApiResponse({
    status: 501,
    description: 'Not supported by the active engine: whatsapp-web.js has no catalog API.',
  })
  @ApiResponse({ status: 503, description: CATALOG_TIMEOUT_503 })
  @ApiResponse({ status: 403, description: CATALOG_REFUSED_403 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: SESSION_NOT_STARTED_404 })
  async getCatalog(@Param('sessionId') sessionId: string) {
    return this.catalogService.getCatalog(sessionId);
  }

  @Capability(ApiKeyCapability.CATALOG_READ)
  @Get('catalog/products')
  @ApiOperation({ summary: 'List catalog products (Baileys engine only)' })
  @ApiResponse({ status: 200, description: 'One page of catalog products', type: PaginatedProductsDto })
  @ApiResponse({
    status: 400,
    description: 'A query value is invalid, or the query carries a field the DTO does not declare.',
  })
  @ApiResponse({
    status: 501,
    description: 'Not supported by the active engine: whatsapp-web.js has no catalog API.',
  })
  @ApiResponse({ status: 503, description: CATALOG_TIMEOUT_503 })
  @ApiResponse({ status: 403, description: CATALOG_REFUSED_403 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: SESSION_NOT_STARTED_404 })
  async getProducts(@Param('sessionId') sessionId: string, @Query() query: ProductQueryDto) {
    return this.catalogService.getProducts(sessionId, query.page, query.limit);
  }

  @Capability(ApiKeyCapability.CATALOG_READ)
  @Get('catalog/products/:productId')
  @ApiOperation({ summary: 'Get a specific product (Baileys engine only)' })
  @ApiResponse({
    status: 200,
    description: 'The product, or an empty body when no product in the catalog carries that id.',
    type: ProductDto,
  })
  @ApiResponse({
    status: 501,
    description: 'Not supported by the active engine: whatsapp-web.js has no catalog API.',
  })
  @ApiResponse({ status: 503, description: CATALOG_TIMEOUT_503 })
  @ApiResponse({ status: 403, description: CATALOG_REFUSED_403 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: SESSION_NOT_STARTED_404 })
  async getProduct(@Param('sessionId') sessionId: string, @Param('productId') productId: string) {
    return this.catalogService.getProduct(sessionId, productId);
  }

  @Capability(ApiKeyCapability.CATALOG_WRITE)
  @Post('catalog/products')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Create a product in the connected WhatsApp Business catalog (Baileys only)' })
  @ApiResponse({
    status: 201,
    description: 'WhatsApp returned the created catalog product; review or visibility may still be pending.',
    type: ProductDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid product fields or image files.' })
  @ApiResponse({ status: 403, description: 'WhatsApp refused the product mutation, or the API key is not authorized.' })
  @ApiResponse({ status: 409, description: 'Engine not ready or a product creation is already running.' })
  @ApiResponse({ status: 404, description: SESSION_NOT_STARTED_404 })
  @ApiResponse({ status: 429, description: 'WhatsApp rate limit.' })
  @ApiResponse({ status: 501, description: 'The active engine does not support catalog creation.' })
  @ApiResponse({ status: 503, description: 'Creation outcome unknown. Refresh the catalog before retrying.' })
  async createProduct(@Param('sessionId') sessionId: string, @Body() dto: CreateProductDto) {
    return this.catalogService.createProduct(sessionId, dto);
  }

  @Capability(ApiKeyCapability.CATALOG_WRITE, ApiKeyCapability.CATALOG_READ)
  @Put('catalog/products/:productId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Update the product; omit imagesBase64 to keep all photos (Baileys only)' })
  @ApiResponse({ status: 200, description: 'WhatsApp returned the updated product.', type: ProductDto })
  @ApiResponse({ status: 400, description: 'Invalid product fields or images.' })
  @ApiResponse({ status: 403, description: CATALOG_REFUSED_403 })
  @ApiResponse({ status: 404, description: 'Product not found in the session catalog. ' + SESSION_NOT_STARTED_404 })
  @ApiResponse({ status: 409, description: 'Engine not ready or catalog mutation in progress.' })
  @ApiResponse({ status: 429, description: 'WhatsApp rate limit.' })
  @ApiResponse({ status: 501, description: 'Unsupported engine.' })
  @ApiResponse({ status: 503, description: 'Outcome unknown; refresh the catalog before retrying.' })
  async updateProduct(
    @Param('sessionId') sessionId: string,
    @Param('productId') id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.catalogService.updateProduct(sessionId, id, dto);
  }

  @Capability(ApiKeyCapability.CATALOG_WRITE, ApiKeyCapability.CATALOG_READ)
  @Delete('catalog/products/:productId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a single product from the connected WhatsApp Business catalog (Baileys only)' })
  @ApiResponse({ status: 204, description: 'WhatsApp confirmed deletion.' })
  @ApiResponse({ status: 400, description: 'Invalid product id.' })
  @ApiResponse({ status: 403, description: CATALOG_REFUSED_403 })
  @ApiResponse({ status: 404, description: 'Product not found in the session catalog. ' + SESSION_NOT_STARTED_404 })
  @ApiResponse({ status: 409, description: 'Engine not ready or catalog mutation in progress.' })
  @ApiResponse({ status: 429, description: 'WhatsApp rate limit.' })
  @ApiResponse({ status: 501, description: 'Unsupported engine.' })
  @ApiResponse({ status: 503, description: 'Outcome unknown; refresh the catalog before retrying.' })
  async deleteProduct(@Param('sessionId') sessionId: string, @Param('productId') id: string) {
    await this.catalogService.deleteProduct(sessionId, id);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CATALOG_SEND, ApiKeyCapability.MESSAGES_SEND)
  @Post('messages/send-product')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a product message (Baileys engine only)' })
  @ApiResponse({ status: 201, description: 'Product message accepted for sending', type: ProductMessageResponseDto })
  @ApiResponse({ status: 404, description: 'Product id not found in the session catalog. ' + SESSION_NOT_STARTED_404 })
  @ApiResponse({
    status: 400,
    description:
      'Recipient reported as unregistered, product has no image, a plugin blocked the send, or a plugin returned an invalid productId or body.',
  })
  @ApiResponse({
    status: 501,
    description: 'Not supported by the active engine: whatsapp-web.js cannot send product messages.',
  })
  @ApiResponse({ status: 403, description: CATALOG_REFUSED_403 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 503, description: `${CATALOG_TIMEOUT_503} ${SEND_503}` })
  async sendProduct(@Param('sessionId') sessionId: string, @Body() dto: SendProductDto) {
    return this.catalogService.sendProduct(sessionId, dto.chatId, dto.productId, dto.body);
  }
}
