import assert from "node:assert/strict";
import { test } from "node:test";
import fastify from "fastify";
import { COVER_CROP, coverUnits, routes } from "@open-workspace/core/api";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const database of ["sqlite", "postgres"]) {
  test(`optional covers retain the authenticated routes when the service stops and recovers on ${database}`, async (context) => {
    let postgres: TestPostgres | undefined;
    if (database === "postgres") postgres = await startTestPostgres();
    let available = true;
    let hits = 0;
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==", "base64");
    const provider = fastify();
    provider.get("/private/health/ready", (_request, reply) => available
      ? reply.send({ ready: true }) : reply.code(503).send({ ready: false, reason: "browser" }));
    provider.post<{ Params: { unit: string }; Body: { title: string } }>("/private/cover/:unit", (request, reply) => {
      hits++;
      assert.ok(coverUnits.some((unit) => unit === request.params.unit));
      assert.equal(request.headers.cookie, undefined);
      assert.equal(request.headers.authorization, undefined);
      if (!available) return reply.code(503).send({});
      if (!request.body.title) return reply.code(422).send({});
      return reply.type("image/png").header(COVER_CROP, "0,0,1,1").send(image);
    });
    const address = await provider.listen({ host: "127.0.0.1", port: 0 });
    const config = { WORKSPACE_MODULES: "covers", ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {}) };
    const site = await accountsServer(context, { ...config, WORKSPACE_COVERS_URL: address + "/private" });
    const local = await accountsServer(context, config);
    context.after(async () => { await provider.close(); await postgres?.stop(); });
    const member = await site.person("reader", "member");
    const localMember = await local.person("local-reader", "member");
    assert.deepEqual((await local.call("GET", routes.status, undefined, localMember)).body.modules.covers, { ready: false, reason: "unconfigured" });
    assert.equal((await local.call("POST", routes.cover("sheet"), { title: "Budget" }, localMember)).status, 503);
    assert.equal((await site.call("POST", routes.cover("doc"), { title: "Budget" })).status, 401);
    assert.equal(hits, 0);
    for (const unit of coverUnits) {
      const reply = await site.server.app.inject({ method: "POST", url: routes.cover(unit), headers: member, payload: { title: "Budget" } });
      assert.equal(reply.statusCode, 200, reply.body); assert.deepEqual(reply.rawPayload, image); assert.equal(reply.headers[COVER_CROP.toLowerCase()], "0,0,1,1");
    }
    assert.equal((await site.call("POST", routes.cover("sheet"), {}, member)).status, 422);
    available = false;
    assert.deepEqual((await site.call("GET", routes.status, undefined, member)).body.modules.covers, { ready: false, reason: "browser" });
    assert.equal((await site.call("POST", routes.cover("sheet"), { title: "Budget" }, member)).status, 503);
    available = true;
    assert.deepEqual((await site.call("GET", routes.status, undefined, member)).body.modules.covers, { ready: true });
    assert.equal((await site.call("POST", routes.cover("sheet"), { title: "Budget" }, member)).status, 200);
    const tool = await site.mcp("tools/call", { name: "office_page_render", arguments: { unit: "sheet", content: { title: "Budget" } } }, member);
    assert.equal(tool.body.result.content[0].type, "image", JSON.stringify(tool.body));
    assert.equal(tool.body.result.content[0].data, image.toString("base64"));
  });
}
