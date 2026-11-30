import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": Bob delegates a confirmed task, revises the private editable draft and accepts it before completing (LAT-20)", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const ws = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,admin,authorization,localization,files,drive,office,models,copilot,todos,calendar,notifications",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  await ws.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await ws.person("ada", "owner"), bob = await ws.person("bob", "member");
  await ws.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object, who: Headers = bob) => {
    const result = await ws.capability(id, input, who);
    assert.equal(result.status, 200, id + " " + JSON.stringify(result.body));
    return result.body;
  };
  const connection = await ok("models.connection.create", { preset: "openai-compatible", name: "Test", address: model.url, key: model.key }, ada);
  await ok("models.connection.test", { id: connection.id }, ada);
  for (const [kind, chosen] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]])
    await ok("models.default.set", { kind, model: { connection: connection.id, model: chosen } }, ada);
  await turnOnWithDefaults((id, input) => ws.capability(id, input, ada), ["copilot.assistant", "copilot.agentWork"]);
  const script = (text: string) => fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: [{ toolCalls: [{ name: "give_answer", arguments: { text } }] }, { text: "Done." }] }) });
  const privateFile = await ok("office.document.create", { name: "Private forecast", kind: "smartdoc", text: "Confidential benchmark 73491." }, ada);
  const proposed = await ok("todos.item.create", { title: "Weekly report", source: { type: "drive.file", id: privateFile.id } }, ada);
  const task = await ok("todos.item.assign", { item: proposed.id, to: "bob" }, ada);
  const item = task.id;
  const current = () => ok("todos.item.get", { item });
  const denied = async (id: string, input: object, who: Headers = bob) => assert.notEqual((await ws.capability(id, input, who)).status, 200, id);
  async function delivered() {
    for (let i = 0; i < 300; i++) {
      const row = await current();
      assert.notEqual(row.agentWork.state, "failed", JSON.stringify(row.agentWork));
      if (row.agentWork.state === "in_review") return row;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail("The employee's draft was not delivered.");
  }
  await denied("todos.item.delegate", { item, expectedVersion: task.version });
  const open = await ok("todos.item.confirm", { item });
  assert.deepEqual(open.source, { type: "drive.file", available: false });
  const handoff = { item, expectedVersion: open.version, instruction: "Draft a report about customer renewals." };
  await denied("todos.item.delegate", handoff, ada);
  const fromProgram = (await ws.mcp("tools/call", { name: "todos_item_delegate", arguments: handoff }, bob)).body.result;
  assert.equal(fromProgram.isError, true, "a program cannot impersonate Bob's decision");
  await script("# Renewals\nThree customers renewed.");
  const queued = await ok("todos.item.delegate", handoff);
  assert.equal(queued.agentWork.state, "queued");
  await ok("todos.item.delegate", handoff);
  const first = await delivered();
  assert.equal(first.state, "open");
  assert.equal((await ok("copilot.run.read", { id: first.agentWork.run })).run.state, "done");
  assert.equal((await ok("todos.item.get", { item }, ada)).agentWork, undefined);
  await denied("copilot.run.read", { id: first.agentWork.run }, ada);
  await denied("office.doc.read", { id: first.agentWork.file }, ada);
  assert.match(await ok("office.doc.read", { id: first.agentWork.file }), /Three customers renewed/);
  await denied("todos.item.complete", { item });
  await denied("todos.item.review", { item, decision: "accept", expectedVersion: first.version }, ada);
  await denied("todos.item.review", { item, decision: "revise", expectedVersion: first.version });
  await ok("office.doc.write", { id: first.agentWork.file, text: "Bob confirmed the renewal dates." });
  await script("# Revised renewals\nThree customers renewed in November.");
  const revision = { item, decision: "revise", feedback: "Include the month.", expectedVersion: first.version };
  await ok("todos.item.review", revision);
  await ok("todos.item.review", revision);
  const revised = await delivered();
  assert.notEqual(revised.agentWork.run, first.agentWork.run);
  assert.notEqual(revised.agentWork.file, first.agentWork.file);
  assert.match(await ok("office.doc.read", { id: revised.agentWork.file }), /renewed in November/);
  assert.match(await ok("office.doc.read", { id: first.agentWork.file }), /Bob confirmed the renewal dates/);
  const requests = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { tools?: string[]; messages?: unknown }[];
  const calls = requests.filter(request => request.tools?.includes("give_answer"));
  assert.equal(calls.length, 4, "one drafting run and one revision");
  assert.ok(calls.every(request => request.tools?.every(tool => tool === "give_answer")));
  assert.doesNotMatch(JSON.stringify(calls), /Confidential benchmark|73491/);
  assert.match(JSON.stringify(calls[2].messages), /Bob confirmed the renewal dates/);
  const decision = { item, decision: "accept", expectedVersion: revised.version };
  const accepted = await ok("todos.item.review", decision);
  assert.deepEqual([accepted.state, accepted.agentWork.state], ["open", "accepted"]);
  await ok("todos.item.review", decision);
  assert.equal((await ok("todos.item.complete", { item })).item.state, "done");

  const blocked = await ok("todos.item.create", { title: "Prepare a second draft" });
  const rules = await ok("copilot.policy.get", {});
  const write = rules.find((entry: { key: string }) => entry.key === "copilot.agentWriteActions");
  await ok("copilot.policy.update", { key: write.key, value: "forbidden", expectedVersion: write.version });
  await script("This attempt must respect the writing rule.");
  await ok("todos.item.delegate", { item: blocked.id, expectedVersion: blocked.version });
  let refused = await ok("todos.item.get", { item: blocked.id });
  for (let i = 0; refused.agentWork.state !== "failed" && i < 250; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    refused = await ok("todos.item.get", { item: blocked.id });
  }
  assert.equal(refused.agentWork.state, "failed", JSON.stringify(refused.agentWork));
  assert.equal(refused.agentWork.file, undefined);
  assert.equal(refused.canDelegate, true, "the owner can correct the rule and explicitly retry");
  assert.equal(refused.state, "open");
});
