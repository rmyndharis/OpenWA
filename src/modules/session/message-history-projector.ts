import { ConfigService } from '@nestjs/config';
import { type FindManyOptions, Repository, In, IsNull, Not, Raw } from 'typeorm';
import { warmFind } from '../../database/off-thread-reads';
import { writeUnlessRestoring } from '../../database/postgres-restore-lock';
import { QueryDeepPartialEntity } from 'typeorm';
import { Message, MessageDirection, MessageStatus, REQUESTED_ROW } from '../message/entities/message.entity';
import { buildMessageMetadata, REVOKED_ROW_PATCH } from './message-row.mapper';
import { judgeStoredRow } from './message-row-judgement';
import { resolveFeatureFlags } from '../../config/feature-flags';
import { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import { LoggerService } from '../../common/services/logger.service';
import { resolveMessageRetentionCutoff } from '../message/message-retention.service';
import { deliveryStatusToMessageStatus } from '../message/message-status.util';
import { HeldWriteError } from '../../common/utils/recovery-queue';
import { captureSessionWrites } from '../../common/utils/session-write-scope';

/**
 * Persist pre-connection history without live dispatch. Stored revocations also notify plugin indexes
 * and return cleared identities for the engine's previews. Re-syncs de-duplicate by `waMessageId`. `requested`: the
 * rows are written for a request for the file of a message, and noted as such ({@link REQUESTED_ROW}).
 */
export async function persistHistoryMessages(
  messageRepository: Repository<Message>,
  configService: ConfigService | undefined,
  id: string,
  messages: IncomingMessage[],
  logger: LoggerService,
  isLive: () => boolean,
  notifyRevoked?: (row: Message) => void,
  resolveLid?: (jid: string) => Promise<string | null>,
  requested = false,
): Promise<IncomingMessage[]> {
  const cleared: IncomingMessage[] = [];
  const storeEphemeralMessages = resolveFeatureFlags(configService).storeEphemeralMessages;
  // Rows are stamped with WhatsApp's own time below, so history older than the retention window
  // would be written only for the next prune to delete it again.
  const retentionCutoffMs = resolveMessageRetentionCutoff()?.getTime();
  // Mirror the live onMessage guard: skip disappearing messages when the operator opted out, so a
  // history backfill can't bypass STORE_EPHEMERAL_MESSAGES=false. No-op when the flag is at its
  // default (true); only a message with a positive timer is dropped, never a regular one.
  const notStored = (m: IncomingMessage): boolean => !storeEphemeralMessages && (m.ephemeralDuration ?? 0) > 0;
  const byId = new Map<string, IncomingMessage>();
  for (const m of messages) {
    // Need an id to de-dup; chatId/from/to are NOT NULL; status/story posts aren't chats.
    if (!m.id || m.isStatusBroadcast || !m.chatId || !m.from || !m.to) {
      continue;
    }
    // The deletion of one still clears a row stored before the opt-out, though it leaves none of its own.
    if (notStored(m) && m.type !== 'revoked') {
      continue;
    }
    if (byId.get(m.id)?.type !== 'revoked' || m.type === 'revoked') byId.set(m.id, m);
  }
  if (byId.size === 0) {
    return cleared;
  }
  // Chunk the dedup query: a batch can be thousands, past SQLite's bound-variable limit for IN (...).
  const ids = [...byId.keys()];
  const CHUNK = 400;
  let inserted = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunkIds = ids.slice(i, i + CHUNK);
    const stored: FindManyOptions<Message> = {
      where: { sessionId: id, waMessageId: In(chunkIds) },
      select: {
        waMessageId: true,
        type: true,
        chatId: true,
        direction: true,
        author: true,
        engineRef: true,
        from: true,
        to: true,
      },
    };
    // A history sync after a link meets rows stored long ago, whose columns here follow their inline media.
    await warmFind(messageRepository, stored);
    const existing = await messageRepository.find(stored);
    // A delete() can retire the engine while a large batch works through its chunks; its transaction
    // has then already cleared this session's messages, and a row inserted after it (no FK) would
    // never be reaped. Same re-check the live inbound path makes after its awaits.
    if (!isLive()) break;
    const seen = new Set(existing.map(r => r.waMessageId));
    // A deletion that leaves no row stands all the same, so the preview of its message is cleared.
    cleared.push(...chunkIds.map(x => byId.get(x)!).filter(m => notStored(m) && !seen.has(m.id)));
    const rows = chunkIds
      .filter(x => (seen.has(x) ? byId.get(x)?.type === 'revoked' : !notStored(byId.get(x)!)))
      // Old content is read for revocation checks but never reinserted. Content-free tombstones
      // must still clear a retained row and its preview, then follow ordinary retention pruning.
      .filter(x => {
        const m = byId.get(x)!;
        return (
          m.type === 'revoked' ||
          retentionCutoffMs === undefined ||
          !m.timestamp ||
          m.timestamp * 1000 >= retentionCutoffMs
        );
      })
      .map(x => {
        const m = byId.get(x)!;
        const metadata = buildMessageMetadata(m, true);
        const row = messageRepository.create({
          sessionId: id,
          waMessageId: m.id,
          chatId: m.chatId,
          // Group poster for inbound rows only — the account's own backfilled group messages must
          // not carry author (the column's contract is "null on outgoing echoes").
          author: m.fromMe ? undefined : m.author,
          from: m.from,
          to: m.to,
          body: m.body,
          type: m.type,
          direction: m.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
          timestamp: m.timestamp,
          status: (m.deliveryStatus && deliveryStatusToMessageStatus(m.deliveryStatus)) ?? MessageStatus.SENT,
          metadata,
        });
        if (m.type === 'revoked') Object.assign(row, REVOKED_ROW_PATCH);
        if (requested) Object.assign(row, { engineRef: () => REQUESTED_ROW });
        // The chat panel orders by createdAt; stamp the real time so history sorts correctly.
        if (m.timestamp) {
          row.createdAt = new Date(m.timestamp * 1000);
        }
        return row;
      });
    if (rows.length) {
      // Insert-or-ignore: a live onMessage insert can land between the `seen` SELECT above and this
      // write, colliding on UNIQUE(sessionId, waMessageId). orIgnore skips the collision instead of
      // throwing and aborting the whole batch (history is best-effort, persist-never-dispatch).
      // In the session's write scope, so a delete drains this insert instead of racing the row it adds.
      const writes = captureSessionWrites(messageRepository.manager?.connection ?? messageRepository, id);
      const written = await writes
        .write(() =>
          writeUnlessRestoring(messageRepository, target =>
            target
              .createQueryBuilder()
              .insert()
              .values(rows as unknown as QueryDeepPartialEntity<Message>[])
              .orIgnore()
              .execute(),
          ),
        )
        .finally(() => writes.close());
      // A row the archive holds too would fail the restore, stored between its clear of the table and its own insert.
      if (!written) throw new HeldWriteError('A restore of the database is running');
      inserted += rows.length;
    }
    // Insert the tombstone before clearing an existing row: concurrent content inserts then either
    // lose the unique-key race or are cleared here, and a later chunk cannot resurrect the payload.
    // The row keeps the chat id as its writer gave it (a REST send stores the caller's own dialect), so
    // the tombstone is matched on the chat it names, not on the string. A row a hook filed under another chat or
    // side is matched on the engine's, and written under its own.
    const storedChats = new Map(existing.map(r => [r.waMessageId, r]));
    // The tombstones below rewrite the rows they clear, and a statement that rewrites a row reads every page of it. The
    // read of the chunk above did not: a column stored after the media costs no page while it holds nothing, as the
    // author and the engine ref of a 1:1 message do.
    const tombstoned = chunkIds.filter(
      messageId => byId.get(messageId)?.type === 'revoked' && storedChats.has(messageId),
    );
    if (tombstoned.length) await warmFind(messageRepository, { where: { sessionId: id, waMessageId: In(tombstoned) } });
    for (const messageId of chunkIds) {
      const m = byId.get(messageId)!;
      if (m.type !== 'revoked') continue;
      const stored = storedChats.get(messageId);
      const storedChat = stored?.chatId ?? m.chatId;
      const direction = m.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING;
      if (
        stored &&
        ((stored.engineRef ?? stored).direction !== direction ||
          (await judgeStoredRow(stored, messageId, { kind: 'revoke', chatId: m.chatId, fromMe: m.fromMe }, resolveLid))
            .reason)
      )
        continue;
      if (!isLive()) break;
      await messageRepository.update(
        { sessionId: id, waMessageId: messageId, chatId: storedChat, direction: stored?.direction ?? direction },
        REVOKED_ROW_PATCH,
      );
    }
    // An absent target first carries the revoke time. A later original supplies its real time,
    // even when a concurrent tombstone made its insert lose after the initial dedup query.
    if (rows.length || existing.some(row => row.type === 'revoked')) {
      const revoked = await messageRepository.find({
        where: { sessionId: id, waMessageId: In(chunkIds), type: 'revoked' },
      });
      // Read apart, as the rows above go to message:persisted, which never carries them. A live insert may have
      // landed a moved row since the read of the chunk.
      const engineRefs = new Map(
        (
          await messageRepository.find({
            where: { sessionId: id, waMessageId: In(chunkIds), type: 'revoked', engineRef: Not(IsNull()) },
            select: { waMessageId: true, engineRef: true },
          })
        ).map(r => [r.waMessageId, r.engineRef]),
      );
      for (const row of revoked) {
        const m = byId.get(row.waMessageId)!;
        if (!isLive()) break;
        const direction = m.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING;
        const engineRef = engineRefs.get(row.waMessageId);
        if (
          (
            await judgeStoredRow(
              { ...row, engineRef },
              row.waMessageId,
              { kind: 'revoke', chatId: m.chatId, fromMe: m.fromMe },
              resolveLid,
            )
          ).reason ||
          (engineRef ?? row).direction !== direction ||
          !Number.isFinite(m.timestamp)
        ) {
          continue;
        }
        if (!isLive()) break;
        if (row.timestamp == null || row.timestamp > m.timestamp) {
          const result = await messageRepository.update(
            {
              sessionId: id,
              waMessageId: m.id,
              chatId: row.chatId,
              direction: row.direction,
              type: 'revoked',
              timestamp: Raw(alias => `(${alias} IS NULL OR ${alias} > :historyTimestamp)`, {
                historyTimestamp: m.timestamp,
              }),
            },
            { timestamp: m.timestamp, createdAt: new Date(m.timestamp * 1000) },
          );
          if (result.affected) {
            row.timestamp = m.timestamp;
            row.createdAt = new Date(m.timestamp * 1000);
          }
        }
        if (!isLive()) break;
        cleared.push({
          id: m.id,
          chatId: m.chatId,
          from: m.from,
          to: m.to,
          fromMe: m.fromMe,
          isGroup: m.isGroup,
          kind: m.kind,
          author: m.author,
          type: 'revoked',
          body: '',
          timestamp: Math.min(row.timestamp ?? m.timestamp, m.timestamp),
        });
        if (m.type === 'revoked') notifyRevoked?.(row);
      }
    }
  }
  if (inserted) {
    logger.log(`Persisted ${inserted} history message(s)`, {
      sessionId: id,
      inserted,
      action: 'history_messages_persisted',
    });
  }
  return cleared;
}
