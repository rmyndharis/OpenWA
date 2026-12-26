import { BadRequestException, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { MessageService } from '../message/message.service';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { SessionService } from '../session/session.service';
import { ScheduledMessage, ScheduledMessageType } from './entities/scheduled-message.entity';
import { AutoBroadcast, AutoBroadcastMediaType } from './entities/auto-broadcast.entity';
import {
  CreateAutoBroadcastDto,
  CreateScheduledMessageDto,
  UpdateAutoBroadcastDto,
  UpdateScheduledMessageDto,
} from './dto/scheduler.dto';

const SCHEDULED_TICK_MS = 15_000;
const AUTOBROADCAST_TICK_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

@Injectable()
export class SchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('SchedulerService');
  private scheduledTimer?: ReturnType<typeof setInterval>;
  private autoBroadcastTimer?: ReturnType<typeof setInterval>;
  private scheduledRunning = false;
  private autoBroadcastRunning = false;
  private readonly activeBroadcastIds = new Set<string>();

  constructor(
    @InjectRepository(ScheduledMessage, 'data')
    private readonly scheduledRepo: Repository<ScheduledMessage>,
    @InjectRepository(AutoBroadcast, 'data')
    private readonly autoBroadcastRepo: Repository<AutoBroadcast>,
    @InjectRepository(Session, 'data')
    private readonly sessionRepo: Repository<Session>,
    private readonly messageService: MessageService,
    private readonly sessionService: SessionService,
  ) {}

  onModuleInit(): void {
    this.scheduledTimer = setInterval(() => {
      void this.runScheduledMessagesOnce();
    }, SCHEDULED_TICK_MS);
    this.scheduledTimer.unref?.();

    this.autoBroadcastTimer = setInterval(() => {
      void this.runAutoBroadcastsOnce();
    }, AUTOBROADCAST_TICK_MS);
    this.autoBroadcastTimer.unref?.();

    this.logger.log('Scheduler timers started (scheduled: 15s, auto-broadcast: 60s)');
  }

  onModuleDestroy(): void {
    if (this.scheduledTimer) clearInterval(this.scheduledTimer);
    if (this.autoBroadcastTimer) clearInterval(this.autoBroadcastTimer);
  }

  private async ensureSessionExists(sessionId: string): Promise<Session> {
    const session = await this.sessionRepo.findOne({ where: { id: sessionId } });
    if (!session) throw new NotFoundException(`Session ${sessionId} not found`);
    return session;
  }

  private async sendOne(
    sessionId: string,
    chatId: string,
    type: ScheduledMessageType | AutoBroadcastMediaType,
    content: string,
    mediaUrl?: string | null,
    filename?: string | null,
  ): Promise<string | null> {
    if (type === 'text' || !mediaUrl) {
      const res = await this.messageService.sendText(sessionId, { chatId, text: content });
      return res?.messageId ?? null;
    }
    const payload = {
      chatId,
      url: mediaUrl,
      caption: content || undefined,
      ...(type === 'document' && filename ? { filename } : {}),
    };
    const res =
      type === 'image'
        ? await this.messageService.sendImage(sessionId, payload)
        : type === 'video'
          ? await this.messageService.sendVideo(sessionId, payload)
          : await this.messageService.sendDocument(sessionId, payload);
    return res?.messageId ?? null;
  }

  // ── Scheduled Messages ──────────────────────────────────────────────────

  async listScheduled(sessionId: string): Promise<ScheduledMessage[]> {
    await this.ensureSessionExists(sessionId);
    return this.scheduledRepo.find({
      where: { sessionId },
      order: { sendAt: 'ASC', createdAt: 'DESC' },
    });
  }

  async createScheduled(sessionId: string, dto: CreateScheduledMessageDto): Promise<ScheduledMessage> {
    await this.ensureSessionExists(sessionId);
    const type: ScheduledMessageType = dto.messageType ?? 'text';
    const content = (dto.content ?? '').trim();
    const mediaUrl = dto.mediaUrl?.trim() || null;
    if (type === 'text' && !content) {
      throw new BadRequestException('Message content is required for text messages');
    }
    if (type !== 'text' && !mediaUrl) {
      throw new BadRequestException(`mediaUrl is required for ${type} messages`);
    }
    const sendAt = new Date(dto.sendAt);
    if (Number.isNaN(sendAt.getTime())) {
      throw new BadRequestException('Invalid sendAt timestamp');
    }
    const row = this.scheduledRepo.create({
      sessionId,
      chatId: dto.chatId.trim(),
      messageType: type,
      content,
      mediaUrl,
      filename: dto.filename?.trim() || null,
      status: 'PENDING',
      sendAt,
      attempts: 0,
      lastError: null,
      sentMessageId: null,
      sentAt: null,
    });
    return this.scheduledRepo.save(row);
  }

  async updateScheduled(sessionId: string, id: string, dto: UpdateScheduledMessageDto): Promise<ScheduledMessage> {
    const row = await this.scheduledRepo.findOne({ where: { id, sessionId } });
    if (!row) throw new NotFoundException(`Scheduled message ${id} not found`);
    if (row.status === 'SENT' || row.status === 'SENDING') {
      throw new BadRequestException(`Cannot edit a message with status ${row.status}`);
    }
    if (dto.messageType !== undefined) row.messageType = dto.messageType;
    if (dto.content !== undefined) row.content = dto.content.trim();
    if (dto.mediaUrl !== undefined) row.mediaUrl = dto.mediaUrl ? dto.mediaUrl.trim() : null;
    if (dto.filename !== undefined) row.filename = dto.filename ? dto.filename.trim() : null;
    if (dto.sendAt !== undefined) {
      const sendAt = new Date(dto.sendAt);
      if (Number.isNaN(sendAt.getTime())) throw new BadRequestException('Invalid sendAt timestamp');
      row.sendAt = sendAt;
    }
    if (dto.status !== undefined) row.status = dto.status;
    return this.scheduledRepo.save(row);
  }

  async deleteScheduled(sessionId: string, id: string): Promise<void> {
    const res = await this.scheduledRepo.delete({ id, sessionId });
    if (!res.affected) throw new NotFoundException(`Scheduled message ${id} not found`);
  }

  async runScheduledMessagesOnce(): Promise<void> {
    if (this.scheduledRunning) return;
    this.scheduledRunning = true;
    try {
      const now = new Date();
      const pending = await this.scheduledRepo.find({
        where: { status: 'PENDING' },
        order: { sendAt: 'ASC' },
      });
      const due = pending.filter(row => row.sendAt.getTime() <= now.getTime());
      if (due.length === 0) return;

      for (const msg of due) {
        const session = await this.sessionRepo.findOne({ where: { id: msg.sessionId } });
        if (!session || session.status !== SessionStatus.READY) continue;

        // Atomic claim so overlapping ticks never send the same scheduled message twice.
        const claimed = await this.scheduledRepo
          .createQueryBuilder()
          .update(ScheduledMessage)
          .set({ status: 'SENDING', attempts: () => 'attempts + 1' })
          .where('id = :id AND status = :status', { id: msg.id, status: 'PENDING' })
          .execute();
        if (!claimed.affected) continue;

        try {
          const sentId = await this.sendOne(
            msg.sessionId,
            msg.chatId,
            msg.messageType,
            msg.content,
            msg.mediaUrl,
            msg.filename,
          );
          await this.scheduledRepo.update(msg.id, {
            status: 'SENT',
            sentAt: new Date(),
            sentMessageId: sentId,
            lastError: null,
          });
          this.logger.log(`Scheduled message sent: ${msg.id}`, { sessionId: msg.sessionId, chatId: msg.chatId });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await this.scheduledRepo.update(msg.id, {
            status: 'FAILED',
            lastError: message.slice(0, 1000),
          });
          this.logger.warn(`Scheduled message failed: ${msg.id}`, { sessionId: msg.sessionId, error: message });
        }
      }
    } catch (err) {
      this.logger.warn(`Scheduled tick error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.scheduledRunning = false;
    }
  }

  // ── Auto Broadcasts ─────────────────────────────────────────────────────

  async listAutoBroadcasts(sessionId: string): Promise<AutoBroadcast[]> {
    await this.ensureSessionExists(sessionId);
    return this.autoBroadcastRepo.find({
      where: { sessionId },
      order: { createdAt: 'DESC' },
    });
  }

  async createAutoBroadcast(sessionId: string, dto: CreateAutoBroadcastDto): Promise<AutoBroadcast> {
    await this.ensureSessionExists(sessionId);
    const mediaType: AutoBroadcastMediaType = dto.mediaType ?? 'text';
    const content = (dto.content ?? '').trim();
    const mediaUrl = dto.mediaUrl?.trim() || null;
    if (mediaType === 'text' && !content) {
      throw new BadRequestException('Message content is required for text broadcasts');
    }
    if (mediaType !== 'text' && !mediaUrl) {
      throw new BadRequestException(`mediaUrl is required for ${mediaType} broadcasts`);
    }
    const scope = dto.scope ?? 'ALL';
    const targetGroupIds =
      scope === 'SPECIFIC' ? [...new Set((dto.targetGroupIds ?? []).map(g => g.trim()).filter(Boolean))] : null;
    if (scope === 'SPECIFIC' && (!targetGroupIds || targetGroupIds.length === 0)) {
      throw new BadRequestException('Select at least one group when scope is SPECIFIC');
    }
    const delayMinMs = dto.delayMinMs ?? 3000;
    const delayMaxMs = Math.max(delayMinMs, dto.delayMaxMs ?? 6000);

    const row = this.autoBroadcastRepo.create({
      sessionId,
      name: dto.name.trim(),
      isActive: dto.isActive ?? true,
      intervalMinutes: dto.intervalMinutes ?? 60,
      scope,
      targetGroupIds,
      mediaType,
      content,
      mediaUrl,
      filename: dto.filename?.trim() || null,
      delayMinMs,
      delayMaxMs,
      lastSentAt: null,
      lastStatus: null,
      lastError: null,
      runCount: 0,
    });
    return this.autoBroadcastRepo.save(row);
  }

  async updateAutoBroadcast(sessionId: string, id: string, dto: UpdateAutoBroadcastDto): Promise<AutoBroadcast> {
    const row = await this.autoBroadcastRepo.findOne({ where: { id, sessionId } });
    if (!row) throw new NotFoundException(`Auto broadcast ${id} not found`);
    if (dto.name !== undefined) row.name = dto.name.trim();
    if (dto.isActive !== undefined) row.isActive = dto.isActive;
    if (dto.intervalMinutes !== undefined) row.intervalMinutes = dto.intervalMinutes;
    if (dto.scope !== undefined) row.scope = dto.scope;
    if (dto.targetGroupIds !== undefined) {
      row.targetGroupIds =
        row.scope === 'SPECIFIC' ? [...new Set(dto.targetGroupIds.map(g => g.trim()).filter(Boolean))] : null;
    } else if (row.scope === 'ALL') {
      row.targetGroupIds = null;
    }
    if (row.scope === 'SPECIFIC' && (!row.targetGroupIds || row.targetGroupIds.length === 0)) {
      throw new BadRequestException('Select at least one group when scope is SPECIFIC');
    }
    if (dto.mediaType !== undefined) row.mediaType = dto.mediaType;
    if (dto.content !== undefined) row.content = dto.content.trim();
    if (dto.mediaUrl !== undefined) row.mediaUrl = dto.mediaUrl ? dto.mediaUrl.trim() : null;
    if (dto.filename !== undefined) row.filename = dto.filename ? dto.filename.trim() : null;
    if (dto.delayMinMs !== undefined) row.delayMinMs = dto.delayMinMs;
    if (dto.delayMaxMs !== undefined) row.delayMaxMs = dto.delayMaxMs;
    row.delayMaxMs = Math.max(row.delayMinMs, row.delayMaxMs);
    return this.autoBroadcastRepo.save(row);
  }

  async deleteAutoBroadcast(sessionId: string, id: string): Promise<void> {
    const res = await this.autoBroadcastRepo.delete({ id, sessionId });
    if (!res.affected) throw new NotFoundException(`Auto broadcast ${id} not found`);
  }

  async triggerAutoBroadcastNow(sessionId: string, id: string): Promise<{ started: boolean; status: string }> {
    const row = await this.autoBroadcastRepo.findOne({ where: { id, sessionId } });
    if (!row) throw new NotFoundException(`Auto broadcast ${id} not found`);
    if (this.activeBroadcastIds.has(row.id)) {
      return { started: false, status: 'already_running' };
    }
    const session = await this.sessionRepo.findOne({ where: { id: sessionId } });
    if (!session || session.status !== SessionStatus.READY) {
      throw new BadRequestException('Session must be connected (ready) before running a broadcast');
    }
    this.activeBroadcastIds.add(row.id);
    await this.autoBroadcastRepo.update(row.id, { lastSentAt: new Date(), lastStatus: 'running', lastError: null });
    void this.executeAutoBroadcast(row).finally(() => {
      this.activeBroadcastIds.delete(row.id);
    });
    return { started: true, status: 'running' };
  }

  async runAutoBroadcastsOnce(): Promise<void> {
    if (this.autoBroadcastRunning) return;
    this.autoBroadcastRunning = true;
    try {
      const now = Date.now();
      const active = await this.autoBroadcastRepo.find({ where: { isActive: true } });
      for (const b of active) {
        if (this.activeBroadcastIds.has(b.id)) continue;
        const intervalMs = b.intervalMinutes * 60_000;
        if (b.lastSentAt && now - b.lastSentAt.getTime() < intervalMs) continue;

        const session = await this.sessionRepo.findOne({ where: { id: b.sessionId } });
        if (!session || session.status !== SessionStatus.READY) continue;

        this.activeBroadcastIds.add(b.id);
        await this.autoBroadcastRepo.update(b.id, { lastSentAt: new Date(), lastStatus: 'running', lastError: null });
        void this.executeAutoBroadcast(b).finally(() => {
          this.activeBroadcastIds.delete(b.id);
        });
      }
    } catch (err) {
      this.logger.warn(`Auto-broadcast tick error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.autoBroadcastRunning = false;
    }
  }

  private async executeAutoBroadcast(broadcast: AutoBroadcast): Promise<void> {
    try {
      let targetGroupIds: string[] = [];
      if (broadcast.scope === 'ALL') {
        const groups = await this.sessionService.listGroups(broadcast.sessionId);
        // Community parent groups reject direct messages; skip any group referenced as a linkedParentJID.
        const communityParentIds = new Set(groups.map(g => g.linkedParentJID).filter((v): v is string => Boolean(v)));
        targetGroupIds = groups.filter(g => g.id.endsWith('@g.us') && !communityParentIds.has(g.id)).map(g => g.id);
      } else {
        targetGroupIds = broadcast.targetGroupIds ?? [];
      }

      if (targetGroupIds.length === 0) {
        await this.autoBroadcastRepo.update(broadcast.id, {
          lastStatus: 'skipped_no_groups',
          lastError: 'No target groups found',
        });
        return;
      }

      let sent = 0;
      let failed = 0;
      let lastError: string | null = null;
      const minDelay = Math.max(1000, broadcast.delayMinMs);
      const maxDelay = Math.max(minDelay, broadcast.delayMaxMs);

      for (let i = 0; i < targetGroupIds.length; i++) {
        const groupId = targetGroupIds[i];
        try {
          await this.sendOne(
            broadcast.sessionId,
            groupId,
            broadcast.mediaType,
            broadcast.content,
            broadcast.mediaUrl,
            broadcast.filename,
          );
          sent++;
        } catch (err) {
          failed++;
          lastError = err instanceof Error ? err.message : String(err);
        }
        if (i < targetGroupIds.length - 1) {
          const jitter = minDelay + Math.floor(Math.random() * (maxDelay - minDelay + 1));
          await sleep(jitter);
        }
      }

      await this.autoBroadcastRepo.update(broadcast.id, {
        lastStatus: failed === 0 ? `sent:${sent}` : `sent:${sent},failed:${failed}`,
        lastError: lastError ? lastError.slice(0, 1000) : null,
        runCount: broadcast.runCount + 1,
      });
      this.logger.log(`Auto-broadcast "${broadcast.name}" finished`, {
        sessionId: broadcast.sessionId,
        sent,
        failed,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.autoBroadcastRepo.update(broadcast.id, {
        lastStatus: 'failed',
        lastError: message.slice(0, 1000),
      });
      this.logger.warn(`Auto-broadcast "${broadcast.name}" failed`, {
        sessionId: broadcast.sessionId,
        error: message,
      });
    }
  }
}
