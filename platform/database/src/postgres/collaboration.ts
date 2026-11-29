import { PostgresCommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-database-postgres";
import { migratePostgresCore, PostgresDatabaseAdapter } from "@univerjs-pro/collaboration-database-postgres";
import { PostgresS3DatabaseAdapter } from "@univerjs-pro/collaboration-database-postgres-s3";
import { PostgresFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-postgres";
import { PostgresHistoryDatabaseAdapter } from "@univerjs-pro/collaboration-history-database-postgres";
import { PostgresWorktreeDatabaseAdapter } from "@univerjs-pro/collaboration-worktree-database-postgres";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
import { univerFileBlobs, univerPrefix, type CollaborationObjects } from "../objects.ts";
import { checklistPool, type PostgresDatabase } from "./database.ts";

/**
 * The Univer Server SDK's storage in the workspace's PostgreSQL: the SDK's adapters on the same pool, with their
 * tables in the schema `collaboration`, which they create and check themselves. An existing schema written by an
 * older SDK is upgraded first, as the SDK asks.
 *
 * With an object store (N1), the blocks of sheets, nearly all of a large workbook's bytes, are objects in it and the
 * database keeps their ledger (`collaboration-database-postgres-s3`, the SDK's recommended adapter), and the files
 * the SDK converts are objects too. The two document adapters keep their schemas apart and each refuses the
 * other's, so a deployment whose documents were written before it had an object store keeps their blocks in
 * PostgreSQL, and says so; one whose blocks are objects cannot start without that store.
 */
export async function postgresCollaboration(database: PostgresDatabase, objects?: CollaborationObjects): Promise<CollaborationStorage & { close(): Promise<void> }> {
  const { pool } = database;
  const existing = (await pool.query<{ found: string | null }>("SELECT to_regclass('collaboration.schema_versions')::text AS found")).rows[0].found;
  const components = existing ? (await pool.query<{ component: string }>("SELECT component FROM collaboration.schema_versions")).rows.map((row) => row.component) : [];
  const coreInPostgres = components.includes("core");
  if (components.includes("core-s3") && !objects) {
    throw new Error("The Univer Server SDK keeps the blocks of sheets in an object store in this database: set WORKSPACE_STORAGE=s3 and that store's settings.");
  }
  if (coreInPostgres) await migratePostgresCore({ pool });
  const checklist = checklistPool(database);
  const documents = objects && !coreInPostgres
    ? await PostgresS3DatabaseAdapter.create({ pool: checklist.pool, s3: { client: objects.client, bucket: objects.bucket, prefix: univerPrefix(objects, "blocks") } })
    : await PostgresDatabaseAdapter.create({ pool: checklist.pool });
  const files = await PostgresFileDatabaseAdapter.create({ pool });
  const history = await PostgresHistoryDatabaseAdapter.create({ pool });
  const comments = await PostgresCommentDatabaseAdapter.create({ pool });
  // Worktrees (AP5) on the same pool; the adapter makes and checks its own tables.
  const worktrees = await PostgresWorktreeDatabaseAdapter.create({ pool });
  const notes = objects && coreInPostgres
    ? ["The blocks of sheets stay in PostgreSQL: its collaboration tables were made before the deployment had an object store. Files and conversions are kept in the object store."]
    : [];
  // The adapters hold nothing of their own: the pool is the workspace's, and ends with it; the object store's client
  // is the workspace's too.
  return { database: documents, commitChecklist: (context, input) => checklist.inside(() => documents.commitChangeset(context, input)), files, history, comments, worktrees, ...(objects ? { fileBlobs: univerFileBlobs(objects) } : {}), notes, close: async () => {} };
}
