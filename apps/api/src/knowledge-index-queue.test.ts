import assert from "node:assert/strict";
import { test } from "node:test";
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
  const metrics = await (await fetch(url)).text();
  const completed = [...defaultJobs, ...await jobs("other")].filter(job => job.kind === "knowledge.resource.index" && job.state === "done");
  const queued = completed.reduce((total, job) => total + job.startedAt! - job.createdAt, 0);
  assert.ok(queued > 0);
  assert.ok(metrics.includes(`workspace_module_measure{module="knowledge",measure="index_jobs"} ${completed.length}\n`));
  assert.ok(metrics.includes(`workspace_module_measure{module="knowledge",measure="index_queue_ms"} ${queued}\n`));
  assert.match(metrics, /workspace_module_measure\{module="knowledge",measure="search_calls"\} 1\b/);
});
