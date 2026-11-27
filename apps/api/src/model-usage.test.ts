import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer } from "./testing.ts";

test("an administrator pages same-time model calls without omitting or repeating an attempt", async (context) => {
  const { database, person, capability } = await accountsServer(context, { WORKSPACE_MODULES: "organization,admin,models" });
  const admin = await person("ada", "admin");
  for (const id of ["first", "second", "third"]) {
    await database.models.addUsage({
      id, workspace: "default", at: 100, actor: { id: "ada", name: "Ada", kind: "person" }, module: "minutes",
      use: "minutes.summary", connection: "provider", model: "small", operation: "generate",
      outcome: "done", durationMs: 1, requestId: "request", attempt: 0, meter: "service",
    });
  }
  const page = (input: object) => capability("models.usage.list", input, admin);
  const first = await page({ limit: 2 });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.map(({ id }: { id: string }) => id), ["third", "second"]);
  const last = first.body[1];
  const second = await page({ before: last.at, beforeId: last.id, limit: 2 });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.map(({ id }: { id: string }) => id), ["first"]);
  assert.deepEqual((await page({ before: 100 })).body, []);
  assert.equal((await page({ beforeId: "second" })).status, 400);
});
