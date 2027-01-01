import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSendingRiskControls1782100000000 implements MigrationInterface {
  name = 'AddSendingRiskControls1782100000000';
  async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('sending_risk_states'))) {
      await queryRunner.query(`CREATE TABLE "sending_risk_states" ("id" varchar PRIMARY KEY NOT NULL, "accountIdentity" varchar NOT NULL UNIQUE, "warmupStartedAt" datetime, "warmupDay" integer NOT NULL DEFAULT 1, "graduated" boolean NOT NULL DEFAULT 0, "dailySentCount" integer NOT NULL DEFAULT 0, "hourlyNewContactCount" integer NOT NULL DEFAULT 0, "dailyNewContactCount" integer NOT NULL DEFAULT 0, "hourlyWindowStartedAt" datetime, "dailyWindowStartedAt" datetime, "lastSendAt" datetime, "cooldownUntil" datetime, "riskState" varchar NOT NULL DEFAULT 'normal', "recentEvents" text, "createdAt" datetime NOT NULL DEFAULT (datetime('now')), "updatedAt" datetime NOT NULL DEFAULT (datetime('now')))`);
    }
    const table = await queryRunner.getTable('message_batches');
    if (table && !table.columns.some(column => column.name === 'account_identity')) await queryRunner.query(`ALTER TABLE "message_batches" ADD COLUMN "account_identity" varchar`);
    if (table && !table.columns.some(column => column.name === 'cooldown_until')) await queryRunner.query(`ALTER TABLE "message_batches" ADD COLUMN "cooldown_until" datetime`);
    if (table && !table.columns.some(column => column.name === 'pause_reason')) await queryRunner.query(`ALTER TABLE "message_batches" ADD COLUMN "pause_reason" text`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasTable('sending_risk_states')) await queryRunner.dropTable('sending_risk_states');
  }
}
