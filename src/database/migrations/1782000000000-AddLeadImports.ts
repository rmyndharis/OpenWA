import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddLeadImports1782000000000 implements MigrationInterface {
  name = 'AddLeadImports1782000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasTable('leads')) return;
    const postgres = queryRunner.connection.options.type === 'postgres';
    const id = postgres ? 'varchar PRIMARY KEY NOT NULL DEFAULT gen_random_uuid()::varchar' : 'varchar PRIMARY KEY NOT NULL';
    const date = postgres ? 'timestamp NOT NULL DEFAULT NOW()' : "datetime NOT NULL DEFAULT (datetime('now'))";
    const nullable = postgres ? 'varchar' : 'varchar';
    await queryRunner.query(`CREATE TABLE "leads" ("id" ${id}, "name" ${nullable}, "category" ${nullable}, "discoveryCategory" ${nullable}, "leadScore" double precision, "leadTier" ${nullable}, "rating" double precision, "reviews" integer, "phone" ${nullable}, "phoneConfidence" ${nullable}, "email" ${nullable}, "emailConfidence" ${nullable}, "emailMaps" ${nullable}, "website" ${nullable}, "websiteStatus" ${nullable}, "socialProfiles" text, "socialProfilesMaps" text, "whatsapp" ${nullable}, "contactPage" ${nullable}, "technologies" text, "ownerName" ${nullable}, "address" text, "businessHours" text, "priceRange" ${nullable}, "plusCode" ${nullable}, "status" ${nullable}, "latitude" double precision, "longitude" double precision, "placeId" ${nullable}, "mapsUrl" text, "gridLatitude" double precision, "gridLongitude" double precision, "createdAt" ${date}, "updatedAt" ${date}, "lastImportedAt" timestamp)`);
    await queryRunner.query(`CREATE INDEX "IDX_leads_place_id" ON "leads" ("placeId")`);
    await queryRunner.query(`CREATE INDEX "IDX_leads_phone" ON "leads" ("phone")`);
    await queryRunner.query(`CREATE INDEX "IDX_leads_website" ON "leads" ("website")`);
    await queryRunner.query(`CREATE TABLE "import_batches" ("id" ${id}, "originalFilename" varchar NOT NULL, "importedAt" ${date}, "totalRows" integer NOT NULL DEFAULT 0, "newLeads" integer NOT NULL DEFAULT 0, "updatedLeads" integer NOT NULL DEFAULT 0, "duplicateRows" integer NOT NULL DEFAULT 0, "invalidRows" integer NOT NULL DEFAULT 0, "accountId" varchar, "status" varchar NOT NULL DEFAULT 'completed', "errorSummary" text)`);
    await queryRunner.query(`CREATE TABLE "import_records" ("id" ${id}, "importBatchId" varchar NOT NULL, "leadId" varchar, "rowNumber" integer NOT NULL, "rawData" text NOT NULL, "matchType" varchar, "action" varchar NOT NULL, "importedAt" ${date})`);
    await queryRunner.query(`CREATE INDEX "IDX_import_records_batch" ON "import_records" ("importBatchId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropTable('import_records', true);
    await queryRunner.dropTable('import_batches', true);
    await queryRunner.dropTable('leads', true);
  }
}
