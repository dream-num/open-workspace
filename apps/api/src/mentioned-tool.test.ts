import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { automationModule } from "@open-workspace/automation-server";
import { sendOutside } from "@open-workspace/automation-server/testing";
import { routes } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { MentionTaskView } from "@open-workspace/core/mention-task";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import { finished } from "@open-workspace/core/task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_RUNS, type AgentRuns, type AgentRunRequest, type AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import { contextFor } from "@open-workspace/server-core/capabilities";
import { MENTION_TASKS, type MentionTasks } from "@open-workspace/server-core/mention-tasks";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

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
  const { startMcpService } = await import(new URL("../../../tests/support/mcp-service.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const sales = await startMcpService();
  t.after(() => sales.close());
  const model = await startModelStub();
  t.after(() => model.close());
  const matrixKey = "chat-mention-task-fixture";
  const matrix = createHomeserver({ jwtKey: matrixKey, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  let tasks!: MentionTasks;
  let runs!: AgentRuns;
  let starts!: () => Parameters<AgentRuns["start"]>[];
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
  async function stopPendingRun(request: AgentRunRequest, caller: Parameters<AgentRuns["start"]>[1]) {
    const saved = await server.database.copilot.run("default", request.task);
    if (!saved || saved.endedAt !== undefined) return;
    // A parked run can outlive its worker attempt, even after its author has left Chat.
    await runs.start(request, caller, async () => {}, AbortSignal.abort());
    assert.ok((await server.database.copilot.run("default", request.task))?.endedAt, "Copilot did not settle the pending run");
  }
  async function mentionTask(t: TestContext, message: string) {
    const task = await until(async () => (await server.database.automation.mentionTaskFor("default", message, id))?.id, "Chat did not create a task");
    t.after(async () => {
      try {
        const queued = await setup("workspace.task.get", { id: task }, ada);
        if (!finished(queued.state)) {
          await setup(mentionTaskCapabilities.cancel, { id: task }, ada);
          await until(async () => finished((await setup("workspace.task.get", { id: task }, ada)).state) || undefined, "The queue did not settle the mention");
        }
      } finally {
        const delivery = starts().find(([request]) => request.task === task);
        if (delivery) await stopPendingRun(delivery[0], delivery[1]);
      }
    });
    return task;
  }
  const unavailable = await ready();
  assert.notEqual(unavailable.state, "ready");
  assert.ok(unavailable.reason);
  const add = async (name: string) => setup("automation.admin.connector.create", {
    name, address: sales.mcp, signIn: { kind: "key" }, audience: { people: ["ada"], places: ["chat"] },
    allow: ["list_opportunities", "create_task"],
  });
  const { id } = await add("Sales");
  const other = await add("Other service");
  const { connection: personal } = await setup("automation.connector.connect", { connector: id, key: "key-ada" }, ada);
  await setup("automation.connector.connect", { connector: other.id, key: "key-ada" }, ada);
  const outsideRead = (connection: string, operation: string) => ({ workspace: "default", type: "automation.connector", id, source: { connection, id: operation } });
  const context = contextFor({ kind: "person", user: { id: "ada", name: "ada" }, workspace: { id: "default", name: "default", role: "member" }, scopes: ["read", "write"] }, "automation");
  await t.test("both forms of agent run report no_model before creating a run or calling the model", async t => {
    for (const tools of [{ tools: "own" } as const, { connector: id, operations: ["list_opportunities"] }]) {
      const task = randomUUID();
      const request = { task, prompt: "Read", ...tools };
      t.after(() => stopPendingRun(request, context));
      const outcome = await runs.start(request, context, async update => { assert.fail("An unstarted run reported " + update.state); });
      assert.deepEqual(outcome, { reason: "no_model" });
      assert.ok(!await server.database.copilot.run("default", task));
    }
    const requests = await (await fetch("http://127.0.0.1:" + model.port + "/stub/requests")).json() as { path: string }[];
    assert.ok(!requests.some(entry => entry.path === "/v1/chat/completions"));
  });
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

  await t.test("a person's own tools can be used without mentioning a connector", async t => {
    const base = "http://127.0.0.1:" + model.port;
    await fetch(base + "/stub/reset", { method: "POST" });
    await fetch(base + "/stub/script", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: "Ready to help." }] }) });
    const request = { task: randomUUID(), prompt: "What can you do for me?", tools: "own" } as const;
    t.after(() => stopPendingRun(request, context));
    const updates: AgentRunUpdate[] = [];
    const report = async (update: AgentRunUpdate) => { updates.push(update); };
    await runs.start(request, context, report);
    const completed = await until(async () => updates.find(update => update.state === "completed"), "The own-tools run did not complete");
    assert.deepEqual(completed, { state: "completed", answer: "Ready to help." });
    const replay: AgentRunUpdate[] = [];
    await runs.start(request, context, async update => { replay.push(update); });
    assert.deepEqual(replay, [completed]);
    const requests = await (await fetch(base + "/stub/requests")).json() as { path: string; tools: string[] }[];
    const turns = requests.filter(entry => entry.path === "/v1/chat/completions");
    assert.equal(turns.length, 1);
    assert.ok(turns[0].tools.length <= 12 && turns[0].tools.includes("find_workspace_tools"));
    assert.ok(turns[0].tools.some(name => !name.includes("__")), "the person's workspace tools were offered");
  });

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
    for (const decision of ["approve", "decline", "remove author"]) await t.test(decision, async t => {
      const allow = decision !== "decline";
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
      const task = await mentionTask(t, message);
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
      assert.equal(otherView.state, waiting.state);
      assert.equal(otherView.ask, undefined);
      assert.equal(otherView.question, undefined);
      const waitingRows = await until(async () => {
        const { messages } = await ok("chat.message.list", { conversation, thread }, bob);
        return messages.some((reply: { sender: { kind: string; id: string }; task?: { task: string; state: string } }) =>
          reply.sender.kind === "app" && reply.sender.id === id && reply.task?.task === task && reply.task.state === "waiting_for_input") ? messages : undefined;
      }, "The app did not post its waiting state in the thread");
      assert.ok(!JSON.stringify(waitingRows).includes(waiting.ask.id));
      assert.ok(!JSON.stringify(waitingRows).includes(JSON.stringify(waiting.question).slice(1, -1)));
      const approval = { id: task, ask: waiting.ask.id, allow };
      assert.ok((await call(mentionTaskCapabilities.answer, approval, bob)).error);
      assert.ok((await call(mentionTaskCapabilities.answer, { ...approval, ask: randomUUID() })).error);
      assert.deepEqual(await calls(), [["ada", "list_opportunities"]]);
      if (decision === "remove author") {
        const record = await server.database.copilot.run("default", task);
        assert.ok(record);
        await ok("chat.conversation.leave", { conversation });
        assert.ok((await call(mentionTaskCapabilities.get, { id: task })).error);
        assert.ok((await call(mentionTaskCapabilities.answer, approval)).error);
        assert.ok((await call("copilot.run.read", { id: task, after: 0 })).error);
        assert.ok((await call("copilot.session.read", { id: record.session })).error);
        const listed = await ok("copilot.session.list", {});
        assert.ok(!listed.some((entry: { id: string }) => entry.id === record.session));
        assert.deepEqual(await calls(), [["ada", "list_opportunities"]]);
        return;
      }
      await ok(mentionTaskCapabilities.answer, approval);
      await until(async () => {
        const view = await get();
        if (view.state === "failed") assert.fail(view.reason);
        return view.state === "completed" ? view : undefined;
      }, "The task did not complete after the decision");
      const expectedCalls = allow ? [["ada", "list_opportunities"], ["ada", "create_task"]] : [["ada", "list_opportunities"]];
      assert.deepEqual(await calls(), expectedCalls);
      const completedRows = await until(async () => {
        const rows = (await ok("chat.message.list", { conversation, thread }, bob)).messages as { sender: object; text: string; task?: { state: string; task: string } }[];
        return rows.some(reply => reply.task?.task === task && reply.task.state === "completed") ? rows : undefined;
      }, "The completed state was absent from the thread");
      const own = await get();
      assert.equal(own.answer, answer);
      // A declined write gives the model a private gate response without a resource reference.
      const read = allow ? [outsideRead(personal.id, "list_opportunities"), outsideRead(personal.id, "create_task")] : undefined;
      assert.deepEqual(own.read, read);
      const shared = await get(bob);
      assert.equal(shared.state, "completed");
      assert.equal(shared.answer, undefined);
      assert.ok(!JSON.stringify(completedRows).includes(answer));
      const logged = await server.database.work.audit.list({ workspace: "default", actor: "ada", capability: "automation.connection.write", limit: 20 });
      assert.equal(logged.some((record) => record.taskId === task && record.actor.agent?.id && record.outcome === "done"), allow);
      // The mentioned tool task appears in its author's My agents activity with the mention source (AGP-087, AGP-042).
      const activity = await ok("identity.activity.list", { task: `copilot.run:${task}` }) as { tasks: { id: string; agent: { kind: string }; from: { kind: string }; steps: { capability?: string; outcome?: string }[] }[] };
      assert.equal(activity.tasks.length, 1);
      assert.deepEqual([activity.tasks[0].id, activity.tasks[0].agent.kind, activity.tasks[0].from], [`copilot.run:${task}`, "inside", { kind: "mention" }]);
      assert.ok(activity.tasks[0].steps.some(step => step.capability === "automation.connection.read"));
      assert.equal(activity.tasks[0].steps.some(step => step.capability === "automation.connection.write" && step.outcome === "done"), allow);
      assert.equal((await call("identity.activity.list", { task: `copilot.run:${task}` }, bob)).error, true);
      const count = (await modelTurns()).length;
      const priorDeliveries = starts().filter(([request]) => request.task === task);
      assert.ok(priorDeliveries.length > 0);
      assert.equal((await ok("chat.message.send", send)).id, message);
      await tasks.start({ workspace: "default", conversation, thread, message, connector: id, requester: "ada" });
      assert.equal((await server.database.automation.mentionTaskFor("default", message, id))?.id, task);
      const deliveries = starts().filter(([request]) => request.task === task);
      assert.equal(deliveries.length, priorDeliveries.length);
      const [[request, context]] = deliveries;
      assert.ok(!("tools" in request));
      assert.equal(context.actor.id, "ada");
      assert.equal(request.connector, id);
      assert.deepEqual(request.operations.toSorted(), ["create_task", "list_opportunities"]);
      const updates: AgentRunUpdate[] = [];
      const report = async (update: AgentRunUpdate) => { updates.push(update); };
      await runs.start(request, context, report);
      assert.deepEqual(updates, [{ state: "completed", answer, ...(read && { read }) }]);
      assert.equal((await modelTurns()).length, count);
      assert.deepEqual(await calls(), expectedCalls);
    });
    // A read-only mention completes without a human decision. Withdrawing its unused write
    // later narrows what a replay could do, while preserving the original read and answer.
    await t.test("a completed personal read", async t => {
      const modelBase = "http://127.0.0.1:" + model.port;
      await fetch(sales.url + "/stub/reset", { method: "POST" });
      await fetch(modelBase + "/stub/reset", { method: "POST" });
      const answer = "Ada's private sales opportunities include Acme renewal.";
      await fetch(modelBase + "/stub/script", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "gpt-4.1", responses: [{ toolCalls: [{ name: "sales__list_opportunities", arguments: {} }] }, { text: answer }],
        }),
      });
      const conversation = (await ok("chat.conversation.create", { name: "Private read", kind: "space", people: ["bob"] })).id;
      const thread = (await ok("chat.message.send", { conversation, text: "Today's sales" })).id;
      const source = await ok("chat.message.send", { conversation, thread, text: "@Sales list opportunities", mentions: [
        { ref: { kind: "connector", id, resource: { type: "chat.conversation", workspace: "default", id: conversation } }, start: 0, length: 6 },
      ] });
      const task = await mentionTask(t, source.id);
      await until(async () => {
        const view: MentionTaskView = await ok(mentionTaskCapabilities.get, { id: task });
        if (view.state === "failed") assert.fail(view.reason);
        return view.state === "completed" || undefined;
      }, "The personal read did not complete");
      await t.test("B1: only the author can read the answer from their personal sales account", async () => {
        const own: MentionTaskView = await ok(mentionTaskCapabilities.get, { id: task });
        assert.equal(own.answer, answer);
        assert.deepEqual(own.read, [outsideRead(personal.id, "list_opportunities")]);
        const shared: MentionTaskView = await ok(mentionTaskCapabilities.get, { id: task }, bob);
        assert.equal(shared.state, "completed");
        assert.equal(shared.answer, undefined);
        const messages = await until(async () => {
          const { messages } = await ok("chat.message.list", { conversation, thread }, bob);
          return messages.some((row: { task?: { task: string; state: string } }) => row.task?.task === task && row.task.state === "completed") ? messages : undefined;
        }, "Bob did not receive the completed state in the thread");
        assert.ok(!JSON.stringify(messages).includes(answer));
      });
      await t.test("C4: withdrawing an unused operation preserves the saved result on redelivery", async t => {
        const current = await server.database.automation.connector("default", id);
        assert.ok(current);
        const narrowed = await setup("automation.admin.connector.update", { id, expectedVersion: current.version, disallow: ["create_task"] });
        t.after(() => setup("automation.admin.connector.update", { id, expectedVersion: narrowed.version, allow: ["create_task"] }));
        const delivery = starts().find(([request]) => request.task === task);
        assert.ok(delivery);
        const [request, caller] = delivery;
        assert.ok(!("tools" in request));
        assert.equal(request.connector, id);
        assert.ok(request.operations.includes("create_task"));
        const updates: AgentRunUpdate[] = [];
        const report = async (update: AgentRunUpdate) => { updates.push(update); };
        await runs.start({ ...request, operations: ["list_opportunities"] }, caller, report);
        assert.deepEqual(updates, [{ state: "completed", answer, read: [outsideRead(personal.id, "list_opportunities")] }]);
        await runs.start({ ...request, connector: other.id }, caller, report);
        assert.equal(updates.at(-1)?.state, "failed");
        const requests = await (await fetch(modelBase + "/stub/requests")).json() as { path: string }[];
        assert.equal(requests.filter(entry => entry.path === "/v1/chat/completions").length, 2);
        const calls = await (await fetch(sales.url + "/stub/calls")).json() as { tool: string }[];
        assert.deepEqual(calls.map(entry => entry.tool), ["list_opportunities"]);
      });
      await t.test("C1: leaving the source conversation removes the completed turn from Copilot history", async () => {
        const stored = await server.database.copilot.run("default", task);
        assert.ok(stored);
        await ok("chat.conversation.leave", { conversation });
        for (const [capability, input] of [
          ["copilot.run.read", { id: task, after: 0 }], ["copilot.session.read", { id: stored.session }], [mentionTaskCapabilities.get, { id: task }],
        ] as const) {
          const response = await call(capability, input);
          assert.ok(response.error, capability);
          assert.ok(["forbidden", "not_found"].includes(response.value.code), capability);
        }
        const sessions = await ok("copilot.session.list", {});
        assert.ok(!sessions.some((entry: { id: string }) => entry.id === stored.session));
      });
    });
  });
  await t.test("a prompt-only connector answer has no external sources on completion or replay", async t => {
    const answer = "Team meeting on Friday.";
    await fetch(sales.url + "/stub/reset", { method: "POST" });
    await fetch("http://127.0.0.1:" + model.port + "/stub/script", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: answer }] }),
    });
    const conversation = (await setup("chat.conversation.create", { name: "Team meeting", kind: "space", people: ["bob"] }, ada)).id;
    const source = await setup("chat.message.send", { conversation, text: "@Sales restate: team meeting on Friday.", mentions: [
      { ref: { kind: "connector", id, resource: { type: "chat.conversation", workspace: "default", id: conversation } }, start: 0, length: 6 },
    ] }, ada);
    const task = await mentionTask(t, source.id);
    const shared = await until(async () => {
      const view: MentionTaskView = await setup(mentionTaskCapabilities.get, { id: task }, bob);
      if (view.state === "failed") assert.fail((await setup(mentionTaskCapabilities.get, { id: task }, ada)).reason);
      return view.state === "completed" ? view : undefined;
    }, "Bob did not receive the prompt-only answer");
    assert.equal(shared.answer, answer);
    assert.deepEqual(shared.read, []);
    const delivery = starts().find(([request]) => request.task === task);
    assert.ok(delivery);
    const updates: AgentRunUpdate[] = [];
    await runs.start(delivery[0], delivery[1], async update => { updates.push(update); });
    assert.deepEqual(updates, [{ state: "completed", answer, read: [] }]);
    assert.deepEqual(await (await fetch(sales.url + "/stub/calls")).json(), []);
  });
  await t.test("a member can use an organization connection they are named on", async t => {
    await setup("automation.connector.disconnect", { connector: id }, ada);
    const organization = await setup("automation.admin.connector.connection.create", {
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
    const task = await mentionTask(t, message.id);
    const completed = await until(async () => {
      const view: MentionTaskView = await setup(mentionTaskCapabilities.get, { id: task }, ada);
      if (view.state === "failed") assert.fail(view.reason);
      return view.state === "completed" ? view : undefined;
    }, "The organization connection task did not complete");
    assert.deepEqual(completed.read, [outsideRead(organization.id, "list_opportunities")]);
    const calls = await (await fetch(sales.url + "/stub/calls")).json() as { user: string; tool: string }[];
    assert.deepEqual(calls.map(({ user, tool }) => [user, tool]), [["cleo", "list_opportunities"]]);
  });
});
