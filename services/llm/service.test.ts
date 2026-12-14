import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";
import {
  ALLOWED_MODEL_LICENSES, assertCommercialCatalog, assertSafeCatalogUrl, catalog, fetchCatalogModels,
  installedModels, PROVENANCE_FILE, readProvenance, recordProvenance, type CatalogEntry,
} from "./catalog.ts";
import { functions, history, schema } from "./chat.ts";
import type { LocalModels } from "./runtime.ts";
import { serveModels } from "./server.ts";

const execute = promisify(execFile);

async function listen(t: TestContext, models: LocalModels, timeoutMs?: number) {
  const key = randomBytes(32).toString("base64url"), server = serveModels(key, models, timeoutMs);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, headers: { authorization: "Bearer " + key, "content-type": "application/json" } };
}

test("model inputs keep tool results attached to the preceding call and bound native grammar compilation", () => {
  const call = { role: "assistant", tool_calls: [{ id: "previous", type: "function", function: { name: "weekday", arguments: '{"day":4}' } }] };
  assert.throws(() => history([call]), /no result/);
  assert.throws(() => history([call, { role: "tool", tool_call_id: "other", content: "Friday" }]), /preceding call/);
  const [model] = history([call, { role: "tool", tool_call_id: "previous", content: "Friday" }]);
  assert.deepEqual(model, { type: "model", response: [{ type: "functionCall", name: "weekday", params: { day: 4 }, result: "Friday" }] });
  assert.throws(() => functions([{ type: "function", function: { name: "a", parameters: { type: "object", properties: { id: { $ref: "#" } } } } }]), /constraint/);
  const range = { type: "integer", minimum: 0 };
  assert.throws(() => schema(range), /numeric/);
  assert.deepEqual(functions([{ type: "function", function: { name: "read_selected", parameters: {
    type: "object", properties: { start: range }, required: ["start"] } } }])?.read_selected.params, { type: "object", properties: { start: range }, required: ["start"] });
  const sheetId = { type: "string", minLength: 1 };
  assert.deepEqual(functions([{ type: "function", function: { name: "sheet_read", parameters: {
    type: "object", properties: { sheetId } } } }])?.sheet_read.params, { type: "object", properties: { sheetId } });
  assert.throws(() => schema({ type: "string", minLength: 2, maxLength: 1 }), /length/);
  assert.throws(() => schema({ type: "string", minLength: -1 }), /length/);
  assert.throws(() => schema({ type: "object", properties: { a: { type: "string", maxLength: 200 }, b: { type: "string", maxLength: 200 } } }), /complex/);
  const mailbox = { type: "string", minLength: 3, maxLength: 320 };
  const recipients = { type: "array", maxItems: 100, items: mailbox };
  assert.deepEqual(schema(recipients, true), { type: "array", items: { type: "string", minLength: 3 } });
  assert.equal(recipients.maxItems, 100);
  assert.equal(mailbox.maxLength, 320);
  assert.throws(() => schema({ type: "array", minItems: 2, maxItems: 1 }, true), /length/);
  const evidence = { type: "array", minItems: 1, items: { type: "string", minLength: 1 } };
  assert.deepEqual(schema(evidence), evidence);
  assert.throws(() => schema({ ...evidence, minItems: 2 }), /complex/);
  const nullable = { anyOf: [{ type: "object", properties: { phrase: { type: "string" } } }, { type: "null" }] };
  assert.deepEqual(schema(nullable), { oneOf: nullable.anyOf });
  assert.deepEqual(Object.keys(nullable), ["anyOf"]);
  assert.throws(() => schema({ anyOf: [{ type: "integer" }, { type: "number" }] }), /nullable/);
  assert.throws(() => schema({ type: ["object"] }), /type/);
  assert.throws(() => schema(JSON.parse('{"enum":[1e999]}')), /enumeration/);
  assert.throws(() => schema({ oneOf: Array.from({ length: 200 }, () => ({ type: "integer" })) }), /complex/);
});

