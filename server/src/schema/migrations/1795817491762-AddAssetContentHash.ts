import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "asset_content_hash" (
  "assetId" uuid NOT NULL,
  "checksum" bytea NOT NULL,
  "fileSize" bigint NOT NULL,
  "fileModifiedAt" timestamp with time zone NOT NULL,
  CONSTRAINT "asset_content_hash_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_content_hash_pkey" PRIMARY KEY ("assetId")
);`.execute(db);
  await sql`CREATE INDEX "asset_content_hash_fileSize_idx" ON "asset_content_hash" ("fileSize");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "asset_content_hash";`.execute(db);
}
