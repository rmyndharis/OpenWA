import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { InfraDataService } from './infra-data.service';
import * as exportSnapshot from './export-snapshot';
import type { ExportSnapshot } from './export-snapshot';
import { readExport } from '../../../test/helpers/read-export';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { Message } from '../message/entities/message.entity';
import { MessageBatch } from '../message/entities/message-batch.entity';
import { MessageBatchResult } from '../message/entities/message-batch-result.entity';
import { Template } from '../template/entities/template.entity';
import { BaileysStoredMessage } from '../../engine/adapters/baileys-stored-message.entity';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import { ChatState } from '../../engine/adapters/baileys-chat-state.entity';
import { PluginInstance } from '../integration/entities/plugin-instance.entity';
import { ConversationMapping } from '../integration/entities/conversation-mapping.entity';
import { IngressEvent } from '../integration/entities/ingress-event.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { IntegrationDeliveryFailure } from '../integration/entities/integration-delivery-failure.entity';
import { StatusUpdate } from '../status-store/entities/status-update.entity';
import { SendIdempotencyKey } from '../message/entities/send-idempotency-key.entity';
import { AutomationRule } from '../automation/entities/automation-rule.entity';
import { PacingChatSpelling } from '../message/entities/pacing-chat-spelling.entity';

jest.setTimeout(30_000);

const ENTITIES = [
  Session,
  Webhook,
  Message,
  MessageBatch,
  MessageBatchResult,
  Template,
  BaileysStoredMessage,
  LidMapping,
  ChatState,
  PluginInstance,
  ConversationMapping,
  IngressEvent,
  WebhookDeliveryFailure,
  WebhookOutboxEvent,
  IntegrationDeliveryFailure,
  StatusUpdate,
  AutomationRule,
  PacingChatSpelling,
  SendIdempotencyKey,
];

describe('webhook_outbox_events byte-bounded export', () => {
  const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : def) };
  let dir: string;
  let ds: DataSource;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-outbox-export-'));
    ds = new DataSource({
      type: 'better-sqlite3',
      database: path.join(dir, 'data.sqlite'),
      prepareDatabase: (db: { pragma: (source: string) => unknown }) => void db.pragma('journal_mode = WAL'),
      entities: ENTITIES,
      synchronize: true,
    });
    await ds.initialize();
    await ds.getRepository(Session).save(
      ds.getRepository(Session).create({
        id: 's1',
        name: 'session-1',
        status: SessionStatus.DISCONNECTED,
        phone: null,
        pushName: null,
        config: {},
        proxyUrl: null,
        proxyType: null,
        connectedAt: null,
        lastActiveAt: null,
      }),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (ds?.isInitialized) await ds.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('bounds every read batch within the media byte budget while exporting all 600 open outbox rows', async () => {
    const rowCount = 600;
    const base64Body = Buffer.alloc(75 * 1024, 0x61).toString('base64'); // ~100 KB base64 payload
    const outboxRepo = ds.getRepository(WebhookOutboxEvent);
    for (let offset = 0; offset < rowCount; offset += 50) {
      const batch = Array.from({ length: Math.min(50, rowCount - offset) }, (_, i) => {
        const idx = offset + i;
        return outboxRepo.create({
          id: `ob-${String(idx).padStart(4, '0')}`,
          webhookId: 'wh-1',
          sessionId: 's1',
          event: 'message.received',
          idempotencyKey: `idem-${idx}`,
          deliveryId: `del-${idx}`,
          payload: { index: idx, media: { data: base64Body } },
          state: 'pending',
          attempts: 0,
          lastAttemptAt: null,
        });
      });
      await outboxRepo.insert(batch as never[]);
    }

    const budgetBytes = 2 * 1024 * 1024; // 2 MiB
    const prevBudget = process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
    process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = String(budgetBytes);

    const outboxPayloadBatchBytes: number[] = [];
    const origOpen = exportSnapshot.openExportSnapshot;
    jest.spyOn(exportSnapshot, 'openExportSnapshot').mockImplementation(async (dataSource, signal) => {
      const snapshot = await origOpen(dataSource, signal);
      const recordPayloadBytes = (sql: string, rows: unknown[]): void => {
        if (!sql.includes('webhook_outbox_events')) return;
        let bytes = 0;
        for (const row of rows as Array<{ payload?: unknown }>) {
          if (typeof row.payload === 'string') bytes += Buffer.byteLength(row.payload, 'utf8');
        }
        if (bytes > 0) outboxPayloadBatchBytes.push(bytes);
      };
      const wrapped: ExportSnapshot = {
        ...snapshot,
        query: async <T = unknown[]>(sql: string, params?: unknown[]) => {
          const rows = await snapshot.query<T>(sql, params);
          recordPayloadBytes(sql, rows as unknown[]);
          return rows;
        },
        scan: async (sql: string, rows: number) => {
          const batches = await snapshot.scan(sql, rows);
          return (async function* () {
            for await (const batch of batches) {
              recordPayloadBytes(sql, batch);
              yield batch;
            }
          })();
        },
      };
      return wrapped;
    });

    try {
      const service = new InfraDataService(cfg as never, ds);
      const dump = await readExport(service.exportData());

      expect(dump.counts.webhookOutboxEvents).toBe(rowCount);
      expect(dump.tables.webhookOutboxEvents).toHaveLength(rowCount);
      expect(dump.tables.webhookOutboxEvents[0].idempotencyKey).toBe('idem-0');
      expect(dump.tables.webhookOutboxEvents[rowCount - 1].idempotencyKey).toBe(`idem-${rowCount - 1}`);
      expect(typeof dump.tables.webhookOutboxEvents[0].payload).toBe('string');
      expect(JSON.parse(dump.tables.webhookOutboxEvents[0].payload!)).toEqual({
        index: 0,
        media: { data: base64Body },
      });

      // Every full-row read batch of webhook_outbox_events must stay within the configured byte budget.
      expect(outboxPayloadBatchBytes.length).toBeGreaterThanOrEqual(25);
      for (const batchBytes of outboxPayloadBatchBytes) {
        expect(batchBytes).toBeLessThanOrEqual(budgetBytes);
      }
    } finally {
      if (prevBudget === undefined) delete process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
      else process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = prevBudget;
    }
  });

  it('skips webhook_outbox_events cleanly when the optional table is absent', async () => {
    await ds.query('DROP TABLE webhook_outbox_events');
    const service = new InfraDataService(cfg as never, ds);
    const dump = await readExport(service.exportData());

    expect(dump.skippedTables).toContain('webhook_outbox_events');
    expect(dump.counts.webhookOutboxEvents).toBe(0);
    expect(dump.tables.webhookOutboxEvents).toEqual([]);
  });
});
