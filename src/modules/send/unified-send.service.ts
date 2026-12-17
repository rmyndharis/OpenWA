import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BulkMessageService } from '../message/bulk-message.service';
import { assertBase64WithinMediaCap, stripBase64DataUri } from '../message/media-cap.util';
import { clampToMinDelayMs, resolveMinDelayMs } from '../message/batch-delay';
import { TemplateService } from '../template/template.service';
import { PollTemplateService, validatePollChoices } from '../template/poll-template.service';
import { PhonebookService, sanitizeVariables } from '../phonebook/phonebook.service';
import { SessionService } from '../session/session.service';
import { Session } from '../session/entities/session.entity';
import { GroupService } from '../group/group.service';
import { ContactService } from '../contact/contact.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { ActorContext } from '../auth/actor-context';
import {
  DEFAULT_COUNTRY_CODE,
  normalizeInternationalPhone,
  tryNormalizePhone,
  waContactPhone,
} from '../phonebook/phone.util';
import { distributeTargets } from './distribute-targets';
import { fetchSpreadsheetRows } from './spreadsheet-targets';
import { RecurringScheduleService } from './recurring-schedule.service';
import { FollowUpService } from '../followup/follow-up.service';
import { UnifiedSendDto } from './dto/send.dto';
import { createLogger } from '../../common/services/logger.service';

interface ResolvedTarget {
  phone: string;
  name: string;
  variables: Record<string, string>;
}

interface BuiltMessage {
  type: 'text' | 'image' | 'video' | 'audio' | 'document' | 'poll' | 'buttons';
  content: Record<string, unknown>;
}

/** Derive a stable button id from its label when the caller did not supply one. */
export function deriveButtonId(text: string, index: number): string {
  const slug = text
    .toLowerCase()
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || `button-${index + 1}`;
}

interface PreparedSend {
  sessions: Session[];
  targets: ResolvedTarget[];
  message: BuiltMessage;
}

export interface UnifiedSendBatchResult {
  sessionId: string;
  batchId: string;
  status: string;
  scheduledAt: string | null;
  targetCount: number;
}

export interface UnifiedSendResult {
  batches?: UnifiedSendBatchResult[];
  recurringScheduleId?: string;
  nextRunAt?: string | null;
  followUpIds?: string[];
  totalTargets: number;
}

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm', '3gp']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'ogg', 'm4a', 'wav', 'opus']);

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  opus: 'audio/opus',
  pdf: 'application/pdf',
};

function extensionOf(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    return (pathname.split('.').pop() ?? '').toLowerCase();
  } catch {
    return '';
  }
}

