import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a person withdraws only their own eligible first-day files once, and Drive can restore them (SET-023, SUT-10)`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const server = await accountsServer(t, { WORKSPACE_MODULES: "admin,organization,authorization,files,drive,office", WORKSPACE_WORKER: "embedded",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await server.person("ada", "owner", "default", 600_000);
  const ben = await server.person("ben", "member");
  const ok = async (id: string, input: object, who = ada) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const removeTool = async (who: Headers) => {
    const answer = await server.mcp("tools/call", { name: "drive_samples_remove", arguments: {} }, who);
    assert.equal(answer.body.result?.isError, undefined, JSON.stringify(answer.body));
    return JSON.parse(answer.body.result.content[0].text);
  };
  const withdrawn = { state: "withdrawn" };
  const pair = await ok("drive.samples.ensure", {});
  assert.ok(pair.guide && pair.checklist);
  const copy = await ok("drive.file.copy", { id: pair.guide });
  const namesake = (await server.call("POST", routes.files, { kind: "doc", name: "Getting started (sample)" }, ada)).body;
  await ok("drive.file.update", { id: pair.guide, name: "Renamed guide" });
  // The ordinary sharing policy may give this file to a second reader; withdrawal remains the owner's action.
  await ok("drive.access.grant", { id: pair.guide, subject: { kind: "user", id: "ben" }, role: "viewer" });
  assert.deepEqual(await removeTool(ben), withdrawn);
  assert.equal((await ok("drive.samples.get", {})).guide, pair.guide);
  assert.equal((await server.capability("drive.samples.remove", { user: "ada" }, ben)).status, 400);
  const limited = await server.app("One-file cleaner", ada, { scope: "read write",
    items: [{ type: "open_workspace_grant", actions: ["trash"], resource: { kind: "drive.file", id: pair.guide } }] });
  const refused = await server.capability("drive.samples.remove", {}, limited.headers);
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.deepEqual(await ok("drive.samples.get", {}), pair, "no file or marker changes when the program lacks the second target");

  await ok("drive.admin.file.transfer", { id: pair.checklist, to: "ben" });
  assert.deepEqual(await ok("drive.samples.get", {}), { state: "active", guide: pair.guide });
  assert.deepEqual(await Promise.all([removeTool(ada), ok("drive.samples.remove", {})]), [withdrawn, withdrawn]);
  assert.deepEqual(await ok("drive.samples.ensure", {}), withdrawn);
  assert.deepEqual(await ok("drive.samples.get", {}), withdrawn);
  const entry = async (id: string, who = ada) => (await server.call("GET", routes.file(id), undefined, who)).body;
  assert.ok((await entry(pair.guide)).trashedAt);
  assert.equal((await entry(pair.checklist, ben)).trashedAt, undefined);
  for (const id of [copy.id, namesake.id]) assert.equal((await entry(id)).trashedAt, undefined);

  await ok("drive.file.restore", { id: pair.guide });
  assert.deepEqual(await removeTool(ada), withdrawn);
  assert.equal((await entry(pair.guide)).trashedAt, undefined, "restoring a withdrawn original keeps it outside the sample set");
  const changes = await server.database.work.outbox.list({ workspace: "default", type: "files.file.changed", limit: 100 });
  assert.equal(changes.filter(event => event.subject === pair.guide && (event.data as { fields: string[] }).fields.includes("trashedAt")).length, 2,
    "one ordinary trash and one ordinary restore event, even after concurrent and repeated removal");

  const zoe = await server.person("zoe", "admin", "default", 600_000);
  const selected = await ok("drive.samples.ensure", {}, zoe);
  const cleaner = await server.app("Selected samples", zoe, { scope: "read write", items: [selected.guide, selected.checklist].map(id => ({
    type: "open_workspace_grant", actions: ["trash"], resource: { kind: "drive.file", id },
  })) });
  const run = () => server.capability("drive.samples.remove", {}, { ...cleaner.headers, "idempotency-key": "withdraw-the-selected-two" });
  const proposed = await run();
  assert.equal(proposed.status, 403, JSON.stringify(proposed.body));
  assert.equal(await server.confirm(proposed.body, zoe), true, "the person confirms this concrete bulk withdrawal once");
  const answer = await run();
  assert.deepEqual([answer.status, answer.body], [200, withdrawn]);
  const replay = await run();
  assert.deepEqual([replay.status, replay.body], [200, withdrawn], "the same exact two-file grant and request key can replay the withdrawal");
  assert.ok((await entry(selected.guide, zoe)).trashedAt);
  assert.ok((await entry(selected.checklist, zoe)).trashedAt);

  const lee = await server.person("lee", "admin", "default", 600_000);
  const moved = await ok("drive.samples.ensure", {}, lee);
  const drive = await ok("drive.drive.create", { name: "Research" }, lee);
  await ok("drive.file.update", { id: moved.checklist, folder: drive.id }, lee);
  const trashed = await ok("drive.file.trash", { id: moved.guide }, lee);
  assert.deepEqual(await removeTool(lee), withdrawn);
  assert.equal((await entry(moved.guide, lee)).trashedAt, trashed.trashedAt);
  assert.equal((await entry(moved.checklist, lee)).parentId, drive.id);
  assert.equal((await entry(moved.checklist, lee)).trashedAt, undefined);

  const mia = await server.person("mia", "admin", "default", 600_000);
  const deleted = await ok("drive.samples.ensure", {}, mia);
  await ok("drive.file.trash", { id: deleted.guide }, mia);
  assert.equal((await server.call("DELETE", routes.file(deleted.guide), undefined, mia)).status, 200);
  assert.equal((await server.call("GET", routes.file(deleted.guide), undefined, mia)).status, 404);
  assert.deepEqual(await ok("drive.samples.remove", {}, mia), withdrawn);
  assert.ok((await entry(deleted.checklist, mia)).trashedAt);

  const kim = await server.person("kim", "admin", "default", 600_000);
  const ordinary = (await server.call("POST", routes.files, { kind: "doc", name: "My own work" }, kim)).body;
  const oneFile = await server.app("Unrelated file", kim, { scope: "read write",
    items: [{ type: "open_workspace_grant", actions: ["trash"], resource: { kind: "drive.file", id: ordinary.id } }] });
  assert.equal((await server.capability("drive.samples.remove", {}, oneFile.headers)).status, 403);
  assert.deepEqual(await ok("drive.samples.get", {}, kim), { state: "new" }, "a grant for one ordinary file cannot create the withdrawal marker");
  const [creating, removing] = await Promise.all([server.capability("drive.samples.ensure", {}, kim), server.capability("drive.samples.remove", {}, kim)]);
  assert.equal(creating.status, 200, JSON.stringify(creating.body));
  if (removing.status === 409) assert.deepEqual(await ok("drive.samples.remove", {}, kim), withdrawn);
  else assert.deepEqual([removing.status, removing.body], [200, withdrawn]);
  assert.deepEqual(await ok("drive.samples.ensure", {}, kim), withdrawn);
});
