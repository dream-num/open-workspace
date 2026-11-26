import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { workspaceMigrations } from "@open-workspace/database/schema";
import { openDatabase } from "@open-workspace/database/sqlite/database";
import { sqliteOutbox, sqliteTasks } from "@open-workspace/database/sqlite/work";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { postgresOutbox, postgresTasks } from "@open-workspace/database/postgres/work";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import type { TaskRepository } from "@open-workspace/server-core/tasks/repository";
import type { OutboxRepository } from "@open-workspace/server-core/events/repository";
import { compose } from "./server.ts";
import { accountsServer } from "./testing.ts";

const owner = { id: "local-user", name: "Local user", kind: "person" as const };
const seed = `
  INSERT INTO automation_flows(id,workspace_id,name,owner,starter_event,starter,steps,enabled,created_at)
  VALUES ('old-flow','default','Old flow','{"id":"local-user","name":"Local user"}','files.file.created',
    '{"event":"files.file.created","where":{"kind":"sheet"}}',
    '[{"capability":"office.document.create","input":{"kind":"doc","name":"{{event.data.name}}"}}]',1,12345);
  INSERT INTO automation_flows(id,workspace_id,name,owner,starter_event,starter,steps,enabled,created_at)
    SELECT 'off-flow',workspace_id,'Disabled flow',owner,starter_event,starter,steps,0,12346 FROM automation_flows WHERE id='old-flow';
  INSERT INTO automation_runs(id,flow_id,workspace_id,event_id,correlation_id,task_id,at)
    VALUES ('prior-run','old-flow','default','prior','prior','prior-task',12345),
      ('deleted-run','deleted-flow','default','old-event','old-event','finished-task',12344),
      ('unknown-run','deleted-flow','default','unknown-event','unknown-event','expired-task',12343);
`;

async function deliveries(tasks: TaskRepository, outbox: OutboxRepository) {
  for (const [id, name] of [["prior", "Already queued"], ["delivery", "${ 1 + 1 }"]]) {
    const event: EventEnvelope = { id, workspace: "default", specversion: "1.0", typeversion: 1, type: "files.file.created",
      source: "/workspaces/default/modules/files", time: new Date().toISOString(), datacontenttype: "application/json", module: "files",
      actorid: owner.id, actorkind: owner.kind, requestid: id, correlationid: id, data: { kind: "sheet", name } };
    await outbox.add(event, Date.now());
    const base = { workspace: "default", priority: "batch" as const, state: "queued" as const, attempts: 0, maxAttempts: 2,
      runAfter: 1, createdAt: 1, actor: owner, scopes: ["read", "write"] as ("read" | "write")[], requestId: id, correlationId: id, cancelRequested: false };
    await tasks.add({ ...base, id: `delivery-${id}`, kind: "workspace.event.deliver", queue: "events", input: { event: id, subscriber: "automation.flows" } });
    if (id === "prior") {
      await tasks.add({ ...base, id: "prior-task", kind: "automation.flow.run", queue: "automation", input: { flow: "old-flow", event: id } });
      await tasks.add({ ...base, id: "finished-task", kind: "automation.flow.run", queue: "automation", state: "done", endedAt: Date.now(), input: { flow: "deleted-flow", event: "old-event" } });
    }
  }
}

