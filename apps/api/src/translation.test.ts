import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  const http = async (id: string, input: object, actor = ada) => {
    const r = await capability(id, input, actor); assert.equal(r.status, 200, id + " " + JSON.stringify(r.body)); return r.body;
  };
  async function task(input: object, actor: Headers = ada) {
    const { id } = await http("translation.document.create", input, actor as typeof ada);
    const end = Date.now() + 30000;
    for (;;) {
      const job = await http("workspace.task.get", { id }, actor as typeof ada) as TaskView;
      if (["done", "failed", "cancelled"].includes(job.state)) return job;
      assert.ok(Date.now() < end, JSON.stringify(job)); await wait(50);
    }
  }
  await http("localization.glossary.save", { id: "names", from: "en", to: "fr", expectedVersion: 0, terms: [{ source: "Rocket", target: "Fusée" }] });
  const source = await http("office.document.create", { kind: "doc", name: "Original", text: "# Rocket" });
  await http("office.doc.write", { id: source.id, mode: "append", text: "Next Rocket" });
  const before = await http("office.doc.read", { id: source.id });
  const sheet = await http("office.document.create", { kind: "sheet", name: "Plan", rows: [["Rocket", 4, "=B1+2"]] });
  const deck = await http("office.document.create", { kind: "slide", name: "Slides" });
  await http("office.slide.add", { id: deck.id, slides: [{ title: "Rocket", body: "Next Rocket" }] });
  for (const [preset, model, api] of [["openai-compatible", "gpt-4.1", "/v1"], ["deepl", "deepl-translation", "/v2"]]) {
    const connection = await http("models.connection.create", { preset, name: preset, address: `http://127.0.0.1:${port}${api}`, key: "stub-key-for-tests" });
    assert.equal((await http("models.connection.test", { id: connection.id })).ok, true);
    await http("models.default.set", { kind: "translation", model: { connection: connection.id, model } });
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
  const events = await database.work.outbox.list({ workspace: "default", type: "translation.document.created", limit: 100 });
  assert.equal(events.length, 6);
  assert.ok(events.every(event => Object.keys(event.data as object).sort().join(",") === "id,to"));
});
