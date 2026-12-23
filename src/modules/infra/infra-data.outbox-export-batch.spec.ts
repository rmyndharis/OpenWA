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

interface BoundedPayloadTableCase {
  key: 'webhookOutboxEvents' | 'ingressEvents' | 'integrationDeliveryFailures';
  table: string;
  seed: (ds: DataSource, rowCount: number, base64Body: string) => Promise<void>;
  expectedPayload: (idx: number, base64Body: string) => Record<string, unknown>;
  expectRowMatch: (row: Record<string, unknown>, idx: number) => void;
}

const BOUNDED_PAYLOAD_TABLES: BoundedPayloadTableCase[] = [
  {
    key: 'webhookOutboxEvents',
    table: 'webhook_outbox_events',
    seed: async (ds, rowCount, base64Body) => {
      const repo = ds.getRepository(WebhookOutboxEvent);
      for (let offset = 0; offset < rowCount; offset += 50) {
        const batch = Array.from({ length: Math.min(50, rowCount - offset) }, (_, i) => {
          const idx = offset + i;
          return repo.create({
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
        await repo.insert(batch as never[]);
      }
    },
    expectedPayload: (idx, base64Body) => ({ index: idx, media: { data: base64Body } }),
    expectRowMatch: (row, idx) => {
      expect(row.idempotencyKey).toBe(`idem-${idx}`);
    },
  },
  {
    key: 'ingressEvents',
    table: 'ingress_events',
    seed: async (ds, rowCount, base64Body) => {
      const repo = ds.getRepository(IngressEvent);
      for (let offset = 0; offset < rowCount; offset += 50) {
        const batch = Array.from({ length: Math.min(50, rowCount - offset) }, (_, i) => {
          const idx = offset + i;
          return repo.create({
            id: `ie-${String(idx).padStart(4, '0')}`,
            instanceId: 'inst-1',
            pluginId: 'plugin-1',
            providerDeliveryId: `prov-${idx}`,
            route: '/hook',
            payload: { headers: {}, query: {}, body: base64Body, rawBody: String(idx) },
            payloadHash: null,
            sessionId: 's1',
            dispatchState: 'pending',
            dispatchAttempts: 0,
            lastDispatchAt: null,
          });
        });
        await repo.insert(batch);
      }
    },
    expectedPayload: (idx, base64Body) => ({ headers: {}, query: {}, body: base64Body, rawBody: String(idx) }),
    expectRowMatch: (row, idx) => {
      expect(row.providerDeliveryId).toBe(`prov-${idx}`);
    },
  },
  {
    key: 'integrationDeliveryFailures',
    table: 'integration_delivery_failures',
    seed: async (ds, rowCount, base64Body) => {
      const repo = ds.getRepository(IntegrationDeliveryFailure);
      for (let offset = 0; offset < rowCount; offset += 50) {
        const batch = Array.from({ length: Math.min(50, rowCount - offset) }, (_, i) => {
          const idx = offset + i;
          return repo.create({
            id: `idf-${String(idx).padStart(4, '0')}`,
            direction: 'inbound',
            pluginId: 'plugin-1',
            instanceId: 'inst-1',
            sessionId: 's1',
            deliveryId: `del-${idx}`,
            attempts: 3,
            lastError: 'timeout',
            payload: { index: idx, media: { data: base64Body } },
            redriven: false,
            claimedAt: null,
          });
        });
        await repo.insert(batch as never[]);
      }
    },
    expectedPayload: (idx, base64Body) => ({ index: idx, media: { data: base64Body } }),
    expectRowMatch: (row, idx) => {
      expect(row.deliveryId).toBe(`del-${idx}`);
    },
  },
];

describe.each(BOUNDED_PAYLOAD_TABLES)(
  '$table byte-bounded export',
  ({ key, table, seed, expectedPayload, expectRowMatch }) => {
    const cfg = { get: (configKey: string, def?: unknown) => (configKey === 'dataDatabase.type' ? 'sqlite' : def) };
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

    it(`bounds every read batch within the media byte budget while exporting all 600 ${table} rows`, async () => {
      const rowCount = 600;
      const base64Body = Buffer.alloc(75 * 1024, 0x61).toString('base64'); // ~100 KB base64 payload
      await seed(ds, rowCount, base64Body);

      const budgetBytes = 2 * 1024 * 1024; // 2 MiB
      const prevBudget = process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
      process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = String(budgetBytes);

      const payloadBatchBytes: number[] = [];
      const origOpen = exportSnapshot.openExportSnapshot;
      jest.spyOn(exportSnapshot, 'openExportSnapshot').mockImplementation(async (dataSource, signal) => {
        const snapshot = await origOpen(dataSource, signal);
        const recordPayloadBytes = (sql: string, rows: unknown[]): void => {
          if (!sql.includes(table)) return;
          let bytes = 0;
          for (const row of rows as Array<{ payload?: unknown }>) {
            if (typeof row.payload === 'string') bytes += Buffer.byteLength(row.payload, 'utf8');
          }
          if (bytes > 0) payloadBatchBytes.push(bytes);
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

        expect(dump.counts[key]).toBe(rowCount);
        const rows = dump.tables[key] as unknown as Array<Record<string, unknown> & { payload?: string | null }>;
        expect(rows).toHaveLength(rowCount);
        expectRowMatch(rows[0], 0);
        expectRowMatch(rows[rowCount - 1], rowCount - 1);
        expect(typeof rows[0].payload).toBe('string');
        expect(typeof rows[rowCount - 1].payload).toBe('string');
        expect(JSON.parse(rows[0].payload!)).toEqual(expectedPayload(0, base64Body));
        expect(JSON.parse(rows[rowCount - 1].payload!)).toEqual(expectedPayload(rowCount - 1, base64Body));

        // Every full-row read batch must stay within the configured byte budget.
        expect(payloadBatchBytes.length).toBeGreaterThanOrEqual(25);
        for (const batchBytes of payloadBatchBytes) {
          expect(batchBytes).toBeLessThanOrEqual(budgetBytes);
        }
      } finally {
        if (prevBudget === undefined) delete process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
        else process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = prevBudget;
      }
    });

    it(`skips ${table} cleanly when the optional table is absent`, async () => {
      await ds.query(`DROP TABLE ${table}`);
      const service = new InfraDataService(cfg as never, ds);
      const dump = await readExport(service.exportData());

      expect(dump.skippedTables).toContain(table);
      expect(dump.counts[key]).toBe(0);
      expect(dump.tables[key]).toEqual([]);
    });
  },
);
