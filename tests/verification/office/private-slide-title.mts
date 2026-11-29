import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { accountsServer, turnOnWithDefaults } from "../../../apps/api/src/testing.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { localModels } from "../../../services/llm/runtime.ts";
import { serveModels } from "../../../services/llm/server.ts";

const directory = process.env.WORKSPACE_LLM_DIRECTORY;
if (!directory) throw new Error("Set WORKSPACE_LLM_DIRECTORY to the checked private Qwen weights.");

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": private Qwen proposes a saved slide title and proofreads a selected passage", { timeout: 90_000 }, async t => {
  const models = await localModels(directory);
  t.after(() => models.close());
  const key = randomBytes(32).toString("base64url");
  const server = serveModels(key, models);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "files,drive,office,exchange,admin,organization,authorization,models,copilot",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await app.person("ada", "owner", "default", 120_000);
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const call = (id: string, input: object) => app.capability(id, input, owner);
  const ok = async (id: string, input: object) => {
    const response = await call(id, input);
    assert.equal(response.status, 200, id + ": " + response.body.message);
    return response.body;
  };
  const connection = await ok("models.connection.create", { name: "Private presentation model", preset: "self-hosted", private: true,
    address: `http://127.0.0.1:${address.port}/v1`, key });
  assert.equal((await ok("models.connection.test", { id: connection.id })).ok, true);
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "qwen2.5-0.5b-instruct" } });
  await turnOnWithDefaults(call, ["copilot.assistant"]);
  async function finished(id: string) {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const { run } = await ok("copilot.run.read", { id });
      if (run.state !== "running") { assert.equal(run.state, "done", run.error); return run; }
      assert.ok(Date.now() < deadline, "The private writing model did not finish.");
      await wait(100);
    }
  }
  const { id } = await ok("office.document.create", { kind: "slide", name: "Operations" });
  const title = "This is the plan for the reopening of the East Bridge on Friday";
  const { slides } = await ok("office.slide.add", { id, slides: [{ title, body: "Private site survey", notes: "Private crew schedule" }, { title: "Warehouse inventory" }] });
  const slideId = slides[0].id;
  const unit = await app.call("POST", `/workspace-api/files/${id}/unit`, {}, owner);
  assert.equal(unit.status, 200);
  const titleRevision = unit.body.revision;
  const file = { workspace: "default", type: "drive.file", id };
  const run = await ok("copilot.run.start", { prompt: "Suggest a clearer slide title. Return only the replacement title.", slideAction: "suggestSlideTitle",
    context: { schemaVersion: 1, contextId: randomUUID(), workspaceId: "default", moduleId: "office", surfaceId: "slide:" + id, resources: [file],
      capturedAt: Date.now(), providerId: "office.slide", selection: { slide: slideId },
      contentRefs: [{ resource: file, capability: "office.slide.read", input: { id, slideId, titleRevision }, description: "The saved slide title" }] } });
  const current = await finished(run.id);
  assert.ok(current.steps.some((step: { capability: string; outcome: string }) => step.capability === "office.slide.read" && step.outcome === "done"));
  assert.match(current.answer, /bridge/i);
  assert.match(current.answer, /friday/i);
  assert.match(current.answer, /reopen/i);
  assert.ok(current.answer.length < title.length, "Expected a shorter title, received: " + current.answer);
  assert.deepEqual((await ok("office.slide.read", { id })).slides, slides);
  await ok("office.slide.change", { id, slide: slideId, change: "set_title", text: current.answer, expectedRevision: titleRevision });
  const changed = (await ok("office.slide.read", { id })).slides;
  assert.equal(changed[0].elements[0].text, current.answer);
  assert.deepEqual(changed[1], slides[1]);
  t.diagnostic("Reviewed synthetic title: " + current.answer);

  const neighbor = "Keep internal receipt 8942.";
  for (const [selected, correction] of [
    ["The box contain six bolts.", "The box contains six bolts."],
    ["We recieve the letters on Monday.", "We receive the letters on Monday."],
    ["Those folders are empty.", ""],
  ]) {
    const original = selected + " " + neighbor;
    const doc = await ok("office.document.create", { kind: "doc", name: "Workshop instructions", text: original });
    const docUnit = await app.call("POST", "/workspace-api/files/" + doc.id + "/unit", {}, owner);
    assert.equal(docUnit.status, 200);
    const range = { start: 0, end: selected.length, revision: docUnit.body.revision };
    const ref = { ...file, id: doc.id };
    const proofreading = await ok("copilot.run.start", { prompt: "Proofread the selected passage", docAction: "proofreadPassage",
      context: { schemaVersion: 1, contextId: randomUUID(), workspaceId: "default", moduleId: "office", surfaceId: "doc:" + doc.id, resources: [ref],
        capturedAt: Date.now(), providerId: "office.doc", selection: { start: range.start, end: range.end },
        contentRefs: [{ resource: ref, capability: "office.doc.read", input: { id: doc.id, range }, description: "Selected passage" }] } });
    const checked = await finished(proofreading.id);
    assert.equal(checked.answer, correction, selected);
    assert.equal(JSON.parse(await ok("office.doc.read", { id: doc.id })), original);
    if (correction) {
      await ok("office.doc.write", { id: doc.id, range, mode: "selection", text: checked.answer });
      assert.equal(JSON.parse(await ok("office.doc.read", { id: doc.id })), correction + " " + neighbor);
    }
  }
});