test("the service protects even its model list and releases its only inference slot after cancellation", async t => {
  const entered = Promise.withResolvers<void>(), exited = Promise.withResolvers<void>();
  const models: LocalModels = {
    ids: ["qwen2.5-0.5b-instruct"], async close() {}, async embed() { throw Error("Unexpected embeddings request"); },
    async chat(_body, signal) { entered.resolve(); await once(signal, "abort"); exited.resolve(); throw Error("Stopped"); },
  };
  const { url, headers } = await listen(t, models);
  assert.equal((await fetch(url + "/models")).status, 401);
  assert.equal((await fetch(url + "/catalog")).status, 401);
  const listed = await (await fetch(url + "/models", { headers })).json();
  assert.equal(listed.data[0].id, "qwen2.5-0.5b-instruct");
  assert.equal(listed.data[0].context_length, 4096);
  assert.equal(listed.data[0].catalog.license, "Apache-2.0");
  assert.equal(listed.data[0].catalog.version, "9217f5db79a29953eb74d5343926648285ec7e67");
  const catalogResponse = await (await fetch(url + "/catalog", { headers })).json();
  assert.deepEqual(catalogResponse.data.map((entry: { id: string; installed: boolean }) => [entry.id, entry.installed]), [
    ["qwen2.5-0.5b-instruct", true],
    ["nomic-embed-text-v1.5", false],
  ]);
  const abort = new AbortController();
  const call = (body: string, signal?: AbortSignal) => fetch(url + "/chat/completions", { method: "POST", headers, body, signal });
  const pending = call("{}", abort.signal).catch(() => undefined);
  await entered.promise;
  assert.equal((await call("{}")).status, 429);
  abort.abort();
  await Promise.all([exited.promise, pending]);
  assert.equal((await call("[]")).status, 400);
  assert.equal((await call("x".repeat(1024 * 1024 + 1))).status, 413);
});

test("a request still sending its body at the absolute deadline releases the inference slot", { timeout: 5000 }, async t => {
  const unreachable = async (): Promise<never> => { throw Error("Inference must not start"); };
  const { url, headers } = await listen(t, { ids: [], async close() {}, chat: unreachable, embed: unreachable }, 100);
  const partial = httpRequest(url + "/chat/completions", { method: "POST", headers });
  const stopped = once(partial, "error");
  partial.write("{");
  const active = setInterval(() => partial.write(" "), 10);
  try { await stopped; } finally { clearInterval(active); partial.destroy(); }
  const next = await fetch(url + "/chat/completions", { method: "POST", headers, body: "[]" });
  assert.equal(next.status, 400);
});

test("the optional Metal chat model streams a real answer on Apple silicon", {
  skip: process.platform !== "darwin" || process.arch !== "arm64" || !process.env.WORKSPACE_LLM_METAL_TEST_DIRECTORY,
  timeout: 60_000,
}, async t => {
  const { localModels } = await import("./runtime.ts");
  const models = await localModels(process.env.WORKSPACE_LLM_METAL_TEST_DIRECTORY!, true);
  t.after(() => models.close());
  const { url, headers } = await listen(t, models);
  const result = await fetch(url + "/chat/completions", {
    method: "POST", headers, signal: t.signal,
    body: JSON.stringify({ model: "qwen2.5-0.5b-instruct", stream: true, max_tokens: 12,
      messages: [{ role: "user", content: "Say hello." }] }),
  });
  assert.equal(result.status, 200);
  const data = await result.text();
  assert.match(data, /"content":"[^"]+/);
  assert.match(data, /\[DONE\]/);
});

