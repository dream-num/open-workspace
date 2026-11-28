import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { FIRST_DAY_FILES, type FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Token } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: first-day publication uses the current authority and source (SET-023)`, {
  skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false,
}, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  let beforeCommit: (() => Promise<void>) | undefined;
  // The ordinary administrator request changing the source runs independently of the preparing app's task.
  async function whilePrepared<T>(work: () => Promise<T>, change: () => Promise<void>) {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    beforeCommit = async () => { enter(); await held; };
    const running = work();
    try {
      await Promise.race([entered, running.then(answer => assert.fail(`The work ended before publication: ${JSON.stringify(answer)}`))]);
      await change();
    } finally { release(); }
    return running;
  }
  const modules = installed.map(module => module.manifest.id !== "office" ? module : {
    ...module,
    start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
      const files = services.find(FIRST_DAY_FILES)!;
      const gated: FirstDayFiles = { ...files, async publish(...args) {
        const change = beforeCommit;
        beforeCommit = undefined;
        await change?.();
        return files.publish(...args);
      } };
      return module.start(host, { ...services, find<T>(token: Token<T>) {
        return token.key === FIRST_DAY_FILES.key ? gated as T : services.find(token);
      } });
    },
  });
  const server = await accountsServer(t, { WORKSPACE_MODULES: "admin,organization,authorization,files,drive,office,models",
    WORKSPACE_WORKER: "embedded", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) }, modules);
  const owner = await server.person("ada", "owner", "default", 600_000);
  await server.database.accounts.atomically(async accounts => {
    await accounts.addAdministrator("ada@example.com", Date.now());
    await accounts.claimAdministrator("ada@example.com", "ada");
  });
  const call = (id: string, input = {}) => server.capability(id, input, owner);
  const before = (await call("admin.setup.get")).body.steps;
  assert.ok(before.some((step: { deployment?: boolean; state: string }) => step.deployment && step.state === "todo"));
  const changed = await whilePrepared(() => call("drive.samples.ensure"),
    () => server.database.accounts.atomically(accounts => accounts.removeAdministrator("ada@example.com")));
  assert.equal(changed.body.code, "conflict", JSON.stringify(changed.body));
  assert.deepEqual((await call("drive.samples.get")).body, { state: "new" });
  assert.deepEqual((await call("drive.file.list")).body, []);
  const retry = await call("drive.samples.ensure");
  assert.equal(retry.body.state, "active", JSON.stringify(retry.body));
  const rows = (await call("office.sheet.read", { id: retry.body.checklist })).body.values;
  const current = (await call("admin.setup.get")).body.steps;
  assert.deepEqual(rows.map(([title]: string[]) => title), ["Setup step", ...current.filter((step: { state: string }) =>
    step.state === "later" || step.state === "todo").map((step: { title: string }) => step.title)]);
  const appOwner = await server.person("grace", "owner", "default", 600_000);
  await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
  const term = await server.app("First-day setup", appOwner, { scope: "read write administer", items: [
    { type: "open_workspace_grant", actions: ["create", "read", "reach"], resource: { kind: "drive.file" } },
    { type: "open_workspace_grant", actions: ["read"], resource: { kind: "admin.setup" } },
  ] });
  const fromTool = async () => {
    const result = (await server.mcp("tools/call", { name: "drive_samples_ensure", arguments: {} }, term.headers)).body;
    return result.result.isError ? result.result.structuredContent : JSON.parse(result.result.content[0].text);
  };
  const closed = await whilePrepared(fromTool, async () => {
    const answer = await call("admin.setting.change", { key: "workspace.mcpAdministration", value: false, expectedVersion: 1 });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  });
  assert.equal(closed.code, "unsupported", JSON.stringify(closed));
  assert.deepEqual((await server.capability("drive.samples.get", {}, appOwner)).body, { state: "new" });
  await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 2 });
  const readItem = (await server.database.apps.grantItemsOf("grace", "default", term.client)).find(item => item.resource.kind === "admin.setup")!;
  const revoked = await whilePrepared(fromTool, async () => {
    assert.ok(await server.database.apps.atomically(store => store.revokeGrantItem(readItem.id, Date.now())));
  });
  assert.equal(revoked.code, "forbidden", JSON.stringify(revoked));
  assert.deepEqual((await server.capability("drive.samples.get", {}, appOwner)).body, { state: "new" });
  await server.app("First-day setup", appOwner, { scope: "read write administer", items: [
    { type: "open_workspace_grant", actions: ["read"], resource: { kind: "admin.setup" } },
  ] }, "default", term.client);
  const grant = (await server.database.apps.grantOf("default", "grace", term.client))!;
  const narrowed = await whilePrepared(fromTool, () => server.database.apps.atomically(store => store.putGrant({ ...grant, scopes: ["read", "administer"] })));
  assert.equal(narrowed.code, "forbidden", JSON.stringify(narrowed));
  assert.deepEqual((await server.capability("drive.file.list", {}, appOwner)).body, []);
  await server.app("First-day setup", appOwner, { scope: "read write administer", items: [
    { type: "open_workspace_grant", actions: ["create", "read", "reach"], resource: { kind: "drive.file" } },
  ] }, "default", term.client);
  const applicationPair = await fromTool();
  assert.equal(applicationPair.state, "active", JSON.stringify(applicationPair));
});
