import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { modelCapabilitiesOf } from "./admin.ts";
import type { Calls } from "./calls.ts";
import { speechEngineFor } from "./engines/index.ts";
import { liveSocket } from "./engines/live-socket.ts";
import { memoryModels } from "./memory.ts";
import { modelNetwork } from "./network.ts";

test("only deployment admins choose a named route, and a legacy edit keeps it", async t => {
  const network = modelNetwork({ profiles: JSON.stringify({ office: "http://operator:private-password@127.0.0.1:8080" }) });
  t.after(() => network.close());
  const repository = memoryModels();
  const registry = createRegistry();
  registry.register(modelCapabilitiesOf({
    network, repository, uses: new Map(), calls: { queue: () => undefined } as unknown as Calls,
    secrets: { async write() { return "sealed"; }, async read() { return undefined; } },
  }));
  const person = (admin: boolean) => contextFor({
    user: { id: admin ? "olga" : "mika", name: "Test" }, kind: "person",
    scopes: admin ? ["read", "write", "admin"] : ["read", "write"],
    workspace: { id: "default", name: "Test", role: "admin" },
  }, "http");
  const presets = JSON.stringify(await registry.execute("models.preset.list", {}, person(true)));
  assert.match(presets, /"office"/);
  assert.doesNotMatch(presets, /private-password|127\.0\.0\.1:8080/);
  assert.doesNotMatch(JSON.stringify(await registry.execute("models.preset.list", {}, person(false))), /"office"/);
  const input = { preset: "openrouter", route: "office", key: "test-value" };
  const create = (route: string, admin = true) => registry.execute("models.connection.create", { ...input, route }, person(admin));
  await assert.rejects(create("office", false));
  await assert.rejects(create("unregistered"));
  await assert.rejects(create("http://other.invalid"));
  const connection = await create("office") as { id: string; version: number; route: string };
  assert.equal(connection.route, "office");
  const change = { id: connection.id, expectedVersion: connection.version };
  await assert.rejects(registry.execute("models.connection.update", { ...change, route: "direct" }, person(false)));
  await assert.rejects(registry.execute("models.connection.update", { ...change, private: true }, person(true)));
  await registry.execute("models.connection.update", { ...change, limits: { concurrency: 2, timeoutMs: 5000 } }, person(true));
  assert.equal((await repository.connection(connection.id))?.limits.route, "office");
  assert.doesNotMatch(JSON.stringify(await registry.execute("models.connection.list", {}, person(false))), /office|private-password|test-value/);
  const second = await create("direct") as { id: string };
  assert.equal((await repository.connection(second.id))?.limits.route, "direct");
  assert.equal((await repository.connection(connection.id))?.limits.route, "office");
});

test("scoped HTTPS and realtime requests use the proxy without sending a model key in CONNECT or retrying directly", async t => {
  const tunnels: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    tunnels.push(req.url!);
    assert.equal(req.headers.authorization, undefined);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.close(); });
  const bind = proxy.address();
  assert.ok(bind && typeof bind === "object");
  const uri = "http://127.0.0.1:" + bind.port;
  const network = modelNetwork({ profiles: JSON.stringify({ local: uri }), httpsProxy: uri });
  t.after(() => network.close());
  const address = "https://127.0.0.1:54917/api/v1";
  const connect = (route: string) => network.transport({ private: false, limits: { route, concurrency: 1, timeoutMs: 1000 } }, address);
  const transport = connect("local")!;
  assert.equal(connect("local"), transport);
  assert.notEqual(connect("direct"), transport);
  assert.equal(connect("default"), undefined);
  assert.throws(() => connect("removed"));
  assert.throws(() => network.validate("local", "http://internal.example", false));
  assert.throws(() => network.validate("local", address, true));
  assert.throws(() => modelNetwork({ profiles: '{"bad":"file:///example"}' }), /WORKSPACE_MODEL_PROXIES/);
  await assert.rejects(transport.send(address, { headers: { Authorization: "Bearer test" } }));
  await assert.rejects(connect("system")!.send(address));
  const socket = liveSocket({ address, family: "openai-compatible", preset: "openrouter", key: "test", transport }, "test");
  await once(socket, "error");
  const speech = speechEngineFor({ address, family: "openai", preset: "openai", key: "test", transport });
  const stream = await speech.stream({ model: "gpt-realtime-whisper", signal: AbortSignal.timeout(3000) });
  await assert.rejects(async () => { for await (const event of stream.events) assert.fail(event.type); });
  assert.deepEqual(tunnels, Array(4).fill("127.0.0.1:54917"));
});
