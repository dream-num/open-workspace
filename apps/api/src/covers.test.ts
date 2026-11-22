import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * File covers come from the covers service (services/covers), reached by its address (T5, decision 0016). The server
 * carries no browser: without the service it says covers are off and why, and files keep a plain page; with it, it
 * hands each cover to the service and the picture back to the page. A stand-in plays the service here, as the
 * end-to-end tests start the real one.
 */

async function server(context: TestContext, variables: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "workspace-covers-"));
  const workspace = await compose(readConfig({ WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_MODULES: "covers,exchange,files,office", ...variables }));
  context.after(async () => {
    await workspace.close();
    rmSync(data, { recursive: true, force: true });
  });
  return workspace;
}

test("without a covers service, covers are off with the reason, and nothing tries to draw them (T5)", async (context) => {
  const { app } = await server(context);
  const status = (await app.inject({ method: "GET", url: "/workspace-api/server" })).json() as { modules: { covers: unknown } };
  assert.deepEqual(status.modules.covers, { ready: false, reason: "service" });
  const catalog = (await app.inject({ method: "GET", url: "/workspace-api/capabilities" })).json() as { id: string; availability: { state: string; reason?: string } }[];
  const render = catalog.find((entry) => entry.id === "office.page.render")!;
  assert.equal(render.availability.state, "not_configured");
  assert.match(render.availability.reason!, /WORKSPACE_COVERS_SERVICE_URL/);
  const drawn = await app.inject({ method: "POST", url: "/workspace-api/cover/sheet", payload: { sheets: {} } });
  assert.equal(drawn.statusCode, 503);
});

test("with a covers service, the server hands it each cover with its token and license, and passes its answer on (T5)", async (context) => {
  const seen: { path: string; authorization?: string; license?: string; body: string }[] = [];
  const read = async (request: IncomingMessage) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    return body;
  };
  const service = createServer(async (request, response) => {
    if (request.url === "/health") return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ready: true }));
    const body = await read(request);
    seen.push({ path: request.url!, authorization: request.headers.authorization, license: request.headers["univer-license"] as string | undefined, body });
    if (request.url === "/covers/board") return void response.writeHead(422, { "content-type": "application/json" }).end(JSON.stringify({ message: "Nothing to draw." }));
    response.writeHead(200, { "content-type": "image/png", "x-cover-crop": "0,0,640,480" }).end(Buffer.from([137, 80, 78, 71]));
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => service.close(() => resolve())));
  const address = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  const { app } = await server(context, { WORKSPACE_COVERS_SERVICE_URL: address, WORKSPACE_COVERS_SERVICE_TOKEN: "covers-token" });

  assert.deepEqual(((await app.inject({ method: "GET", url: "/workspace-api/server" })).json() as { modules: { covers: unknown } }).modules.covers, { ready: true });
  const drawn = await app.inject({ method: "POST", url: "/workspace-api/cover/sheet", payload: { id: "book", sheets: {} } });
  assert.equal(drawn.statusCode, 200);
  assert.equal(drawn.headers["content-type"], "image/png");
  assert.equal(drawn.headers["x-cover-crop"], "0,0,640,480");
  assert.deepEqual([...drawn.rawPayload], [137, 80, 78, 71]);
  assert.equal(seen[0].path, "/covers/sheet");
  assert.equal(seen[0].authorization, "Bearer covers-token");
  assert.ok(seen[0].license, "the page's license goes with the cover");
  assert.deepEqual(JSON.parse(seen[0].body), { id: "book", sheets: {} });

  // What the service cannot draw is the content's, and asking again is pointless.
  assert.equal((await app.inject({ method: "POST", url: "/workspace-api/cover/board", payload: {} })).statusCode, 422);
  // Over MCP, the same picture is a tool's image.
  const tool = await app.inject({
    method: "POST", url: "/workspace-api/mcp", headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "office_page_render", arguments: { unit: "slide", content: { id: "deck" } } } },
  });
  const { result } = tool.json() as { result: { content: { type: string; mimeType?: string }[] } };
  assert.deepEqual([result.content[0].type, result.content[0].mimeType], ["image", "image/png"]);
});
