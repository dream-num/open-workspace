import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "../sqlite/database.ts";
import { removeTestDirectory } from "./directory.ts";

/** A migrated database owned by the current repository contract test. */
export function openTestDatabase(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const database = openDatabase(directory, workspaceMigrations);
  after(() => {
    database.close();
    removeTestDirectory(directory);
  });
  return database;
}
