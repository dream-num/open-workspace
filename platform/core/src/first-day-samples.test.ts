import assert from "node:assert/strict";
import { test } from "node:test";
import fastify from "fastify";
import { administrationLeftOut } from "./capability.ts";
import { firstDaySampleCapabilities } from "./setup.ts";

test("first-day sample requests take no caller, organization or file selector", async (context) => {
  const server = fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  context.after(() => server.close());
  for (const operation of Object.values(firstDaySampleCapabilities)) {
    const url = "/" + operation.id;
    server.post(url, { schema: { body: operation.input } }, () => ({ ok: true }));
  }
  for (const operation of Object.values(firstDaySampleCapabilities)) {
    const post = async (payload: object) => (await server.inject({ method: "POST", url: "/" + operation.id, payload })).statusCode;
    assert.equal(await post({}), 200);
    for (const unexpected of [{ owner: "bob" }, { workspace: "elsewhere" }, { guide: "ordinary" }, { ids: ["ordinary"] }, { folder: "personal" }])
      assert.equal(await post(unexpected), 400);
  }
});

test("only active sets can return accessible sample ids, and withdrawal returns none", async (context) => {
  const server = fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  context.after(() => server.close());
  for (const [name, operation] of Object.entries(firstDaySampleCapabilities))
    server.post("/" + name, { schema: { body: operation.output } }, () => ({ ok: true }));
  const status = async (name: string, payload: object) => (await server.inject({ method: "POST", url: "/" + name, payload })).statusCode;
  const active = { state: "active", guide: "doc-id", checklist: "sheet-id" };
  assert.equal(await status("get", { state: "new" }), 200);
  assert.equal(await status("get", { state: "new", guide: "stale" }), 400);
  assert.equal(await status("ensure", { state: "new" }), 400);
  for (const name of ["get", "ensure"]) {
    for (const visible of [active, { ...active, checklistUpdates: "snapshot" }, { state: "active", guide: "doc-id" }, { state: "active" }, { state: "withdrawn" }])
      assert.equal(await status(name, visible), 200);
    for (const invalid of [{ state: "active", checklistUpdates: "snapshot" }, { ...active, checklistUpdates: "live" }, { state: "active", guide: "" }, { state: "withdrawn", checklist: "old" }, { ...active, url: "https://example.test" }])
      assert.equal(await status(name, invalid), 400);
  }
  assert.equal(await status("remove", { state: "withdrawn" }), 200);
  assert.equal(await status("remove", active), 400);
  assert.equal(await status("remove", { state: "withdrawn", guide: "old" }), 400);
  assert.equal(await status("get", { state: "active", checklist: "s", checklistUpdates: "paused", setupAvailable: true }), 200);
  assert.equal(await status("get", { state: "active", checklist: "s", setupAvailable: true }), 400);

});

test("only preparation reads administration and follows its channel policy", () => {
  const { get, ensure, remove } = firstDaySampleCapabilities;
  assert.deepEqual(ensure.channels, ["http", "cli"]);
  assert.equal(ensure.administrative, true);
  assert.deepEqual(ensure.leftOut, administrationLeftOut);
  for (const own of [get, remove]) assert.deepEqual(own.channels, ["http", "mcp", "cli", "automation"]);
});
