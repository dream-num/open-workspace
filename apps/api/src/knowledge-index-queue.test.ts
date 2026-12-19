import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { fileRef } from "@open-workspace/core/files";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": live indexing in two organizations gets the next slots ahead of a large backfill", async t => {
  let events!: Events, tasks!: Tasks;
  const probe: ServerModule = {
    manifest: { id: "indexfixture", version: "1.0.0", platform: 1, testing: true, requires: [TASKS, EVENTS] },
    start(_host, services) { tasks = services.get(TASKS); events = services.get(EVENTS); return {}; },
  };
  let clock = Date.now();
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,files,drive,knowledge,indexfixture",
    WORKSPACE_METRICS: "127.0.0.1:0", WORKSPACE_WORKER: "off", ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) },
  [...installed, probe], { taskClock: () => clock }).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(pg.stop);
  await app.organization("other", "Other");
  const member = await app.person("ada", "member"), other = await app.person("bob", "member", "other");
  for (let i = 0; i < 40; i++) await app.database.files.put("default", "ada", {
    id: "archive-" + i, name: "Archive " + i, kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1,
  });
  await app.server.app.ready();
  await tasks.tick();
  await tasks.idle();
  const jobs = (workspace: string) => app.database.work.tasks.list({ workspace, queue: "knowledge.index", limit: 100 });
  const batch = (await jobs("default")).filter(job => job.kind === "knowledge.resource.index" && job.priority === "batch");
  assert.equal(batch.length, 32);
  assert.ok(batch.every(job => job.state === "queued"));
  const first = await app.capability("drive.folder.create", { name: "LiveIndexOne" }, member);
  const second = await app.capability("drive.folder.create", { name: "LiveIndexTwo" }, other);
  assert.deepEqual([first.status, second.status], [200, 200]);
  clock += 100;
  await events.dispatch();
  const urgent = async (workspace: string, id: string) => (await jobs(workspace)).find(job =>
    job.kind === "knowledge.resource.index" && (job.input as { id?: string }).id === id && job.priority === "interactive");
  // The real outbox delivery is itself a W14 task. One older resource may enter service during delivery.
  await tasks.tick();
  await tasks.idle();
  assert.ok(await urgent("default", first.body.id));
  assert.ok(await urgent("other", second.body.id));
  clock += 100;
  await tasks.tick();
  await tasks.idle();
  assert.equal((await urgent("default", first.body.id))?.state, "done");
  assert.equal((await urgent("other", second.body.id))?.state, "done");
  const defaultJobs = await jobs("default");
  assert.ok(defaultJobs.filter(job => batch.some(prior => prior.id === job.id) && job.state === "queued").length >= batch.length - 2);
  const found = await app.capability("knowledge.search", { query: "LiveIndexTwo", ranking: "keyword" }, other);
  assert.equal(found.body.passages[0].resource.id, second.body.id);
  const url = (await app.server.notes()).map(note => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean);
  assert.ok(url);
  // The two live jobs may have used their slots immediately. Let one waiting backfill job finish to measure its delay.
  clock += 100;
  await tasks.tick();
  await tasks.idle();
  const metrics = await (await fetch(url)).text();
  const completed = [...await jobs("default"), ...await jobs("other")].filter(job => job.kind === "knowledge.resource.index" && job.state === "done");
  const queued = completed.reduce((total, job) => total + job.startedAt! - job.createdAt, 0);
  assert.ok(queued > 0);
  assert.ok(metrics.includes(`workspace_module_measure{module="knowledge",measure="index_jobs"} ${completed.length}\n`));
  assert.ok(metrics.includes(`workspace_module_measure{module="knowledge",measure="index_queue_ms"} ${queued}\n`));
  assert.match(metrics, /workspace_module_measure\{module="knowledge",measure="search_calls"\} 1\b/);
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a retryable outage outlasting the index budget recovers from the current source", async t => {
  let tasks!: Tasks, clock = Date.now(), unavailable = true;
  const type = "indexfixture.document";
  const probe: ServerModule = {
    manifest: { id: "indexfixture", version: "1.0.0", platform: 1, testing: true, requires: [TASKS, PASSAGE_SOURCES] },
    start(_host, services) {
      tasks = services.get(TASKS);
      services.get(PASSAGE_SOURCES).register(type, {
        module: "indexfixture", events: [], existing: async () => ({ resources: [] }), affected: async () => [],
        async read(resource) {
          if (resource.id === "permanent") throw new WorkspaceError("forbidden", "Access was withdrawn.");
          if (unavailable) throw new WorkspaceError("unavailable", "Waiting for upgraded readers.", { retryable: true, retryAfter: 30 });
          return { resource, revision: "2", updatedAt: clock, places: [],
            passages: [{ key: "body", anchor: { kind: "file" }, language: "en", text: "Recoveredword" }] };
        },
        readableRevisions: async (_context, resources) => resources.map(() => "2"),
      });
      return {};
    },
  };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,knowledge,indexfixture",
    WORKSPACE_WORKER: "off", ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) },
  [...installed, probe], { taskClock: () => clock }).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(pg.stop);
  const reader = await site.person("ada", "member");
  await site.server.app.ready();
  const enqueue = (id: string) => tasks.enqueue("knowledge.resource.index", { workspace: "default", type, id },
    { workspace: "default", actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: id },
    { idempotencyKey: id, priority: "interactive" });
  const job = await enqueue("recover");
  for (let i = 1; i <= 6; i++) {
    await tasks.tick();
    await tasks.idle();
    const waiting = await tasks.get(job.id);
    assert.equal(waiting?.state, "waiting");
    assert.equal(waiting?.runAfter, clock + 30_000);
    clock += 30_000;
  }
  unavailable = false;
  await tasks.tick();
  await tasks.idle();
  assert.equal((await tasks.get(job.id))?.state, "done");
  const result = await site.capability("knowledge.search", { query: "Recoveredword", type, ranking: "keyword" }, reader);
  assert.equal(result.status, 200);
  assert.equal(result.body.passages[0]?.resource.id, "recover");
  const denied = await enqueue("permanent");
  await tasks.tick();
  await tasks.idle();
  assert.equal((await tasks.get(denied.id))?.state, "failed");
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an upgrade withdraws legacy passages and rebuilds an unchanged sheet once", async t => {
  let tasks!: Tasks;
  const probe: ServerModule = {
    manifest: { id: "indexfixture", version: "1.0.0", platform: 1, testing: true, requires: [TASKS] },
    start(_host, services) { tasks = services.get(TASKS); return {}; },
  };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const env = { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge,indexfixture",
    WORKSPACE_WORKER: "off", ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) };
  const site = await accountsServer(t, env, [...installed, probe]).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(pg.stop);
  const ada = await site.person("ada", "owner");
  const file = { id: "old-sheet", kind: "sheet", name: "Unchanged archive", parentId: null, createdAt: 1, modifiedAt: 1 };
  const resource = fileRef("default", file.id), store = site.database.knowledge;
  await site.database.files.put("default", "ada", file);
  await site.database.files.putContent("default", file.id, { kind: "snapshot", body: JSON.stringify({
    id: file.id, sheetOrder: ["open", "hidden"], sheets: {
      open: { cellData: { 0: { 0: { v: "Cedarpublic" } } } }, hidden: { hidden: 1, cellData: { 0: { 0: { v: "Cedarhidden" } } } },
    },
  }) });
  const revision = createHash("sha256").update(JSON.stringify(["sheet", file.name, 1, []])).digest("hex");
  const id = "a".repeat(64);
  await store.replace(resource, await store.begin(resource), { module: "drive", resource, places: [], revision, updatedAt: 1,
    passages: [{ passage: { id, resource, revision, updatedAt: 1, text: "Cedarhidden", language: "en",
      anchor: { kind: "cell", sheetId: "hidden", row: 0, column: 0 } }, words: ["cedarhidden"] }] });
  const jobs = site.database.work.tasks;
  for (const [kind, key] of [
    ["knowledge.source.backfill", ["knowledge.backfill.v1", resource.type, "install", null]],
    ["knowledge.resource.index", ["knowledge.backfill.resource", "install", resource]],
  ] as const) {
    await jobs.add({ id: kind, workspace: "default", kind, queue: "knowledge.index", input: {}, state: "done", priority: "batch",
      attempts: 1, maxAttempts: 3, runAfter: 1, actor: SYSTEM_ACTOR, scopes: ["read"], requestId: kind, correlationId: kind,
      cancelRequested: false, createdAt: 1, endedAt: 2, idempotencyKey: JSON.stringify(key) });
  }
  // A first HTTP request runs the new install hook with the worker paused.
  assert.equal((await site.capability("knowledge.passage.get", { id }, ada)).status, 404);
  const search = async (query: string) => {
    const result = await site.capability("knowledge.search", { query, ranking: "keyword" }, ada);
    assert.equal(result.status, 200); return result.body.passages;
  };
  assert.deepEqual(await search("Cedarhidden"), []);
  for (let tick = 0; tick < 6 && !(await search("Cedarpublic")).length; tick++) { await tasks.tick(); await tasks.idle(); }
  const [hit] = await search("Cedarpublic");
  assert.deepEqual(hit?.anchor, { kind: "cell", sheetId: "open", row: 0, column: 0, quote: { exact: "Cedarpublic" } });
  assert.notEqual(hit.revision, revision);
  assert.deepEqual(await search("Cedarhidden"), []);
  await t.test("a second server sees the completed upgrade", async next => {
    const restarted = await accountsServer(next, { ...env, WORKSPACE_DATA: site.data }, [...installed, probe]);
    await restarted.server.app.ready();
  });
  const completed = (await jobs.list({ workspace: "default", queue: "knowledge.index", limit: 50 }))
    .filter(job => job.kind === "knowledge.source.backfill" || job.kind === "knowledge.resource.index");
  assert.equal(completed.length, 4, "a second start keeps the completed legacy and current jobs exactly once");
  assert.ok(completed.every(job => job.state === "done"));
});

