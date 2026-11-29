import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Database from "libsql";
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
    const knownTables = new Set([...workspaceTables, "schema_migrations", "knowledge_fts"]);
    const inventory = source.prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type <> 'view' AND name NOT GLOB 'sqlite_*'").all() as { name: string; type: string }[];
    for (const { name, type } of inventory) {
      // The external-content search index and its FTS shadows are rebuilt from knowledge_passages on PostgreSQL.
      if (knownTables.has(name) || (type === "shadow" && name.startsWith("knowledge_fts_"))) continue;
      if (source.prepare(`SELECT 1 FROM ${quote(name)} LIMIT 1`).get()) throw new MoveRefused(`The SQLite database contains data in an unsupported table (${name}).`);
    }
    const plan = inspectNativeMove(options.directory);
    if (plan.state === "refused") throw new MoveRefused(plan.reason);

    const target = await openPostgres(options.url, workspaceMigrations, { max: 2 });
    let native: Awaited<ReturnType<typeof prepareNativeMove>> | undefined;
    try {
      const client = await target.pool.connect();
      try {
        const tables: MoveReport["tables"] = [];
        await client.query("BEGIN");
        const inventory = await client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> 'schema_migrations' ORDER BY tablename");
        const names = inventory.rows.map(row => row.tablename);
        await client.query(`LOCK TABLE ${names.map(quote).join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
        // The schema's steps make the first organization in every new database, and the one moved in takes its place.
        for (const table of names.filter((name) => name !== "workspaces")) {
          const { rows } = await client.query<{ any: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${quote(table)}) AS any`);
          if (rows[0].any) throw new MoveRefused(`The PostgreSQL database already holds workspace data (in ${table}). Move into an empty database.`);
        }
        const seed = { id: "default", name: "My organization", join_policy: "anyone", created_by: "system", group_members: "organization" };
        const customized = await client.query("SELECT 1 FROM workspaces WHERE to_jsonb(workspaces) - 'created_at' <> $1::jsonb LIMIT 1", [seed]);
        if (customized.rowCount) throw new MoveRefused("The PostgreSQL database already holds workspace data (in workspaces). Move into an empty database.");
        if (plan.state === "transfer") {
          native = await prepareNativeMove(options.directory, target, options.objects);
          await native.run(client);
        } else {
          const sdkTables = await client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'collaboration' AND tablename <> 'schema_versions' ORDER BY tablename");
          for (const { tablename } of sdkTables.rows) {
            const name = "collaboration." + quote(tablename);
            await client.query("LOCK TABLE " + name + " IN SHARE ROW EXCLUSIVE MODE");
            if ((await client.query("SELECT 1 FROM " + name + " LIMIT 1")).rowCount) throw new MoveRefused("The PostgreSQL database already holds native collaboration data.");
          }
        }
        await client.query("DELETE FROM workspaces");
        for (const table of workspaceTables) {
          const columns = (source.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string }[]).map((column) => column.name);
          const rows = source.prepare(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(table)}`).raw(true).all() as unknown[][];
          // In batches, so that a large catalog stays within the number of parameters a statement may have.
          const batch = Math.max(1, Math.floor(30_000 / columns.length));
          for (let start = 0; start < rows.length; start += batch) {
            const chunk = rows.slice(start, start + batch);
            const values = chunk.map((_, row) => `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(", ")})`).join(", ");
            await client.query(`INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES ${values}`, chunk.flat());
          }
          const to = (await client.query<{ rows: number }>(`SELECT COUNT(*)::integer AS rows FROM ${quote(table)}`)).rows[0].rows;
          if (rows.length !== to) throw new Error(`${table} has ${rows.length} rows in SQLite and ${to} in PostgreSQL.`);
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
