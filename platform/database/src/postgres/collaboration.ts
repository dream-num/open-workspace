import { PostgresCommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-database-postgres";
import { migratePostgresCore, PostgresDatabaseAdapter } from "@univerjs-pro/collaboration-database-postgres";
import { PostgresFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-postgres";
import { PostgresHistoryDatabaseAdapter } from "@univerjs-pro/collaboration-history-database-postgres";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
import type { PostgresDatabase } from "./database.ts";

/**
 * The Univer Server SDK's storage in the workspace's PostgreSQL: the SDK's adapters on the same pool, with their
 * tables in the schema `collaboration`, which they create and check themselves. An existing schema written by an
 * older SDK is upgraded first, as the SDK asks.
 */
export async function postgresCollaboration(database: PostgresDatabase): Promise<CollaborationStorage & { close(): Promise<void> }> {
  const { pool } = database;
  const existing = (await pool.query<{ found: string | null }>("SELECT to_regclass('collaboration.schema_versions')::text AS found")).rows[0].found;
  if (existing) await migratePostgresCore({ pool });
  const documents = await PostgresDatabaseAdapter.create({ pool });
  const files = await PostgresFileDatabaseAdapter.create({ pool });
  const history = await PostgresHistoryDatabaseAdapter.create({ pool });
  const comments = await PostgresCommentDatabaseAdapter.create({ pool });
  // The adapters hold nothing of their own: the pool is the workspace's, and ends with it.
  return { database: documents, files, history, comments, close: async () => {} };
}