test("a full import queue defers startup backfill until the worker can admit it", async t => {
  let tasks!: Tasks;
  const probe: ServerModule = {
    manifest: { id: "indexfixture", version: "1.0.0", platform: 1, testing: true, requires: [TASKS] },
    start(_host, services) { tasks = services.get(TASKS); return {}; },
  };
  const site = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,files,drive,knowledge,indexfixture", WORKSPACE_WORKER: "off",
  }, [...installed, probe]);
  await site.person("ada", "member");
  await site.database.files.put("default", "ada", {
    id: "imported", name: "Imported", kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1,
  });
  const jobs = site.database.work.tasks;
  for (let i = 0; i < 1000; i++) {
    const id = "import-" + i;
    await jobs.add({ id, workspace: "default", kind: "knowledge.resource.index", queue: "knowledge.index",
      input: fileRef("default", id), state: "queued", priority: "batch", attempts: 0, maxAttempts: 3,
      runAfter: Date.now() + 60_000, actor: SYSTEM_ACTOR, scopes: ["read"], requestId: id,
      correlationId: id, cancelRequested: false, createdAt: 1 });
  }
  await site.server.app.ready();
  const waiting = (await jobs.list({ workspace: "default", queue: "knowledge.search-sync", limit: 10 }))
    .filter(job => job.kind === "knowledge.source.resume");
  assert.equal(waiting.length, 1);
  await tasks.cancel("import-0");
  await tasks.tick();
  await tasks.idle();
  assert.equal((await tasks.get(waiting[0].id))?.state, "done");
  const admitted = await jobs.list({ workspace: "default", queue: "knowledge.index", limit: 1100 });
  assert.equal(admitted.filter(job => job.kind === "knowledge.source.backfill").length, 1);
});
