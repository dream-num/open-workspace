import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { platformSteps, setupCapabilities } from "@open-workspace/core/setup";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const { database, exchange } of [
  { database: "sqlite", exchange: true }, { database: "postgres", exchange: false }, { database: "sqlite", exchange: false },
] as const) test(`${database}, collaboration ${exchange ? "on" : "off"}: a setup change refreshes every private enrolled checklist (SUT-10)`, {
  skip: database === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false,
}, async t => {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const server = await accountsServer(t, { WORKSPACE_MODULES: `admin,organization,authorization,files,drive,office,models${exchange ? ",exchange" : ""}`,
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
  const ada = await server.person("ada", "owner", "default", 600_000);
  const grace = await server.person("grace", "admin", "default", 600_000);
  const ok = async (name: string, input: object, who = ada) => {
    const answer = await server.capability(name, input, who);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const first = await ok("drive.samples.ensure", {}), second = await ok("drive.samples.ensure", {}, grace);
  assert.notEqual(first.checklist, second.checklist);
  const step = (await ok(setupCapabilities.get.id, {})).steps.find((entry: { id: string }) => entry.id === platformSteps.features);
  assert.equal(step.state, "todo");
  const state = async (id: string, who = ada) => {
    const sheet = await ok("office.sheet.read", { id }, who);
    return sheet.values.find((row: unknown[]) => row[0] === step.title)?.[1];
  };
  const eventually = async (id: string, expected: string | undefined, who = ada) => {
    for (let tries = 0; tries < 20; tries++) {
      if (await state(id, who) === expected) return;
      await wait(80);
    }
    const tasks = await server.database.work.tasks.list({ workspace: "default", limit: 25 });
    const failures = tasks.filter(task => task.kind.startsWith("office.checklist")).map(({ kind, state, error }) => ({ kind, state, error }));
    assert.fail(`Setup state was not ${String(expected)}. Tasks: ${JSON.stringify(failures)}`);
  };
  await ok("office.sheet.write", { id: first.checklist, cell: "G9", rows: [["notes outside the checklist"]] });
  await ok(setupCapabilities.defer.id, { step: step.id });
  await eventually(first.checklist, "later");
  await eventually(second.checklist, "later", grace);
  await ok("drive.access.grant", { id: second.checklist, subject: { kind: "members" }, role: "viewer" }, grace);
  await ok(setupCapabilities.dismiss.id, { step: step.id });
  await eventually(first.checklist, undefined);
  await ok("drive.samples.ensure", {}, grace);
  assert.equal(await state(second.checklist, grace), "later", "reopen must not update the now-shared sheet");
  await ok(setupCapabilities.reopen.id, { step: step.id });
  const reopened = await ok("drive.samples.ensure", {});
  assert.deepEqual(reopened, first);
  assert.equal(await state(first.checklist), "todo");
  const read = await server.mcp("tools/call", { name: "office_sheet_read", arguments: { id: first.checklist, range: "G9" } }, ada);
  assert.ok(!read.body.result?.isError, JSON.stringify(read.body));
  assert.deepEqual(JSON.parse(read.body.result.content[0].text).values, [["notes outside the checklist"]]);
  assert.equal((await ok("drive.file.list", {})).filter((file: { id: string }) => file.id === first.checklist).length, 1);
});