test("installed CPU models summarize, stream, call a tool and embed with a fresh context per request", {
  skip: !process.env.WORKSPACE_LLM_DIRECTORY, timeout: 150_000,
}, async t => {
  const { localModels } = await import("./runtime.ts");
  const models = await localModels(process.env.WORKSPACE_LLM_DIRECTORY!);
  t.after(() => models.close());
  const { url, headers } = await listen(t, models);
  const request = async (route: string, body: object) => {
    const response = await fetch(url + route, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    return response;
  };
  const chat = (content: string, options = {}) => request("/chat/completions", { model: "qwen2.5-0.5b-instruct",
    messages: [{ role: "user", content }], max_tokens: 80, temperature: 0, ...options });
  const summary = await (await chat("Summarize in one sentence: Lena will deliver the cedar samples on Friday. Include the weekday.")).json();
  assert.match(summary.choices[0].message.content, /Friday/i);
  assert.ok(summary.usage.prompt_tokens > 0);
  const stream = await (await chat("Write exactly this color word: purple.", { stream: true, stream_options: { include_usage: true } })).text();
  assert.match(stream, /purple/i);
  assert.match(stream, /"usage":/);
  assert.match(stream, /data: \[DONE\]/);
  const json = await (await chat("Reply with an object whose color is purple.", { response_format: { type: "json_schema",
    json_schema: { name: "color", schema: { type: "object", properties: { color: { type: "string" } }, required: ["color"], additionalProperties: false } } } })).json();
  assert.equal(JSON.parse(json.choices[0].message.content).color.toLowerCase(), "purple");
  const tool = await (await chat("Call the lookup_weekday function to look up the weekday for date 2026-01-09. Use the tool.", {
    tools: [{ type: "function", function: { name: "lookup_weekday", description: "Lookup the weekday of a date; always use this tool to look up dates.",
      parameters: { type: "object", properties: { date: { type: "string", minLength: 1, maxLength: 16 } }, required: ["date"], additionalProperties: false } } }],
  })).json();
  assert.equal(tool.choices[0].finish_reason, "tool_calls");
  assert.equal(tool.choices[0].message.tool_calls[0].function.name, "lookup_weekday");
  assert.match(JSON.parse(tool.choices[0].message.tool_calls[0].function.arguments).date, /^.{1,16}$/u);
  const vectors = await (await request("/embeddings", { model: "nomic-embed-text-v1.5", input: ["search_query: cedar sample", "search_document: Friday's cedar shipment"] })).json();
  assert.deepEqual(vectors.data.map((v: { embedding: number[] }) => v.embedding.length), [768, 768]);
  assert.ok(vectors.data.every((v: { embedding: number[] }) => v.embedding.every(Number.isFinite)));
});

test("the supervised model process releases its IPC channel after graceful shutdown", {
  skip: process.platform === "win32" || !process.env.WORKSPACE_LLM_DIRECTORY, timeout: 45_000,
}, async t => {
  const child = fork(new URL("./main.ts", import.meta.url), [], { execArgv: [],
    env: { HOST: "127.0.0.1", PORT: "0", WORKSPACE_LLM_DIRECTORY: process.env.WORKSPACE_LLM_DIRECTORY,
      WORKSPACE_LLM_SECRET: randomBytes(32).toString("hex") },
    stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const closed = once(child, "close");
  t.after(async () => { child.kill("SIGKILL"); await closed; });
  const [message] = await once(child, "message", { signal: t.signal });
  assert.equal(message, "ready");
  child.kill("SIGTERM");
  const [code, signal] = await Promise.race([closed, once(AbortSignal.timeout(5000), "abort").then(() => assert.fail("The stopped model process still holds its parent IPC channel."))]);
  assert.deepEqual([code, signal], [0, null]);
});

test("the catalog allows only commercial-use licenses and records source, version and license when fetching models", async t => {
  assert.ok(catalog.length >= 2);
  for (const entry of catalog) {
    assert.ok((ALLOWED_MODEL_LICENSES as readonly string[]).includes(entry.license), entry.id);
    assert.ok(entry.source.startsWith("https://"), entry.id);
    assert.ok(entry.version.length >= 8, entry.id);
  }
  const base: CatalogEntry = {
    id: "synthetic-chat", kind: "chat", publisher: "Test", version: "rev-001", contextLength: 4096,
    file: "synthetic-chat.gguf", bytes: 12, sha256: createHash("sha256").update("gguf-payload").digest("hex"),
    license: "MIT", source: "https://models.example.test/synthetic-chat.gguf",
  };
  assert.doesNotThrow(() => assertCommercialCatalog([base]));
  for (const license of ["CC-BY-NC-4.0", "GPL-3.0", "Llama-3-Community", ""]) {
    assert.throws(() => assertCommercialCatalog([{ ...base, license }]), /commercial-use allowlist/);
  }
  assert.throws(() => assertCommercialCatalog([{ ...base, source: "http://insecure.example.test/m.gguf" }]), /HTTPS/);

  const goodBytes = Buffer.from("gguf-payload");
  const badBytes = Buffer.from("wrong-payload");
  let requests = 0;
  let cancelledBodies = 0;
  const trackedStream = (payload: Buffer) => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(payload)); controller.close(); },
    cancel() { cancelledBodies++; },
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(init?.redirect, "manual", "catalog fetch must handle redirects manually");
    requests++;
    const target = String(input);
    if (target === "https://models.example.test/redirect-good") {
      return new Response(trackedStream(Buffer.from("redir")), { status: 302, headers: { location: "https://cdn.example.test/good" } });
    }
    if (target === "https://cdn.example.test/good") {
      return new Response(trackedStream(goodBytes), { status: 200, headers: { "content-length": String(goodBytes.length) } });
    }
    if (target === "https://models.example.test/bad-length") {
      return new Response(trackedStream(goodBytes), { status: 200, headers: { "content-length": String(goodBytes.length + 10) } });
    }
    if (target === "https://models.example.test/corrupt") {
      return new Response(trackedStream(badBytes), { status: 200 });
    }
    if (target === "https://models.example.test/downgrade") {
      return new Response(trackedStream(Buffer.from("redir")), { status: 302, headers: { location: "http://cdn.example.test/good" } });
    }
    if (target === "https://models.example.test/to-loopback") {
      return new Response(trackedStream(Buffer.from("redir")), { status: 302, headers: { location: "https://127.0.0.1/good" } });
    }
    if (target === "https://models.example.test/to-metadata") {
      return new Response(trackedStream(Buffer.from("redir")), { status: 302, headers: { location: "https://169.254.169.254/latest" } });
    }
    if (target === "https://models.example.test/to-private") {
      return new Response(trackedStream(Buffer.from("redir")), { status: 302, headers: { location: "https://10.0.0.5/good" } });
    }
    if (target.startsWith("https://models.example.test/loop/")) {
      const step = Number(target.split("/").at(-1));
      return new Response(trackedStream(Buffer.from("loop")), { status: 302, headers: { location: `https://models.example.test/loop/${step + 1}` } });
    }
    return new Response(trackedStream(Buffer.from("missing")), { status: 404 });
  };

  const dir = await mkdtemp(join(tmpdir(), "ows-llm-fetch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Unsafe URLs (HTTP, credentials, localhost, loopback/private/link-local/IPv4-mapped IPv6) are rejected.
  for (const unsafe of [
    "http://models.example.test/m.gguf",
    "https://user:pass@models.example.test/m.gguf",
    "https://localhost/m.gguf",
    "https://127.0.0.1/m.gguf",
    "https://10.0.0.1/m.gguf",
    "https://169.254.169.254/latest",
    "https://[::1]/m.gguf",
    "https://[::ffff:127.0.0.1]/m.gguf",
    "https://[::ffff:169.254.169.254]/m.gguf",
  ]) {
    assert.throws(() => assertSafeCatalogUrl(unsafe), /HTTPS|credentials|localhost|IP address/, unsafe);
  }

  // HTTP initial URL, HTTPS->HTTP downgrade, local/private redirect targets, redirect loops and bad Content-Length are rejected.
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "http://models.example.test/good", fetchImpl }), /HTTPS/);
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/downgrade", fetchImpl }), /HTTPS/);
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/to-loopback", fetchImpl }), /IP address/);
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/to-metadata", fetchImpl }), /IP address/);
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/to-private", fetchImpl }), /IP address/);
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/loop/0", fetchImpl }), /Too many redirects/);
  const cancelledBeforeLength = cancelledBodies;
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/bad-length", fetchImpl }), /Incorrect model file size/);
  assert.ok(cancelledBodies > cancelledBeforeLength, "mismatched Content-Length must cancel response body");

  // Corrupted weight is refused and leaves no file behind.
  await assert.rejects(
    fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/corrupt", fetchImpl }),
    /Incorrect model file size|Incorrect model checksum/,
  );
  assert.deepEqual(await readdir(dir), []);

  // Verified HTTPS fetch across a safe HTTPS redirect installs the file and writes provenance recording source, version and license.
  const fetched = await fetchCatalogModels(dir, {
    entries: [base], sourceUrl: () => "https://models.example.test/redirect-good", fetchImpl, now: () => 1_700_000_000_000,
  });
  assert.equal(fetched.schemaVersion, 1);
  assert.deepEqual(fetched.models, [{
    id: base.id, kind: base.kind, publisher: base.publisher, version: base.version, license: "MIT",
    source: base.source, file: base.file, bytes: base.bytes, sha256: base.sha256, contextLength: base.contextLength,
    fetchedAt: 1_700_000_000_000,
  }]);
  const stored = await readProvenance(dir);
  assert.deepEqual(stored, fetched);
  assert.ok((await readdir(dir)).includes(PROVENANCE_FILE));

  // A second fetch reuses the already verified file without hitting the network again.
  const countBefore = requests;
  await fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/redirect-good", fetchImpl, now: () => 1_700_000_000_100 });
  assert.equal(requests, countBefore);

  // Unknown model id is rejected; a pre-existing corrupted file is rejected.
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], ids: ["missing-model"], fetchImpl }), /Unknown catalog model/);
  await writeFile(join(dir, base.file), "tampered");
  await assert.rejects(fetchCatalogModels(dir, { entries: [base], sourceUrl: () => "https://models.example.test/redirect-good", fetchImpl }), /Incorrect model file size/);

  // Symlink escape attempts for model weights and provenance files are rejected.
  const symlinkDir = await mkdtemp(join(tmpdir(), "ows-llm-symlink-"));
  const outsideFile = join(tmpdir(), `ows-llm-outside-${randomBytes(4).toString("hex")}.gguf`);
  t.after(() => Promise.all([rm(symlinkDir, { recursive: true, force: true }), rm(outsideFile, { force: true })]));
  await writeFile(outsideFile, goodBytes);
  await symlink(outsideFile, join(symlinkDir, base.file));
  await assert.rejects(installedModels(symlinkDir, [base]), /symlink/);
  await assert.rejects(fetchCatalogModels(symlinkDir, { entries: [base], sourceUrl: () => "https://cdn.example.test/good", fetchImpl }), /symlink/);
  await rm(join(symlinkDir, base.file));
  await symlink(outsideFile, join(symlinkDir, PROVENANCE_FILE));
  await assert.rejects(readProvenance(symlinkDir), /symlink/);
  await assert.rejects(recordProvenance(symlinkDir, [base]), /symlink/);

  // CLI --catalog prints the commercial-use catalog without requiring secrets or weights.
  const mainPath = new URL("./main.ts", import.meta.url).pathname;
  const { stdout } = await execute(process.execPath, [mainPath, "--catalog"]);
  const printed = JSON.parse(stdout) as { object: string; data: CatalogEntry[] };
  assert.equal(printed.object, "list");
  assert.deepEqual(printed.data.map(entry => entry.id), catalog.map(entry => entry.id));

  // Malformed --directory arguments on --fetch fail clearly instead of silently falling back or taking another flag as a path.
  for (const badArgs of [
    ["--fetch", "--directory"],
    ["--fetch", "--directory", "--other"],
    ["--fetch", "--directory", dir, "--directory", dir],
  ]) {
    await assert.rejects(
      execute(process.execPath, [mainPath, ...badArgs], { env: { ...process.env, WORKSPACE_LLM_DIRECTORY: dir } }),
      /requires a directory path|Duplicate --directory/,
      `expected failure for args: ${badArgs.join(" ")}`,
    );
  }
});
