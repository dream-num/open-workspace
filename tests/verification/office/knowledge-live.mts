import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { KnowledgePassage } from "../../../platform/core/src/knowledge.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { installed } from "../../../apps/api/src/server.ts";
import { COLLABORATION, type Collaboration } from "../../../modules/office/server/collaboration.ts";
import type { Caller } from "../../../platform/server-core/src/documents.ts";
import type { ServerModule } from "../../../platform/server-core/src/module.ts";
import { accountsServer } from "../../../apps/api/src/testing.ts";

const p95 = (values: number[]) => Math.ceil(values.toSorted((a, b) => a - b)[Math.ceil(values.length * .95) - 1]);

// Unlike the static ranking benchmark, leave outbox dispatch, the embedded worker and access checks on.
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": search follows live sheet edits, comments and a revoked share", async t => {
  let collaboration!: Collaboration;
  const probe: ServerModule = {
    manifest: { id: "liveprobe", version: "0.0.1", platform: 1, requires: [COLLABORATION], testing: true },
    start(_context, services) { collaboration = services.get(COLLABORATION); return {}; },
  };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge,liveprobe",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, probe])
    .finally(() => { if (pg) t.after(pg.stop); });
  const owner = await site.person("ada", "owner"), reader = await site.person("bob", "member");
  const program = (await site.app("Reader", reader, "read")).headers;
  async function call(name: string, input: object) {
    const result = await site.capability(name, input, owner);
    assert.equal(result.status, 200, name + " " + JSON.stringify(result.body));
    return result.body;
  }
  const { id } = await call("office.document.create", { kind: "sheet", name: "Forecast" });
  await call("office.sheet.write", { id, sheet: "Forecast", cell: "A1", rows: [["Initialword"]] });
  const queryMs: number[] = [], cells: number[] = [], comments: number[] = [];
  const search = async (query: string, who = owner): Promise<KnowledgePassage[]> => {
    const start = performance.now();
    const result = await site.capability("knowledge.search", { query, type: "drive.file", ranking: "keyword" }, who);
    queryMs.push(performance.now() - start);
    assert.equal(result.status, 200);
    return result.body.passages;
  };
  const jobs = async () => (await site.database.work.tasks.list({ workspace: "default", queue: "knowledge.index", limit: 500 }))
    .filter(job => job.kind === "knowledge.resource.index" && (job.input as { id: string }).id === id);
  async function find(query: string, kind: "cell" | "comment") {
    const deadline = performance.now() + 30_000;
    for (;;) {
      const hit = (await search(query)).find(hit => hit.resource.id === id && hit.anchor.kind === kind);
      if (hit) return hit;
      if (performance.now() > deadline) {
        const tail = (await jobs()).slice(0, 5).map(({ state, input, error, attempts, createdAt, startedAt }) => ({ state, input, error, attempts, createdAt, startedAt }));
        const checkpoint = await site.database.knowledge.checkpoint({ workspace: "default", type: "drive.file", id });
        assert.fail("Missing " + query + " " + JSON.stringify({ checkpoint, tail }));
      }
      await wait(40);
    }
  }
  const first = await find("Initialword", "cell");
  assert.ok(first.anchor.kind === "cell");
  const sheet = first.anchor.sheetId;
  const caller: Caller = { workspace: "default", user: "ada", context: { workspace: "default", actor: { kind: "person", id: "ada", name: "Ada" },
    channel: "page", scopes: ["read", "write"], requestId: "live-edit" } };
  const subject = { kind: "user", id: "bob" };
  await call("drive.access.grant", { id, subject, role: "viewer" });
  const before = (await jobs()).length;
  let { revision } = await collaboration.open(caller, id);
  for (let burst = 0; burst < 10; burst++) {
    const previous = burst ? "Forecastvalue" + (burst * 8 - 1) : "Initialword";
    let current = "", saved = 0;
    for (let edit = 0; edit < 8; edit++) {
      current = "Forecastvalue" + (burst * 8 + edit);
      const write = collaboration.submit(caller, id, [{
        id: "sheet.mutation.set-range-values", params: { unitId: id, subUnitId: sheet, cellValue: { 0: { 0: { v: current, t: 1 } } } },
      }], revision).then(head => { saved = performance.now(); return head; });
      [revision] = await Promise.all([write, search(previous, reader)]);
    }
    const hit = await find(current, "cell");
    cells.push(performance.now() - saved);
    assert.equal(hit.id, first.id);
    assert.deepEqual(await search(previous), []);
    const text = "Reviewednote" + burst;
    const { commentId } = await call("office.comment.add", { id, cell: "B" + (burst + 1), text });
    const added = performance.now();
    const note = await find(text, "comment");
    comments.push(performance.now() - added);
    assert.ok(note.anchor.kind === "comment" && note.anchor.commentId === commentId);
    assert.equal((await search(text, program))[0]?.id, note.id);
    await call("drive.access.revoke", { id, subject });
    assert.deepEqual(await search(text, program), []);
    assert.deepEqual(await search(current, reader), []);
    assert.deepEqual(await search(current, program), []);
    assert.equal((await site.capability("knowledge.passage.get", { id: note.id }, program)).status, 404);
    await call("drive.access.grant", { id, subject, role: "viewer" });
  }
  await t.waitFor(async () => {
    const events = await site.database.work.tasks.list({ workspace: "default", queue: "events", limit: 500 });
    const deliveries = events.filter(job => job.kind === "office.commit.deliver" ||
      (job.input as { subscriber?: string }).subscriber === "knowledge.index");
    assert.ok(deliveries.every(job => job.state === "done"), "An Office change has not reached the index queue");
    assert.ok((await jobs()).every(job => job.state === "done"), "An index job did not complete");
  }, { timeout: 30_000 });
  t.diagnostic(JSON.stringify({ engine, writes: 80, comments: comments.length, jobs: (await jobs()).length - before,
    queries: queryMs.length, searchP95: p95(queryMs), lastEditP95: p95(cells), commentP95: p95(comments) }));
});
