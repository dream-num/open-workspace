import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createRequests } from "@open-workspace/server-core/requests";
import type { RequestRepository } from "@open-workspace/server-core/requests/repository";
import { openPostgres } from "../postgres/database.ts";
import { postgresRequests } from "../postgres/work.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { decidersText } from "../schema/work.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteRequests } from "../sqlite/work.ts";
import { removeTestDirectory } from "../testing/directory.ts";
import { startTestPostgres } from "../testing/postgres.ts";

const before = workspaceMigrations.filter(step => step.id < 307);
const ada: ExecutionContext = { workspace: "default", actor: { kind: "person", id: "ada", name: "Ada" }, scopes: [], channel: "http", requestId: "review" };
const seed = ["oversized", "short", "calendar"].map(id => {
  const body = { asker: ada.actor, capability: id === "calendar" ? "calendar.event.create" : "mail.message.send",
    ...(id === "short" && { input: { mailbox: "ada@example.test", to: ["bob@example.test"], text: "Short draft", attachments: [{ content: "NDc=" }] } }) };
  return `INSERT INTO requests (id, workspace_id, kind, state, key, asker_id, body, route, stage, deciders, life_ms, created_at, expires_at)
    VALUES ('${id}', 'default', 'confirmation', 'waiting', '${id}', 'ada', '${JSON.stringify(body)}', '[["person:ada"]]', 0, '${decidersText(["person:ada"])}', 10000, 1, 10001);`;
}).join("\n");

async function verify(repository: RequestRepository) {
  const requests = createRequests({ repository, now: () => 2 });
  assert.equal((await repository.get("calendar"))?.requiresReviewInput, undefined);
  for (const id of ["oversized", "short"]) {
    assert.equal((await repository.get(id))?.requiresReviewInput, true);
    assert.equal((await requests.get(ada, id)).input, undefined);
    await assert.rejects(requests.decide(ada, id, "approve"), { code: "precondition_failed" });
  }
  assert.ok((await requests.list(ada, { role: "decider" })).every(row => row.input === undefined));
  assert.equal((await requests.decide(ada, "oversized", "decline")).state, "declined");
  assert.equal((await requests.decide(ada, "calendar", "approve")).state, "approved");
  requests.registerReviewInput("mail.message.send", ({ text }) => ({ text }));
  assert.deepEqual((await requests.get(ada, "short")).input, { text: "Short draft" });
  assert.equal((await requests.decide(ada, "short", "approve")).state, "approved");
}

test("sqlite: upgraded mail requires its full preview while Mail is disabled", async t => {
  const folder = await mkdtemp(join(tmpdir(), "mail-review-"));
  t.after(() => removeTestDirectory(folder));
  const legacy = openDatabase(folder, before);
  try { legacy.exec(seed); } finally { legacy.close(); }
  const current = openDatabase(folder, workspaceMigrations);
  try { await verify(sqliteRequests(current)); } finally { current.close(); }
});

test("postgres: upgraded mail requires its full preview while Mail is disabled", async t => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const url = await pg.database();
  const legacy = await openPostgres(url, before);
  try { await legacy.pool.query(seed); } finally { await legacy.close(); }
  const current = await openPostgres(url, workspaceMigrations);
  try { await verify(postgresRequests(current)); } finally { await current.close(); }
});
