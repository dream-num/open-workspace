import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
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
  const modules = installed.map(module => module.manifest.id !== "office" ? module : {
    ...module,
    start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
      files = services.find(FIRST_DAY_FILES)!;
      return module.start(host, services);
    },
  });
  const server = await accountsServer(t, { WORKSPACE_MODULES: "admin,organization,authorization,files,drive,office",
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

  const folder = await ok("drive.folder.create", { name: "Personal notes" });
  await ok("drive.file.update", { id: pair.checklist, folder: folder.id });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const order: string[] = [];
  const committing = files.withPrivateChecklist(caller, pair.checklist, async current => {
    assert.equal(current.role, "owner", "the transaction resolves the owner's current membership");
    entered.resolve();
    await release.promise;
    order.push("committed");
  });
  await Promise.race([entered.promise, committing.then(() => assert.fail("The private sheet was not admitted"))]);
  const sharing = ok("drive.access.grant", { id: folder.id, subject: { kind: "members" }, role: "viewer" }).then(() => { order.push("shared"); });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, []);
  } finally { release.resolve(); }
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
