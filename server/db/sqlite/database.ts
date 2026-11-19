import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import Database from "libsql";

/*
 * The workspace's own SQLite database: .data/workspace.sqlite, next to the Univer Server SDK's file and apart
 * from it, because the SDK creates, upgrades and backs up its own. The driver is the one the SDK brings.
 *
 * The schema changes only through the numbered steps in `migrations`: each runs once, in order, and a step
 * that has shipped is never edited. A module adds its tables by adding steps to the list its file exports.
 */
export interface Migration { id: number; name: string; sql: string }

export function openDatabase(directory: string, migrations: Migration[]) {
  mkdirSync(directory, { recursive: true });
  const database = new Database(resolve(directory, "workspace.sqlite"));
  // Readers do not wait for the one writer, and a write survives a crash.
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  const applied = new Set((database.prepare("SELECT id FROM schema_migrations").all() as { id: number }[]).map((row) => row.id));
  const record = database.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)");
  for (const step of [...migrations].sort((left, right) => left.id - right.id)) {
    if (applied.has(step.id)) continue;
    database.transaction(() => { database.exec(step.sql); record.run(step.id, step.name, Date.now()); })();
  }
  return database;
}

export type SqliteDatabase = ReturnType<typeof openDatabase>;
