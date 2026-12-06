import { IntegrationDeliveryFailure } from '../integration/entities/integration-delivery-failure.entity';
import { Message, MessageDirection } from '../message/entities/message.entity';
import { BatchStatus, MessageBatch } from '../message/entities/message-batch.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { Session } from './entities/session.entity';
import { SessionEngineControls } from './session-engine-controls';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// A session delete removes rows that keep their media inline, and a statement reads every page of the rows it removes,
// on the event loop: a reader thread reads them first.
describe('the rows a session delete removes in passes', () => {
  it('are read on a reader thread ahead of the statements that remove them', async () => {
    const { dataSource, close } = await openWalDataSource([
      Session,
      Message,
      MessageBatch,
      WebhookOutboxEvent,
      WebhookDeliveryFailure,
      IntegrationDeliveryFailure,
    ]);
    try {
      await dataSource.getRepository(Message).insert({
        sessionId: 's1',
        chatId: 'c@c.us',
        from: 'c@c.us',
        to: 'me@c.us',
        type: 'image',
        direction: MessageDirection.INCOMING,
        timestamp: 1,
        metadata: { media: { data: 'QUFB' } },
      });
      await dataSource.getRepository(WebhookDeliveryFailure).insert({
        webhookId: 'w1',
        sessionId: 's1',
        event: 'message.received',
        url: 'https://receiver.example/hook',
        attempts: 3,
        lastError: 'HTTP 503',
        payload: { data: 'QUFB' },
      });
      await dataSource.getRepository(IntegrationDeliveryFailure).insert({
        direction: 'inbound',
        pluginId: 'p',
        instanceId: 'i',
        sessionId: 's1',
        attempts: 1,
        lastError: 'e',
        payload: { data: 'QUFB' },
      });
      await dataSource.getRepository(MessageBatch).insert({
        batchId: 'b1',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [],
        progress: { total: 0, sent: 0, failed: 0, pending: 0, cancelled: 0 },
      });
      const controls = Object.assign(Object.create(SessionEngineControls.prototype) as object, {
        host: { dataSource: () => dataSource },
      }) as unknown as { deleteTrafficRowsInBatches(session: Session): Promise<void> };

      const { timeline } = await mainThreadStatements(dataSource, () =>
        controls.deleteTrafficRowsInBatches({ id: 's1' } as Session),
      );

      for (const table of ['messages', 'webhook_delivery_failures', 'integration_delivery_failures']) {
        const events = timeline.filter(event => event.sql.includes(`"${table}"`));
        const removal = events.findIndex(event => !event.op && /^DELETE/.test(event.sql));
        expect(removal).toBeGreaterThan(0);
        expect(events[removal - 1]).toMatchObject({ op: 'drain' });
      }
      // The unfinished batches go with the closing transaction, which runs no wait: they are read before it.
      const last = timeline.at(-1);
      expect(last?.op).toBe('drain');
      expect(last?.sql).toContain('"message_batches"');
    } finally {
      await close();
    }
  });
});
