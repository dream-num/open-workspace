import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { compose, installed } from "../../apps/api/src/server.ts";
import { turnOnWithDefaults } from "../../apps/api/src/testing.ts";
import { automationModule } from "../../modules/automation/server/index.ts";
import { AUTOMATION_REPOSITORY } from "../../modules/automation/server/repository.ts";
import { sendOutside } from "../../modules/automation/server/testing.ts";
import { ACCOUNTS_REPOSITORY } from "../../modules/identity/server/repository.ts";
import { ORGANIZATION_REPOSITORY } from "../../modules/organization/server/repository.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { TASKS, type Tasks } from "../../platform/server-core/src/tasks/queue.ts";
import { createHomeserver } from "./matrix-homeserver.mjs";
import { startMcpService } from "./mcp-service.mjs";
import { startModelStub } from "./model-stub.mjs";

const sessions: Record<string, string> = {};
const releaseQueue = Promise.withResolvers<void>();
let tasks!: Tasks;
let addReviewGuests: () => Promise<void>;
const poll = "https://poll.example/a2a";
const fixture: ServerModule = {
  manifest: {
    id: "mentionfixture", version: "0.1.0", platform: PLATFORM_API, testing: true,
    requires: [ACCOUNTS_REPOSITORY, ORGANIZATION_REPOSITORY, AUTOMATION_REPOSITORY, TASKS],
  },
  async start(_host, services) {
    const now = Date.now();
    const accounts = services.get(ACCOUNTS_REPOSITORY);
    for (const [id, name] of [["ada", "Ada Lovelace"], ["grace", "Grace Hopper"], ["owner", "Organization owner"]]) {
      const email = id + "@example.test";
      await accounts.putUser({ id, name, email }, now, true);
      await services.get(ORGANIZATION_REPOSITORY).putMember("default", id, id === "owner" ? "owner" : "member", "active", "test", now);
      sessions[id] = randomUUID();
      await accounts.putSession(createHash("sha256").update(sessions[id]).digest("hex"), id, now, now + 3_600_000);
      if (id === "owner") {
        await accounts.addAdministrator(email, now);
        await accounts.claimAdministrator(email, id);
      }
    }
    addReviewGuests = async () => {
      const people = services.get(ORGANIZATION_REPOSITORY);
      for (let i = 0; i < 32; i++) {
        const id = "guest-" + i;
        await accounts.putUser({ id, name: "Guest " + i, email: id + "@example.test" }, now, true);
        await people.putMember("default", id, "guest", "active", "test", now);
      }
    };
    await services.get(AUTOMATION_REPOSITORY).putConnector({
      id: "poll", workspace: "default", kind: "agent", name: "Poll", review: "allowed", enabled: true, timeoutMs: 120_000,
      address: poll, signIn: { kind: "none" }, audience: { everyone: false, people: ["ada"], groups: [], places: ["chat"] },
      data: { kinds: ["*"], private: false }, operations: [], card: { name: "Poll", description: "Create a poll in Chat", skills: [], iconUrl: "https://poll.example/icon.png", fetchedAt: now },
      version: 1, createdAt: now, changedAt: now, changedBy: "owner",
    });
    tasks = services.get(TASKS);
    return {};
  },
};

const sales = await startMcpService();
const model = await startModelStub();
const cancelled = new Set<string>();
const started = new Set<string>();
const automation = automationModule(async request => {
  if (request.url === sales.mcp) return sendOutside(request);
  assert.equal(request.url, poll);
  const { method, id, params } = JSON.parse(request.body!);
  const remote = params.id ?? params.message?.taskId ?? params.message?.messageId;
  const text = params.message?.parts.find((part: {text?: string}) => part.text)?.text ?? "";
  let outcome = "WORKING";
  if (method === "CancelTask") { outcome = "CANCELED"; cancelled.add(remote); }
  else if (method === "SendMessage") {
    started.add(remote);
    if (params.message.taskId || text.includes("private")) outcome = "COMPLETED";
    else if (text.includes("question")) outcome = "INPUT_REQUIRED";
    else if (text.includes("fail")) outcome = "FAILED";
  }
  const task = { id: remote, status: { state: "TASK_STATE_" + outcome,
    ...(outcome === "INPUT_REQUIRED" && !text.includes("silent question") && { message: { parts: [{ text: "Which day should the poll suggest?" }] } }) },
    ...(outcome === "COMPLETED" && { artifacts: [{ parts: [{ text: "<b>Poll results</b> https://poll.example/results" }] }] }) };
  return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ jsonrpc: "2.0", id, result: method === "SendMessage" ? { task } : task }) };
});

const key = randomUUID();
const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
const matrixPort = await matrix.listen(0);
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const port = (probe.address() as AddressInfo).port;
await new Promise<void>(done => probe.close(() => done()));
const origin = "http://127.0.0.1:" + port;
const postgres = process.env.WORKSPACE_DATABASE === "postgres" ? await startTestPostgres(process.env.WORKSPACE_TEST_DATABASE_URL ?? process.env.WORKSPACE_DATABASE_URL) : undefined;
const config = readConfig({
  WORKSPACE_AUTH: "accounts", WORKSPACE_URL: origin, WORKSPACE_SITES_ORIGIN: "http://localhost:" + port, WORKSPACE_DATA: process.argv[2], WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: postgres ? "postgres" : "sqlite", WORKSPACE_DATABASE_URL: await postgres?.database(),
  WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_WEB_ROOT: "dist", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
  WORKSPACE_MODULES: "files,drive,office,exchange,knowledge,organization,authorization,admin,chat,rtc,meet,automation,models,copilot,sites,mentionfixture",
  WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed",
  WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + matrixPort, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
});
const server = await compose(config, [...installed.map(module => module.manifest.id === "automation" ? automation : module), fixture]);
await server.app.listen({ port, host: "127.0.0.1" });

