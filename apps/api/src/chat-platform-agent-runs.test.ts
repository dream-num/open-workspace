import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { botUserId, mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { DelegatedPlatformMention } from "@open-workspace/core/chat-platform-grants";
import { chatPlatformCapabilities, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { platformAgentRunTask } from "@open-workspace/core/chat-platform-runs";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { finished, type TaskView } from "@open-workspace/core/task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_RUNS, type AgentRunRequest, type AgentRuns } from "@open-workspace/server-core/agent-runs";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

const botToken = "fixture-only-agent-bot-token";
const modelKey = "fixture-only-provider-secret";
const privateQuestion = "fixture private approval question";
const origin = "https://workspace.example.test";
const thread = "1800000000.120000";
const workspace = "default";

function safe(value: unknown) {
  const output = JSON.stringify(value);
  assert.ok([botToken, testSecret, modelKey, privateQuestion].every(secret => !output.includes(secret)), "Private data appeared in output.");
}

async function fixture(t: TestContext, engine: "sqlite" | "postgres", start: AgentRuns["start"], limitFirstPost = false) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const logs: string[] = [];
  const calls: { request: AgentRunRequest; context: ExecutionContext }[] = [];
  const messages: { method: string; channel: string; text: string; thread_ts?: string; ts?: string; user?: string }[] = [];
  let events!: Events, tasks!: Tasks, authorization!: Authorization, registry!: CapabilityRegistry;
  const fixtureModule: ServerModule = {
    manifest: { id: "agentfixture", platform: 1, version: "0.1.0", testing: true, requires: [TASKS, EVENTS, AUTHORIZATION, CAPABILITIES], provides: [AGENT_RUNS] },
    start(_context, services) {
      events = services.get(EVENTS);
      tasks = services.get(TASKS);
      authorization = services.get(AUTHORIZATION);
      registry = services.get(CAPABILITIES);
      services.provide(AGENT_RUNS, { start: async (request, as, report, signal) => {
        calls.push({ request, context: as });
        return start(request, as, report, signal);
      } });
      return {};
    },
  };
  let throttled = false;
  const ws = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_URL: origin, WORKSPACE_MODULES: "agentfixture,slack,authorization,organization,localization,files,drive",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, fixtureModule], {
    log: createLogger({ level: "debug", format: "json", write: line => logs.push(line) }),
    async outsideTransport(request) {
      assert.ok(request.headers.authorization === `Bearer ${botToken}`);
      const method = new URL(request.url).pathname;
      if (method === "/api/auth.test") return { status: 200, body: JSON.stringify({ ok: true, user_id: botUserId, bot_id: "fixture-bot" }) };
      safe(request.body);
      if (limitFirstPost && !throttled) {
        throttled = true;
        return { status: 429, body: "", retryAfterMs: 10 };
      }
      messages.push({ method, ...JSON.parse(request.body) });
      return { status: 200, body: JSON.stringify({ ok: true, ts: `123.${messages.length}` }) };
    },
  }).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(() => pg.stop());
  const admin = await ws.person("fixture-admin", "owner");
  const created = await ws.capability(chatPlatformCapabilities.create.id, { platform: "slack", installation: mention.team_id }, admin);
  assert.equal(created.status, 200);
  const installation = created.body.installation;
  const configured = await ws.capability(chatPlatformCapabilities.update.id, { id: installation.id, botToken, signingSecret: testSecret }, admin);
  assert.equal(configured.status, 200);
  safe([created.body, configured.body]);
  const client: string = installation.grantRequest?.client ?? "fixture-chat-client";
  const members = new Set<string>();
  if (!installation.grantRequest) {
    // Stream A supplies the installation client, its resource resolver and the delegation in the signed hand-over.
    await ws.database.apps.putClient({ id: client, name: "Fixture bot", redirectUris: [], createdAt: Date.now() });
    authorization.register({ type: "identity.app", resolve: async (org, ids, context) => new Map(
      org === workspace && ids.includes(client) && members.has(context.actor.id) ? [[client, { owner: context.actor.id, parents: [] }]] : []) });
  }
  const app = await ws.database.apps.client(client);
  assert.ok(app);
  const botName = app.name;
  async function member(account: string, once = false) {
    const headers = await ws.person(account, "member");
    members.add(account);
    const now = Date.now();
    await ws.database.apps.putGrant({ id: account + "-grant", workspace, userId: account, clientId: client, scopes: ["read", "write"], createdAt: now });
    await ws.database.apps.putGrantItem({ id: account + "-reply", grant: account + "-grant", acts: ["reply"],
      resource: { kind: "identity.app", id: client }, confirm: false, source: "consent", grantedBy: account, createdAt: now }, once);
    await ws.database.chatPlatforms.createLink(workspace, { platform: "slack", workspace: mention.team_id, user: account + "-speaker" }, account, now);
    return headers;
  }
  async function post(account: string, id: string, type = "app_mention") {
    const body = JSON.stringify({ ...mention, event_id: id, event: { ...mention.event, type, user: account + "-speaker", text: "Prompt for " + id, thread_ts: thread } });
    const signature = signed(body, String(Math.floor(Date.now() / 1000)));
    const response = await ws.call("POST", new URL(installation.requestUrl).pathname, body, { "content-type": "application/json", ...signature.headers as Headers });
    assert.equal(response.status, 200);
    safe(response.body);
  }
  async function handOver(account: string, id: string) {
    await post(account, id);
    const rows = await events.list({ workspace, type: chatPlatformEvents.mention.type, limit: 100 });
    const original = rows.find(event => (event.data as DelegatedPlatformMention).deliveryId === id);
    assert.ok(original);
    const data = original.data as DelegatedPlatformMention;
    if (data.delegation) return;
    await events.publish({ workspace, actor: SYSTEM_ACTOR, channel: "http", scopes: [], requestId: original.requestid },
      original.type, { ...data, delegation: { client, name: botName, grant: account + "-grant" } }, { subject: original.subject });
  }
  async function dispatch() {
    await events.dispatch();
    await tasks.tick();
  }
  async function done(count: number) {
    let runs: TaskView[] = [];
    await t.waitFor(async () => {
      await tasks.tick();
      const all = await tasks.list({ workspace, limit: 150 });
      const refused = all.find(task => task.kind === "workspace.event.deliver" && task.state === "failed");
      assert.ok(!refused, refused?.error?.message);
      runs = all.filter(task => task.kind === platformAgentRunTask);
      assert.equal(runs.length, count);
      assert.ok(runs.every(task => finished(task.state)));
    }, { timeout: 10000, interval: 15 });
    await tasks.idle();
    await checkOutput();
    return runs;
  }
  async function checkOutput() {
    const records = await ws.database.work.tasks.list({ workspace, limit: 150 });
    safe([logs, records, await ws.database.work.audit.list({ workspace, limit: 150 }), await events.list({ workspace, limit: 150 }), messages]);
  }
  return { ...ws, member, post, handOver, dispatch, done, calls, messages, client, botName, installation, events, tasks, registry,
    throttled: () => throttled };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: AGP-090 and AGP-AT-03 run once per signed delivery with the speaker's grant and private task history`, async t => {
    let fileUrl: string;
    const ws = await fixture(t, engine, async (request, as, report) => {
      await Promise.all([report({ state: "queued" }), report({ state: "running" })]);
      await report({ state: "completed", answer: as.actor.id + " answered " + request.prompt + " " + fileUrl });
    }, true);
    const ada = await ws.member("ada"), grace = await ws.member("grace");
    const created = await ws.call("POST", routes.files, { name: "Fixture report", kind: "upload", parentId: null }, ada);
    assert.ok(created.status >= 200 && created.status < 300);
    const file: string = created.body.id;
    fileUrl = new URL(routes.fileLink(file), origin).href;
    await ws.handOver("ada", "one");
    await ws.handOver("ada", "one");
    await ws.handOver("grace", "two");
    await ws.dispatch();
    const ended = await ws.done(2);
    assert.deepEqual(ended.map(task => task.state), ["done", "done"]);
    assert.equal(ws.calls.length, 2);
    assert.ok(ws.throttled());
    for (const [account, delivery, who] of [["ada", "one", ada], ["grace", "two", grace]] as const) {
      const task = ended.find(task => task.actor.id === account)!;
      const call = ws.calls.find(call => call.context.actor.id === account)!;
      assert.deepEqual(call.request, { task: task.id, prompt: "Prompt for " + delivery, tools: "own" });
      assert.equal(call.context.workspace, workspace);
      assert.equal(call.context.actor.kind, "person");
      assert.deepEqual(call.context.delegation, { grant: account + "-grant", client: ws.client, name: ws.botName });
      const stored = await ws.database.work.tasks.get(task.id);
      assert.deepEqual(stored?.input, { installationId: ws.installation.id, deliveryId: delivery });
      assert.deepEqual(stored?.actor.reach?.items, [account + "-reply"]);
      const http = await ws.capability("workspace.task.list", {}, who);
      const mcp = await ws.mcp("tools/call", { name: toolName("workspace.task.list"), arguments: {} }, who);
      for (const history of [http.body, JSON.parse(mcp.body.result.content[0].text)] as TaskView[][]) {
        assert.ok(history.every(entry => entry.actor.id === account));
        assert.deepEqual(history.filter(entry => entry.kind === platformAgentRunTask).map(entry => entry.id), [task.id]);
      }
      assert.equal((await ws.capability("workspace.task.get", { id: ended.find(entry => entry.actor.id !== account)!.id }, who)).status, 404);
    }
    const posts = ws.messages.filter(message => message.method === "/api/chat.postMessage");
    assert.equal(posts.length, 4);
    assert.ok(posts.every(post => post.thread_ts === thread));
    assert.ok(ws.messages.every(message => message.channel === mention.event.channel));
    const firstStates = posts.filter(post => post.text === "Your Workspace Agent is queued.");
    assert.equal(firstStates.length, 2);
    for (const post of firstStates) {
      const id = `123.${ws.messages.indexOf(post) + 1}`;
      const edits = ws.messages.filter(message => message.method === "/api/chat.update" && message.ts === id);
      assert.deepEqual(edits.map(message => message.text), ["Your Workspace Agent is working.", "Your Workspace Agent finished the task."]);
    }
    assert.deepEqual(posts.filter(post => post.text.includes(" answered ")).map(post => post.text).sort(), ["ada answered Prompt for one " + fileUrl, "grace answered Prompt for two " + fileUrl]);
    for (const reader of [ada, grace]) {
      const link = await ws.call("GET", new URL(fileUrl).pathname, undefined, reader);
      assert.equal(link.headers.location, `/#/open/${file}`);
      const opened = await ws.call("GET", routes.file(file), undefined, reader);
      assert.equal(opened.status, reader === ada ? 200 : 404);
    }
  });

  test(`${engine}: AGP-090 no model sends exactly one private localized notice`, async t => {
    const ws = await fixture(t, engine, async () => ({ reason: "no_model" }));
    const who = await ws.member("ada");
    assert.equal((await ws.capability("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, who)).status, 200);
    await ws.handOver("ada", "unavailable");
    await ws.dispatch();
    const [task] = await ws.done(1);
    assert.equal(task.error?.code, "not_configured");
    assert.deepEqual(ws.messages.map(({ method, channel, thread_ts, user, text }) => ({ method, channel, thread_ts, user, text })), [{
      method: "/api/chat.postEphemeral", channel: mention.event.channel, thread_ts: thread, user: "ada-speaker", text: "你的工作区智能助理暂时不可用。",
    }]);
  });

  test(`${engine}: a delivery needs its delegation and the reply grant must still stand when the worker starts`, async t => {
    const ws = await fixture(t, engine, async () => assert.fail("A revoked delegation started a run."));
    await ws.member("ada");
    if (!ws.installation.grantRequest) {
      await ws.post("ada", "without-delegation");
      await ws.dispatch();
      await ws.tasks.idle();
      assert.equal((await ws.tasks.list({ workspace, limit: 100 })).some(task => task.kind === platformAgentRunTask), false);
    }
    await ws.handOver("ada", "revoked");
    await ws.events.dispatch();
    // Event delivery takes its turn before the run is eligible. Revoke after the principal and its reach were saved.
    await ws.tasks.tick();
    await ws.tasks.idle();
    await ws.database.apps.revokeGrantItem("ada-reply", Date.now());
    const [task] = await ws.done(1);
    assert.equal(task.error?.code, "forbidden");
    assert.deepEqual(ws.calls, []);
    assert.deepEqual(ws.messages, []);
  });

  test(`${engine}: one use of reply covers the states and answer of its admitted delivery`, async t => {
    const ws = await fixture(t, engine, async (_request, _as, report) => {
      await report({ state: "running" });
      await report({ state: "completed", answer: "One reply" });
    });
    await ws.member("ada", true);
    await ws.handOver("ada", "once");
    await ws.dispatch();
    const [task] = await ws.done(1);
    const sends = (await ws.tasks.list({ workspace, actor: "ada", limit: 100 })).filter(entry => entry.kind === "identity.platform.send");
    assert.equal(task.state, "done", sends.find(send => send.error)?.error?.message);
    assert.deepEqual(ws.messages.map(message => message.text), ["Your Workspace Agent is working.", "Your Workspace Agent finished the task.", "One reply"]);
    assert.equal(ws.calls.length, 1);
  });

  test(`${engine}: AGP-AT-03 each agent may use only its speaker's grant on the same shared file`, async t => {
    let file: string;
    const decisions = new Map<string, string>();
    const ws = await fixture(t, engine, async (_request, as, report) => {
      const check = await ws.registry.check("drive.file.read", { id: file }, as);
      const detail = check.refusal?.detail;
      const resolution = typeof detail === "object" ? detail?.resolution : undefined;
      decisions.set(as.actor.id, typeof resolution === "string" ? resolution : check.refusal?.code ?? "allowed");
      await report({ state: "completed", answer: "Finished." });
    });
    const ada = await ws.member("ada");
    await ws.member("grace");
    const created = await ws.call("POST", routes.files, { name: "Shared report", kind: "upload", parentId: null }, ada);
    assert.ok(created.status >= 200 && created.status < 300);
    file = created.body.id;
    assert.equal((await ws.capability("drive.access.grant", { id: file, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    await ws.database.apps.putGrantItem({ id: "ada-read", grant: "ada-grant", acts: ["read"], resource: { kind: "drive.file", id: file },
      confirm: false, source: "consent", grantedBy: "ada", createdAt: Date.now() }, false);
    await ws.handOver("ada", "ada-read");
    await ws.handOver("grace", "grace-read");
    await ws.dispatch();
    await ws.done(2);
    assert.equal(decisions.get("ada"), "allowed");
    assert.equal(decisions.get("grace"), "approve_yourself");
  });

  test(`${engine}: AGP-090 failure and cancellation use fixed state text and retry never starts another run`, async t => {
    const ws = await fixture(t, engine, async (request, _as, report) => {
      if (request.prompt.includes("throws")) throw new Error(modelKey);
      if (request.prompt.includes("cancel")) return report({ state: "cancelled" });
      return report({ state: "failed", reason: modelKey });
    });
    await ws.member("ada");
    const captured: Buffer[] = [];
    const writers = [process.stdout, process.stderr].map(stream => t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
      captured.push(Buffer.from(chunk));
      return true;
    }));
    t.after(() => { for (const writer of writers) writer.mock.restore(); safe(Buffer.concat(captured).toString()); });
    for (const id of ["throws", "failed", "cancel"]) await ws.handOver("ada", id);
    await ws.dispatch();
    const ended = await ws.done(3);
    assert.deepEqual(ended.map(task => task.state).sort(), ["cancelled", "failed", "failed"]);
    assert.deepEqual(ws.messages.map(message => message.text).sort(), ["Your Workspace Agent could not finish the task.",
      "Your Workspace Agent could not finish the task.", "Your Workspace Agent task was cancelled."].sort());
    await ws.tasks.retry(ended.find(task => task.state === "failed")!.id);
    await ws.done(3);
    assert.equal(ws.calls.length, 3);
    assert.equal(ws.messages.length, 3);
  });

  test(`${engine}: AGP-090 waiting links to the private workspace task and never takes a thread reply as input`, async t => {
    const ws = await fixture(t, engine, async (_request, _as, report) => {
      await report({ state: "running" });
      await report({ state: "waiting_for_input", question: privateQuestion });
      await ws.post("ada", "thread-reply", "message");
      await report({ state: "completed", answer: "Finished." });
    });
    await ws.member("ada");
    await ws.handOver("ada", "waiting");
    await ws.dispatch();
    const [task] = await ws.done(1);
    assert.equal(task.state, "done");
    assert.equal(ws.calls.length, 1);
    assert.equal((await ws.database.chatPlatforms.delivery(ws.installation.id, "thread-reply"))?.state, "ignored");
    assert.equal(ws.messages[1].ts, "123.1");
    const link = ws.messages[1].text.match(/https:\/\/[^\s]+/)?.[0];
    assert.ok(link, "The waiting state must include the signed-in task view URL.");
    assert.equal(new URL(link).origin, origin);
    assert.ok(link.includes(task.id));
  });
}
