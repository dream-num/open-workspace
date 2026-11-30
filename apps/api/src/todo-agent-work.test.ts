import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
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
  const ada = await ws.person("ada", "owner", "default", 300_000), bob = await ws.person("bob", "member", "default", 300_000);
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
  const personal = await ok("copilot.agent.get", {});
  await ok("copilot.agent.update", { name: "Juniper", expectedVersion: personal.version });
  const script = (text: string) => fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: [{ toolCalls: [{ name: "give_answer", arguments: { text } }] }, { text: "Done." }]
      .map(response => ({ ...response, promptIncludes: "Prepare a private editable draft for" })) }) });
  const upload = await ws.call("POST", routes.files, { kind: "upload", name: "Private forecast.txt", parentId: null }, ada);
  assert.equal(upload.status, 201);
  const saved = await ws.server.app.inject({ method: "PUT", url: routes.fileBytes(upload.body.id),
    headers: { ...ada, host: "127.0.0.1:4999", "content-type": "application/octet-stream" }, payload: Buffer.from("Confidential benchmark 73491.") });
  assert.equal(saved.statusCode, 200, saved.body);
  const proposed = await ok("todos.item.create", { title: "Weekly report", source: { type: "drive.file", id: upload.body.id } }, ada);
  const task = await ok("todos.item.assign", { item: proposed.id, to: "bob" }, ada);
  const item = task.id;
  const denied = async (id: string, input: object, who: Headers = bob) => assert.notEqual((await ws.capability(id, input, who)).status, 200, id);
  async function untilWork(id: string, state: "in_review" | "failed") {
    for (let i = 0; i < 300; i++) {
      const row = await ok("todos.item.get", { item: id });
      if (row.agentWork.state === state) return row;
      if (row.agentWork.state === "failed") {
        const privateRun = row.agentWork.run && await ok("copilot.run.read", { id: row.agentWork.run });
        assert.fail(JSON.stringify({ work: row.agentWork, run: privateRun?.run }));
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail("The employee's draft did not reach " + state);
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
  const first = await untilWork(item, "in_review");
  assert.equal(first.state, "open");
  assert.equal((await ok("copilot.run.read", { id: first.agentWork.run })).run.state, "done");
  assert.equal((await ok("todos.item.get", { item }, ada)).agentWork, undefined);
  await denied("copilot.run.read", { id: first.agentWork.run }, ada);
  await denied("office.doc.read", { id: first.agentWork.file }, ada);
  assert.match(await ok("office.doc.read", { id: first.agentWork.file }), /Three customers renewed/);
  const outputs = (await ok("copilot.agent.status", {})).outputs;
  assert.equal(outputs.filter((output: { run?: string; resource?: { id: string } }) => output.run === first.agentWork.run && output.resource?.id === first.agentWork.file).length, 1);
  const notices = (await ok("notifications.notification.list", { app: "todos" })).notifications;
  assert.equal(notices.filter((notice: { title: string }) => notice.title.includes("Juniper")).length, 1);
  await denied("todos.item.complete", { item });
  await denied("todos.item.review", { item, decision: "accept", expectedVersion: first.version }, ada);
  await denied("todos.item.review", { item, decision: "revise", expectedVersion: first.version });
  await ok("office.doc.write", { id: first.agentWork.file, text: "Bob confirmed the renewal dates." });
  await script("# Revised renewals\nThree customers renewed in November.");
  const revision = { item, decision: "revise", feedback: "Include the month.", expectedVersion: first.version };
  await ok("todos.item.review", revision);
  await ok("todos.item.review", revision);
  const revised = await untilWork(item, "in_review");
  assert.notEqual(revised.agentWork.run, first.agentWork.run);
  assert.notEqual(revised.agentWork.file, first.agentWork.file);
  assert.match(await ok("office.doc.read", { id: revised.agentWork.file }), /renewed in November/);
  assert.match(await ok("office.doc.read", { id: first.agentWork.file }), /Bob confirmed the renewal dates/);
  const requests = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { tools?: string[]; messages?: unknown }[];
  const calls = requests.filter(request => request.tools?.includes("give_answer") && JSON.stringify(request.messages).includes("Prepare a private editable draft for"));
  assert.equal(calls.length, 4, "one drafting run and one revision");
  assert.ok(calls.every(request => request.tools?.every(tool => tool === "give_answer")));
  assert.doesNotMatch(JSON.stringify(calls), /Confidential benchmark|73491/);
  assert.equal(JSON.stringify(calls).includes(upload.body.id), false);
  assert.match(JSON.stringify(calls[2].messages), /Bob confirmed the renewal dates/);
  const file = { id: revised.agentWork.file };
  assert.equal(revised.agentWork.acceptedLink, undefined);
  await ok("office.doc.write", { ...file, mode: "append", text: "已复核十一月的数字。" });
  const acceptedText: string = JSON.parse(await ok("office.doc.read", file));
  const digest = createHash("sha256").update(acceptedText, "utf8").digest("hex");
  const decision = { item, decision: "accept", expectedVersion: revised.version };
  const accepted = await ok("todos.item.review", decision);
  assert.deepEqual([accepted.state, accepted.agentWork.state], ["open", "accepted"]);
  assert.deepEqual([accepted.agentWork.acceptedDigest, accepted.agentWork.acceptedLink], [digest, `/d/${file.id}?review=${digest}`]);
  await ok("office.doc.write", { ...file, mode: "append", text: "A later figure Bob has not reviewed." });
  assert.notEqual(JSON.parse(await ok("office.doc.read", file)), acceptedText);
  assert.deepEqual((await ok("todos.item.review", decision)).agentWork, accepted.agentWork);
  assert.equal((await ok("todos.item.complete", { item })).item.state, "done");
  assert.deepEqual((await ok("todos.item.review", decision)).agentWork, accepted.agentWork);
  assert.equal((await ok("todos.item.get", { item }, ada)).agentWork, undefined);
  // A task accepted before version links existed still opens its file without claiming the latest text was approved.
  await ws.database.todos.atomically(async store => {
    const old = await store.todo("default", item);
    assert.ok(old?.agentWork);
    delete old.agentWork.acceptedDigest;
    await store.putTodo(old);
  });
  const legacy = (await ok("todos.item.get", { item })).agentWork;
  assert.deepEqual([legacy.state, legacy.file, legacy.acceptedLink, legacy.acceptedDigest], ["accepted", file.id, undefined, undefined]);

  const blocked = await ok("todos.item.create", { title: "Prepare a second draft" });
  const rules = await ok("copilot.policy.get", {});
  const write = rules.find((entry: { key: string }) => entry.key === "copilot.agentWriteActions");
  const proactive = rules.find((entry: { key: string }) => entry.key === "copilot.agentProactive");
  await ok("copilot.policy.update", { key: proactive.key, value: false, expectedVersion: proactive.version });
  await ok("copilot.policy.update", { key: write.key, value: "forbidden", expectedVersion: write.version });
  await script("This attempt must respect the writing rule.");
  await ok("todos.item.delegate", { item: blocked.id, expectedVersion: blocked.version });
  const refused = await untilWork(blocked.id, "failed");
  assert.equal(refused.agentWork.file, undefined);
  assert.equal(refused.canDelegate, true, "the owner can correct the rule and explicitly retry");
  assert.equal(refused.state, "open");
  await ok("copilot.agent.stop", {});
  const retry = { item: blocked.id, expectedVersion: refused.version };
  await ok("todos.item.delegate", retry);
  await ok("todos.item.delegate", retry);
  const stopped = await untilWork(blocked.id, "failed");
  assert.match(stopped.agentWork.error, /stopped|paused/i);
  assert.equal(stopped.agentWork.run, undefined, "the stopped agent made no model call");
});
