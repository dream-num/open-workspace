import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Database from "libsql";
import pg from "pg";
import { workspaceMigrations, workspaceTables } from "../schema/index.ts";
import { inspectNativeMove, prepareNativeMove } from "./native-move.ts";
import type { CollaborationObjects } from "../objects.ts";
import { openPostgres } from "../postgres/database.ts";

/*
 * Moves an installation from SQLite to PostgreSQL (decision 0004): the workspace's tables, from the data
 * directory's workspace.sqlite into an empty PostgreSQL database, in one transaction, and then counts the rows on
 * both sides. The source is only read. Uploaded bytes stay where they are, in the data directory, which the server
 * keeps using on PostgreSQL.
 *
 * Populated native Office stores move in the same transaction when the installed SDK supports their format.
 *
 *   WORKSPACE_DATA=.data WORKSPACE_DATABASE_URL=postgres://… pnpm db:move
 */

export interface MoveReport { tables: { table: string; rows: number }[] }

export class MoveRefused extends Error {}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Both conversion entry points check the same native store before writing to any destination. */
export function collaborationMoveProblem(directory: string): string | undefined {
  const plan = inspectNativeMove(directory);
  return plan.state === "refused" ? plan.reason : undefined;
}

async function requireEmptyTarget(client: pg.ClientBase, locks: "none" | "workspace" | "all"): Promise<void> {
  const tables = await client.query<{ tablename: string; native: boolean }>(
    "SELECT tablename, schemaname = 'collaboration' AS native FROM pg_tables WHERE (schemaname = current_schema() AND tablename <> 'schema_migrations') OR (schemaname = 'collaboration' AND tablename <> 'schema_versions') ORDER BY schemaname, tablename",
  );
  const seed = { id: "default", name: "My organization", join_policy: "anyone", created_by: "system", group_members: "organization" };
  for (const { tablename, native } of tables.rows) {
    const name = native ? "collaboration." + quote(tablename) : quote(tablename);
    // The SDK will lock its own tables after initializing its adapters on the second connection.
    if (locks === "all" || (locks === "workspace" && !native)) await client.query("LOCK TABLE " + name + " IN SHARE ROW EXCLUSIVE MODE");
    const existing = !native && tablename === "workspaces"
      ? await client.query("SELECT 1 FROM workspaces WHERE to_jsonb(workspaces) - 'created_at' <> $1::jsonb LIMIT 1", [seed])
      : await client.query("SELECT 1 FROM " + name + " LIMIT 1");
    if (existing.rowCount) throw new MoveRefused(`The PostgreSQL database already holds ${native ? "native collaboration" : "workspace"} data (in ${tablename}). Move into an empty database.`);
  }
}

/** Check the default mode before starting the read-only inspection, including when reusing the existing database. */
async function inspectTarget<T>(url: string, inspect: (client: pg.ClientBase) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const mode = await client.query<{ transaction_read_only: string }>("SHOW transaction_read_only");
    if (mode.rows[0].transaction_read_only !== "off") throw new Error("The selected PostgreSQL connection is read-only.");
    return await inspect(client);
  } finally {
    await client.end();
  }
}

export function checkExistingDatabase(url: string): Promise<void> {
  return inspectTarget(url, async client => {
    await client.query("SELECT 1 FROM cluster LIMIT 1");
  });
}

/** Read-only cluster preflight, including targets which have never held a workspace. */
export async function databaseHolds(url: string, ours: string | undefined): Promise<"empty" | "ours" | "other"> {
  return inspectTarget(url, async client => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const cluster = await client.query("SELECT to_regclass('cluster') AS found");
    if (cluster.rows[0].found) {
      const id = (await client.query<{ id: string }>("SELECT id FROM cluster LIMIT 1")).rows[0]?.id;
      if (id) return id === ours ? "ours" : "other";
    }
    try {
      await requireEmptyTarget(client, "none");
      return "empty";
    } catch (error) {
      if (error instanceof MoveRefused) return "other";
      throw error;
    }
  });
}

