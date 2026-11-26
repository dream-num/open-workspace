import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestDirectory } from "../testing/directory.ts";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { openWorkspaceDatabase } from "../open.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteOutbox } from "./work.ts";
import { transactionRules } from "../testing/transactions.ts";
import { sqliteAccounts } from "./accounts.ts";
import { sqliteAccess } from "./access.ts";
import { sqliteConfig } from "./config.ts";
import { openDatabase } from "./database.ts";
import { sqliteFiles } from "./files.ts";
import { sqliteOrganization } from "./organization.ts";

/*
 * What the SQLite repositories promise about order and about transactions, whatever a caller waits for in
 * between: the rules both databases keep, and the one connection's turns that only SQLite has.
 */

async function repositories(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "workspace-database-"));
  const database = openDatabase(directory, workspaceMigrations);
  context.after(() => {
    database.close();
    removeTestDirectory(directory);
  });
  return {
    files: sqliteFiles(database), accounts: sqliteAccounts(database), outbox: sqliteOutbox(database),
    access: sqliteAccess(database), organization: sqliteOrganization(database), config: sqliteConfig(database),
  };
}

transactionRules("sqlite", repositories);

const folder = (id: string): WorkspaceFile => ({ id, name: id, kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1 });
const ids = (all: WorkspaceFile[]) => all.map((file) => file.id).sort();

test("sqlite: nothing else reaches the database while a transaction is open", async (context) => {
  const { files } = await repositories(context);
  const seen: string[] = [];
  const transaction = files.atomically(async (store) => {
    await store.put("default", "me", folder("first"));
    await wait(20);
    seen.push(`inside: ${ids(await store.list("default", "me"))}`);
  });
  // Asked for while the transaction waits; answered after it ended, in the order they were asked.
  const write = files.put("default", "me", folder("second")).then(() => seen.push("outside: wrote"));
  const read = files.list("default", "me").then((all) => seen.push(`outside: ${ids(all)}`));
  await Promise.all([transaction, write, read]);
  assert.deepEqual(seen, ["inside: first", "outside: wrote", "outside: first,second"]);
});

test("sqlite: the database answers a ping while it is open, and not once it is closed", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-database-"));
  context.after(() => removeTestDirectory(directory));
  const database = await openWorkspaceDatabase("sqlite", { directory });
  await database.ping();
  await database.close();
  await assert.rejects(database.ping());
});
