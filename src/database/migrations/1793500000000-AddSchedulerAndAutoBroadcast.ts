import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists, dropTableIfExists } from '../pg-schema-ddl';

/**
 * Creates `scheduled_messages` and `auto_broadcasts` on the `data` connection for both SQLite and PostgreSQL.
 */
export class AddSchedulerAndAutoBroadcast1793500000000 implements MigrationInterface {
  name = 'AddSchedulerAndAutoBroadcast1793500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const isPostgres = queryRunner.dataSource.options.type === 'postgres';

    if (!(await queryRunner.hasTable('scheduled_messages'))) {
      if (isPostgres) {
        await queryRunner.query(
          `CREATE TABLE "scheduled_messages" ("id" varchar PRIMARY KEY NOT NULL DEFAULT gen_random_uuid()::varchar, ` +
            `"sessionId" varchar NOT NULL, "chatId" varchar(128) NOT NULL, "messageType" varchar(16) NOT NULL DEFAULT 'text', ` +
            `"content" text NOT NULL DEFAULT '', "mediaUrl" text, "filename" varchar(255), ` +
            `"status" varchar(16) NOT NULL DEFAULT 'PENDING', "sendAt" timestamp NOT NULL, "attempts" integer NOT NULL DEFAULT 0, ` +
            `"lastError" text, "sentMessageId" varchar(128), "sentAt" timestamp, ` +
            `"createdAt" timestamp NOT NULL DEFAULT NOW(), "updatedAt" timestamp NOT NULL DEFAULT NOW(), ` +
            `CONSTRAINT "FK_scheduled_messages_sessionId" FOREIGN KEY ("sessionId") REFERENCES "sessions" ("id") ON DELETE CASCADE)`,
        );
      } else {
        await queryRunner.query(
          `CREATE TABLE "scheduled_messages" ("id" varchar PRIMARY KEY NOT NULL, ` +
            `"sessionId" varchar NOT NULL, "chatId" varchar(128) NOT NULL, "messageType" varchar(16) NOT NULL DEFAULT ('text'), ` +
            `"content" text NOT NULL DEFAULT (''), "mediaUrl" text, "filename" varchar(255), ` +
            `"status" varchar(16) NOT NULL DEFAULT ('PENDING'), "sendAt" text NOT NULL, "attempts" integer NOT NULL DEFAULT (0), ` +
            `"lastError" text, "sentMessageId" varchar(128), "sentAt" text, ` +
            `"createdAt" datetime NOT NULL DEFAULT (datetime('now')), "updatedAt" datetime NOT NULL DEFAULT (datetime('now')), ` +
            `CONSTRAINT "FK_scheduled_messages_sessionId" FOREIGN KEY ("sessionId") REFERENCES "sessions" ("id") ON DELETE CASCADE ON UPDATE NO ACTION)`,
        );
      }
      await queryRunner.query(`CREATE INDEX "IDX_scheduled_messages_sessionId" ON "scheduled_messages" ("sessionId")`);
      await queryRunner.query(
        `CREATE INDEX "IDX_scheduled_messages_status_sendAt" ON "scheduled_messages" ("status", "sendAt")`,
      );
    }

    if (!(await queryRunner.hasTable('auto_broadcasts'))) {
      if (isPostgres) {
        await queryRunner.query(
          `CREATE TABLE "auto_broadcasts" ("id" varchar PRIMARY KEY NOT NULL DEFAULT gen_random_uuid()::varchar, ` +
            `"sessionId" varchar NOT NULL, "name" varchar(120) NOT NULL, "isActive" boolean NOT NULL DEFAULT true, ` +
            `"intervalMinutes" integer NOT NULL DEFAULT 60, "scope" varchar(16) NOT NULL DEFAULT 'ALL', ` +
            `"targetGroupIds" text, "mediaType" varchar(16) NOT NULL DEFAULT 'text', "content" text NOT NULL DEFAULT '', ` +
            `"mediaUrl" text, "filename" varchar(255), "delayMinMs" integer NOT NULL DEFAULT 3000, ` +
            `"delayMaxMs" integer NOT NULL DEFAULT 6000, "lastSentAt" timestamp, "lastStatus" varchar(32), ` +
            `"lastError" text, "runCount" integer NOT NULL DEFAULT 0, ` +
            `"createdAt" timestamp NOT NULL DEFAULT NOW(), "updatedAt" timestamp NOT NULL DEFAULT NOW(), ` +
            `CONSTRAINT "FK_auto_broadcasts_sessionId" FOREIGN KEY ("sessionId") REFERENCES "sessions" ("id") ON DELETE CASCADE)`,
        );
      } else {
        await queryRunner.query(
          `CREATE TABLE "auto_broadcasts" ("id" varchar PRIMARY KEY NOT NULL, ` +
            `"sessionId" varchar NOT NULL, "name" varchar(120) NOT NULL, "isActive" boolean NOT NULL DEFAULT (1), ` +
            `"intervalMinutes" integer NOT NULL DEFAULT (60), "scope" varchar(16) NOT NULL DEFAULT ('ALL'), ` +
            `"targetGroupIds" text, "mediaType" varchar(16) NOT NULL DEFAULT ('text'), "content" text NOT NULL DEFAULT (''), ` +
            `"mediaUrl" text, "filename" varchar(255), "delayMinMs" integer NOT NULL DEFAULT (3000), ` +
            `"delayMaxMs" integer NOT NULL DEFAULT (6000), "lastSentAt" text, "lastStatus" varchar(32), ` +
            `"lastError" text, "runCount" integer NOT NULL DEFAULT (0), ` +
            `"createdAt" datetime NOT NULL DEFAULT (datetime('now')), "updatedAt" datetime NOT NULL DEFAULT (datetime('now')), ` +
            `CONSTRAINT "FK_auto_broadcasts_sessionId" FOREIGN KEY ("sessionId") REFERENCES "sessions" ("id") ON DELETE CASCADE ON UPDATE NO ACTION)`,
        );
      }
      await queryRunner.query(`CREATE INDEX "IDX_auto_broadcasts_sessionId" ON "auto_broadcasts" ("sessionId")`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await dropIndexIfExists(queryRunner, 'IDX_auto_broadcasts_sessionId');
    await dropTableIfExists(queryRunner, 'auto_broadcasts');
    await dropIndexIfExists(queryRunner, 'IDX_scheduled_messages_status_sendAt');
    await dropIndexIfExists(queryRunner, 'IDX_scheduled_messages_sessionId');
    await dropTableIfExists(queryRunner, 'scheduled_messages');
  }
}
