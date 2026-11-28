import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { platformSteps, setupCapabilities } from "@open-workspace/core/setup";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { FIRST_DAY_FILES, type FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Token } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

for (const { database, exchange } of [
  { database: "sqlite", exchange: true }, { database: "postgres", exchange: false },
  { database: "sqlite", exchange: false }, { database: "postgres", exchange: true },
] as const) test(`${database}, collaboration ${exchange ? "on" : "off"}: a setup change respects each enrolled checklist’s update mode and privacy (SUT-10)`, {
  skip: database === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false,
}, async t => {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  let pause: ((id: string) => Promise<void>) | undefined;
  const modules = installed.map(module => module.manifest.id !== "office" ? module : {
    ...module, start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
      const files = services.find(FIRST_DAY_FILES)!;
      const projected: FirstDayFiles = { ...files, async withPrivateChecklist(caller, id, commit) {
        await pause?.(id);
        return files.withPrivateChecklist(caller, id, commit);
      } };
      return module.start(host, { ...services, find<T>(token: Token<T>) {
        return token.key === FIRST_DAY_FILES.key ? projected as T : services.find(token);
      } });
    },
  });
  const server = await accountsServer(t, { WORKSPACE_MODULES: `admin,organization,authorization,files,drive,office,models${exchange ? ",exchange" : ""}`,
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) }, modules);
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
  if (database === "postgres" && exchange) {
    assert.equal(first.checklistUpdates, "snapshot");
    assert.equal(first.setupAvailable, true);
    const reader = await server.app("Read the first-day files", ada, { scope: "read", items: [
      { type: "open_workspace_grant", actions: ["read", "reach"], resource: { kind: "drive.file" } },
    ] });
    const delegated = await server.mcp("tools/call", { name: "drive_samples_get", arguments: {} }, reader.headers);
    assert.deepEqual(JSON.parse(delegated.body.result.content[0].text), { state: "active", guide: first.guide, checklist: first.checklist, checklistUpdates: "paused" });
    const response = await server.mcp("tools/call", { name: "drive_samples_get", arguments: {} }, ada);
    assert.deepEqual(JSON.parse(response.body.result.content[0].text), { state: "active", guide: first.guide, checklist: first.checklist, checklistUpdates: "paused" });
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
    const authorized = await server.mcp("tools/call", { name: "drive_samples_get", arguments: {} }, ada);
    assert.deepEqual(JSON.parse(authorized.body.result.content[0].text), first);
    assert.deepEqual(await ok("drive.samples.ensure", {}), first);
    assert.equal(await state(first.checklist), "todo");
    await ok("drive.access.grant", { id: second.checklist, subject: { kind: "members" }, role: "viewer" }, grace);
    await ok(setupCapabilities.dismiss.id, { step: step.id });
    assert.deepEqual(await ok("drive.samples.ensure", {}, grace), { ...second, checklistUpdates: "paused", setupAvailable: true });
    assert.equal(await state(second.checklist, grace), "todo");
    assert.equal((await server.database.work.tasks.list({ workspace: "default", limit: 100 })).some(task => task.kind.startsWith("office.checklist.")), false);
    await ok("drive.admin.file.transfer", { id: first.checklist, to: "grace" });
    assert.deepEqual(await ok("drive.samples.get", {}), { state: "active", guide: first.guide });
    return;
  }
  assert.equal(first.checklistUpdates, undefined);
  await eventually(first.checklist, "later");
  await eventually(second.checklist, "later", grace);
  const beforeCommit = (file: string) => {
    let reached!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { resume = resolve; });
    let checks = 0;
    pause = async id => {
      if (id !== file || ++checks !== 2) return;
      // The new native cells exist in memory; the final check has not acquired its lock yet.
      reached();
      await held;
    };
    return { entered: Promise.race([entered, wait(30_000, null, { ref: false }).then(() => assert.fail("The native write never reached its final fence."))]), resume };
  };
  const sharing = beforeCommit(second.checklist);
  await ok(setupCapabilities.dismiss.id, { step: step.id });
  try {
    await sharing.entered;
    await ok("drive.access.grant", { id: second.checklist, subject: { kind: "members" }, role: "viewer" }, grace);
  } finally { sharing.resume(); }
  await eventually(first.checklist, undefined);
  assert.deepEqual(await ok("drive.samples.ensure", {}, grace), { ...second, checklistUpdates: "paused", setupAvailable: true });
  assert.equal(await state(second.checklist, grace), "later", "reopen must not update the now-shared sheet");
  const losingAuthority = beforeCommit(first.checklist);
  await ok(setupCapabilities.reopen.id, { step: step.id });
  try {
    await losingAuthority.entered;
    await server.database.organization.atomically(store => store.putMember("default", "ada", "member", "active", "test", Date.now()));
    await ok(setupCapabilities.defer.id, { step: step.id }, grace);
  } finally { losingAuthority.resume(); }
  assert.deepEqual(await ok("drive.samples.ensure", {}), { ...first, checklistUpdates: "paused" });
  assert.equal(await state(first.checklist), undefined, "a demoted owner cannot publish the rows prepared from the earlier source");
  await server.database.organization.atomically(store => store.putMember("default", "ada", "owner", "active", "test", Date.now()));
  const reopened = await ok("drive.samples.ensure", {});
  assert.deepEqual(reopened, first);
  assert.equal(await state(first.checklist), "later");
  const read = await server.mcp("tools/call", { name: "office_sheet_read", arguments: { id: first.checklist, range: "G9" } }, ada);
  assert.ok(!read.body.result?.isError, JSON.stringify(read.body));
  assert.deepEqual(JSON.parse(read.body.result.content[0].text).values, [["notes outside the checklist"]]);
  assert.equal((await ok("drive.file.list", {})).filter((file: { id: string }) => file.id === first.checklist).length, 1);
});
