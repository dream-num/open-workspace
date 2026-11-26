import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { installed } from "../../../apps/api/src/server.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "../../../apps/api/src/testing.ts";
import { automationModule } from "../../../modules/automation/server/index.ts";
import { sendOutside } from "../../../modules/automation/server/testing.ts";
import { routes } from "../../../platform/core/src/api.ts";
import { toolName, type CatalogEntry } from "../../../platform/core/src/capability.ts";
import { mentionTaskCapabilities } from "../../../platform/core/src/mention.ts";
import type { MentionTaskView } from "../../../platform/core/src/mention-task.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { AGENT_RUNS, type AgentRuns, type AgentRunUpdate } from "../../../platform/server-core/src/agent-runs.ts";
import { MENTION_TASKS, type MentionTasks } from "../../../platform/server-core/src/mention-tasks.ts";
import { PLATFORM_API, type ServerModule } from "../../../platform/server-core/src/module.ts";
import { createHomeserver } from "../../support/matrix-homeserver.mjs";
import { startMcpService } from "../../support/mcp-service.mjs";
import { startModelStub } from "../../support/model-stub.mjs";

async function until<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  const end = Date.now() + 20_000;
  do {
    const found = await read();
    if (found !== undefined) return found;
    await delay(40);
  } while (Date.now() < end);
  assert.fail(description);
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a tool mentioned in Chat (AGP-AT-08)", async (t) => {
  const sales = await startMcpService();
  t.after(() => sales.close());
  const model = await startModelStub();
  t.after(() => model.close());
  const matrixKey = "chat-mention-task-fixture";
  const matrix = createHomeserver({ jwtKey: matrixKey, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  let tasks: MentionTasks;
  let runs: AgentRuns;
  let starts: () => Parameters<AgentRuns["start"]>[];
  const observer: ServerModule = {
    manifest: { id: "mentionobserver", version: "0.1.0", platform: PLATFORM_API, testing: true, requires: [MENTION_TASKS, AGENT_RUNS] },
    start(_host, services) {
      tasks = services.get(MENTION_TASKS);
      runs = services.get(AGENT_RUNS);
      const observed = t.mock.method(runs, "start");
      starts = () => observed.mock.calls.map(call => call.arguments);
      return {};
    },
  };
  const automation = automationModule((request) => {
    assert.equal(request.url, sales.mcp);
    return sendOutside(request);
  });
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat,models,copilot,automation,mentionobserver",
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_DATABASE: engine,
    ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }),
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: matrixKey,
  }, [...installed.map((module) => module.manifest.id === "automation" ? automation : module), observer])
    .finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await server.person("hedy", "owner", "default", 3_600_000);
  const ada = await server.person("ada", "member", "default", 3_600_000);
  const bob = await server.person("bob", "member", "default", 3_600_000);
  const setup = async (id: string, input: object, who = admin) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, id + ": " + answer.body.message);
    return answer.body;
  };
  await server.database.accounts.addAdministrator("hedy@example.com", Date.now());
  await server.database.accounts.claimAdministrator("hedy@example.com", "hedy");
  const ready = async () => {
    const catalog = await server.call("GET", routes.capabilities, undefined, ada);
    assert.equal(catalog.status, 200);
    return (catalog.body as CatalogEntry[]).find((entry) => entry.id === "copilot.run.start")!.availability;
  };
  const unavailable = await ready();
  assert.notEqual(unavailable.state, "ready");
  assert.ok(unavailable.reason);
  const add = async (name: string) => setup("automation.admin.connector.create", {
    name, address: sales.mcp, signIn: { kind: "key" }, audience: { people: ["ada"], places: ["chat"] },
    allow: ["list_opportunities", "create_task"],
  });
  const { id } = await add("Sales");
  const other = await add("Other service");
  for (const connector of [id, other.id]) await setup("automation.connector.connect", { connector, key: "key-ada" }, ada);
  const noModelConversation = (await setup("chat.conversation.create", { name: "No model", kind: "space", people: ["bob"] }, ada)).id;
  const unavailableHere = await setup("chat.conversation.get", { conversation: noModelConversation }, ada);
  assert.ok(unavailableHere.mentionableConnectors.some((entry: { id: string }) => entry.id === id));
  const blocked = await server.capability("chat.message.send", { conversation: noModelConversation, text: "@Sales", mentions: [
    { ref: { kind: "connector", id, resource: { type: "chat.conversation", workspace: "default", id: noModelConversation } }, start: 0, length: 6 },
  ] }, ada);
  assert.equal(blocked.status, 400);
  assert.match(blocked.body.message, /not admitted/);
  const provider = await setup("models.connection.create", { preset: "openai-compatible", name: "Fixture", address: model.url, key: model.key });
  assert.equal((await setup("models.connection.test", { id: provider.id })).ok, true);
  await setup("models.default.set", { kind: "chat", model: { connection: provider.id, model: "gpt-4.1" } });
  await turnOnWithDefaults((id, input) => server.capability(id, input, admin), ["copilot.assistant"]);
  assert.equal((await ready()).state, "ready");

  for (const channel of ["http", "mcp"]) await t.test(channel, async t => {
    async function call(id: string, input: object, who: Headers = ada) {
      if (channel === "http") {
        const reply = await server.capability(id, input, who);
        return { error: reply.status >= 400, value: reply.body };
      }
      const reply = await server.mcp("tools/call", { name: toolName(id), arguments: input }, who);
      const result = reply.body.result;
      assert.ok(result, id + ": " + reply.body.error?.message);
      return { error: !!result.isError, value: result.isError ? result.structuredContent : JSON.parse(result.content[0].text) };
    }
    async function ok(id: string, input: object, who = ada) {
      const answer = await call(id, input, who);
      assert.equal(answer.error, false, id + ": " + answer.value.message);
      return answer.value;
    }
    for (const allow of [true, false]) await t.test(allow ? "approve a write" : "decline a write", async () => {
      const conversation = (await ok("chat.conversation.create", { name: channel, kind: "space", people: ["bob"] })).id;
      const thread = (await ok("chat.message.send", { conversation, text: "Sales follow-up" })).id;
      const input = { conversation, thread, text: "@Sales list my opportunities and create a follow-up", mentions: [
        { ref: { kind: "connector", id, resource: { type: "chat.conversation", workspace: "default", id: conversation } }, start: 0, length: 6 },
      ] };
      assert.ok((await call("chat.message.send", input, bob)).error);
      await fetch(sales.url + "/stub/reset", { method: "POST" });
      const modelBase = "http://127.0.0.1:" + model.port;
      await fetch(modelBase + "/stub/reset", { method: "POST" });
      const answer = allow ? "Follow-up created for the Acme renewal." : "The follow-up was declined.";
      await fetch(modelBase + "/stub/script", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        model: "gpt-4.1", responses: [
          { toolCalls: [{ name: "sales__list_opportunities", arguments: {} }] },
          { toolCalls: [{ name: "sales__create_task", arguments: { opportunity: "op-1", title: "Follow-up" } }] }, { text: answer },
        ],
      }) });
      const send = { ...input, id: randomUUID() };
      const message = (await ok("chat.message.send", send)).id;
      const task = await until(async () => (await server.database.automation.mentionTaskFor("default", message, id))?.id, "Chat did not create a task");
      const get = (who = ada): Promise<MentionTaskView> => ok(mentionTaskCapabilities.get, { id: task }, who);
      const waiting = await until(async () => {
        const view = await get();
        if (view.state === "failed") assert.fail(view.reason);
        return view.ask ? view : undefined;
      }, "The write did not ask for approval");
      const calls = async () => (await (await fetch(sales.url + "/stub/calls")).json() as { user: string; tool: string }[]).map(({ user, tool }) => [user, tool]);
      assert.deepEqual(await calls(), [["ada", "list_opportunities"]]);
      async function modelTurns() {
        const requests = await (await fetch(modelBase + "/stub/requests")).json() as { path: string; tools: string[]; messages: { role: string; content: unknown }[] }[];
        return requests.filter((request) => request.path === "/v1/chat/completions");
      }
      const turns = await modelTurns();
      assert.equal(turns.length, 2);
      for (const turn of turns) assert.deepEqual(turn.tools.toSorted(), ["sales__create_task", "sales__list_opportunities"]);
      const result = JSON.stringify(turns[1].messages.filter((message) => message.role === "tool"));
      assert.match(result, /Acme renewal/);
      assert.doesNotMatch(result, /Initech expansion/);
      assert.equal(waiting.state, "waiting_for_input");
      assert.equal(waiting.waitReason, "input");
      assert.ok(waiting.ask && waiting.question);
      const otherView = await get(bob);
      assert.equal(otherView.question, waiting.question);
      assert.equal(otherView.ask, undefined);
      await until(async () => {
        const { messages } = await ok("chat.message.list", { conversation, thread }, bob);
        return messages.find((reply: { sender: { kind: string; id: string }; task?: { task: string; state: string } }) =>
          reply.sender.kind === "app" && reply.sender.id === id && reply.task?.task === task && reply.task.state === "waiting_for_input");
      }, "The app did not post its waiting state in the thread");
      const approval = { id: task, ask: waiting.ask.id, allow };
      assert.ok((await call(mentionTaskCapabilities.answer, approval, bob)).error);
      assert.ok((await call(mentionTaskCapabilities.answer, { ...approval, ask: randomUUID() })).error);
      assert.deepEqual(await calls(), [["ada", "list_opportunities"]]);
      await ok(mentionTaskCapabilities.answer, approval);
      await until(async () => {
        const view = await get();
        if (view.state === "failed") assert.fail(view.reason);
        return view.state === "completed" ? view : undefined;
      }, "The task did not complete after the decision");
      const expectedCalls = allow ? [["ada", "list_opportunities"], ["ada", "create_task"]] : [["ada", "list_opportunities"]];
      assert.deepEqual(await calls(), expectedCalls);
      const replies = await until(async () => {
        const rows = (await ok("chat.message.list", { conversation, thread }, bob)).messages as { sender: object; text: string; task?: { state: string; task: string } }[];
        return rows.some(reply => reply.task?.task === task && reply.task.state === "completed") ? rows : undefined;
      }, "The completed state was absent from the thread");
      assert.deepEqual(replies.find((reply) => reply.text === answer)?.sender, { kind: "app", id, name: "Sales" });
      const logged = await server.database.work.audit.list({ workspace: "default", actor: "ada", capability: "automation.connection.write", limit: 20 });
      assert.equal(logged.some((record) => record.taskId === task && record.actor.agent?.id && record.outcome === "done"), allow);
      const count = (await modelTurns()).length;
      assert.equal((await ok("chat.message.send", send)).id, message);
      await tasks.start({ workspace: "default", conversation, thread, message, connector: id, requester: "ada" });
      assert.equal((await server.database.automation.mentionTaskFor("default", message, id))?.id, task);
      const deliveries = starts().filter(([request]) => request.task === task);
      assert.equal(deliveries.length, 1);
      const [[request, context]] = deliveries;
      assert.ok(!("tools" in request));
      assert.equal(context.actor.id, "ada");
      assert.equal(request.connector, id);
      assert.deepEqual(request.operations.toSorted(), ["create_task", "list_opportunities"]);
      const updates: AgentRunUpdate[] = [];
      const report = async (update: AgentRunUpdate) => { updates.push(update); };
      await runs.start(request, context, report);
      assert.deepEqual(updates, [{ state: "completed", answer }]);
      await runs.start({ ...request, operations: ["get_opportunity"] }, context, report);
      assert.equal(updates.at(-1)?.state, "failed");
      assert.equal((await modelTurns()).length, count);
      assert.deepEqual(await calls(), expectedCalls);
    });
  });
  await t.test("a member can use an organization connection they are named on", async () => {
    await setup("automation.connector.disconnect", { connector: id }, ada);
    await setup("automation.admin.connector.connection.create", {
      connector: id, key: "key-cleo", name: "Sales team", users: { people: ["ada"] },
    });
    await fetch(sales.url + "/stub/reset", { method: "POST" });
    await fetch("http://127.0.0.1:" + model.port + "/stub/script", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        model: "gpt-4.1", responses: [{ toolCalls: [{ name: "sales__list_opportunities", arguments: {} }] }, { text: "Read the team's opportunities." }],
      }),
    });
    const conversation = (await setup("chat.conversation.create", { name: "Team sales", kind: "space", people: ["bob"] }, ada)).id;
    const message = await setup("chat.message.send", { conversation, text: "@Sales list opportunities", mentions: [
      { ref: { kind: "connector", id, resource: { type: "chat.conversation", workspace: "default", id: conversation } }, start: 0, length: 6 },
    ] }, ada);
    await until(async () => {
      const task = await server.database.automation.mentionTaskFor("default", message.id, id);
      if (task?.state === "failed") assert.fail(task.reason);
      return task?.state === "completed" ? task.id : undefined;
    }, "The organization connection task did not complete");
    const calls = await (await fetch(sales.url + "/stub/calls")).json() as { user: string; tool: string }[];
    assert.deepEqual(calls.map(({ user, tool }) => [user, tool]), [["cleo", "list_opportunities"]]);
  });
});
