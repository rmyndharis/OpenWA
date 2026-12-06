import type { DataSource } from 'typeorm';
import { IngressEvent } from './entities/ingress-event.entity';
import { IntegrationDeliveryFailure } from './entities/integration-delivery-failure.entity';
import { PluginInstance } from './entities/plugin-instance.entity';
import { IngressReconcilerService } from './ingress-reconciler.service';
import { RedriveService } from './redrive.service';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// An event keeps its payload inline, ahead of the columns that tell its state, and a dead letter keeps the payload of
// the delivery it holds. Days old, such a row is read whole from the disk by the hand-off of an aged event, the sweep
// of stranded events and an operator's redrive, on the event loop: a reader thread reads the row first.
describe('an ingress event or dead letter is read on a reader thread before the main thread reads it whole', () => {
  let ds: DataSource;
  let close: () => Promise<void>;
  const payload = { headers: {}, query: {}, body: 'QUFB'.repeat(200_000), rawBody: '{}' };

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([IngressEvent, IntegrationDeliveryFailure, PluginInstance]));
    await ds.getRepository(PluginInstance).insert({
      id: 'p:i',
      pluginId: 'p',
      instanceId: 'i',
      secret: 's',
      enabled: true,
    });
    await ds.getRepository(IngressEvent).insert({
      id: 'e1',
      instanceId: 'i',
      pluginId: 'p',
      providerDeliveryId: 'd1',
      route: 'chatwoot',
      payload,
      payloadHash: 'h',
      dispatchState: 'pending',
      dispatchAttempts: 0,
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    });
    await ds.getRepository(IntegrationDeliveryFailure).insert({
      id: 'f1',
      direction: 'inbound',
      pluginId: 'p',
      instanceId: 'i',
      attempts: 0,
      lastError: 'e',
      payload,
      redriven: false,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await close();
  });

  const reconciler = (): IngressReconcilerService =>
    new IngressReconcilerService(
      ds.getRepository(IngressEvent),
      ds.getRepository(IntegrationDeliveryFailure),
      {} as never,
      { restorePendingIds: () => [] } as never,
      { resolve: () => Promise.resolve(undefined) } as never,
    );

  it.each([
    [
      'the sweep of stranded events',
      'AS "IngressEvent_payload"',
      () => reconciler().sweep({ intervalMs: 1, graceMs: 0, batchSize: 10, maxAttempts: 3 }, new Date()),
    ],
    [
      'the hand-off of events past the dedup window',
      'AS "IngressEvent_payload"',
      () => reconciler().deadLetterAgedPending(new Date()),
    ],
    [
      'an operator redrive of dead letters',
      'AS "IntegrationDeliveryFailure_payload"',
      () =>
        new RedriveService(
          ds.getRepository(IntegrationDeliveryFailure),
          ds.getRepository(IngressEvent),
          {} as never,
        ).redriveInstance('p', 'i', null),
    ],
  ])('for %s', async (_what: string, whole: string, work: () => Promise<unknown>) => {
    const { timeline } = await mainThreadStatements(ds, () => work().catch(() => undefined));

    const at = timeline.findIndex(event => !event.op && event.sql.includes(whole));
    expect(at).toBeGreaterThan(0);
    expect(timeline[at - 1]).toMatchObject({ op: 'drain' });
    expect(timeline[at - 1].sql).toContain('"warm_payload"');
  });
});
