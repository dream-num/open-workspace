import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { platformSteps, setupCapabilities } from "@open-workspace/core/setup";
import { SETUP, type Setup } from "@open-workspace/server-core/setup";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { callerOf, FIRST_DAY_FILES, type FirstDayFiles } from "@open-workspace/server-core/documents";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: only a still-private enrolled checklist admits its prepared write (SET-023)`, {
  skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false,
}, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  let files!: FirstDayFiles;
  let setup!: () => Setup;
  const modules = installed.map(module => module.manifest.id !== "office" ? module : {
    ...module, manifest: { ...module.manifest, optional: [...module.manifest.optional ?? [], SETUP] },
    start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
      files = services.find(FIRST_DAY_FILES)!;
      setup = () => services.find(SETUP)!;
      return module.start(host, services);
    },
  });
  const server = await accountsServer(t, { WORKSPACE_MODULES: "admin,organization,authorization,files,drive,office,models",
    WORKSPACE_WORKER: "embedded", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) }, modules);
  const owner = await server.person("ada", "owner", "default", 600_000);
  await server.person("grace", "member");
  const ok = async (capability: string, input: object) => {
    const answer = await server.capability(capability, input, owner);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const context: ExecutionContext = { actor: { kind: "person", id: "ada", name: "Ada" }, workspace: "default",
    role: "member", scopes: ["read", "write"], channel: "page", requestId: "sample-guard" };
  const caller = callerOf(context), pair = await ok("drive.samples.ensure", {});
  const refused = (id: string) => files.withPrivateChecklist(caller, id, async () => assert.fail("The prepared write must not run"));
  assert.equal(await refused(pair.guide), false);
  assert.equal(await files.withPrivateChecklist({ ...caller, workspace: "other" }, pair.checklist, async () => assert.fail()), false);

  const source = async (current = { ...context, scopes: ["read", "write", "admin"] } as ExecutionContext) => {
    let steps: Awaited<ReturnType<Setup["checklist"]>> | undefined;
    assert.equal(await files.withPrivateChecklist(callerOf(current), pair.checklist, async live => { steps = await setup().checklist(live); }), true);
    return steps!.steps;
  };
  assert.equal((await source()).some(step => step.deployment), false, "a stale deployment scope never authorizes deployment steps");
  await server.database.accounts.atomically(async store => {
    await store.addAdministrator("ada@example.com", Date.now());
    await store.claimAdministrator("ada@example.com", "ada");
  });
  assert.deepEqual(await source(), (await ok("admin.setup.get", {})).steps);
  assert.ok((await source()).some(step => step.deployment));
  await ok(setupCapabilities.defer.id, { step: platformSteps.features });
  assert.equal((await source()).find(step => step.id === platformSteps.features)?.state, "later");
  await server.database.accounts.atomically(store => store.removeAdministrator("ada@example.com"));
  assert.equal((await source()).some(step => step.deployment), false);
  await server.database.organization.atomically(store => store.putMember("default", "ada", "member", "active", "test", Date.now()));
  await assert.rejects(source(), { code: "forbidden" });
  await server.database.organization.atomically(store => store.putMember("default", "ada", "owner", "active", "test", Date.now()));

  const folder = await ok("drive.folder.create", { name: "Personal notes" });
  await ok("drive.file.update", { id: pair.checklist, folder: folder.id });
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  const committing = files.withPrivateChecklist(caller, pair.checklist, async current => {
    assert.equal(current.role, "owner", "the transaction resolves the owner's current membership");
    started();
    await held;
    order.push("committed");
  });
  await Promise.race([entered, committing.then(() => assert.fail("The private sheet was not admitted"))]);
  const sharing = ok("drive.access.grant", { id: folder.id, subject: { kind: "members" }, role: "viewer" }).then(() => { order.push("shared"); });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, []);
  } finally { release(); }
  assert.equal(await committing, true);
  await sharing;
  assert.deepEqual(order, ["committed", "shared"]);
  assert.equal(await refused(pair.checklist), false, "organization-wide link access inherited from a folder stops refresh");
  await ok("drive.access.revoke", { id: folder.id, subject: { kind: "members" } });
  assert.equal(await files.withPrivateChecklist(caller, pair.checklist, async () => {}), true);
  await ok("drive.access.grant", { id: pair.checklist, subject: { kind: "user", id: "grace" }, role: "viewer" });
  assert.equal(await refused(pair.checklist), false, "a direct grant stops refresh");
  await ok("drive.access.revoke", { id: pair.checklist, subject: { kind: "user", id: "grace" } });
  await ok("drive.admin.file.transfer", { id: pair.checklist, to: "grace" });
  assert.equal(await refused(pair.checklist), false, "the former owner's retained editor role is insufficient");
  await ok("drive.samples.remove", {});
  assert.equal(await refused(pair.checklist), false);
});
