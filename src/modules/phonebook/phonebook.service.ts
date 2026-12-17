import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, Repository } from 'typeorm';
import { PhonebookGroup } from './entities/phonebook-group.entity';
import { PhonebookContact } from './entities/phonebook-contact.entity';
import { ActorContext } from '../auth/actor-context';
import { SessionService } from '../session/session.service';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { ContactService } from '../contact/contact.service';
import { Contact } from '../../engine/interfaces/whatsapp-engine.interface';
import { DEFAULT_COUNTRY_CODE, normalizePhone, waContactPhone } from './phone.util';
import { parseContactRows, toCsv } from './csv.util';
import { buildContactsXlsx, buildImportTemplateXlsx, isXlsxBuffer, parseXlsxContactRows } from './xlsx.util';
import { createLogger } from '../../common/services/logger.service';
import { isUniqueConstraintError } from '../../common/utils/unique-constraint.util';

export interface ContactInput {
  name?: string;
  phone: string;
  variables?: Record<string, string>;
  groupId?: string | null;
}

export interface CreateContactsResult {
  created: number;
  skipped: number;
  errors: Array<{ phone: string; reason: string }>;
}

export interface ParsedImportTarget {
  phone: string;
  name?: string;
  variables?: Record<string, string>;
}

export interface ParseContactsFileResult {
  targets: ParsedImportTarget[];
  errors: Array<{ phone: string; reason: string }>;
}

export interface WhatsAppImportResult {
  created: number;
  /** Duplicates (same normalized phone, never overwritten) plus contacts without a dialable number. */
  skipped: number;
  /** Address-book contacts considered (isMyContact only); created + skipped = total. */
  total: number;
  /** Source session name; created contacts carry it as their `waSource` variable. */
  sessionName: string;
}

export interface PhonebookGroupView extends PhonebookGroup {
  contactCount: number;
}

const IMPORT_TEMPLATE_CSV =
  'name,phone,var1,var2\n' +
  'Budi Santoso,081234567890,Jakarta,Premium\n' +
  'Siti Rahayu,082198765432,Bandung,Regular\n';

/** Coerce caller-supplied variables to a clean string record (JSON bodies may carry numbers). */
export function sanitizeVariables(variables?: Record<string, unknown> | null): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(variables ?? {})) {
    if (typeof value === 'string') clean[key] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') clean[key] = String(value);
    // null/undefined/objects have no meaningful template rendering — dropped.
  }
  return clean;
}

@Injectable()
export class PhonebookService {
  private readonly logger = createLogger('PhonebookService');

  constructor(
    @InjectRepository(PhonebookGroup, 'main')
    private readonly groupRepository: Repository<PhonebookGroup>,
    @InjectRepository(PhonebookContact, 'main')
    private readonly contactRepository: Repository<PhonebookContact>,
    private readonly sessionService: SessionService,
    private readonly contactService: ContactService,
  ) {}

  /** Non-admin actors only ever see their own rows; admins are unscoped. */
  private ownerScope(actor: ActorContext): { ownerId?: string } {
    return actor.isAdmin ? {} : { ownerId: actor.ownerId };
  }

  // ── Groups ────────────────────────────────────────────────────────────────