export async function moveToPostgres(options: { directory: string; url: string; objects?: CollaborationObjects }): Promise<MoveReport> {
  const filename = resolve(options.directory, "workspace.sqlite");
  if (!existsSync(filename)) throw new MoveRefused(`There is no workspace.sqlite in ${options.directory}: set WORKSPACE_DATA to the data directory of the installation to move.`);
  const source = new Database(filename, { readonly: true });
  try {
    source.exec("BEGIN");
    // The source has to be at the schema this release writes, so that its columns are the target's.
    const applied = (source.prepare("SELECT id FROM schema_migrations ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    const expected = workspaceMigrations.map((step) => step.id).sort((left, right) => left - right);
    if (applied.join() !== expected.join()) {
      throw new MoveRefused("The SQLite database is not at this release's schema. Start the server of this release on it once, stop it, and move again.");
    }
    const knownTables = new Set([...workspaceTables, "schema_migrations", "knowledge_fts", "mail_messages_fts"]);
    const inventory = source.prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type <> 'view' AND name NOT GLOB 'sqlite_*'").all() as { name: string; type: string }[];
    for (const { name, type } of inventory) {
      // The external-content search indexes and their FTS shadows are rebuilt from their base tables on PostgreSQL.
      if (knownTables.has(name) || (type === "shadow" && (name.startsWith("knowledge_fts_") || name.startsWith("mail_messages_fts_")))) continue;
      if (source.prepare(`SELECT 1 FROM ${quote(name)} LIMIT 1`).get()) throw new MoveRefused(`The SQLite database contains data in an unsupported table (${name}).`);
    }
    const plan = inspectNativeMove(options.directory);
    if (plan.state === "refused") throw new MoveRefused(plan.reason);

    const target = await openPostgres(options.url, workspaceMigrations, { max: 2, beforeMigrate: client => requireEmptyTarget(client, "all") });
    let native: Awaited<ReturnType<typeof prepareNativeMove>> | undefined;
    try {
      const client = await target.pool.connect();
      try {
        const tables: MoveReport["tables"] = [];
        await client.query("BEGIN");
        await requireEmptyTarget(client, plan.state === "empty" ? "all" : "workspace");
        if (plan.state === "transfer") {
          native = await prepareNativeMove(options.directory, target, options.objects);
          await native.run(client);
        }
        await client.query("DELETE FROM workspaces");
        for (const table of workspaceTables) {
          const columns = (source.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string }[]).map((column) => column.name);
          const order = table === "workspace_departments" ? " ORDER BY length(path), id"
            : table === "automation_data_node_grants" ? " ORDER BY (parent_grant_id IS NOT NULL), granted_at, id"
            : "";
          const rows = source.prepare(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(table)}${order}`).raw(true);
          // Bound memory by one parameter batch even on a long Chat or audit history.
          const batch = Math.max(1, Math.floor(30_000 / columns.length));
          let copied = 0;
          const chunk: unknown[][] = [];
          const flush = async () => {
            const values = chunk.map((_, row) => `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(", ")})`).join(", ");
            await client.query(`INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES ${values}`, chunk.flat());
            copied += chunk.length;
            chunk.length = 0;
          };
          for (const row of rows.iterate()) {
            chunk.push(row as unknown[]);
            if (chunk.length === batch) await flush();
          }
          if (chunk.length) await flush();
          const to = (await client.query<{ rows: number }>(`SELECT COUNT(*)::integer AS rows FROM ${quote(table)}`)).rows[0].rows;
          if (copied !== to) throw new Error(`${table} has ${copied} rows in SQLite and ${to} in PostgreSQL.`);
          tables.push({ table, rows: to });
        }
        // A history's numbers go on from the last one copied.
        await client.query("SELECT setval(pg_get_serial_sequence('config_history', 'id'), GREATEST((SELECT MAX(id) FROM config_history), 1))");
        for (const table of ["outbox", "audit_log", "subscription_deliveries"]) {
          await client.query(`SELECT setval(pg_get_serial_sequence('${table}', 'seq'), GREATEST((SELECT MAX(seq) FROM ${table}), 1))`);
        }
        await client.query("COMMIT");
        return { tables };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    } finally {
      try { await native?.close(); } finally { await target.close(); }
    }
  } finally {
    source.close();
  }
}
