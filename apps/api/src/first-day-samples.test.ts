import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: personal first-day samples survive a retry and isolate the setup list (SET-023, SUT-10)`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false,
  }, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "admin,organization,authorization,files,drive,office",
      WORKSPACE_WORKER: "embedded", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    });
    const owner = await server.person("ada", "owner", "default", 600_000);
    const member = await server.person("grace", "member");
    const ok = async (id: string, input: object, who: Headers = owner) => {
      const answer = await server.capability(id, input, who);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
    assert.deepEqual(await ok("drive.samples.get", {}), { state: "new" });
    assert.equal((await server.capability("drive.samples.ensure", {}, member)).status, 403);
    assert.equal((await server.capability("drive.samples.ensure", { user: "ada" }, member)).status, 400);
    const ordinary = await ok("office.document.create", { kind: "doc", name: "Getting started (sample)" });
    const [first, again] = await Promise.all([ok("drive.samples.ensure", {}), ok("drive.samples.ensure", {})]);
    assert.deepEqual(again, first);
    assert.equal(first.state, "active");
    assert.ok(first.guide && first.checklist && first.guide !== ordinary.id);
    assert.match(await ok("office.doc.read", { id: first.guide }), /Your files are in My Drive/);
    const steps = (await ok("admin.setup.get", {})).steps as { id: string; title: string; state: string }[];
    const pending = steps.filter(step => step.state === "later" || step.state === "todo");
    const sheet = await ok("office.sheet.read", { id: first.checklist });
    assert.deepEqual(sheet.values.map(([title]: string[]) => title), ["Setup step", ...pending.map(step => step.title)]);
    assert.equal((await ok("drive.file.list", {})).length, 3);
    const theirSet = await server.mcp("tools/call", { name: "drive_samples_get", arguments: {} }, member);
    assert.deepEqual(JSON.parse(theirSet.body.result.content[0].text), { state: "new" });
    assert.notEqual((await server.capability("office.doc.read", { id: first.guide }, member)).status, 200);
    await ok("drive.file.trash", { id: first.guide });
    assert.deepEqual(await ok("drive.samples.ensure", {}), { state: "active", checklist: first.checklist });
    assert.equal((await ok("drive.file.list", {})).filter((file: { id: string }) => file.id === ordinary.id).length, 1);
  });
}
