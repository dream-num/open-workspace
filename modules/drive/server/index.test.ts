import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor, createRegistry, type ExecutionRecord } from "@open-workspace/server-core/capabilities";
import { readConfig } from "@open-workspace/server-core/config";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { localIdentity } from "@open-workspace/server-core/identity";
import { createContext } from "@open-workspace/server-core/module";
import { files } from "./index.ts";
import { memoryFiles, type MemoryOptions } from "./memory.ts";
import { FILES_REPOSITORY } from "./repository.ts";

/*
 * Drive as a module with another store bound in place of the database's: the contract holds, and what the
 * store cannot do is not offered (AT-32). Calls for different people at once keep apart (AT-31).
 */

async function drive(context: TestContext, options: MemoryOptions = {}, records: ExecutionRecord[] = []) {
  const data = mkdtempSync(join(tmpdir(), "workspace-drive-"));
  const app = fastify();
  const host = await startModules([files], new Bindings().bind(FILES_REPOSITORY, memoryFiles(options)),
    createContext(readConfig({ WORKSPACE_DATA: data }), app, localIdentity));
  context.after(async () => {
    await host.close();
    await app.close();
    rmSync(data, { recursive: true, force: true });
  });
  const registry = createRegistry({ checkOutputs: true, onExecuted: (record) => records.push(record) });
  registry.register(host.started.flatMap(({ running }) => running.capabilities ?? []));
  return registry;
}
const as = (id: string) => contextFor({ user: { id, name: id }, kind: "person", scopes: ["read", "write"] }, "mcp");
const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  assert.fail("it was not refused");
};

test("with another store bound, Drive keeps its contract", async (context) => {
  const registry = await drive(context);
  const made = await registry.execute("drive.folder.create", { name: "Plans" }, as("ada")) as { id: string };
  assert.deepEqual(await registry.execute("drive.file.update", { id: made.id, starred: true }, as("ada")), { ...made, starred: true });
  assert.deepEqual((await registry.execute("drive.file.list", {}, as("ada")) as { id: string }[]).map((file) => file.id), [made.id]);
  assert.deepEqual(await registry.execute("drive.file.list", {}, as("grace")), []);
  assert.equal((await refusal(registry.execute("drive.file.read", { id: "nothing" }, as("ada")))).code, "not_found");
});

test("a store that only reads offers reading and not changing, and says why", async (context) => {
  const registry = await drive(context, { readOnly: true });
  const catalog = await registry.catalog(as("ada"));
  const state = (id: string) => catalog.find((entry) => entry.id === id)?.availability;
  assert.deepEqual(state("drive.file.list"), { state: "ready" });
  assert.deepEqual(state("drive.file.read"), { state: "ready" });
  for (const id of ["drive.folder.create", "drive.file.update", "drive.file.trash", "drive.file.restore", "drive.file.copy"]) {
    assert.deepEqual(state(id), { state: "unsupported", reason: "The store this workspace keeps its files in only reads." }, id);
  }
  assert.deepEqual(await refusal(registry.execute("drive.folder.create", { name: "Plans" }, as("ada"))),
    { code: "unsupported", message: "The store this workspace keeps its files in only reads." });
  assert.deepEqual(await registry.execute("drive.file.list", {}, as("ada")), []);
});

test("calls for different people at the same time keep apart, and each record names its own person", async (context) => {
  const records: ExecutionRecord[] = [];
  // Every call to the store waits a moment, so that the calls run through each other.
  const registry = await drive(context, { pause: () => wait(Math.random() * 3) }, records);
  const people = ["ada", "grace"];
  const askedBy = new Map<string, string>();
  await Promise.all(Array.from({ length: 40 }, (_, index) => {
    const person = people[index % 2];
    const call = as(person);
    askedBy.set(call.requestId, person);
    return registry.execute("drive.folder.create", { name: `${person} ${index}` }, call);
  }));
  for (const person of people) {
    const names = (await registry.execute("drive.file.list", {}, as(person)) as { name: string }[]).map((file) => file.name);
    assert.equal(names.length, 20);
    assert.ok(names.every((name) => name.startsWith(`${person} `)), `${person} sees only their own: ${names.join(", ")}`);
  }
  const made = records.filter((record) => record.capability === "drive.folder.create");
  assert.equal(made.length, 40);
  assert.ok(made.every((record) => record.outcome === "done" && record.actor.id === askedBy.get(record.requestId)));
});
