import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TaskView } from "@open-workspace/core/task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: an authorized translation task creates one independent Office copy with the selected model and organization glossary (AI-07)`, async context => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { capability, database, person } = await accountsServer(context, {
    WORKSPACE_MODULES: "organization,files,authorization,exchange,office,models,translation,localization,admin", WORKSPACE_WORKER: "embedded",
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) context.after(() => pg.stop()); });
  const stub = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  context.after(() => { stub.kill(); });
  const port = await new Promise<number>(resolve => createInterface({ input: stub.stdout! }).once("line", line => resolve(JSON.parse(line).port)));
  const ada = await person("ada", "owner");
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const other = await person("grace", "member");
  const http = async (id: string, input: object, actor: Headers = ada) => {
    const r = await capability(id, input, actor); assert.equal(r.status, 200, id + " " + JSON.stringify(r.body)); return r.body;
  };
  // The translator is the model document translation is turned on with (decision 0054): a default is only proposed.
  const translator = async (connection: string, model: string) => {
    const { features } = await http("models.feature.list", {}) as { features: { id: string; version: number }[] };
    const feature = features.find((entry) => entry.id === "translation.documents")!;
    await http("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use: "translation.document", model: { connection, model } }] });
  };
  const task = async (input: object, actor: Headers = ada) => finished((await http("translation.document.create", input, actor)).id, actor);
  async function finished(id: string, actor: Headers) {
    const end = Date.now() + 30000;
    for (;;) {
      const job = await http("workspace.task.get", { id }, actor) as TaskView;
      if (["done", "failed", "cancelled"].includes(job.state)) return job;
      assert.ok(Date.now() < end, JSON.stringify(job)); await wait(50);
    }
  }
  await http("localization.glossary.save", { id: "names", from: "en", to: "fr", expectedVersion: 0, terms: [{ source: "Rocket", target: "Fusée" }] });
  // Members can search and list organization glossaries by target language or keyword.
  const listedFr = await http("translation.glossary.list", { to: "fr", query: "nam" }, other) as { glossaries: { id: string; from: string; to: string; termCount: number }[] };
  assert.deepEqual(listedFr.glossaries.map(({ id, from, to, termCount }) => ({ id, from, to, termCount })), [{ id: "names", from: "en", to: "fr", termCount: 1 }]);
  const listedDe = await http("translation.glossary.list", { to: "de" }, other) as { glossaries: unknown[] };
  assert.deepEqual(listedDe.glossaries, []);
  const source = await http("office.document.create", { kind: "doc", name: "Original", text: "# Rocket" });
  await http("office.doc.write", { id: source.id, mode: "append", text: "Next Rocket" });
  const before = await http("office.doc.read", { id: source.id });
  const sheet = await http("office.document.create", { kind: "sheet", name: "Plan", rows: [["Rocket", 4, "=B1+2"]] });
  const deck = await http("office.document.create", { kind: "slide", name: "Slides" });
  await http("office.slide.add", { id: deck.id, slides: [{ title: "Rocket", body: "Next Rocket" }] });
  for (const [preset, model, api] of [["openai-compatible", "gpt-4.1", "/v1"], ["deepl", "deepl-translation", "/v2"]]) {
    const connection = await http("models.connection.create", { preset, name: preset, address: `http://127.0.0.1:${port}${api}`, key: "stub-key-for-tests" });
    assert.equal((await http("models.connection.test", { id: connection.id })).ok, true);
    await translator(connection.id, model);
    const key = { ...ada, "idempotency-key": "copy-" + preset };
    const request = { id: source.id, to: "fr", glossary: "names", name: "French" };
    const result = await task(request, key);
    assert.equal(result.state, "done", JSON.stringify(result.error));
    const file = result.output as { id: string; name: string };
    assert.equal(file.name, "French"); assert.notEqual(file.id, source.id);
    assert.match(await http("office.doc.read", { id: file.id }), /Fusée/);
    assert.equal(await http("office.doc.read", { id: source.id }), before);
    assert.deepEqual((await task(request, key)).output, result.output);
    const tab = (await task({ ...request, id: sheet.id })).output as { id: string };
    const cells = await http("office.sheet.read", { id: tab.id, range: "A1:C1" });
    assert.match(cells.values[0][0], /Fusée/); assert.deepEqual(cells.values[0].slice(1), [4, 6]); assert.equal(cells.formulas.C1, "=B1+2");
    const presentation = (await task({ ...request, id: deck.id })).output as { id: string };
    const slides = await http("office.slide.read", { id: presentation.id });
    assert.match(JSON.stringify(slides.slides[0].elements), /Fusée/);
  }
  assert.equal((await task({ id: source.id, to: "fr" }, other)).error?.code, "not_found");
  assert.equal((await task({ id: source.id, to: "de", glossary: "names" })).error?.code, "invalid_input");
  assert.equal((await task({ id: source.id, to: "fr", glossary: "missing" })).error?.code, "not_found");
  // Hold a response after the real request reaches the provider, so withdrawal and cancellation overlap translation deterministically.
  let entered = () => {};
  let release = () => {};
  const gate = createServer(async (request, response) => {
    if (request.url === "/v2/usage") { response.end("{}"); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { text: string[] };
    entered();
    await new Promise<void>(resolve => { release = resolve; });
    response.end(JSON.stringify({ translations: body.text.map(text => ({ text })) }));
  });
  await new Promise<void>(resolve => gate.listen(0, "127.0.0.1", resolve));
  context.after(() => { release(); gate.closeAllConnections(); gate.close(); });
  const gatePort = (gate.address() as import("node:net").AddressInfo).port;
  const slow = await http("models.connection.create", { preset: "deepl", address: "http://127.0.0.1:" + gatePort + "/v2", name: "Slow fixture", key: "synthetic" });
  await http("models.connection.test", { id: slow.id });
  await translator(slow.id, "deepl-translation");
  await http("drive.access.grant", { id: source.id, subject: { kind: "user", id: "grace" }, role: "viewer" });
  const during = async (actor: Headers, interrupt: (id: string) => Promise<unknown>) => {
    const arrived = new Promise<void>(resolve => { entered = resolve; });
    const queued = await http("translation.document.create", { id: source.id, to: "fr" }, actor);
    try {
      await Promise.race([arrived, wait(10000, undefined, { ref: false }).then(() => { throw new Error("The provider was never reached."); })]);
      await interrupt(queued.id);
    } finally { release(); }
    return finished(queued.id, actor);
  };
  const withdrawn = await during(other, () => http("drive.access.settings.update", { id: source.id, key: "take_out", value: "editor", expectedVersion: 0 }));
  assert.equal(withdrawn.error?.code, "forbidden");
  const cancelled = await during(ada, id => http("workspace.task.cancel", { id }, ada));
  assert.equal(cancelled.state, "cancelled", JSON.stringify(cancelled.error));
  const events = await database.work.outbox.list({ workspace: "default", type: "translation.document.created", limit: 100 });
  assert.equal(events.length, 6);
  assert.ok(events.every(event => Object.keys(event.data as object).sort().join(",") === "id,to"));
});
