import { migratePostgresComment, PostgresCommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-database-postgres";
import { migratePostgresCore, PostgresDatabaseAdapter } from "@univerjs-pro/collaboration-database-postgres";
import { PostgresS3DatabaseAdapter } from "@univerjs-pro/collaboration-database-postgres-s3";
import { PostgresFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-postgres";
import { PostgresHistoryDatabaseAdapter } from "@univerjs-pro/collaboration-history-database-postgres";
import { PostgresWorktreeDatabaseAdapter } from "@univerjs-pro/collaboration-worktree-database-postgres";
import pg from "pg";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
import { commentLayout } from "../comment-schema.ts";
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
  // Two roles may be the first users of the SDK at the same time. Even
  // CREATE SCHEMA IF NOT EXISTS can race on pg_namespace. Serialize the
  // entire component check, including the SDK's own independent commits.
  const pool = database.pool;
  const single = pool.options.max === 1 ? new pg.Client(pool.options) : undefined;
  if (single) await single.connect();
  const lease = single ? undefined : await pool.connect();
  const guard = single ?? lease!;
  let discard = false;
  try {
    await guard.query("BEGIN");
    await guard.query("SELECT pg_advisory_xact_lock($1)", [7_317_003]);
    const storage = await openComponents(database, objects);
    await guard.query("COMMIT");
    return storage;
  } catch (error) {
    await guard.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    lease?.release(discard);
    await single?.end();
  }
}

async function openComponents(database: PostgresDatabase, objects?: CollaborationObjects): Promise<CollaborationStorage & { close(): Promise<void> }> {
  const { pool } = database;
  const existing = (await pool.query<{ found: string | null }>("SELECT to_regclass('collaboration.schema_versions')::text AS found")).rows[0].found;
  const components = existing ? (await pool.query<{ component: string }>("SELECT component FROM collaboration.schema_versions")).rows.map((row) => row.component) : [];
  const coreInPostgres = components.includes("core");
  if (components.includes("core-s3") && !objects) {
    throw new Error("The Univer Server SDK keeps the blocks of sheets in an object store in this database: set WORKSPACE_STORAGE=s3 and that store's settings.");
  }
  if (coreInPostgres) await migratePostgresCore({ pool });
  if (components.includes("comment")) await upgradeComments(database);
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
  // Both PostgreSQL block stores use the SDK's collaboration.units and comments tables.
  // A snapshot file can become a collaboration unit at any commit. Never cache absence across reads.
  const fileHeads: NonNullable<CollaborationStorage["fileHeads"]> = async (workspace, ids) => {
    const { rows } = await pool.query<{ unit_id: string; head_revision: number; comments: boolean }>(
      `SELECT u.unit_id, u.head_revision,
              EXISTS (SELECT 1 FROM collaboration.comments c WHERE c.unit_id=u.unit_id) AS comments
       FROM collaboration.units u WHERE u.unit_id=ANY($1::text[]) AND u.metadata->'workspace'=to_jsonb($2::text)
         AND u.metadata->'file'='true'::jsonb AND jsonb_typeof(u.metadata->'kind')='string'`, [ids, workspace]);
    return new Map(rows.map(row => [row.unit_id, { revision: row.head_revision, comments: row.comments }]));
  };
  return { database: documents, fileHeads, commitChecklist: (context, input) => checklist.inside(() => documents.commitChangeset(context, input)), files, history, comments, worktrees, ...(objects ? { fileBlobs: univerFileBlobs(objects) } : {}), notes, close: async () => {} };
}

/** The SDK migrates v1. Serialize conversion of the two Insiders layouts on the version row. */
async function upgradeComments({ pool }: PostgresDatabase) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [row] } = await client.query<{ version: number }>(
      "SELECT version FROM collaboration.schema_versions WHERE component = 'comment' FOR UPDATE");
    if (row.version !== 1) {
      const { rows } = await client.query<{ table_name: string; column_name: string }>(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'collaboration' AND table_name IN ('comments', 'comment_reactions')");
      const columns = (name: string) => rows.filter(column => column.table_name === name).map(column => column.column_name);
      const layout = commentLayout(row.version, columns("comments"), columns("comment_reactions"), "postgres");
      if (layout === "replies") {
        await client.query(`ALTER TABLE collaboration.comments ADD COLUMN attachments TEXT[];
          CREATE TABLE collaboration.comment_reactions (
            unit_id TEXT NOT NULL, reply_id TEXT NOT NULL, emoji TEXT NOT NULL, user_id TEXT NOT NULL,
            PRIMARY KEY (unit_id, reply_id, emoji, user_id),
            FOREIGN KEY (unit_id, reply_id) REFERENCES collaboration.comments(unit_id, reply_id) ON DELETE CASCADE
          )`);
      } else if (layout === "preview") {
        await client.query("UPDATE collaboration.schema_versions SET version = 2 WHERE component = 'comment' AND version = 3");
      }
    }
    await client.query("COMMIT");
    if (row.version !== 1) return;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await migratePostgresComment({ pool });
}
