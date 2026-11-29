import { existsSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import Database from "libsql";
import { workspaceMigrations, workspaceTables } from "../schema/index.ts";
import { openPostgres } from "../postgres/database.ts";

/*
 * Moves an installation from SQLite to PostgreSQL (decision 0004): the workspace's tables, from the data
 * directory's workspace.sqlite into an empty PostgreSQL database, in one transaction, and then counts the rows on
 * both sides. The source is only read. Uploaded bytes stay where they are, in the data directory, which the server
 * keeps using on PostgreSQL.
 *
 * Every populated native Office store needs a lossless SDK transfer. Only an absent or empty initialized
 * Office database can accompany the workspace table copy on this release.
 *
 *   WORKSPACE_DATA=.data WORKSPACE_DATABASE_URL=postgres://… pnpm db:move
 */

export interface MoveReport { tables: { table: string; rows: number }[] }

export class MoveRefused extends Error {}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Both conversion entry points check the same native store before writing to any destination. */
export function collaborationMoveProblem(directory: string): string | undefined {
  const filename = resolve(directory, "collaboration.sqlite");
  let sdk: DatabaseSync | undefined;
  try {
    if (!lstatSync(filename, { throwIfNoEntry: false })) return;
    sdk = new DatabaseSync(filename, { readOnly: true });
    // Discover and inspect the tables in one SQLite read snapshot. A new SDK table with data also blocks conversion.
    sdk.exec("BEGIN");
    const tables = sdk.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name <> 'collaboration_schema_versions' ORDER BY name").all();
    if (tables.some(table => table.name === "collaboration_units")) {
      const units = sdk.prepare("SELECT COUNT(*) AS units FROM collaboration_units").get()?.units;
      if (units) return `The Univer Server SDK keeps ${units} collaborative document${units === 1 ? "" : "s"} here, which this command cannot move yet. Keep this installation on SQLite with a verified backup.`;
    }
    for (const table of tables) {
      if (table.name !== "collaboration_units" && sdk.prepare(`SELECT 1 FROM ${quote(String(table.name))} LIMIT 1`).get()) {
        return "The local Office collaboration store contains SDK data that cannot be moved to PostgreSQL. Keep this installation on SQLite with a verified backup.";
      }
    }
  } catch {
    return "The local Office collaboration store could not be inspected. Verify the SQLite backup before converting this installation.";
  } finally {
    sdk?.close();
  }
}

export async function moveToPostgres(options: { directory: string; url: string }): Promise<MoveReport> {
  const filename = resolve(options.directory, "workspace.sqlite");
  if (!existsSync(filename)) throw new MoveRefused(`There is no workspace.sqlite in ${options.directory}: set WORKSPACE_DATA to the data directory of the installation to move.`);
  const source = new Database(filename, { readonly: true });
  try {
    // The source has to be at the schema this release writes, so that its columns are the target's.
    const applied = (source.prepare("SELECT id FROM schema_migrations ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    const expected = workspaceMigrations.map((step) => step.id).sort((left, right) => left - right);
    if (applied.join() !== expected.join()) {
      throw new MoveRefused("The SQLite database is not at this release's schema. Start the server of this release on it once, stop it, and move again.");
    }
    const problem = collaborationMoveProblem(options.directory);
    if (problem) throw new MoveRefused(problem);

    const target = await openPostgres(options.url, workspaceMigrations, { max: 1 });
    try {
      const client = await target.pool.connect();
      try {
        await client.query("BEGIN");
        // The schema's steps make the first organization in every new database, and the one moved in takes its place.
        for (const table of workspaceTables.filter((name) => name !== "workspaces")) {
          const { rows } = await client.query<{ any: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${quote(table)}) AS any`);
          if (rows[0].any) throw new MoveRefused(`The PostgreSQL database already holds workspace data (in ${table}). Move into an empty database.`);
        }
        const seeded = (await client.query<{ id: string }>("SELECT id FROM workspaces")).rows.map((row) => row.id);
        if (seeded.some((id) => id !== "default")) throw new MoveRefused("The PostgreSQL database already holds workspace data (in workspaces). Move into an empty database.");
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
        }
        // A history's numbers go on from the last one copied.
        await client.query("SELECT setval(pg_get_serial_sequence('config_history', 'id'), GREATEST((SELECT MAX(id) FROM config_history), 1))");
        for (const table of ["outbox", "audit_log", "subscription_deliveries"]) {
          await client.query(`SELECT setval(pg_get_serial_sequence('${table}', 'seq'), GREATEST((SELECT MAX(seq) FROM ${table}), 1))`);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      // Counted again on both sides once the move is kept.
      const tables: MoveReport["tables"] = [];
      for (const table of workspaceTables) {
        const from = (source.prepare(`SELECT COUNT(*) AS rows FROM ${quote(table)}`).get() as { rows: number }).rows;
        const to = (await target.pool.query<{ rows: number }>(`SELECT COUNT(*)::integer AS rows FROM ${quote(table)}`)).rows[0].rows;
        if (from !== to) throw new Error(`${table} has ${from} rows in SQLite and ${to} in PostgreSQL after the move.`);
        tables.push({ table, rows: to });
      }
      return { tables };
    } finally {
      await target.close();
    }
  } finally {
    source.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.env.WORKSPACE_DATABASE_URL?.trim();
  const directory = resolve(process.env.WORKSPACE_DATA ?? ".data");
  if (!url) {
    console.error("Set WORKSPACE_DATABASE_URL to the empty PostgreSQL database to move into.");
    process.exit(1);
  }
  try {
    console.log(`Moving the workspace data in ${directory} to PostgreSQL. The server should be stopped.`);
    const report = await moveToPostgres({ directory, url });
    for (const { table, rows } of report.tables) console.log(`  ${table}: ${rows}`);
    console.log("Done. Start the server with WORKSPACE_DATABASE=postgres, the same WORKSPACE_DATABASE_URL and the same WORKSPACE_DATA, which keeps the uploaded files.");
  } catch (error) {
    // The address may hold a password, so only the reason is printed.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
