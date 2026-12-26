import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiQuery } from '@nestjs/swagger';
import { ContactService } from './contact.service';
import { Capability, ChatScoped, CurrentApiKey, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { type ApiKey, ApiKeyRole } from '../auth/entities/api-key.entity';
import { ChatScopeService } from '../auth/chat-scope.service';
import { paginate } from '../../common/utils/paginate';
import { UpsertContactDto } from './dto/upsert-contact.dto';
import {
  ContactAckResponseDto,
  ContactDto,
  ContactLidResponseDto,
  NumberCheckResponseDto,
  ProfilePictureResponseDto,
  ProfilePicturesResponseDto,
  ResolvedPhoneResponseDto,
} from './dto/contact-response.dto';
import { ENGINE_NOT_READY_409 } from '../../common/openapi/engine-status-responses';

@ApiTags('contacts')
@Controller('sessions/:sessionId/contacts')
export class ContactController {
  constructor(
    private readonly contactService: ContactService,
    private readonly chatScope: ChatScopeService,
  ) {}

  @ChatScoped('filtered')
  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get()
  @ApiOperation({ summary: 'Get all contacts for a session' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 200,
    description: 'List of contacts, windowed by limit/offset. A bare array — there is no envelope.',
    type: [ContactDto],
  })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({
    status: 503,
    description:
      'The WhatsApp page died while reading contacts, or WhatsApp Web did not answer within the protocol ' +
      'timeout. Retry shortly.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: 'integer',
    description: 'Max contacts to return (1-1000, default 1000)',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: 'integer',
    description: 'Number of contacts to skip (for paging)',
  })
  async findAll(
    @Param('sessionId') sessionId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @CurrentApiKey() apiKey?: ApiKey,
  ) {
    // Filtered before paging so a chat-restricted key sees only its contacts, in full windows.
    const skip = offset ? parseInt(offset, 10) : undefined;
    const visible = await this.chatScope.filter(
      apiKey,
      await this.contactService.listContacts(sessionId, skip),
      c => c.id,
    );
    return paginate(visible, limit ? parseInt(limit, 10) : undefined, skip);
  }

  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get('profile-pictures')
  @ApiOperation({
    summary: 'Batch-resolve profile picture URLs for up to 50 contacts',
    description:
      'Resolve a chat sidebar in one request to avoid bursts of per-contact HTTP calls. ' +
      'Engine lookups run 5 at a time; per-id failures return null, as does an id the single route refuses, ' +
      'without a lookup. After a lookup times out, later chunks are skipped and their ids are absent from the response.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiQuery({ name: 'ids', required: false, type: String, description: 'Comma-separated contact ids (max 50 used)' })
  @ApiResponse({ status: 200, description: 'Picture URL per requested id', type: ProfilePicturesResponseDto })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  // NOTE: declared BEFORE @Get(':contactId') so the literal segment wins over the param route.
  async getProfilePictures(@Param('sessionId') sessionId: string, @Query('ids') ids?: string | string[]) {
    if (ids !== undefined && (typeof ids !== 'string' || ids.includes('\0'))) {
      throw new BadRequestException('ids must be a single comma-separated string without NUL bytes');
    }
    const list = (ids ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const pictures = await this.contactService.getProfilePictures(sessionId, list);
    return { pictures };
  }

  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get('blocked')
  @ApiOperation({
    summary: 'List the contacts this account has blocked',
    description:
      'The read half of the block/unblock endpoints. A bare array of neutral contact ids — ids ' +
      'only, because that is the honest common subset: whatsapp-web.js resolves full contact ' +
      "models but Baileys' blocklist query answers bare jids, and inventing the other fields on " +
      'one engine would make the two engines claim different things about the same account.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Blocked contact ids', type: [String] })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({ status: 503, description: 'WhatsApp did not answer the blocklist query — retry shortly' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  // NOTE: declared BEFORE @Get(':contactId') so the literal segment wins over the param route.
  async getBlockedContacts(@Param('sessionId') sessionId: string) {
    return this.contactService.getBlockedContacts(sessionId);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get(':contactId')
  @ApiOperation({ summary: 'Get a specific contact by ID' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'contactId', description: 'Contact ID (e.g., 628xxx@c.us)' })
  @ApiResponse({
    status: 200,
    description: 'Contact details',
    type: ContactDto,
  })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({ status: 404, description: 'Contact not found' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({
    status: 503,
    description:
      'The whatsapp-web.js page connection died mid-read, or WhatsApp Web did not answer within the ' +
      'protocol timeout, so the lookup could not reach an answer. Distinct from the `404` above, which ' +
      'asserts the contact does not exist: this one asserts nothing about the contact. Retry once the ' +
      'session is ready again.',
  })
  async findOne(@Param('sessionId') sessionId: string, @Param('contactId') contactId: string) {
    return this.contactService.getContactById(sessionId, contactId);
  }

  // OPERATOR, unlike the other reads here: each call is an outbound WhatsApp query about a third
  // party, and bulk number checks put the linked account's standing at risk.
  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get('check/:number')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Check if a phone number exists on WhatsApp',
    description:
      'Returns whether the number is a registered WhatsApp account and its canonical id. Use this to ' +
      'pre-validate a recipient before sending. Only the digits of `number` are queried, so a `+`, spaces ' +
      'or an `@c.us` suffix are tolerated. Write the number with its country code. On whatsapp-web.js, digits ' +
      'that can be no phone number in that form (a leading 0 or 10, fewer than 5 digits or more than 20) answer ' +
      '`exists: false` without a query, as WhatsApp Web builds no id from them; Baileys asks WhatsApp about them ' +
      'as typed. Baileys also checks unmapped phone destinations before ' +
      'sending: a number reported as unregistered is rejected with 400. A successful check does not ' +
      'confirm message delivery. Requires an OPERATOR key.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'number', description: 'Phone number to check (e.g., 628123456789)' })
  @ApiResponse({
    status: 200,
    description: 'Number existence check result',
    type: NumberCheckResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Session is not started, or `number` is an id of another kind (a privacy id, a group or a channel), holds ' +
      'no digits, or names an agent other than `.0` (`<n>.1@c.us` or `<n>_1@c.us`), so it names no phone number',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer the lookup. Deliberately not reported as `exists: false` — that ' +
      'would be a claim about the number rather than about the query, and this route exists to be ' +
      'trusted before a send.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async checkNumber(@Param('sessionId') sessionId: string, @Param('number') number: string) {
    // The engine returns the id already in the neutral `<phone>@c.us` form (the Baileys adapter neutralizes its
    // own answer, the whatsapp-web.js one folds an `@lid` back to the phone id); we don't build the JID here.
    const whatsappId = await this.contactService.getNumberId(sessionId, number);
    return {
      number,
      exists: whatsappId !== null,
      whatsappId,
    };
  }

  // OPERATOR for the same reason as the number check: it is an outbound WhatsApp query about a third party.
  // No @ChatScoped: the route names a phone number, not a chat, so a chat-restricted key is refused.
  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get(':number/lid')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Look up the LID of a phone number',
    description:
      'Returns the `<lid>@lid` WhatsApp holds for a phone number, the reverse of `GET /contacts/{contactId}/phone`, ' +
      'without sending a message. A number WhatsApp holds no LID for answers `lid: null`, as does an unregistered ' +
      'one; use `check/{number}` to tell them apart. Digits that can be no phone number written with its country ' +
      'code (a leading 0 or 10, fewer than 5 digits or more than 20) answer `lid: null` without a query. The ' +
      'gateway stores nothing from the lookup. Both engines ' +
      'may send a query to WhatsApp, so bulk lookups put the linked account at risk. Requires an OPERATOR key.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'number', description: 'Phone number to look up (e.g., 628123456789)' })
  @ApiResponse({
    status: 200,
    description: 'The number and its LID, or null',
    type: ContactLidResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Session is not started, or `number` is an id of another kind (a privacy id, a group or a channel) rather ' +
      'than a phone number',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer the lookup. Deliberately not reported as `lid: null`, which says WhatsApp holds ' +
      'no LID for the number. Retry once the session is ready again.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async getContactLid(@Param('sessionId') sessionId: string, @Param('number') number: string) {
    const lid = await this.contactService.getContactLid(sessionId, number);
    return { number, lid };
  }

  // ========== Gap Quick Wins: Profile Picture, Block/Unblock ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get(':contactId/profile-picture')
  @ApiOperation({ summary: 'Get profile picture URL for a contact' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'contactId', description: 'Contact ID (e.g., 628xxx@c.us)' })
  @ApiResponse({
    status: 200,
    description: 'Profile picture URL',
    type: ProfilePictureResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Session is not started, or the id is malformed, such as a number written with a leading 0 instead of its ' +
      'country code. WhatsApp leaves a lookup for most such ids unanswered.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer the lookup. Deliberately not reported as `url: null` — that is the ' +
      'same answer a contact with no picture gives, and a caller cannot tell them apart. Also answered when ' +
      'WhatsApp rate-limits the lookup, times it out or fails on its side (code 429, 408 or 5xx); retry after a pause.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async getProfilePicture(@Param('sessionId') sessionId: string, @Param('contactId') contactId: string) {
    const url = await this.contactService.getProfilePicture(sessionId, contactId);
    return { url };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CONTACTS_READ)
  @Get(':contactId/phone')
  @ApiOperation({ summary: 'Resolve a contact id (e.g. an @lid) to a phone number — best-effort' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'contactId', description: 'Contact ID / JID to resolve (e.g., an @lid)' })
  @ApiResponse({
    status: 200,
    description: 'Resolved phone number (MSISDN digits), or null when the engine cannot map it',
    type: ResolvedPhoneResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async resolvePhone(@Param('sessionId') sessionId: string, @Param('contactId') contactId: string) {
    const phone = await this.contactService.resolveContactPhone(sessionId, contactId);
    return { contactId, phone };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CONTACTS_WRITE)
  @Put(':contactId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Save a contact to the account's addressbook, or edit an existing entry" })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'contactId', description: 'Contact ID (e.g., 628xxx@c.us)' })
  @ApiResponse({ status: 200, description: 'Contact saved', type: ContactAckResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Session is not started, an invalid body, or a contact id that is not a phone-based individual id',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async upsertContact(
    @Param('sessionId') sessionId: string,
    @Param('contactId') contactId: string,
    @Body() dto: UpsertContactDto,
  ) {
    await this.contactService.upsertContact(sessionId, contactId, dto.firstName, dto.lastName);
    return { success: true, message: 'Contact saved' };
  }

  // Two path segments on the sibling route (`:contactId/block`) keep this single-segment DELETE
  // from shadowing the unblock route, whichever order they are declared in.
  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CONTACTS_WRITE)
  @Delete(':contactId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: "Remove a contact from the account's addressbook" })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'contactId', description: 'Contact ID (e.g., 628xxx@c.us)' })
  @ApiResponse({ status: 200, description: 'Contact deleted', type: ContactAckResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Session is not started, or a contact id that is not a phone-based individual id',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async deleteContact(@Param('sessionId') sessionId: string, @Param('contactId') contactId: string) {
    await this.contactService.deleteContact(sessionId, contactId);
    return { success: true, message: 'Contact deleted' };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CONTACTS_WRITE)
  @Post(':contactId/block')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Block a contact' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'contactId', description: 'Contact ID (e.g., 628xxx@c.us)' })
  @ApiResponse({
    status: 200,
    description: 'Contact blocked',
    type: ContactAckResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Session is not started, or the id does not name an individual (a group, channel or broadcast id, free ' +
      'text, a phone id starting with 0 or 10 or holding more than 20 digits, a privacy id starting with 0 or ' +
      'holding more than 15 digits). On Baileys also an id the session cannot map between phone and privacy-id ' +
      'form (a `@lid` with no known phone to block, a phone-based id with no known `@lid`). On whatsapp-web.js ' +
      'also a number WhatsApp, asked for it, holds no privacy id for.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async blockContact(@Param('sessionId') sessionId: string, @Param('contactId') contactId: string) {
    await this.contactService.blockContact(sessionId, contactId);
    return { success: true, message: 'Contact blocked' };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.CONTACTS_WRITE)
  @Delete(':contactId/block')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Unblock a contact' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'contactId', description: 'Contact ID (e.g., 628xxx@c.us)' })
  @ApiResponse({
    status: 200,
    description: 'Contact unblocked',
    type: ContactAckResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Session is not started, or the id does not name an individual (a group, channel or broadcast id, free ' +
      'text, a phone id starting with 0 or 10 or holding more than 20 digits, a privacy id starting with 0 or ' +
      'holding more than 15 digits). On Baileys also a phone-based id the session cannot map to its privacy ' +
      'id (`@lid`). On whatsapp-web.js also a number WhatsApp, asked for it, holds no privacy id for.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async unblockContact(@Param('sessionId') sessionId: string, @Param('contactId') contactId: string) {
    await this.contactService.unblockContact(sessionId, contactId);
    return { success: true, message: 'Contact unblocked' };
  }
}