for (const engine of ["sqlite", "postgres"] as const) for (const blocked of [false, true]) test(
  `W7 upgrades in ${engine}: ${blocked ? "already queued work respects the current module policy" : "existing tasks and deliveries run once and both API forms agree"}`, async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-w7-"));
  const old = workspaceMigrations.filter((step) => step.id !== 71);
  let url: string | undefined;
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  context.after(async () => { await pg?.stop(); removeTestDirectory(directory); });
  if (pg) {
    url = await pg.database();
    const before = await openPostgres(url, old);
    try {
      await before.pool.query(seed);
      await deliveries(postgresTasks(before), postgresOutbox(before));
    } finally { await before.close(); }
  } else {
    const before = openDatabase(directory, old);
    try { before.exec(seed); await deliveries(sqliteTasks(before), sqliteOutbox(before)); } finally { before.close(); }
  }
  const config = readConfig({ WORKSPACE_DATA: directory, WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: url,
    WORKSPACE_MODULES: "files,office,organization,automation,admin", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process" });
  if (blocked) {
    const stopped = await compose({ ...config, worker: "off" });
    try {
      const answer = await stopped.app.inject({ method: "POST", url: "/workspace-api/capabilities/admin.setting.change",
        payload: { key: "automation.blockedModules", value: ["office"], expectedVersion: 0 } });
      assert.equal(answer.statusCode, 200, answer.body);
    } finally { await stopped.close(); }
  }
  const server = await compose(config);
  try {
    const call = async (id: string, input: object) => {
      const response = await server.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const docs = await call("automation.flow.list", { format: "document" });
    assert.deepEqual(docs.map((flow: {id: string; enabled: boolean}) => [flow.id, flow.enabled]).sort(), [["off-flow", false], ["old-flow", true]]);
    const migrated = docs.find((flow: {id: string}) => flow.id === "old-flow");
    assert.equal(migrated.draftRevision, 12345);
    const checked = await call("automation.flow.verify", { id: migrated.id, revision: migrated.draftRevision });
    assert.ok(!checked.findings.some((finding: {code: string}) => ["document_schema", "document_version"].includes(finding.code)), JSON.stringify(checked.findings));
    assert.deepEqual(migrated.definition.schedule.on.one.with, { type: "files.file.created", data: { kind: "sheet" } });
    assert.deepEqual(migrated.definition.do, [{ step1: { call: "office.document.create:1@default", with: { kind: "doc", name: "{{event.data.name}}" } } }]);
    const historical = await call("automation.run.list", { format: "document", flow: "deleted-flow" });
    assert.deepEqual(historical.map((run: {id: string; actor: {id: string}}) => [run.id, run.actor.id]), [["deleted-run", owner.id]]);
    assert.deepEqual((await call("automation.run.list", { flow: "deleted-flow" })).map((run: {id: string}) => run.id).sort(), ["deleted-run", "unknown-run"]);
    const expected = blocked ? "failed" : "done";
    const until = Date.now() + 15000;
    let history;
    do {
      history = await call("automation.run.list", { format: "document", flow: "old-flow" });
      if (history.length === 2 && history.every((run: {state: string}) => run.state === expected)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < until);
    assert.deepEqual(history.map((run: {state: string}) => run.state), [expected, expected]);
    if (blocked) assert.ok(history.every((run: { error: {code: string} }) => run.error.code === "forbidden"));
    assert.ok(history.some((run: {id: string; task: string}) => run.id === "prior-run" && run.task === "prior-task"));
    const legacy = await call("automation.run.list", { flow: "old-flow" });
    assert.deepEqual(legacy.map((run: {id: string}) => run.id).sort(), history.map((run: {id: string}) => run.id).sort());
    const files = (await server.app.inject({ method: "GET", url: "/workspace-api/files" })).json();
    assert.deepEqual(files.filter((f: {kind: string}) => f.kind === "doc").map((f: {name: string}) => f.name).sort(), blocked ? [] : ["${ 1 + 1 }", "Already queued"].sort());
    await call("automation.flow.update", { id: "old-flow", enabled: false });
    assert.equal((await call("automation.flow.get", { id: "old-flow" })).enabled, false);
  } finally { await server.close(); }
});

test("both create forms obey the organization policy and an administrator may pause a W7 flow owned by someone else", async (context) => {
  const { capability, person } = await accountsServer(context);
  const ada = await person("ada", "member");
  const admin = await person("admin", "admin");
  const oneStep = { name: "Notes", starter: { event: "files.file.created", where: { kind: "folder" } },
    step: { capability: "office.document.create", input: { kind: "doc", name: "Notes" } } };
  const made = await capability("automation.flow.create", oneStep, ada);
  assert.equal(made.status, 200);
  const id = made.body.id;
  assert.equal((await capability("admin.setting.change", { key: "automation.allowFlows", value: false, expectedVersion: 0 }, admin)).status, 200);
  for (const input of [oneStep, { definition: { document: { dsl: "1.0.0", namespace: "default", name: "notes", version: "1.0.0" }, do: [] } }]) {
    assert.equal((await capability("automation.flow.create", input, ada)).status, 403);
  }
  assert.equal((await capability("automation.flow.get", { id }, ada)).body.enabled, true);
  assert.equal((await capability("automation.flow.update", { id, enabled: false }, admin)).status, 200);
  assert.equal((await capability("automation.flow.update", { id, enabled: true }, admin)).status, 403);
  assert.equal((await capability("automation.flow.get", { id }, ada)).body.enabled, false);
  assert.equal((await capability("automation.flow.update", { id, enabled: true }, ada)).status, 200);
  assert.equal((await capability("automation.flow.update", { id, enabled: true }, ada)).status, 200);
  const seen = await capability("workspace.event.list", { types: ["automation.flow.created", "automation.flow.enabled", "automation.flow.disabled"], limit: 100 }, admin);
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.body.events.filter((event: { data: { id: string } }) => event.data.id === id).map((event: {type: string}) => event.type).sort(),
    ["automation.flow.created", "automation.flow.disabled", "automation.flow.enabled", "automation.flow.enabled"]);
});
