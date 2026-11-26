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
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import type { ExecutionContext } from "../../../platform/core/src/context.ts";
import { AGENT_RUNS, type AgentRunRequest, type AgentRuns, type AgentRunUpdate } from "../../../platform/server-core/src/agent-runs.ts";
import { CAPABILITIES, contextFor } from "../../../platform/server-core/src/capabilities.ts";
import { CHAT_POSTS, type ChatPosts } from "../../../platform/server-core/src/chat-posts.ts";
import { MENTION_TASKS } from "../../../platform/server-core/src/mention-tasks.ts";
import { PLATFORM_API, type ServerModule } from "../../../platform/server-core/src/module.ts";
import { createHomeserver } from "../../support/matrix-homeserver.mjs";
import { startMcpService } from "../../support/mcp-service.mjs";
import { startModelStub } from "../../support/model-stub.mjs";

// Stream B owns the dispatcher. Admission, the tool calls and the app's replies use the installed modules.
function taskDispatcher() {
  let posts: ChatPosts;
  let runs: AgentRuns;
  const started = new Map<string, { request: AgentRunRequest; context: ExecutionContext }>();
  const controller = new AbortController();
  const states = new Map<string, AgentRunUpdate[]>();
  const operations = ["list_opportunities", "create_task"];
  const provider: ServerModule = {
    manifest: { id: "taskfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, requires: [CAPABILITIES, AGENT_RUNS], provides: [MENTION_TASKS] },
    start(_host, services) {
      const registry = services.get(CAPABILITIES);
      runs = services.get(AGENT_RUNS);
      services.provide(MENTION_TASKS, {
        async start({ message: task, ...target }) {
          const context = contextFor({
            kind: "person", user: { id: target.requester, name: target.requester }, scopes: ["read", "write"],
            workspace: { id: target.workspace, name: target.workspace, role: "member" },
          }, "automation");
          const source = await registry.execute("chat.message.get", { conversation: target.conversation, message: task }, context) as { text: string };
          const updates: AgentRunUpdate[] = [];
          states.set(task, updates);
          const request = { task, prompt: source.text, connector: target.connector, operations };
          started.set(task, { request, context });
          await runs.start(request, context, async (update) => {
            await posts.setState({ ...target, task, state: update.state });
            if (update.state === "completed") await posts.post({ ...target, task, text: update.answer });
            updates.push(update);
          }, controller.signal);
        },
      });
      return {};
    },
  };
  const consumer: ServerModule = {
    manifest: { id: "postfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, requires: [CHAT_POSTS] },
    start(_host, services) { posts = services.get(CHAT_POSTS); return {}; },
  };
  async function until(task: string, state: AgentRunUpdate["state"]) {
    const end = Date.now() + 20_000;
    while (!states.get(task)?.some((entry) => entry.state === state)) {
      const updates = states.get(task);
      assert.ok(!updates?.some((entry) => entry.state === "failed") && Date.now() < end, "Expected " + state + ", got " + JSON.stringify(updates));
      await delay(40);
    }
  }
  async function replay(task: string, allowed = operations) {
    const previous = started.get(task);
    assert.ok(previous);
    const updates: AgentRunUpdate[] = [];
    await runs.start({ ...previous.request, operations: allowed }, previous.context, async (update) => { updates.push(update); });
    return updates;
  }
  return { provider, consumer, until, replay, stop: () => controller.abort() };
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
  const dispatcher = taskDispatcher();
  const automation = automationModule((request) => {
    assert.equal(request.url, sales.mcp);
    return sendOutside(request);
  });
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat,models,copilot,automation,taskfixture,postfixture",
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_DATABASE: engine,
    ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }),
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: matrixKey,
  }, [...installed.map((module) => module.manifest.id === "automation" ? automation : module), dispatcher.provider, dispatcher.consumer])
    .finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await server.person("hedy", "owner");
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
  const provider = await setup("models.connection.create", { preset: "openai-compatible", name: "Fixture", address: model.url, key: model.key });
  assert.equal((await setup("models.connection.test", { id: provider.id })).ok, true);
  await setup("models.default.set", { kind: "chat", model: { connection: provider.id, model: "gpt-4.1" } });
  await turnOnWithDefaults((id, input) => server.capability(id, input, admin), ["copilot.assistant"]);
  assert.equal((await ready()).state, "ready");
  const add = async (name: string) => setup("automation.admin.connector.create", {
    name, address: sales.mcp, signIn: { kind: "key" }, audience: { people: ["ada"], places: ["chat"] },
    allow: ["list_opportunities", "create_task", "get_opportunity"],
  });
  const { id } = await add("Sales");
  const other = await add("Other service");
  for (const connector of [id, other.id]) await setup("automation.connector.connect", { connector, key: "key-ada" }, ada);
  // Step 2a checks the A2A card review even for MCP. Seed admission until Stream B
  // derives it from allowed operations, keeping the real audience and place checks.
  const admitted = await server.database.automation.connector("default", id);
  assert.ok(admitted);
  assert.ok(await server.database.automation.putConnector({ ...admitted, review: "allowed", version: admitted.version + 1 }, admitted.version));

  try {
    for (const channel of ["http", "mcp"]) await t.test(channel, async () => {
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
      const conversation = (await ok("chat.conversation.create", { name: channel, kind: "space", people: ["bob"] })).id;
      const thread = (await ok("chat.message.send", { conversation, text: "Sales follow-up" })).id;
      const input = { conversation, thread, text: "@Sales list my opportunities and create a follow-up", mentions: [
        { ref: { kind: "connector", id, resource: { type: "chat.conversation", workspace: "default", id: conversation } }, start: 0, length: 6 },
      ] };
      assert.ok((await call("chat.message.send", input, bob)).error);
      await fetch(sales.url + "/stub/reset", { method: "POST" });
      const modelBase = "http://127.0.0.1:" + model.port;
      await fetch(modelBase + "/stub/reset", { method: "POST" });
      const answer = "Follow-up created for the Acme renewal.";
      await fetch(modelBase + "/stub/script", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        model: "gpt-4.1", responses: [
          { toolCalls: [{ name: "sales__list_opportunities", arguments: {} }] },
          { toolCalls: [{ name: "sales__create_task", arguments: { opportunity: "op-1", title: "Follow-up" } }] }, { text: answer },
        ],
      }) });
      const task = (await ok("chat.message.send", { ...input, id: randomUUID() })).id;
      await dispatcher.until(task, "waiting_for_input");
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
      const { ask } = (await ok("copilot.run.read", { id: task })).run;
      assert.equal(ask.capability, "automation.connection.write");
      const approval = { id: task, ask: ask.id, allow: true };
      assert.ok((await call("copilot.run.answer", approval, bob)).error);
      assert.deepEqual(await calls(), [["ada", "list_opportunities"]]);
      await ok("copilot.run.answer", approval);
      await dispatcher.until(task, "completed");
      assert.deepEqual(await calls(), [["ada", "list_opportunities"], ["ada", "create_task"]]);
      const replies = (await ok("chat.message.list", { conversation, thread }, bob)).messages as { sender: object; text: string; task?: { state: string } }[];
      assert.ok(replies.some((reply) => reply.task?.state === "completed"));
      assert.deepEqual(replies.find((reply) => reply.text === answer)?.sender, { kind: "app", id, name: "Sales" });
      const logged = await server.database.work.audit.list({ workspace: "default", actor: "ada", capability: "automation.connection.write", limit: 20 });
      assert.ok(logged.some((record) => record.taskId === task && record.actor.agent?.id && record.outcome === "done"));
      const count = (await modelTurns()).length;
      assert.deepEqual(await dispatcher.replay(task), [{ state: "completed", answer }]);
      assert.equal((await dispatcher.replay(task, ["get_opportunity"])).at(-1)?.state, "failed");
      assert.equal((await modelTurns()).length, count);
      assert.deepEqual(await calls(), [["ada", "list_opportunities"], ["ada", "create_task"]]);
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
      await dispatcher.until(message.id, "completed");
      const calls = await (await fetch(sales.url + "/stub/calls")).json() as { user: string; tool: string }[];
      assert.deepEqual(calls.map(({ user, tool }) => [user, tool]), [["cleo", "list_opportunities"]]);
    });
  } finally {
    dispatcher.stop();
  }
});
