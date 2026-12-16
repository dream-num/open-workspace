import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { modelCapabilitiesOf } from "./admin.ts";
import type { Calls } from "./calls.ts";
import { speechEngineFor } from "./engines/index.ts";
import { liveSocket } from "./engines/live-socket.ts";
import { localHttpsProxy } from "./mac-proxy.ts";
import { memoryModels } from "./memory.ts";
import { modelNetwork } from "./network.ts";
import { providerFor } from "./providers/index.ts";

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
  const transport = (await connect("local"))!;
  assert.equal(await connect("local"), transport);
  assert.notEqual(await connect("direct"), transport);
  assert.equal(await connect("default"), undefined);
  await assert.rejects(connect("removed"));
  assert.throws(() => network.validate("local", "http://internal.example", false));
  assert.throws(() => network.validate("local", address, true));
  assert.throws(() => modelNetwork({ profiles: '{"bad":"file:///example"}' }), /WORKSPACE_MODEL_PROXIES/);
  await assert.rejects(transport.send(address, { headers: { Authorization: "Bearer test" } }));
  await assert.rejects((await connect("system"))!.send(address));
  const socket = liveSocket({ address, family: "openai-compatible", preset: "openrouter", key: "test", transport }, "test");
  await once(socket, "error");
  const speech = speechEngineFor({ address, family: "openai", preset: "openai", key: "test", transport });
  const stream = await speech.stream({ model: "gpt-realtime-whisper", signal: AbortSignal.timeout(3000) });
  await assert.rejects(async () => { for await (const event of stream.events) assert.fail(event.type); });
  assert.deepEqual(tunnels, Array(4).fill("127.0.0.1:54917"));
});

test("macOS discovery accepts only an enabled static loopback HTTPS proxy", () => {
  const settings = "  HTTPSEnable : 1\n  HTTPSProxy : localhost\n  HTTPSPort : 7897";
  assert.equal(localHttpsProxy(settings), "http://127.0.0.1:7897");
  assert.equal(localHttpsProxy(settings.replace("localhost", "::1")), "http://[::1]:7897");
  for (const invalid of [
    settings.replace("localhost", "proxy.example"), settings.replace("localhost", "127.0.0.1@proxy.example"),
    settings.replace("7897", "65536"), settings.replace("7897", "0"), settings.replace("Enable : 1", "Enable : 0"),
    settings + "\n  ProxyAutoConfigEnable : 1", settings + "\n  ProxyAutoDiscoveryEnable : 1",
  ]) assert.equal(localHttpsProxy(invalid), undefined);
});

test("following the host reuses a local tunnel, follows port changes and never falls back to direct", async t => {
  let proxy: string | undefined = "http://127.0.0.1:7897";
  let reads = 0;
  const network = modelNetwork({}, async () => { reads++; return proxy; });
  t.after(() => network.close());
  const connect = (route: string) => network.transport({ private: false, limits: { route, concurrency: 1, timeoutMs: 1000 } }, "https://example.org");
  await connect("default");
  await connect("direct");
  assert.equal(reads, 0);
  const [first, second] = await Promise.all([connect("macos"), connect("macos")]);
  assert.equal(reads, 1);
  assert.ok(first);
  assert.equal(first, second);
  assert.deepEqual(await network.availableRoutes(), ["default", "direct", "macos"]);
  proxy = "http://127.0.0.1:7898";
  assert.notEqual(await connect("macos"), first);
  proxy = undefined;
  await assert.rejects(connect("macos"), /unavailable/);
  assert.deepEqual(await network.availableRoutes(), ["default", "direct"]);
  assert.throws(() => modelNetwork().validate("macos", "https://example.org", false));
});

test("Bailian discovers ASR and sends both microphone PCM and call Opus through the selected route", async t => {
  const network = modelNetwork({});
  t.after(() => network.close());
  const address = "https://speech.example.test/v1/";
  const route = await network.transport({ private: false, limits: { route: "direct", concurrency: 1, timeoutMs: 1000 } }, address);
  assert.ok(route);
  const signal = AbortSignal.timeout(3000);
  const model = "qwen3-asr-flash";
  let reply = () => Response.json({ choices: [{ message: { content: " Hello ", annotations: [{ language: "en" }] } }] });
  const sent: string[] = [];
  const send: typeof fetch = async (url, init) => {
    assert.equal(init?.signal, signal);
    if (String(url) === address + "models") return Response.json({ data: [{ id: "qwen-plus" }] });
    assert.equal(String(url), address + "chat/completions");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, model);
    assert.equal(body.asr_options.language, "en");
    const [audio] = body.messages[0].content;
    assert.equal(audio.type, "input_audio");
    sent.push(audio.input_audio.data);
    return reply();
  };
  const endpoint = { address, family: "openai-compatible" as const, preset: "qwen", transport: { ...route, send } };
  assert.ok((await providerFor(endpoint).listModels(signal)).some(entry => entry.id === model));
  const engine = speechEngineFor(endpoint);
  const input = { model, signal, language: "en-US" };
  const pcm = Buffer.alloc(320);
  const file = Buffer.from("OggS");
  assert.deepEqual(await engine.transcribe({ ...input, pcm }), { text: "Hello", language: "en" });
  assert.match(sent[0], /^data:audio\/wav;base64,UklGR/);
  await engine.transcribe({ ...input, file, live: true });
  assert.equal(sent[1], "data:audio/ogg;base64," + file.toString("base64"));
  reply = () => Response.json({});
  await assert.rejects(engine.transcribe({ ...input, pcm }), { kind: "invalid_output" });
  reply = () => Response.json({}, { status: 429, headers: { "Retry-After": "2" } });
  await assert.rejects(engine.transcribe({ ...input, pcm }), { kind: "rate_limited", retryAfterMs: 2000 });
});
