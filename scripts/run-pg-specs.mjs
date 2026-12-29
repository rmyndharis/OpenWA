#!/usr/bin/env node
/**
 * Shared runner for all PostgreSQL-only (*.pg.spec.ts) and dialect-switched specs.
 *
 * Used by both `.github/workflows/ci.yml` and `.github/workflows/release.yml` so the
 * branch and release PostgreSQL lanes always execute the exact same suite list.
 * `src/common/test-lane-partition.spec.ts` verifies PG_SPECS against every *.pg.spec.ts
 * and DATABASE_TYPE=postgres spec on disk.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const PG_SPECS = [
  'src/database/migrations/__tests__/1782400000000-AddMessagesFts.pg.spec.ts',
  'src/modules/search/providers/builtin-fts.provider.contains.pg.spec.ts',
  'src/database/migrations/__tests__/pg-boot-migrations.pg.spec.ts',
  'src/modules/message/message-list-ordering.pg.spec.ts',
  'src/database/migrations/__tests__/pg-entity-synchronize.pg.spec.ts',
  'src/database/migrations/__tests__/pg-migration-entity-drift.pg.spec.ts',
  'src/database/postgres-utc.pg.spec.ts',
  'src/modules/webhook/webhook-recovery.pg.spec.ts',
  'src/modules/session/message-change-park.pg.spec.ts',
  'src/modules/message/idempotency/send-idempotency.service.pg.spec.ts',
  'src/modules/infra/infra-data.import.pg.spec.ts',
  'src/modules/infra/infra-data.optional-tables.pg.spec.ts',
  'src/modules/message/message-selection-restore.pg.spec.ts',
  'src/modules/message/message-media-fetch.pg.spec.ts',
  'src/database/migrations/__tests__/scoped-backup-schema-owner.pg.spec.ts',
  'src/modules/session/session-ownership.pg.spec.ts',
  'src/modules/session/session-content-lifetime.spec.ts',
  'src/modules/session/session-delete-claim.spec.ts',
  'src/modules/takeover/session-takeover-failed-adoption.spec.ts',
  'src/modules/message/bulk-takeover-reap.spec.ts',
  'src/modules/session/session-row-park.spec.ts',
  'src/engine/identity/lid-mapping-store.spec.ts',
  'src/modules/chat-media/chat-media-retention-marker.spec.ts',
  'src/modules/session/message-edit-persisted.spec.ts',
  'src/modules/session/ack-foreign-chat.spec.ts',
  'src/modules/session/send-addressed-claim.spec.ts',
  'src/modules/message/outgoing-row-sender.spec.ts',
  'src/modules/search/search-own-sender.spec.ts',
  'src/database/migrations/__tests__/1791400000000-AddLidMappingReportSource.spec.ts',
  'src/modules/session/message-projector.merged-ack.spec.ts',
  'src/engine/adapters/baileys.adapter.spec.ts',
  'src/engine/adapters/whatsapp-web-js.adapter.spec.ts',
  'src/engine/adapters/baileys-stored-chat-previews.service.spec.ts',
  'src/engine/adapters/baileys-unread-counts.spec.ts',
  'src/modules/message/send-pacing-lid-twins.spec.ts',
  'src/modules/integration/ingress-reconciler.walk.spec.ts',
  'src/modules/integration/redrive-claim.spec.ts',
  'src/modules/integration/plugin-instance-stamp.spec.ts',
  'src/database/migrations/__tests__/1792300000000-AddIntegrationDeliveryFailureClaimedAt.spec.ts',
  'src/database/migrations/__tests__/1793500000000-AddChatStateUnreadCount.spec.ts',
  'src/database/migrations-main/__tests__/main-postgres-ha.pg.spec.ts',
];

const isEntrypoint = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const require = createRequire(import.meta.url);
  const jestBin = require.resolve('jest/bin/jest');
  const extraArgs = process.argv.slice(2);
  // --runInBand: specs issue DDL against the shared service database; file parallelism races catalog writes.
  const result = spawnSync(process.execPath, [jestBin, '--runInBand', ...extraArgs, ...PG_SPECS], {
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
