import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { accountsMigrations, sqliteAccounts } from "./accounts.ts";
import { openDatabase } from "./database.ts";
import { filesMigrations, sqliteFiles } from "./files.ts";

/*
 * What the SQLite repositories promise about order and about transactions, whatever a caller waits for in
 * between. The rules of each repository are tested through the modules; this is about the turns in database.ts.
 */

function repositories(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "workspace-database-"));
  const database = openDatabase(directory, [...filesMigrations, ...accountsMigrations]);
  context.after(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { files: sqliteFiles(database), accounts: sqliteAccounts(database) };
}

const folder = (id: string): WorkspaceFile => ({ id, name: id, kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1 });
const ids = (all: WorkspaceFile[]) => all.map((file) => file.id).sort();

test("a transaction keeps what it stored only when it ends well", async (context) => {
  const { files } = repositories(context);
  await files.atomically((store) => store.put("me", folder("kept")));
  await assert.rejects(files.atomically(async (store) => {
    await store.put("me", folder("dropped"));
    throw new Error("changed my mind");
  }), /changed my mind/);
  assert.deepEqual(ids(await files.list("me")), ["kept"]);
});

test("nothing else reaches the database while a transaction is open", async (context) => {
  const { files } = repositories(context);
  const seen: string[] = [];
  const transaction = files.atomically(async (store) => {
    await store.put("me", folder("first"));
    await wait(20);
    seen.push(`inside: ${ids(await store.list("me"))}`);
  });
  // Asked for while the transaction waits; answered after it ended, in the order they were asked.
  const write = files.put("me", folder("second")).then(() => seen.push("outside: wrote"));
  const read = files.list("me").then((all) => seen.push(`outside: ${ids(all)}`));
  await Promise.all([transaction, write, read]);
  assert.deepEqual(seen, ["inside: first", "outside: wrote", "outside: first,second"]);
});

test("inside a transaction, the repository outside it refuses to work", async (context) => {
  const { files, accounts } = repositories(context);
  const refusal = /use the repository it hands over/;
  await assert.rejects(files.atomically(async (store) => {
    await store.put("me", folder("dropped"));
    await files.list("me");
  }), refusal);
  // Another module's repository in the same database would wait for this transaction just the same.
  await assert.rejects(files.atomically(() => accounts.countUsers()), refusal);
  // The refusal ended the transaction, and the database goes on answering.
  assert.deepEqual(await files.list("me"), []);
});

test("a transaction asked for inside a transaction is part of it", async (context) => {
  const { files } = repositories(context);
  await assert.rejects(files.atomically(async (store) => {
    await store.atomically((inner) => inner.put("me", folder("dropped")));
    throw new Error("the outer one fails");
  }), /the outer one fails/);
  assert.deepEqual(await files.list("me"), []);
});

test("the repository of a transaction stops working when the transaction ends", async (context) => {
  const { files } = repositories(context);
  const kept = await files.atomically(async (store) => store);
  await assert.rejects(kept.list("me"), /a transaction that has ended/);
  await assert.rejects(kept.atomically((store) => store.list("me")), /a transaction that has ended/);
});

test("a sign-in attempt is handed out once", async (context) => {
  const { accounts } = repositories(context);
  await accounts.putAttempt({ state: "state", method: "oidc", memo: "", returnTo: "", createdAt: 1 });
  const [first, second] = await Promise.all([accounts.takeAttempt("state"), accounts.takeAttempt("state")]);
  assert.equal(first?.state, "state");
  assert.equal(second, undefined);
});
