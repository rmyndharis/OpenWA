'use strict';

/**
 * Canonical list of repo-file, documentation, manifest, and workflow drift specs.
 *
 * Referenced once here and derived into:
 *   - jest.config.cjs (testPathIgnorePatterns + coveragePathIgnorePatterns for the unit lane)
 *   - jest.docs.config.cjs (testMatch for `npm run test:docs`)
 *
 * Keep sorted alphabetically. Every entry must start with `src/` and end with `.spec.ts`.
 */
module.exports = [
  'src/common/changelog-sections.spec.ts',
  'src/common/ci-privilege-gate.spec.ts',
  'src/common/docs-ci-jobs.spec.ts',
  'src/common/docs-coverage-policy.spec.ts',
  'src/common/docs-dependabot-excerpt.spec.ts',
  'src/common/docs-failed-migration-revert.spec.ts',
  'src/common/docs-governance.spec.ts',
  'src/common/docs-grafana-dashboard.spec.ts',
  'src/common/docs-metrics-list.spec.ts',
  'src/common/docs-migration-repair-advice.spec.ts',
  'src/common/docs-next-hazard-rows.spec.ts',
  'src/common/docs-next-version.spec.ts',
  'src/common/docs-roadmap-released-range.spec.ts',
  'src/common/docs-rollback-deleted-chats.spec.ts',
  'src/common/docs-sdk-rate-limit.spec.ts',
  'src/common/docs-webhook-retention.spec.ts',
  'src/common/openapi/contract-types-integer-request-fields.spec.ts',
  'src/common/openapi/docs-06-chat-id-wording.spec.ts',
  'src/common/openapi/docs-06-contract.spec.ts',
  'src/common/openapi/docs-06-error-statuses.spec.ts',
  'src/common/openapi/offered-request-bodies.spec.ts',
  'src/common/release-gate-parity.spec.ts',
  'src/common/sdk-503-not-sent-docs.spec.ts',
  'src/common/sdk-docs-server-contract.spec.ts',
  'src/common/test-lane-partition.spec.ts',
  'src/config/docs-env-example.spec.ts',
  'src/config/openapi-contract.spec.ts',
  'src/config/openapi-export-pins.spec.ts',
  'src/config/wa-web-version-example-pin.spec.ts',
  'src/database/migrations/__tests__/migration-drift.spec.ts',
  'src/engine/adapters/baileys-voice-waveform.spec.ts',
  'src/engine/adapters/wwebjs-newsletter-preview.spec.ts',
  'src/engine/docs-27-backfill-engine.spec.ts',
  'src/engine/docs-29-counts.spec.ts',
  'src/engine/engine-inventory-parity.spec.ts',
  'src/engine/engine-parity.spec.ts',
  'src/engine/inventory-mapping-direction.spec.ts',
  'src/modules/audit/audit-coverage.spec.ts',
  'src/modules/auth/global-route-fence-coverage.spec.ts',
  'src/modules/auth/query-session-scope-coverage.spec.ts',
  'src/modules/docker/compose-network.spec.ts',
  'src/modules/queue/bull-board-mount-coverage.spec.ts',
];
