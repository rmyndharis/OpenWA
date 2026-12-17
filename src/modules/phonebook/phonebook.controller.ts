import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Res,
  HttpCode,
  HttpStatus,
  BadRequestException,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiQuery, ApiConsumes, ApiBody } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { PhonebookService, PhonebookGroupView } from './phonebook.service';
import { PhonebookContact } from './entities/phonebook-contact.entity';
import {
  CreatePhonebookGroupDto,
  UpdatePhonebookGroupDto,
  PhonebookGroupResponseDto,
  CreatePhonebookContactsDto,
  UpdatePhonebookContactDto,
  ImportPhonebookContactsDto,
  ImportFromWhatsAppDto,
  PhonebookContactResponseDto,
  PhonebookContactListResponseDto,
  PhonebookCreateContactsResultDto,
  PhonebookParseContactsResultDto,
  PhonebookWhatsAppImportResultDto,
} from './dto/phonebook.dto';
import { CurrentApiKey, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKey, ApiKeyRole } from '../auth/entities/api-key.entity';
import { actorFromApiKey } from '../auth/actor-context';
import { ApiErrorResponseDto } from '../../common/dto/api-error-response.dto';

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

function toGroupResponse(group: PhonebookGroupView): PhonebookGroupResponseDto {
  return {
    id: group.id,
    name: group.name,
    contactCount: group.contactCount,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

function toContactResponse(contact: PhonebookContact): PhonebookContactResponseDto {
  return {
    id: contact.id,
    name: contact.name,
    phone: contact.phone,
    variables: contact.variables ?? {},
    groupId: contact.groupId,
    createdAt: contact.createdAt,
    updatedAt: contact.updatedAt,
  };
}

@ApiTags('phonebook')
@Controller('phonebook')
export class PhonebookController {
  constructor(private readonly phonebookService: PhonebookService) {}

  // ── Groups ────────────────────────────────────────────────────────────────

  @Get('groups')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'List phonebook groups with contact counts',
    description:
      "Lists the caller's phonebook groups (admins see every owner's), newest first, each with its " +
      'current contact count. Groups are the target sets for unified sends with targetSource "group".',
  })
  @ApiResponse({ status: 200, description: 'Groups visible to the caller', type: [PhonebookGroupResponseDto] })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async listGroups(@CurrentApiKey() apiKey: ApiKey): Promise<PhonebookGroupResponseDto[]> {
    const groups = await this.phonebookService.listGroups(actorFromApiKey(apiKey));
    return groups.map(toGroupResponse);
  }

  @Post('groups')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Create a phonebook group',
    description: 'Creates an empty group owned by the caller. The name is trimmed and must be unique for the owner.',
  })
  @ApiBody({
    type: CreatePhonebookGroupDto,
    examples: { create: { summary: 'Create a group', value: { name: 'Pelanggan VIP' } } },
  })
  @ApiResponse({ status: 201, description: 'Group created', type: PhonebookGroupResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (name is required, max 100 chars)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, description: 'A group with this name already exists', type: ApiErrorResponseDto })
  async createGroup(
    @CurrentApiKey() apiKey: ApiKey,
    @Body() dto: CreatePhonebookGroupDto,
  ): Promise<PhonebookGroupResponseDto> {
    return toGroupResponse(await this.phonebookService.createGroup(actorFromApiKey(apiKey), dto.name));
  }

  @ApiBody({
    type: UpdatePhonebookGroupDto,
    examples: { example: { summary: 'Rename a group', value: { name: 'Pelanggan VIP' } } },
  })
  @Patch('groups/:id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Rename a phonebook group',
    description:
      'Renames the group (the name is trimmed). Membership is untouched; the response carries the current contact count.',
  })
  @ApiParam({ name: 'id', description: 'Group ID', example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' })
  @ApiResponse({ status: 200, description: 'Group updated', type: PhonebookGroupResponseDto })
  @ApiResponse({ status: 400, description: 'Validation failed', type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'Group not found (or not visible to the caller)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 409, description: 'A group with this name already exists', type: ApiErrorResponseDto })
  async updateGroup(
    @CurrentApiKey() apiKey: ApiKey,
    @Param('id') id: string,
    @Body() dto: UpdatePhonebookGroupDto,
  ): Promise<PhonebookGroupResponseDto> {
    return toGroupResponse(await this.phonebookService.updateGroup(actorFromApiKey(apiKey), id, dto.name));
  }

  @Delete('groups/:id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a phonebook group (its contacts become ungrouped)',
    description: 'Deletes the group only — its contacts survive with groupId cleared, so no recipient data is lost.',
  })
  @ApiParam({ name: 'id', description: 'Group ID', example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' })
  @ApiResponse({ status: 204, description: 'Group deleted' })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'Group not found (or not visible to the caller)',
    type: ApiErrorResponseDto,
  })
  async deleteGroup(@CurrentApiKey() apiKey: ApiKey, @Param('id') id: string): Promise<void> {
    return this.phonebookService.deleteGroup(actorFromApiKey(apiKey), id);
  }

  // ── Contacts ──────────────────────────────────────────────────────────────

  @Get('contacts')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'List phonebook contacts',
    description:
      "Lists the caller's contacts (admins see every owner's), newest first, as a page plus the total " +
      'match count. limit is clamped to 1–200 (default 50). Each contact carries its stored template ' +
      'variables, which fill {{key}} placeholders when sending to it.',
  })
  @ApiQuery({
    name: 'groupId',
    required: false,
    description: 'Only contacts in this group',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @ApiQuery({ name: 'search', required: false, description: 'Match against name or phone', example: 'Budi' })
  @ApiQuery({ name: 'limit', required: false, description: 'Page size (1–200, default 50)', example: 50 })
  @ApiQuery({ name: 'offset', required: false, description: 'Rows to skip (default 0)', example: 0 })
  @ApiResponse({ status: 200, description: 'Contact page with total', type: PhonebookContactListResponseDto })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'The groupId filter names a group not visible to the caller',
    type: ApiErrorResponseDto,
  })
  async listContacts(
    @CurrentApiKey() apiKey: ApiKey,
    @Query('groupId') groupId?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<PhonebookContactListResponseDto> {
    const { data, total } = await this.phonebookService.listContacts(actorFromApiKey(apiKey), {
      groupId,
      search,
      limit: limit === undefined ? undefined : Number(limit),
      offset: offset === undefined ? undefined : Number(offset),
    });
    return { data: data.map(toContactResponse), total };
  }

  @Post('contacts')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Create contacts in bulk (duplicates by phone are skipped)',
    description:
      'Creates up to 10000 contacts in one call. Phones are normalized under countryCode (default 62); a ' +
      'phone already stored for this owner — including a repeat inside the payload — is skipped, never ' +
      'overwritten, and a row that cannot be used (bad phone, invisible group) lands in `errors` with its ' +
      'reason instead of failing the whole call. Each contact may carry `variables` ({ customer, status, … }) ' +
      'that fill {{key}} placeholders when sending to it; `name` fills {{name}}.',
  })
  @ApiBody({
    type: CreatePhonebookContactsDto,
    examples: {
      create: {
        summary: 'Create contacts with template variables',
        value: {
          contacts: [
            { name: 'Budi Santoso', phone: '081234567890', variables: { customer: 'Budi Santoso', status: 'Lunas' } },
            { name: 'Sari Dewi', phone: '089876543210', variables: { customer: 'Sari Dewi', status: 'Belum lunas' } },
          ],
          countryCode: '62',
        },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Creation counts (created/skipped) and per-row errors',
    type: PhonebookCreateContactsResultDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (contacts must be 1–10000 entries)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async createContacts(
    @CurrentApiKey() apiKey: ApiKey,
    @Body() dto: CreatePhonebookContactsDto,
  ): Promise<PhonebookCreateContactsResultDto> {
    return this.phonebookService.createContacts(actorFromApiKey(apiKey), dto.contacts, dto.countryCode);
  }

  @Patch('contacts/:id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Update a phonebook contact',
    description:
      'Patches a contact: name, phone (re-normalized under countryCode), group (null ungroups), and ' +
      '`variables`, which replaces the whole stored map when present. Changing the phone to one another ' +
      'contact of this owner already holds is a 409.',
  })
  @ApiParam({ name: 'id', description: 'Contact ID', example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' })
  @ApiBody({
    type: UpdatePhonebookContactDto,
    examples: {
      updateStatus: {
        summary: 'Update the stored status variable',
        value: { variables: { customer: 'Budi Santoso', status: 'Lunas' } },
      },
      ungroup: { summary: 'Remove the contact from its group', value: { groupId: null } },
    },
  })
  @ApiResponse({ status: 200, description: 'Contact updated', type: PhonebookContactResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (including an unusable phone number)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, description: 'Contact (or named group) not found', type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, description: 'A contact with this phone already exists', type: ApiErrorResponseDto })
  async updateContact(
    @CurrentApiKey() apiKey: ApiKey,
    @Param('id') id: string,
    @Body() dto: UpdatePhonebookContactDto,
  ): Promise<PhonebookContactResponseDto> {
    return toContactResponse(await this.phonebookService.updateContact(actorFromApiKey(apiKey), id, dto));
  }

  @Delete('contacts/:id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a phonebook contact',
    description: 'Permanently deletes the contact (and its stored variables). Past sends to it are unaffected.',
  })
  @ApiParam({ name: 'id', description: 'Contact ID', example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' })
  @ApiResponse({ status: 204, description: 'Contact deleted' })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'Contact not found (or not visible to the caller)',
    type: ApiErrorResponseDto,
  })
  async deleteContact(@CurrentApiKey() apiKey: ApiKey, @Param('id') id: string): Promise<void> {
    return this.phonebookService.deleteContact(actorFromApiKey(apiKey), id);
  }

  // ── Import / export ───────────────────────────────────────────────────────

  @Post('contacts/import')
  @RequireRole(ApiKeyRole.OPERATOR)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Import contacts from an XLSX spreadsheet or CSV file (header name,phone,var1.. or pipe number|name|var1.. lines)',
    description:
      'With a header row, `name` and `phone` identify the contact and every extra header is stored as a named template variable on the contact — ' +
      'a `customer` column fills {{customer}} and a `status` column fills {{status}} when sending. Headerless pipe rows (number|name|var1|var2) store positional variables var1, var2, …',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description:
            'XLSX or CSV file (max 5 MiB). Header form: name,phone plus one column per template variable (customer, status, …). Headerless pipe form: number|name|var1|var2 per line.',
        },
        groupId: { type: 'string', description: 'Group every imported contact is filed under (or pass ?groupId=)' },
        countryCode: {
          type: 'string',
          description: 'Country code for numbers without one (default 62; or pass ?countryCode=)',
          example: '62',
        },
      },
      example: { file: '(binary XLSX/CSV upload)', countryCode: '62' },
    },
  })
  @ApiQuery({
    name: 'groupId',
    required: false,
    description: 'Group every imported contact is filed under (alternative to the multipart field)',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @ApiQuery({
    name: 'countryCode',
    required: false,
    description: 'Country code for numbers without one (default 62; alternative to the multipart field)',
    example: '62',
  })
  @ApiResponse({ status: 201, description: 'Import counts and per-row errors', type: PhonebookCreateContactsResultDto })
  @ApiResponse({
    status: 400,
    description:
      'No file uploaded (multipart field "file"), the file holds no contact rows, an XLSX-claiming file is not a valid XLSX, or validation failed',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, description: 'The named group is not visible to the caller', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'The uploaded file exceeds the 5 MiB import limit',
    type: ApiErrorResponseDto,
  })
  async importContacts(
    @CurrentApiKey() apiKey: ApiKey,
    @UploadedFile() file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
    @Body() dto: ImportPhonebookContactsDto,
    @Query('groupId') queryGroupId?: string,
    @Query('countryCode') queryCountryCode?: string,
  ): Promise<PhonebookCreateContactsResultDto> {
    if (!file?.buffer) {
      throw new BadRequestException('A CSV or XLSX file is required (multipart field "file")');
    }
    // groupId/countryCode may arrive as multipart fields or as query params.
    return this.phonebookService.importContactsFile(
      actorFromApiKey(apiKey),
      { buffer: file.buffer, originalname: file.originalname, mimetype: file.mimetype },
      {
        groupId: dto.groupId ?? queryGroupId,
        countryCode: dto.countryCode ?? queryCountryCode,
      },
    );
  }

  @Post('contacts/parse')
  @RequireRole(ApiKeyRole.OPERATOR)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Parse an XLSX/CSV file into send targets without saving contacts (group-less Excel send)',
    description:
      'Same file formats as contacts/import, but nothing is stored: the response carries the normalized ' +
      'targets (phone, name, variables) so the caller can send straight to the numbers in the file, ' +
      'Fonnte-style, without a phonebook group. Invalid rows return as per-row errors.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'XLSX or CSV file (max 5 MiB), same layouts as contacts/import.',
        },
        countryCode: {
          type: 'string',
          description: 'Country code for numbers without one (default 62; or pass ?countryCode=)',
          example: '62',
        },
      },
      example: { file: '(binary XLSX/CSV upload)', countryCode: '62' },
    },
  })
  @ApiQuery({
    name: 'countryCode',
    required: false,
    description: 'Country code for numbers without one (default 62; alternative to the multipart field)',
    example: '62',
  })
  @ApiResponse({ status: 201, description: 'Parsed targets and per-row errors', type: PhonebookParseContactsResultDto })
  @ApiResponse({
    status: 400,
    description: 'No file uploaded, no contact rows, or an XLSX-claiming file is not a valid XLSX',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'The uploaded file exceeds the 5 MiB import limit',
    type: ApiErrorResponseDto,
  })
  async parseContacts(
    @UploadedFile() file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
    @Body() dto: ImportPhonebookContactsDto,
    @Query('countryCode') queryCountryCode?: string,
  ): Promise<PhonebookParseContactsResultDto> {
    if (!file?.buffer) {
      throw new BadRequestException('A CSV or XLSX file is required (multipart field "file")');
    }
    return this.phonebookService.parseContactsFile(
      { buffer: file.buffer, originalname: file.originalname, mimetype: file.mimetype },
      { countryCode: dto.countryCode ?? queryCountryCode },
    );
  }

  @Post('import-from-whatsapp')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary:
      "Import a connected session's WhatsApp address-book contacts (isMyContact) into the caller's phonebook; duplicates are skipped, never overwritten",
    description:
      'Copies the address-book contacts (isMyContact) of one connected WhatsApp session into the ' +
      "caller's phonebook. Contacts are scoped to the chosen session only — contacts from other " +
      'sessions are never mixed in. Numbers already present in the phonebook are skipped, never ' +
      'overwritten, and the response reports created/skipped/total counts. Imported contacts carry ' +
      'a `waSource` variable marker naming the source session. The session must be inside the ' +
      "caller's session fence and connected.",
  })
  @ApiBody({
    type: ImportFromWhatsAppDto,
    examples: { import: { summary: 'Import from a connected session', value: { sessionId: 'my-session' } } },
  })
  @ApiResponse({ status: 201, description: 'Import counts', type: PhonebookWhatsAppImportResultDto })
  @ApiResponse({ status: 400, description: 'Validation failed, or session not found', type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 403,
    description: 'API key role below OPERATOR, or session outside the API key scope',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 409, description: 'Session is not connected', type: ApiErrorResponseDto })
  async importFromWhatsApp(
    @CurrentApiKey() apiKey: ApiKey,
    @Body() dto: ImportFromWhatsAppDto,
  ): Promise<PhonebookWhatsAppImportResultDto> {
    return this.phonebookService.importFromWhatsApp(actorFromApiKey(apiKey), dto.sessionId);
  }

  @Get('contacts/export')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Export contacts as CSV or XLSX (name,phone,var1..varN)',
    description:
      "Downloads the caller's contacts (optionally one group) as name,phone followed by one column per " +
      'stored variable key — the same shape the import accepts, so an export round-trips through import.',
  })
  @ApiQuery({
    name: 'groupId',
    required: false,
    description: 'Only contacts in this group',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @ApiQuery({
    name: 'format',
    required: false,
    enum: ['csv', 'xlsx'],
    description: 'Download format (default csv)',
    example: 'xlsx',
  })
  @ApiResponse({ status: 200, description: 'CSV or XLSX download' })
  @ApiResponse({ status: 400, description: 'Unsupported export format (use csv or xlsx)', type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'The groupId filter names a group not visible to the caller',
    type: ApiErrorResponseDto,
  })
  async exportContacts(
    @CurrentApiKey() apiKey: ApiKey,
    @Query('groupId') groupId: string | undefined,
    @Query('format') format: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const actor = actorFromApiKey(apiKey);
    if (format === 'xlsx') {
      const xlsx = await this.phonebookService.exportContactsXlsx(actor, groupId);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="phonebook-contacts.xlsx"');
      res.send(xlsx);
      return;
    }
    if (format !== undefined && format !== 'csv') {
      throw new BadRequestException(`Unsupported export format '${format}' (use csv or xlsx)`);
    }
    const csv = await this.phonebookService.exportContactsCsv(actor, groupId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="phonebook-contacts.csv"');
    res.send(csv);
  }

  @Get('import-template')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Download the import template (XLSX by default, like Fonnte)',
    description:
      'The template ships name,phone,var1,var2 columns. Add your own columns (e.g. customer, status) — on import every extra header is stored as a named template variable usable as {{customer}}, {{status}} when sending.',
  })
  @ApiQuery({
    name: 'format',
    required: false,
    enum: ['xlsx', 'csv'],
    description: 'Template format (default xlsx)',
    example: 'xlsx',
  })
  @ApiResponse({ status: 200, description: 'XLSX or CSV template download' })
  @ApiResponse({ status: 400, description: 'Unsupported template format (use xlsx or csv)', type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, description: 'API key missing or invalid', type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async importTemplate(@Query('format') format: string | undefined, @Res() res: Response): Promise<void> {
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="phonebook-import-template.csv"');
      res.send(this.phonebookService.importTemplateCsv());
      return;
    }
    if (format !== undefined && format !== 'xlsx') {
      throw new BadRequestException(`Unsupported template format '${format}' (use xlsx or csv)`);
    }
    const xlsx = await this.phonebookService.importTemplateXlsx();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="phonebook-import-template.xlsx"');
    res.send(xlsx);
  }
}