tasks.define({ kind: "mentionfixture.queue.wait", queue: "automation", description: "Hold a worker slot.", run: () => releaseQueue.promise });

async function call(id: string, input: object, user = "owner") {
  const reply = await server.app.inject({ method: "POST", url: "/workspace-api/capabilities/" + id,
    headers: { host: new URL(origin).host, cookie: "ow_session=" + sessions[user], origin }, payload: input });
  assert.equal(reply.statusCode, 200, id + " " + reply.json().message);
  return reply.json();
}
const tool = await call("automation.admin.connector.create", { name: "Sales", address: sales.mcp, signIn: { kind: "key" },
  audience: { people: ["ada"], places: ["chat"] }, allow: ["list_opportunities", "create_task"] });
await call("automation.connector.connect", { connector: tool.id, key: "key-ada" }, "ada");
await call("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, "ada");
process.send!({ origin, sessions, tool: tool.id });

async function configureModel(feature: string, responses: object[]) {
  const provider = await call("models.connection.create", { preset: "openai-compatible", name: "Fixture", address: model.url, key: model.key });
  await call("models.connection.test", { id: provider.id });
  await call("models.default.set", { kind: "chat", model: { connection: provider.id, model: "gpt-4.1" } });
  await turnOnWithDefaults(async (id, input) => ({ status: 200, body: await call(id, input) }), [feature]);
  const response = await fetch("http://127.0.0.1:" + model.port + "/stub/script", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }),
  });
  assert.ok(response.ok);
}

let externalPolicyVersion = 0;
process.on("message", async (command: { externalActions: "allowed" | "forbidden" } | { checkCancel: string } | { started: string } | { draftAnnouncement: string } | { sharedAnswer: string } | "reviewGuests" | "holdQueue" | "releaseQueue" | "enableTool" | "modelPrompts" | "calls" | "stop") => {
  try {
    if (command === "stop") {
      releaseQueue.resolve();
      await server.close();
      await postgres?.stop();
      await Promise.all([matrix.close(), sales.close(), model.close()]);
      process.disconnect();
    } else if (command === "enableTool") {
      await call("copilot.policy.update", { key: "copilot.agentExternalActions", value: "ask", expectedVersion: 0 }, "ada");
      await configureModel("copilot.assistant", [
        { toolCalls: [{ name: "sales__list_opportunities", arguments: {} }] },
        { toolCalls: [{ name: "sales__create_task", arguments: { opportunity: "op-1", title: "Follow-up" } }] },
        { text: "The Acme renewal was reviewed." },
      ]);
      process.send!({ ok: true });
    } else if (command === "holdQueue") {
      // Keep the mention in the real queue until the browser observes its first state.
      const queue = (await tasks.stats()).find(row => row.queue.name === "automation")!.queue;
      for (let i = 0; i < Math.min(queue.concurrency, queue.organizationShare); i++) {
        await tasks.enqueue("mentionfixture.queue.wait", {}, { workspace: "default", actor: { kind: "person", id: "ada", name: "Ada" },
          scopes: ["read"], channel: "automation", requestId: randomUUID() }, { priority: "interactive" });
      }
      process.send!({ ok: true });
    } else if (command === "releaseQueue") {
      releaseQueue.resolve();
      process.send!({ ok: true });
    } else if (command === "reviewGuests") {
      await addReviewGuests();
      process.send!({ ok: true });
    } else if (command === "modelPrompts") {
      const requests = await (await fetch("http://127.0.0.1:" + model.port + "/stub/requests")).json() as { path: string; messages: { role: string; content: string }[] }[];
      const prompts = requests.filter(request => request.path === "/v1/chat/completions").flatMap(request => request.messages.filter(message => message.role === "user").map(message => message.content));
      process.send!({ prompts });
    } else if (command === "calls") {
      const calls = await (await fetch(sales.url + "/stub/calls")).json() as { user: string; tool: string }[];
      process.send!({ calls: calls.map(call => [call.user, call.tool]) });
    } else if ("draftAnnouncement" in command) {
      await configureModel("automation.aiSteps", [{ text: JSON.stringify({ text: command.draftAnnouncement }) }]);
      process.send!({ ok: true });
    } else if ("sharedAnswer" in command) {
      await turnOnWithDefaults(async (id, input) => ({ status: 200, body: await call(id, input) }), ["knowledge.answers"]);
      const response = await fetch("http://127.0.0.1:" + model.port + "/stub/script", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ found: true, answer: command.sharedAnswer, used: [1] }) }] }) });
      assert.ok(response.ok);
      process.send!({ ok: true });
    } else if ("externalActions" in command) {
      await call("admin.setting.change", { key: "copilot.agentExternalActions", value: command.externalActions, expectedVersion: externalPolicyVersion });
      externalPolicyVersion++;
      process.send!({ ok: true });
    } else if ("started" in command) {
      process.send!({ started: started.has(command.started) });
    } else if ("checkCancel" in command) {
      process.send!({ cancelled: cancelled.has(command.checkCancel) });
    }
  } catch (error) { process.send!({ error: error instanceof Error ? error.message : "Fixture command failed" }); }
});
