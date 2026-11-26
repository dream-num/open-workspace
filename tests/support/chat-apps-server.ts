import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { mentionThreadFixture } from "../../apps/api/src/mention-task-fixture.ts";
import { compose, installed } from "../../apps/api/src/server.ts";
import { turnOnWithDefaults } from "../../apps/api/src/testing.ts";
import { automationModule } from "../../modules/automation/server/index.ts";
import { TASK_CREDENTIALS } from "../../modules/automation/server/mention-dispatch.ts";
import { AUTOMATION_REPOSITORY } from "../../modules/automation/server/repository.ts";
import { sendOutside } from "../../modules/automation/server/testing.ts";
import { APPS_REPOSITORY } from "../../modules/identity/server/apps-repository.ts";
import { ACCOUNTS_REPOSITORY } from "../../modules/identity/server/repository.ts";
import { ORGANIZATION_REPOSITORY } from "../../modules/organization/server/repository.ts";
import type { AuthorizationDetail } from "../../platform/core/src/grant.ts";
import type { MentionTask } from "../../platform/core/src/mention-task.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { createHomeserver } from "./matrix-homeserver.mjs";
import { startMcpService } from "./mcp-service.mjs";
import { startModelStub } from "./model-stub.mjs";

const sessions: Record<string, string> = {};
const consent = new Map<string, AuthorizationDetail[]>();
// Let the browser observe the first queued state while the credential provider is looking up the grant.
const lookup = Promise.withResolvers<void>();
let approve: (task: string) => Promise<void>;
const grant = randomUUID();
const poll = "https://poll.example/a2a";
const fixture: ServerModule = {
  manifest: {
    id: "mentionfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, provides: [TASK_CREDENTIALS],
    requires: [ACCOUNTS_REPOSITORY, ORGANIZATION_REPOSITORY, AUTOMATION_REPOSITORY, APPS_REPOSITORY],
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
    await services.get(AUTOMATION_REPOSITORY).putConnector({
      id: "poll", workspace: "default", kind: "agent", name: "Poll", review: "allowed", enabled: true, timeoutMs: 120_000,
      address: poll, signIn: { kind: "none" }, audience: { everyone: false, people: ["ada"], groups: [], places: ["chat"] },
      data: { kinds: ["*"], private: false }, operations: [], card: { name: "Poll", description: "Create a poll in Chat", skills: [], iconUrl: "https://poll.example/icon.png", fetchedAt: now },
      version: 1, createdAt: now, changedAt: now, changedBy: "owner",
    });
    const apps = services.get(APPS_REPOSITORY);
    // Identity's consent preparation and reference issuance are the test seam until connector registration is settled.
    // The worker still reads AP1's real items and the pipeline applies the author's policy and grant.
    await apps.putClient({ id: "poll", name: "Poll", redirectUris: [], createdAt: now });
    await apps.putGrant({ id: grant, workspace: "default", clientId: "poll", userId: "ada", scopes: ["read", "write"], createdAt: now });
    let readTask: (workspace: string, task: string) => Promise<MentionTask | undefined>;
    services.provide(TASK_CREDENTIALS, {
      registerTasks(read) { readTask = read; },
      async grantItems(binding) { await lookup.promise; return apps.grantItemsOf(binding.person, binding.workspace, binding.client); },
      async consentUrl(binding, details) {
        consent.set(binding.task, details);
        return "/#/authorize?" + new URLSearchParams({ client_id: binding.client, authorization_details: JSON.stringify(details) });
      },
      async reference(binding) {
        const task = await readTask(binding.workspace, binding.task);
        assert.ok(task && task.author === binding.person && task.connector === binding.client);
        return randomUUID();
      },
      async end() {},
    });
    approve = async (task) => {
      const details = consent.get(task);
      assert.ok(details, "The worker must request consent before approval");
      for (const item of details) await apps.putGrantItem({ id: randomUUID(), grant, acts: item.actions, resource: item.resource,
        grantedBy: "ada", source: "consent", createdAt: Date.now(), confirm: false });
    };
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
const config = readConfig({
  WORKSPACE_AUTH: "accounts", WORKSPACE_URL: origin, WORKSPACE_DATA: process.argv[2], WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: "sqlite",
  WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_WEB_ROOT: "dist", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
  WORKSPACE_MODULES: "files,drive,office,organization,authorization,admin,chat,automation,models,copilot,mentionfixture,mentionthreadfixture",
  WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed",
  WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + matrixPort, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
});
const server = await compose(config, [...installed.map(module => module.manifest.id === "automation" ? automation : module), fixture, mentionThreadFixture]);
await server.app.listen({ port, host: "127.0.0.1" });

async function call(id: string, input: object, user = "owner") {
  const reply = await server.app.inject({ method: "POST", url: "/workspace-api/capabilities/" + id,
    headers: { cookie: "ow_session=" + sessions[user], origin }, payload: input });
  assert.equal(reply.statusCode, 200, id + " " + reply.json().message);
  return reply.json();
}
const tool = await call("automation.admin.connector.create", { name: "Sales", address: sales.mcp, signIn: { kind: "key" },
  audience: { people: ["ada"], places: ["chat"] }, allow: ["list_opportunities", "create_task"] });
await call("automation.connector.connect", { connector: tool.id, key: "key-ada" }, "ada");
await call("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, "ada");
process.send!({ origin, sessions, tool: tool.id });

process.on("message", async (command: { approve: string } | { checkCancel: string } | { started: string } | "lookup" | "enableTool" | "calls" | "stop") => {
  try {
    if (command === "stop") {
      lookup.resolve();
      await server.close();
      await Promise.all([matrix.close(), sales.close(), model.close()]);
      process.disconnect();
    } else if (command === "enableTool") {
      await call("copilot.policy.update", { key: "copilot.agentExternalActions", value: "ask", expectedVersion: 0 }, "ada");
      const provider = await call("models.connection.create", { preset: "openai-compatible", name: "Fixture", address: model.url, key: model.key });
      await call("models.connection.test", { id: provider.id });
      await call("models.default.set", { kind: "chat", model: { connection: provider.id, model: "gpt-4.1" } });
      await turnOnWithDefaults(async (id, input) => ({ status: 200, body: await call(id, input) }), ["copilot.assistant"]);
      const response = await fetch("http://127.0.0.1:" + model.port + "/stub/script", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        model: "gpt-4.1", responses: [
          { toolCalls: [{ name: "sales__list_opportunities", arguments: {} }] },
          { toolCalls: [{ name: "sales__create_task", arguments: { opportunity: "op-1", title: "Follow-up" } }] },
          { text: "The Acme renewal was reviewed." },
        ],
      }) });
      assert.ok(response.ok);
      process.send!({ ok: true });
    } else if (command === "lookup") {
      lookup.resolve();
      process.send!({ ok: true });
    } else if (command === "calls") {
      const calls = await (await fetch(sales.url + "/stub/calls")).json() as { user: string; tool: string }[];
      process.send!({ calls: calls.map(call => [call.user, call.tool]) });
    } else if ("started" in command) {
      process.send!({ started: started.has(command.started) });
    } else if ("checkCancel" in command) {
      process.send!({ cancelled: cancelled.has(command.checkCancel) });
    } else {
      await approve(command.approve);
      process.send!({ ok: true });
    }
  } catch (error) { process.send!({ error: error instanceof Error ? error.message : "Fixture command failed" }); }
});