function filenameOf(url: string): string | undefined {
  try {
    const name = new URL(url).pathname.split('/').filter(Boolean).pop();
    return name ? decodeURIComponent(name) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Fonnte-style unified Send: one request resolves recipients from any Fonnte target
 * source, builds one message (input/template/poll, optional file), distributes recipients
 * across the chosen sessions (weighted), and creates one bulk batch per session through
 * BulkMessageService — so scheduling, split windows, typing simulation, pacing, and the
 * moderation gate all apply exactly as they do for direct bulk sends.
 */
@Injectable()
export class UnifiedSendService {
  private readonly logger = createLogger('UnifiedSendService');

  constructor(
    private readonly bulkMessageService: BulkMessageService,
    private readonly phonebookService: PhonebookService,
    private readonly templateService: TemplateService,
    private readonly pollTemplateService: PollTemplateService,
    private readonly sessionService: SessionService,
    private readonly groupService: GroupService,
    private readonly engines: EngineRegistry,
    private readonly recurringScheduleService: RecurringScheduleService,
    private readonly followUpService: FollowUpService,
    private readonly contactService: ContactService,
  ) {}

  async send(dto: UnifiedSendDto, actor: ActorContext): Promise<UnifiedSendResult> {
    const prepared = await this.prepare(dto, actor);
    if (dto.recurring) {
      const payload = JSON.parse(JSON.stringify(dto)) as Record<string, unknown>;
      const schedule = await this.recurringScheduleService.create(actor, dto.recurring, payload);
      return {
        recurringScheduleId: schedule.id,
        nextRunAt: schedule.nextRunAt ? schedule.nextRunAt.toISOString() : null,
        totalTargets: prepared.targets.length,
      };
    }
    const { batches, followUpIds } = await this.dispatch(dto, prepared, actor);
    return {
      batches,
      ...(followUpIds.length > 0 ? { followUpIds } : {}),
      totalTargets: prepared.targets.length,
    };
  }

  /** Replay a stored recurring payload (no recurring/schedule of its own). */
  async executePayload(payload: Record<string, unknown>, actor: ActorContext): Promise<string[]> {
    const dto = payload as unknown as UnifiedSendDto;
    const prepared = await this.prepare(dto, actor);
    const { batches } = await this.dispatch(dto, prepared, actor);
    return batches.map(b => b.batchId);
  }

  /**
   * Validate a recurring payload against the caller's scope without sending: sessions must exist
   * and be inside the actor's allowedSessions, targets must resolve, the message must build.
   * Recurring creation runs this so a session-restricted key cannot plant a schedule the
   * scheduler (which runs as the owner) would later execute outside the key's scope.
   */
  async validatePayload(payload: Record<string, unknown>, actor: ActorContext): Promise<number> {
    const dto = payload as unknown as UnifiedSendDto;
    if (!Array.isArray(dto.sessionIds) || dto.sessionIds.length === 0 || !dto.targetSource || !dto.message) {
      throw new BadRequestException('payload must be a unified-send body with sessionIds, targetSource and message');
    }
    const prepared = await this.prepare(dto, actor);
    return prepared.targets.length;
  }

  // ── Preparation: sessions, targets, message ───────────────────────────────

  private async prepare(dto: UnifiedSendDto, actor: ActorContext): Promise<PreparedSend> {
    const sessionIds = [...new Set(dto.sessionIds)];
    const sessions: Session[] = [];
    for (const sessionId of sessionIds) {
      sessions.push(await this.assertSessionAccessible(actor, sessionId));
    }
    const targets = await this.resolveTargets(dto, actor, sessions);
    const message = await this.buildMessage(dto, actor);
    return { sessions, targets, message };
  }

  private async assertSessionAccessible(actor: ActorContext, sessionId: string): Promise<Session> {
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
    return session;
  }

  private async resolveTargets(
    dto: UnifiedSendDto,
    actor: ActorContext,
    sessions: Session[],
  ): Promise<ResolvedTarget[]> {
    const countryCode = dto.countryCode ?? DEFAULT_COUNTRY_CODE;
    let raw: ResolvedTarget[];
    switch (dto.targetSource) {
      case 'input':
        raw = this.targetsFromInput(dto, countryCode);
        break;
      case 'contacts': {
        if (!dto.contactIds || dto.contactIds.length === 0) {
          throw new BadRequestException('contactIds is required for targetSource "contacts"');
        }
        const contacts = await this.phonebookService.resolveContactsByIds(actor, dto.contactIds);
        raw = contacts.map(c => ({
          phone: c.phone,
          name: c.name,
          variables: { ...c.variables, name: c.name },
        }));
        break;
      }
      case 'group': {
        if (!dto.groupId) {
          throw new BadRequestException('groupId is required for targetSource "group"');
        }
        const contacts = await this.phonebookService.resolveGroupContacts(actor, dto.groupId);
        raw = contacts.map(c => ({
          phone: c.phone,
          name: c.name,
          variables: { ...c.variables, name: c.name },
        }));
        break;
      }
      case 'waGroup':
        raw = await this.targetsFromWaGroup(dto, actor, sessions, countryCode);
        break;
      case 'waContacts':
        raw = await this.targetsFromWaContacts(dto, actor, sessions);
        break;
      case 'spreadsheet':
        raw = await this.targetsFromSpreadsheet(dto, countryCode);
        break;
    }

    // Row-based sources (input lines / spreadsheet rows, incl. the Excel import
    // targets) send per row: the same number twice with different name/variables
    // is two messages (Fonnte). Selection-based sources (contacts, group,
    // waGroup, waContacts) dedupe by phone — a contact picked twice is one send.
    const rowBased = dto.targetSource === 'input' || dto.targetSource === 'spreadsheet';
    let resolved = raw;
    if (!rowBased) {
      const seen = new Set<string>();
      resolved = raw.filter(target => {
        if (seen.has(target.phone)) return false;
        seen.add(target.phone);
        return true;
      });
    }
    const limited = dto.limitation ? resolved.slice(0, dto.limitation) : resolved;
    if (limited.length === 0) {
      throw new BadRequestException(`No valid targets resolved from targetSource "${dto.targetSource}"`);
    }
    return limited;
  }

  private targetsFromInput(dto: UnifiedSendDto, countryCode: string): ResolvedTarget[] {
    if (!dto.targets || dto.targets.length === 0) {
      throw new BadRequestException('targets is required for targetSource "input"');
    }
    const invalid: string[] = [];
    const targets: ResolvedTarget[] = [];
    for (const target of dto.targets) {
      const phone = tryNormalizePhone(target.phone, countryCode);
      if (!phone) {
        invalid.push(target.phone);
        continue;
      }
      const variables = sanitizeVariables(target.variables);
      const name = target.name ?? variables.name ?? '';
      targets.push({ phone, name, variables: { ...variables, name } });
    }
    if (invalid.length > 0) {
      throw new BadRequestException(`Invalid target phone(s): ${invalid.join(', ')}`);
    }
    return targets;
  }

  /**
   * Anti-mis-send guard for session-sourced targets (waContacts/waGroup): the source session
   * must be one of THIS send's selected sender sessions. Contacts or group members are never
   * taken from session A and sent through device B — with several sessions connected that is
   * exactly how messages reach the wrong people. The scope fence runs first (403/404 for a
   * session the actor cannot use at all); an accessible-but-not-selected source is a 400.
   */
  private async resolveSourceSession(
    actor: ActorContext,
    sessions: Session[],
    sessionId: string,
    source: 'waContacts' | 'waGroup',
  ): Promise<Session> {
    const selected = sessions.find(s => s.id === sessionId);
    if (selected) return selected;
    await this.assertSessionAccessible(actor, sessionId);
    throw new BadRequestException(
      `${source} sessionId must be one of the selected sender sessions for this send; ` +
        `contacts are never taken from a session that is not sending`,
    );
  }

  private async targetsFromWaGroup(
    dto: UnifiedSendDto,
    actor: ActorContext,
    sessions: Session[],
    countryCode: string,
  ): Promise<ResolvedTarget[]> {
    if (!dto.waGroup) {
      throw new BadRequestException('waGroup is required for targetSource "waGroup"');
    }
    const { sessionId, groupId } = dto.waGroup;
    const session = await this.resolveSourceSession(actor, sessions, sessionId, 'waGroup');
    const info = await this.groupService.getGroupInfo(sessionId, groupId);
    const ownPhone = session.phone ? tryNormalizePhone(session.phone, countryCode) : null;
    const targets: ResolvedTarget[] = [];
    for (const participant of info.participants) {
      const phone = tryNormalizePhone(participant.number, countryCode);
      if (!phone) continue; // e.g. LID-only participants have no dialable number
      if (ownPhone && phone === ownPhone) continue; // never blast ourselves
      const name = participant.name ?? '';
      targets.push({ phone, name, variables: { name } });
    }
    return targets;
  }

  private async targetsFromWaContacts(
    dto: UnifiedSendDto,
    actor: ActorContext,
    sessions: Session[],
  ): Promise<ResolvedTarget[]> {
    if (!dto.waContacts) {
      throw new BadRequestException('waContacts is required for targetSource "waContacts"');
    }
    const { sessionId, contactIds } = dto.waContacts;
    const session = await this.resolveSourceSession(actor, sessions, sessionId, 'waContacts');
    const contacts = await this.contactService.getAllContacts(sessionId);
    const byId = new Map(contacts.map(contact => [contact.id, contact]));
    const missing = contactIds.filter(id => !byId.has(id));
    if (missing.length > 0) {
      throw new BadRequestException(`WhatsApp contacts not found: ${missing.join(', ')}`);
    }
    const ownPhone = session.phone ? normalizeInternationalPhone(session.phone) : null;
    const targets: ResolvedTarget[] = [];
    for (const contactId of contactIds) {
      const contact = byId.get(contactId) as NonNullable<ReturnType<typeof byId.get>>;
      // Engine numbers are already international digits — never re-prefix them with a country
      // code (that would rewrite a foreign number into a different subscriber).
      const phone = waContactPhone(contact);
      if (!phone) continue; // e.g. LID-only contacts have no dialable number
      if (ownPhone && phone === ownPhone) continue; // never blast ourselves
      const name = contact.name?.trim() || contact.pushName?.trim() || '';
      targets.push({ phone, name, variables: { name } });
    }
    return targets;
  }

  private async targetsFromSpreadsheet(dto: UnifiedSendDto, countryCode: string): Promise<ResolvedTarget[]> {
    if (!dto.spreadsheetUrl) {
      throw new BadRequestException('spreadsheetUrl is required for targetSource "spreadsheet"');
    }
    let rows;
    try {
      rows = await fetchSpreadsheetRows(dto.spreadsheetUrl);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
    const targets: ResolvedTarget[] = [];
    for (const row of rows) {
      const phone = tryNormalizePhone(row.phone, countryCode);
      if (!phone) continue;
      targets.push({ phone, name: row.name, variables: { ...row.variables, name: row.name } });
    }
    return targets;
  }

  private async buildMessage(dto: UnifiedSendDto, actor: ActorContext): Promise<BuiltMessage> {
    const { message, file } = dto;

    if (message.buttons?.length) {
      if (message.source !== 'input') {
        throw new BadRequestException('Buttons can only be attached to an input message');
      }
      if (file) {
        throw new BadRequestException('A file cannot be attached to a buttons message');
      }
      const body = (message.text ?? '').trim();
      if (!body) {
        throw new BadRequestException('message.text is required as the buttons body');
      }
      if (body.length > 1024) {
        throw new BadRequestException('Buttons body must be at most 1024 characters');
      }
      const seen = new Set<string>();
      const buttons = message.buttons.map((button, index) => {
        let id = button.id?.trim() || deriveButtonId(button.text, index);
        if (seen.has(id)) id = `${id}-${index + 1}`;
        seen.add(id);
        return { id, text: button.text };
      });
      return {
        type: 'buttons',
        content: {
          buttons: {
            body,
            ...(message.footer?.trim() ? { footer: message.footer.trim() } : {}),
            buttons,
          },
        },
      };
    }
    if (message.footer?.trim()) {
      throw new BadRequestException('message.footer requires message.buttons');
    }

    if (message.source === 'poll') {
      if (file) {
        throw new BadRequestException('A file cannot be attached to a poll message');
      }
      if (message.pollTemplateId && message.poll) {
        throw new BadRequestException('Provide either pollTemplateId or poll, not both');
      }
      if (message.pollTemplateId) {
        const poll = await this.pollTemplateService.findOne(actor, message.pollTemplateId);
        return {
          type: 'poll',
          content: { poll: { name: poll.message, choices: poll.choices, multipleSelect: poll.multipleSelect } },
        };
      }
      if (message.poll) {
        return {
          type: 'poll',
          content: {
            poll: {
              name: message.poll.name,
              choices: validatePollChoices(message.poll.choices),
              multipleSelect: message.poll.multipleSelect ?? false,
            },
          },
        };
      }
      throw new BadRequestException('pollTemplateId or poll is required for message source "poll"');
    }

    let text: string;
    if (message.source === 'template') {
      if (!message.templateId) {
        throw new BadRequestException('templateId is required for message source "template"');
      }
      const template = await this.templateService.findById(message.templateId);
      // Same composition as the single-send template flow, minus rendering: per-target
      // variables are substituted by the bulk pipeline for each recipient.
      text = [template.header, template.body, template.footer]
        .filter((segment): segment is string => segment != null && segment.length > 0)
        .join('\n\n');
    } else {
      text = message.text ?? '';
    }

    if (!file) {
      if (!text) {
        throw new BadRequestException('message.text is required when no file is attached');
      }
      return { type: 'text', content: { text } };
    }

    if (file.source === 'pdf') {
      const pdfText = file.pdfText ?? text;
      if (!pdfText) {
        throw new BadRequestException('file.pdfText or message.text is required for a PDF file');
      }
      return {
        type: 'document',
        content: {
          pdf: { text: pdfText, filename: file.filename },
          caption: file.pdfText ? text || undefined : undefined,
        },
      };
    }

    if (file.source === 'upload') {
      const base64 = stripBase64DataUri(file.base64);
      if (!base64) {
        throw new BadRequestException('file.base64 is required for file source "upload"');
      }
      const mimetype = file.mimetype?.trim().toLowerCase();
      if (!mimetype) {
        throw new BadRequestException('file.mimetype is required for file source "upload"');
      }
      // Same decoded-size cap the direct media paths enforce (413 above it); the request body
      // limit bounds the base64 string itself before it ever reaches here.
      assertBase64WithinMediaCap(base64);
      const filename = file.filename?.trim() || 'file';
      const media = { base64, mimetype, filename };
      if (mimetype.startsWith('image/')) {
        return { type: 'image', content: { image: media, caption: text || undefined } };
      }
      if (mimetype.startsWith('video/')) {
        return { type: 'video', content: { video: media, caption: text || undefined } };
      }
      if (mimetype.startsWith('audio/')) {
        if (text) {
          throw new BadRequestException(
            'A text message cannot be attached to an audio file; send the text as a separate message',
          );
        }
        return { type: 'audio', content: { audio: media } };
      }
      return { type: 'document', content: { document: media, caption: text || undefined } };
    }

    // file.source === 'url'
    if (!file.url) {
      throw new BadRequestException('file.url is required for file source "url"');
    }
    let parsed: URL;
    try {
      parsed = new URL(file.url);
    } catch {
      throw new BadRequestException(`Invalid file URL '${file.url}'`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BadRequestException('file.url must use http or https');
    }
    const ext = extensionOf(file.url);
    const mimetype = MIME_BY_EXTENSION[ext];
    const filename = file.filename ?? filenameOf(file.url);
    if (IMAGE_EXTENSIONS.has(ext)) {
      return { type: 'image', content: { image: { url: file.url, mimetype }, caption: text || undefined } };
    }
    if (VIDEO_EXTENSIONS.has(ext)) {
      return { type: 'video', content: { video: { url: file.url, mimetype }, caption: text || undefined } };
    }
    if (AUDIO_EXTENSIONS.has(ext)) {
      if (text) {
        throw new BadRequestException(
          'A text message cannot be attached to an audio file; send the text as a separate message',
        );
      }
      return { type: 'audio', content: { audio: { url: file.url, mimetype } } };
    }
    return {
      type: 'document',
      content: { document: { url: file.url, mimetype, filename }, caption: text || undefined },
    };
  }

  // ── Dispatch: distribute + one bulk batch per session ─────────────────────

  private async dispatch(
    dto: UnifiedSendDto,
    prepared: PreparedSend,
    actor: ActorContext,
  ): Promise<{ batches: UnifiedSendBatchResult[]; followUpIds: string[] }> {
    const scheduleAt = dto.schedule?.at ? new Date(dto.schedule.at) : null;
    if (scheduleAt && Number.isNaN(scheduleAt.getTime())) {
      throw new BadRequestException(`schedule.at '${dto.schedule?.at}' is not a valid ISO 8601 datetime`);
    }
    const scheduled = scheduleAt !== null && scheduleAt.getTime() > Date.now();

    // Immediate sends need a live engine per session; check ALL sessions before creating any
    // batch so a half-created send never goes out. Scheduled batches may wait for a reconnect.
    if (!scheduled) {
      const inactive = prepared.sessions.filter(s => !this.engines.has(s.id)).map(s => s.id);
      if (inactive.length > 0) {
        throw new BadRequestException(`Session(s) not active: ${inactive.join(', ')}`);
      }
    }

    // Lantai anti-ban 10 detik: delay di bawah minimum dinaikkan ke lantai (clamp),
    // termasuk ujung bawah rentang acak delayMs..delayToMs.
    const floorMs = resolveMinDelayMs();
    const delayMs = clampToMinDelayMs(dto.delayMs ?? floorMs, floorMs);
    const delayToMs = dto.delayToMs === undefined ? undefined : clampToMinDelayMs(dto.delayToMs, floorMs);
    if (delayToMs !== undefined && delayToMs < delayMs) {
      throw new BadRequestException('delayToMs must be greater than or equal to delayMs');
    }
    if (dto.sessionWeights) {
      for (const [sessionId, weight] of Object.entries(dto.sessionWeights)) {
        if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
          throw new BadRequestException(`sessionWeights['${sessionId}'] must be a positive number`);
        }
      }
    }

    const slices = distributeTargets(
      prepared.targets,
      prepared.sessions.map(s => s.id),
      dto.sessionWeights,
    );

    const results: UnifiedSendBatchResult[] = [];
    const followUpIds: string[] = [];
    for (const session of prepared.sessions) {
      const slice = slices.get(session.id) ?? [];
      if (slice.length === 0) continue;
      const messages = slice.map(target => ({
        chatId: `${target.phone}@c.us`,
        type: prepared.message.type,
        // Deep copy per item: the bulk pipeline mutates content while substituting variables.
        content: JSON.parse(JSON.stringify(prepared.message.content)) as Record<string, unknown>,
        variables: target.variables,
      }));
      let batch;
      try {
        batch = await this.bulkMessageService.createBatch(session.id, {
          messages,
          options: {
            delayBetweenMessages: delayMs,
            ...(delayToMs !== undefined && delayToMs > delayMs ? { minDelay: delayMs, maxDelay: delayToMs } : {}),
            // Typing is ALWAYS on (anti-ban): dto.simulateTyping:false cannot disable it.
            simulateTyping: true,
            scheduleAt: dto.schedule?.at,
            scheduleWindowMinutes: dto.schedule?.windowMinutes,
          },
        });
      } catch (err) {
        const created = results.map(r => r.batchId).join(', ');
        throw new BadRequestException(
          `Failed to create batch for session '${session.id}': ${err instanceof Error ? err.message : String(err)}` +
            (created ? ` (batches already created: ${created})` : ''),
        );
      }
      results.push({
        sessionId: session.id,
        batchId: batch.batchId,
        status: batch.status,
        scheduledAt: batch.scheduleAt ? batch.scheduleAt.toISOString() : null,
        targetCount: slice.length,
      });

      // Fonnte Follow Up attachment: one follow-up per batch, targets snapshot this
      // batch's recipients, dueAt anchored to the batch's scheduledAt (or now) + delay.
      // A follow-up write failure must not fail a send whose batches already exist.
      if (dto.followUp) {
        try {
          const followUp = await this.followUpService.createFromSend(actor, {
            sessionId: session.id,
            phones: slice.map(target => target.phone),
            message: dto.followUp.message,
            delayMinutes: Math.max(1, Math.round(dto.followUp.delayHours * 60)),
            anchor: batch.scheduleAt ?? new Date(),
          });
          followUpIds.push(followUp.id);
        } catch (err) {
          this.logger.warn('Follow-up creation failed after dispatch', {
            sessionId: session.id,
            batchId: batch.batchId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    this.logger.log('Unified send dispatched', {
      sessions: results.map(r => r.sessionId),
      totalTargets: prepared.targets.length,
      scheduled,
      followUpIds,
    });
    return { batches: results, followUpIds };
  }
}