  async createGroup(actor: ActorContext, name: string): Promise<PhonebookGroupView> {
    const group = this.groupRepository.create({ name: name.trim(), ownerId: actor.ownerId });
    try {
      const saved = await this.groupRepository.save(group);
      this.logger.log('Phonebook group created', { groupId: saved.id, ownerId: actor.ownerId });
      return { ...saved, contactCount: 0 };
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(`A group named '${group.name}' already exists`);
      }
      throw err;
    }
  }

  async listGroups(actor: ActorContext): Promise<PhonebookGroupView[]> {
    const groups = await this.groupRepository.find({
      where: this.ownerScope(actor),
      order: { createdAt: 'DESC' },
    });
    if (groups.length === 0) return [];
    const counts = await this.contactRepository
      .createQueryBuilder('c')
      .select('c.groupId', 'groupId')
      .addSelect('COUNT(*)', 'count')
      .where('c.groupId IN (:...ids)', { ids: groups.map(g => g.id) })
      .groupBy('c.groupId')
      .getRawMany<{ groupId: string; count: number | string }>();
    const byGroup = new Map(counts.map(row => [row.groupId, Number(row.count)]));
    return groups.map(group => ({ ...group, contactCount: byGroup.get(group.id) ?? 0 }));
  }

  async findGroup(actor: ActorContext, id: string): Promise<PhonebookGroup> {
    const group = await this.groupRepository.findOne({ where: { id, ...this.ownerScope(actor) } });
    if (!group) {
      throw new NotFoundException(`Phonebook group with id '${id}' not found`);
    }
    return group;
  }

  async updateGroup(actor: ActorContext, id: string, name?: string): Promise<PhonebookGroupView> {
    const group = await this.findGroup(actor, id);
    if (name !== undefined) group.name = name.trim();
    try {
      const saved = await this.groupRepository.save(group);
      const contactCount = await this.contactRepository.count({ where: { groupId: id } });
      return { ...saved, contactCount };
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(`A group named '${group.name}' already exists`);
      }
      throw err;
    }
  }

  async deleteGroup(actor: ActorContext, id: string): Promise<void> {
    const group = await this.findGroup(actor, id);
    // Contacts survive as ungrouped (the FK's SET NULL does this too; the explicit update
    // keeps the behaviour identical on a DB created without the FK).
    await this.contactRepository.update({ groupId: id }, { groupId: null });
    await this.groupRepository.remove(group);
    this.logger.log('Phonebook group deleted', { groupId: id, ownerId: actor.ownerId });
  }

  // ── Contacts ──────────────────────────────────────────────────────────────

  async listContacts(
    actor: ActorContext,
    filter: { groupId?: string; search?: string; limit?: number; offset?: number } = {},
  ): Promise<{ data: PhonebookContact[]; total: number }> {
    if (filter.groupId) {
      await this.findGroup(actor, filter.groupId); // 404 when the group is not visible
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);
    const qb = this.contactRepository.createQueryBuilder('c').orderBy('c.createdAt', 'DESC').take(limit).skip(offset);
    if (!actor.isAdmin) qb.where('c.ownerId = :ownerId', { ownerId: actor.ownerId });
    if (filter.groupId) qb.andWhere('c.groupId = :groupId', { groupId: filter.groupId });
    if (filter.search) {
      const term = `%${filter.search}%`;
      qb.andWhere(
        new Brackets(qb2 => {
          qb2.where('c.name LIKE :term', { term }).orWhere('c.phone LIKE :term', { term });
        }),
      );
    }
    const [data, total] = await qb.getManyAndCount();
    return { data, total };
  }

  async findContact(actor: ActorContext, id: string): Promise<PhonebookContact> {
    const contact = await this.contactRepository.findOne({ where: { id, ...this.ownerScope(actor) } });
    if (!contact) {
      throw new NotFoundException(`Phonebook contact with id '${id}' not found`);
    }
    return contact;
  }

  /**
   * Bulk-create contacts. Phones are normalized under `countryCode`; duplicates (same
   * normalized phone for this owner, including repeats inside the payload) are skipped, and
   * rows that cannot be used land in `errors` with the reason — one bad row never fails the
   * whole import (Fonnte behaviour).
   */
  async createContacts(
    actor: ActorContext,
    contacts: ContactInput[],
    countryCode: string = DEFAULT_COUNTRY_CODE,
  ): Promise<CreateContactsResult> {
    const result: CreateContactsResult = { created: 0, skipped: 0, errors: [] };

    // Resolve referenced groups once; a contact naming an invisible group is a row error.
    const groupIds = [...new Set(contacts.map(c => c.groupId).filter((id): id is string => !!id))];
    const visibleGroups = new Set<string>();
    if (groupIds.length > 0) {
      const groups = await this.groupRepository.find({
        where: { id: In(groupIds), ...this.ownerScope(actor) },
        select: { id: true },
      });
      for (const group of groups) visibleGroups.add(group.id);
    }

    const candidates: Array<{
      name: string;
      phone: string;
      variables: Record<string, string>;
      groupId: string | null;
    }> = [];
    for (const input of contacts) {
      let phone: string;
      try {
        phone = normalizePhone(input.phone, countryCode);
      } catch (err) {
        result.errors.push({ phone: input.phone, reason: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (input.groupId && !visibleGroups.has(input.groupId)) {
        result.errors.push({ phone: input.phone, reason: `Group '${input.groupId}' not found` });
        continue;
      }
      candidates.push({
        name: (input.name ?? '').trim(),
        phone,
        variables: sanitizeVariables(input.variables),
        groupId: input.groupId ?? null,
      });
    }
    return this.persistContacts(actor, candidates, result);
  }

  /**
   * Persist already-normalized candidates for the actor's owner: repeats inside the payload and
   * phones the owner already has are skipped (never overwritten), the rest are inserted. Shared
   * by bulk create and the WhatsApp import so both dedupe identically.
   */
  private async persistContacts(
    actor: ActorContext,
    candidates: Array<{ name: string; phone: string; variables: Record<string, string>; groupId: string | null }>,
    result: CreateContactsResult,
  ): Promise<CreateContactsResult> {
    const seenInPayload = new Set<string>();
    const fresh: typeof candidates = [];
    for (const candidate of candidates) {
      if (seenInPayload.has(candidate.phone)) {
        result.skipped++;
        continue;
      }
      seenInPayload.add(candidate.phone);
      fresh.push(candidate);
    }
    if (fresh.length === 0) return result;

    const existing = await this.contactRepository.find({
      where: { ownerId: actor.ownerId, phone: In(fresh.map(c => c.phone)) },
      select: { phone: true },
    });
    const existingPhones = new Set(existing.map(c => c.phone));

    for (const candidate of fresh) {
      if (existingPhones.has(candidate.phone)) {
        result.skipped++;
        continue;
      }
      try {
        await this.contactRepository.save(this.contactRepository.create({ ...candidate, ownerId: actor.ownerId }));
        result.created++;
      } catch (err) {
        // A concurrent create won the (ownerId, phone) race — that is a skip, not a failure.
        if (isUniqueConstraintError(err)) {
          result.skipped++;
          continue;
        }
        throw err;
      }
    }
    this.logger.log('Phonebook contacts created', {
      ownerId: actor.ownerId,
      created: result.created,
      skipped: result.skipped,
      errors: result.errors.length,
    });
    return result;
  }

  /** The owner's contact for a normalized phone, or null. Used to enrich follow-up variables. */
  async findContactByPhone(actor: ActorContext, phone: string): Promise<PhonebookContact | null> {
    return this.contactRepository.findOne({ where: { ownerId: actor.ownerId, phone } });
  }

  /**
   * Insert-or-update one contact by (owner, phone) — the submission "save to group"
   * landing spot. An existing contact keeps its row: name refreshes when a non-empty
   * name is supplied, variables merge (new keys win), and groupId moves when given.
   * `phone` must already be normalized digits. The group must be visible to the actor.
   */
  async upsertContact(
    actor: ActorContext,
    input: { name?: string; phone: string; variables?: Record<string, string>; groupId?: string | null },
  ): Promise<PhonebookContact> {
    if (input.groupId) {
      await this.findGroup(actor, input.groupId);
    }
    const existing = await this.contactRepository.findOne({
      where: { ownerId: actor.ownerId, phone: input.phone },
    });
    if (existing) {
      if (input.name?.trim()) existing.name = input.name.trim();
      existing.variables = { ...existing.variables, ...sanitizeVariables(input.variables) };
      if (input.groupId !== undefined) existing.groupId = input.groupId;
      return this.contactRepository.save(existing);
    }
    try {
      return await this.contactRepository.save(
        this.contactRepository.create({
          name: (input.name ?? '').trim(),
          phone: input.phone,
          variables: sanitizeVariables(input.variables),
          groupId: input.groupId ?? null,
          ownerId: actor.ownerId,
        }),
      );
    } catch (err) {
      // A concurrent create won the (ownerId, phone) race — update that row instead.
      if (isUniqueConstraintError(err)) {
        return this.upsertContact(actor, input);
      }
      throw err;
    }
  }

  async updateContact(
    actor: ActorContext,
    id: string,
    dto: {
      name?: string;
      phone?: string;
      variables?: Record<string, string>;
      groupId?: string | null;
      countryCode?: string;
    },
  ): Promise<PhonebookContact> {
    const contact = await this.findContact(actor, id);
    if (dto.name !== undefined) contact.name = dto.name.trim();
    if (dto.variables !== undefined) contact.variables = sanitizeVariables(dto.variables);
    if (dto.groupId !== undefined) {
      if (dto.groupId === null) {
        contact.groupId = null;
      } else {
        await this.findGroup(actor, dto.groupId); // 404 when not visible
        contact.groupId = dto.groupId;
      }
    }
    if (dto.phone !== undefined) {
      let phone: string;
      try {
        phone = normalizePhone(dto.phone, dto.countryCode ?? DEFAULT_COUNTRY_CODE);
      } catch (err) {
        throw new BadRequestException(err instanceof Error ? err.message : String(err));
      }
      if (phone !== contact.phone) {
        const clash = await this.contactRepository.findOne({
          where: { ownerId: contact.ownerId, phone },
          select: { id: true },
        });
        if (clash && clash.id !== contact.id) {
          throw new ConflictException(`A contact with phone '${phone}' already exists`);
        }
        contact.phone = phone;
      }
    }
    try {
      return await this.contactRepository.save(contact);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(`A contact with phone '${contact.phone}' already exists`);
      }
      throw err;
    }
  }

  async deleteContact(actor: ActorContext, id: string): Promise<void> {
    const contact = await this.findContact(actor, id);
    await this.contactRepository.remove(contact);
  }

  // ── Import / export ───────────────────────────────────────────────────────

  async importContacts(
    actor: ActorContext,
    csvText: string,
    options: { groupId?: string; countryCode?: string } = {},
  ): Promise<CreateContactsResult> {
    if (options.groupId) {
      await this.findGroup(actor, options.groupId); // fail fast on an invisible group
    }
    const rows = parseContactRows(csvText);
    if (rows.length === 0) {
      throw new BadRequestException('No contact rows found in the uploaded file');
    }
    return this.createContacts(
      actor,
      rows.map(row => ({ name: row.name, phone: row.phone, variables: row.variables, groupId: options.groupId })),
      options.countryCode ?? DEFAULT_COUNTRY_CODE,
    );
  }

  /**
   * Import an uploaded file: XLSX (detected by zip magic bytes, then extension/mimetype) or
   * CSV/pipe text. XLSX row-level problems (lossy numeric phones) merge into the same
   * { created, skipped, errors } result; structural problems are a precise 400.
   */
  async importContactsFile(
    actor: ActorContext,
    file: { buffer: Buffer; originalname?: string; mimetype?: string },
    options: { groupId?: string; countryCode?: string } = {},
  ): Promise<CreateContactsResult> {
    const claimsXlsx =
      /\.xlsx$/i.test(file.originalname ?? '') ||
      file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (!isXlsxBuffer(file.buffer)) {
      if (claimsXlsx) {
        throw new BadRequestException('Uploaded file claims to be XLSX but is not a valid XLSX (zip) file');
      }
      return this.importContacts(actor, file.buffer.toString('utf8'), options);
    }
    if (options.groupId) {
      await this.findGroup(actor, options.groupId); // fail fast on an invisible group
    }
    let parsed: Awaited<ReturnType<typeof parseXlsxContactRows>>;
    try {
      parsed = await parseXlsxContactRows(file.buffer);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
    if (parsed.rows.length === 0 && parsed.errors.length === 0) {
      throw new BadRequestException('No contact rows found in the uploaded file');
    }
    const result = await this.createContacts(
      actor,
      parsed.rows.map(row => ({
        name: row.name,
        phone: row.phone,
        variables: row.variables,
        groupId: options.groupId,
      })),
      options.countryCode ?? DEFAULT_COUNTRY_CODE,
    );
    result.errors = [...parsed.errors, ...result.errors];
    return result;
  }

  /**
   * Parse an uploaded spreadsheet/CSV into send targets WITHOUT saving any
   * contact — the Send page's group-less Excel path (Fonnte sends straight to
   * the numbers in the file; a phonebook group is only needed when the user
   * wants the contacts stored). Same row parsing + phone normalization as the
   * storing import; invalid rows come back as per-row errors. Every valid row
   * is its own send target (Fonnte): the same number on two rows with different
   * name/variables sends twice, row order preserved.
   */
  async parseContactsFile(
    file: { buffer: Buffer; originalname?: string; mimetype?: string },
    options: { countryCode?: string } = {},
  ): Promise<ParseContactsFileResult> {
    const claimsXlsx =
      /\.xlsx$/i.test(file.originalname ?? '') ||
      file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    let rows: Array<{ name: string; phone: string; variables: Record<string, string> }>;
    let errors: Array<{ phone: string; reason: string }> = [];
    if (!isXlsxBuffer(file.buffer)) {
      if (claimsXlsx) {
        throw new BadRequestException('Uploaded file claims to be XLSX but is not a valid XLSX (zip) file');
      }
      rows = parseContactRows(file.buffer.toString('utf8'));
    } else {
      let parsed: Awaited<ReturnType<typeof parseXlsxContactRows>>;
      try {
        parsed = await parseXlsxContactRows(file.buffer);
      } catch (err) {
        throw new BadRequestException(err instanceof Error ? err.message : String(err));
      }
      rows = parsed.rows;
      errors = [...parsed.errors];
    }
    if (rows.length === 0 && errors.length === 0) {
      throw new BadRequestException('No contact rows found in the uploaded file');
    }
    const targets: ParsedImportTarget[] = [];
    for (const row of rows) {
      let phone: string;
      try {
        phone = normalizePhone(row.phone, options.countryCode ?? DEFAULT_COUNTRY_CODE);
      } catch (err) {
        errors.push({ phone: row.phone, reason: err instanceof Error ? err.message : String(err) });
        continue;
      }
      const variables = sanitizeVariables(row.variables);
      targets.push({
        phone,
        ...(row.name?.trim() ? { name: row.name.trim() } : {}),
        ...(Object.keys(variables).length > 0 ? { variables } : {}),
      });
    }
    return { targets, errors };
  }

  /**
   * Import a connected session's WhatsApp address book into the caller's phonebook. Only
   * address-book contacts (isMyContact) are considered; numbers the owner already has are
   * skipped, never overwritten, and contacts without a dialable number (lid-only) count as
   * skipped too. The session must exist (400), sit inside the caller's session fence (403),
   * and be connected (409) — the same scoping the unified send applies to its body sessionIds.
   */
  async importFromWhatsApp(actor: ActorContext, sessionId: string): Promise<WhatsAppImportResult> {
    const session = await this.assertSessionImportable(actor, sessionId);
    let waContacts: Contact[];
    try {
      waContacts = await this.contactService.getAllContacts(sessionId);
    } catch (err) {
      // Status said ready but no engine is live (teardown race) — same caller-facing state.
      if (err instanceof BadRequestException) {
        throw new ConflictException(
          `Session '${sessionId}' is not connected; connect it before importing WhatsApp contacts`,
        );
      }
      throw err;
    }

    const addressBook = waContacts.filter(contact => contact.isMyContact);
    const result: CreateContactsResult = { created: 0, skipped: 0, errors: [] };
    const candidates: Array<{
      name: string;
      phone: string;
      variables: Record<string, string>;
      groupId: string | null;
    }> = [];
    for (const contact of addressBook) {
      const phone = waContactPhone(contact);
      if (!phone) {
        result.skipped++;
        continue;
      }
      const name = (contact.name?.trim() || contact.pushName?.trim() || phone).slice(0, 100);
      // Origin marker: contacts from different sessions/devices stay distinguishable in the
      // phonebook (and in exports) instead of blending into one anonymous list.
      candidates.push({ name, phone, variables: { waSource: session.name }, groupId: null });
    }
    await this.persistContacts(actor, candidates, result);
    this.logger.log('Phonebook contacts imported from WhatsApp', {
      ownerId: actor.ownerId,
      sessionId,
      sessionName: session.name,
      created: result.created,
      skipped: result.skipped,
      total: addressBook.length,
    });
    return { created: result.created, skipped: result.skipped, total: addressBook.length, sessionName: session.name };
  }

  /** Session must exist (400), sit inside the caller's session fence (403), and be ready (409). */
  private async assertSessionImportable(actor: ActorContext, sessionId: string): Promise<Session> {
    let session: Session;
    try {
      session = await this.sessionService.findOne(sessionId);
    } catch (err) {
      if (err instanceof NotFoundException) {
        throw new BadRequestException(`Session '${sessionId}' not found`);
      }
      throw err;
    }
    if (actor.allowedSessions && actor.allowedSessions.length > 0 && !actor.allowedSessions.includes(sessionId)) {
      throw new ForbiddenException(`Session '${sessionId}' is not accessible with this API key`);
    }
    if (session.status !== SessionStatus.READY) {
      throw new ConflictException(
        `Session '${sessionId}' is not connected (status: ${session.status}); connect it before importing WhatsApp contacts`,
      );
    }
    return session;
  }

  private async exportRows(actor: ActorContext, groupId?: string): Promise<string[][]> {
    if (groupId) {
      await this.findGroup(actor, groupId);
    }
    const contacts = await this.contactRepository.find({
      where: { ...this.ownerScope(actor), ...(groupId ? { groupId } : {}) },
      order: { createdAt: 'ASC' },
    });
    // Variable columns: var1..varN in numeric order first, then any named columns.
    const varKeys = new Set<string>();
    const namedKeys = new Set<string>();
    for (const contact of contacts) {
      for (const key of Object.keys(contact.variables ?? {})) {
        if (/^var\d+$/.test(key)) varKeys.add(key);
        else namedKeys.add(key);
      }
    }
    const varColumns = [...varKeys].sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
    const columns = [...varColumns, ...[...namedKeys].sort()];
    const rows: string[][] = [['name', 'phone', ...columns]];
    for (const contact of contacts) {
      rows.push([contact.name, contact.phone, ...columns.map(key => contact.variables?.[key] ?? '')]);
    }
    return rows;
  }

  async exportContactsCsv(actor: ActorContext, groupId?: string): Promise<string> {
    return toCsv(await this.exportRows(actor, groupId));
  }

  async exportContactsXlsx(actor: ActorContext, groupId?: string): Promise<Buffer> {
    return buildContactsXlsx(await this.exportRows(actor, groupId));
  }

  importTemplateCsv(): string {
    return IMPORT_TEMPLATE_CSV;
  }

  async importTemplateXlsx(): Promise<Buffer> {
    return buildImportTemplateXlsx();
  }

  // ── Target resolution helpers for the unified send flow ──────────────────

  /** Load contacts by id under the actor's scope; throws naming every id that did not resolve. */
  async resolveContactsByIds(actor: ActorContext, contactIds: string[]): Promise<PhonebookContact[]> {
    const contacts = await this.contactRepository.find({
      where: { id: In(contactIds), ...this.ownerScope(actor) },
    });
    const found = new Set(contacts.map(c => c.id));
    const missing = contactIds.filter(id => !found.has(id));
    if (missing.length > 0) {
      throw new BadRequestException(`Contacts not found: ${missing.join(', ')}`);
    }
    const byId = new Map(contacts.map(c => [c.id, c]));
    return contactIds.map(id => byId.get(id) as PhonebookContact);
  }

  /** All contacts filed under a group visible to the actor. */
  async resolveGroupContacts(actor: ActorContext, groupId: string): Promise<PhonebookContact[]> {
    await this.findGroup(actor, groupId);
    return this.contactRepository.find({ where: { groupId }, order: { createdAt: 'ASC' } });
  }
}
