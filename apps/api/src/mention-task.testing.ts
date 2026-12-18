import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { automationModule } from "@open-workspace/automation-server";
import { sendOutside } from "@open-workspace/automation-server/testing";
import { routes, TASK_REFERENCE_TOKEN_TYPE, TASK_TOKEN_EXCHANGE } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import { IDENTITY, type Identity } from "@open-workspace/server-core/identity";
import { MENTION_TASKS, type MentionTasks } from "@open-workspace/server-core/mention-tasks";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mentionGrantDetails, TASK_BEARER, MENTION_TASK_RECORD, type AuthenticateTaskBearer, type ReadMentionTask } from "@open-workspace/server-core/task-credentials";
import { createLogger } from "./logs.ts";
import { approveMentionConsent } from "./mention-task-fixture.ts";
import { installed } from "./server.ts";
import { accountsServer, bearer, type Headers } from "./testing.ts";

type ResultPart = { text?: string; data?: { task: string; files: { id: string; url: string }[]; thread: { id: string; conversation: string; url: string }; credential: { reference: string; tokenEndpoint: string; clientId: string } } };
type Request = { method: string; id: string; params: { id?: string; message?: { messageId: string; taskId?: string; parts: ResultPart[] } } };
type Reply = { id: string; text: string; task?: { task: string; state: string }; sender: { kind: string; id: string } };
const address = "https://93.184.216.34/a2a";
const answer = "@Analyst says <b>done</b>";
const [engine, directory] = process.argv.slice(2);
assert.ok(directory && ["sqlite", "postgres"].includes(engine));

async function eventually<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const until = Date.now() + 60_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await wait(80);
  } while (Date.now() < until);
  assert.fail(what);
}

async function outsideAgent(t: TestContext) {
  const requests: Request[] = [];
  const destinations: { url: string; headers?: Record<string, string> }[] = [];
  const remoteTasks = new Map<string, string>();
  let loseAfter: Promise<void> | undefined;
  let complete = false;
  let confirmCancel = true;
  let ask = false;
  let firstTaskId: string | undefined;
  let pendingSend: Promise<void> | undefined;
  const stub = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method === "GET") {
      assert.equal(request.url, "/.well-known/agent-card.json");
      response.end(JSON.stringify({ name: "Analyst", description: "Reviews sheets", version: "1",
        supportedInterfaces: [{ url: address, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
        skills: [{ id: "review", name: "Review", description: "Reviews a sheet", tags: [] }] }));
      return;
    }
    assert.equal(request.url, "/a2a");
    assert.ok(request.headers.authorization === undefined);
    let body = "";
    for await (const chunk of request) body += chunk;
    const rpc: Request = JSON.parse(body);
    requests.push(rpc);
    const message = rpc.params.message;
    if (message && !message.taskId && !remoteTasks.has(message.messageId)) remoteTasks.set(message.messageId, firstTaskId ?? message.messageId);
    if (rpc.method === "SendMessage" && loseAfter) {
      const redeemed = loseAfter;
      loseAfter = undefined;
      await redeemed;
      response.destroy();
      return;
    }
    if (rpc.method === "SendMessage" && pendingSend) await pendingSend;
    let state = "WORKING";
    if (rpc.method === "CancelTask") state = confirmCancel ? "CANCELED" : "WORKING";
    else if (rpc.params.message?.taskId || rpc.method === "GetTask" && complete) state = "COMPLETED";
    else if (ask) state = "INPUT_REQUIRED";
    const task = { id: rpc.params.id ?? message?.taskId ?? (message && remoteTasks.get(message.messageId)),
      status: { state: "TASK_STATE_" + state, ...(state === "INPUT_REQUIRED" && { message: { parts: [{ text: "Which tab?" }] } }) },
      ...(state === "COMPLETED" && { artifacts: [{ parts: [{ text: answer }] }] }) };
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "SendMessage" ? { task } : task }));
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => stub.close(() => resolve())));
  const local = stub.address();
  assert.ok(local && typeof local !== "string");
  const automation = automationModule(outgoing => {
    destinations.push({ url: outgoing.url, headers: outgoing.headers });
    const target = new URL(outgoing.url);
    assert.equal(target.origin, new URL(address).origin);
    assert.deepEqual(outgoing.rules, { loopback: false, privateNetworks: false });
    return sendOutside({ ...outgoing, url: "http://127.0.0.1:" + local.port + target.pathname, rules: { ...outgoing.rules, loopback: true } });
  });
  return { automation, requests, remoteTasks, destinations, loseNextResponseAfter(redeemed: Promise<void>) { loseAfter = redeemed; },
    confirmCancellation(value: boolean) { confirmCancel = value; },
    finish(value: boolean) { complete = value; }, ask(value: boolean) { ask = value; },
    firstTask(id?: string) { firstTaskId = id; },
    holdSend(until?: Promise<void>) { pendingSend = until; } };
}

test(engine + ": Chat mentions become A2A tasks without a configured model", async t => {
  const stub = await outsideAgent(t);
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const key = "mention-task-fixture";
  const matrixData = join(directory, "matrix.json");
  const matrix = createHomeserver({ data: matrixData, jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  let taskProvider: () => MentionTasks | undefined;
  let authenticate: AuthenticateTaskBearer;
  let readTask: ReadMentionTask;
  let identity: Identity;
  const fixture: ServerModule = {
    manifest: { id: "mentionfixture", platform: PLATFORM_API, version: "1", testing: true,
      requires: [IDENTITY, TASK_BEARER, MENTION_TASK_RECORD, MENTION_TASKS] },
    start(_context, services) {
      identity = services.get(IDENTITY);
      authenticate = services.get(TASK_BEARER);
      readTask = services.get(MENTION_TASK_RECORD);
      taskProvider = () => services.get(MENTION_TASKS);
      return {};
    },
  };
  const lines: string[] = [], bearers: string[] = [];
  const log = createLogger({ format: "json", level: "debug", write: line => lines.push(line) });
  // The MCP endpoint answers only the hosts it is served at: the server listens on the port it is told (PORT).
  const listening = await new Promise<number>((resolve, reject) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); }).on("error", reject);
  });
  const startServer = () => accountsServer(t, {
    PORT: String(listening), WORKSPACE_DATA: directory, WORKSPACE_DATABASE: engine,
    ...(engine === "postgres" && { WORKSPACE_DATABASE_URL: process.env.WORKSPACE_TEST_DATABASE_URL! }),
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,files,drive,office,models,copilot,admin,automation,chat,notifications,mentionfixture",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: key, WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed",
  }, [...installed.map(module => module.manifest.id === "automation" ? stub.automation : module), fixture], { log });
  t.after(() => matrix.close());
  let api = await startServer();
  // A real listener also exercises the request logger, including OAuth requests carrying credentials.
  let base = await api.server.app.listen({ port: listening, host: "127.0.0.1" });
  async function post(path: string, payload: object | URLSearchParams, who: Headers = {}) {
    const form = payload instanceof URLSearchParams;
    const response = await fetch(new URL(path, base), { method: "POST",
      headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...who },
      body: form ? payload : JSON.stringify(payload) });
    const text = await response.text();
    return { status: response.status, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text };
  }
  const consentApi = { call: (_: "POST", path: string, payload: object, who: Headers) => post(path, payload, who) };
  await api.database.accounts.addAdministrator("owner@example.com", Date.now());
  const owner = await api.person("owner", "owner", "default", 3_600_000);
  await api.database.accounts.claimAdministrator("owner@example.com", "owner");
  const ada = await api.person("ada", "member", "default", 3_600_000);
  const bob = await api.person("bob", "member", "default", 3_600_000);
  const guest = await api.person("guest", "guest", "default", 3_600_000);
  const setup = async (id: string, input: object, who = owner) => {
    const { status, body } = await api.capability(id, input, who);
    assert.equal(status, 200, id + ": " + body?.message);
    return body;
  };
  const group = (await setup("organization.group.save", { name: "Analysts" })).id;
  for (const member of ["ada", "bob"]) await setup("organization.group.add", { id: group, kind: "user", member });
  await setup("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, ada);
  await setup("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, bob);
  // Redelivery, token exchange and the subsequent file read share one live task deadline.
  await setup("admin.setting.change", { key: "automation.mentionTimeoutMs", value: 120_000, expectedVersion: 0 });
  assert.equal((await api.capability("automation.admin.connector.create", { kind: "agent", address, timeoutMs: 0 }, owner)).status, 400);
  for (const channel of ["http", "mcp"]) await t.test(channel, async t => {
    const agent = await setup("automation.admin.connector.create", { kind: "agent", address, timeoutMs: 90_000 });
    const connector: string = agent.id;
    assert.equal(agent.card.skills[0].name, "Review");
    assert.equal(agent.timeoutMs, 90_000);
    const admitted = await setup("automation.admin.connector.update", { id: connector, expectedVersion: agent.version,
      review: "allowed", timeoutMs: 120_000, audience: { groups: [group], places: ["chat"] } });
    assert.equal(admitted.timeoutMs, 120_000);
    assert.equal(await api.database.apps.client(connector), undefined);
    assert.equal(await api.database.apps.grantOf("default", "ada", connector), undefined);
    async function call(id: string, input: object, who: Headers = ada) {
      if (channel === "http") {
        const { status, body } = await post(routes.capability(id), input, who);
        return { failed: status !== 200, body };
      }
      const response = await post("/workspace-api/mcp?toolsets=all", { jsonrpc: "2.0", id: 1, method: "tools/call",
        // The listener's port is a random one: a program names the address people open the workspace at.
        params: { name: toolName(id), arguments: input } }, { ...who, accept: "application/json, text/event-stream" });
      if (response.status !== 200) return { failed: true, body: response.body.error?.data ?? response.body };
      const { result, error } = response.body;
      assert.ok(result, id + ": " + error?.message);
      if (result.isError) return { failed: true, body: result.structuredContent };
      const text = result.content[0].text;
      let body;
      try { body = JSON.parse(text); } catch { body = text; }
      return { failed: false, body };
    }
    async function ok(id: string, input: object, who: Headers = ada) {
      const result = await call(id, input, who);
      assert.ok(!result.failed, id + ": " + (result.body?.message ?? JSON.stringify(result.body)));
      return result.body;
    }
    // The organization's people only: the app may reply to them. A guest is in a room of its own (CHAT-064, CHAT-103).
    const conversation = (await ok("chat.conversation.create", { kind: "space", name: channel, people: ["bob"] })).id;
    const guestRoom = (await ok("chat.conversation.create", { kind: "space", name: channel + " with a guest", people: ["bob", "guest"], allowsGuests: true })).id;
    const draftIn = (room: string) => ({ conversation: room, text: "@Analyst review this",
      mentions: [{ ref: { kind: "connector", id: connector, resource: { workspace: "default", type: "chat.conversation", id: room } }, start: 0, length: 8 }] });
    const draft = draftIn(conversation);
    const detail = (id: string, who = ada) => ok(mentionTaskCapabilities.get, { id }, who);
    const replies = async (thread: string, who = ada, room = conversation): Promise<Reply[]> => (await ok("chat.message.list", { conversation: room, thread }, who)).messages;
    const file = (await setup("office.document.create", { name: "Private workbook title", kind: "sheet" }, ada)).id;
    const snapshot = { name: "Workbook contents visible to the requester" };
    await api.database.files.putContent("default", file, { kind: "snapshot", body: JSON.stringify(snapshot) });
    async function waiting(files: string[] = [], thread?: string, requester = "ada", room = conversation) {
      const caller = requester === "ada" ? ada : bob;
      const id = randomUUID();
      const message = await ok("chat.message.send", { ...draftIn(room), files, thread, id }, caller);
      assert.equal(message.id, id);
      const tasks = taskProvider();
      assert.ok(tasks);
      const input = { workspace: "default", connector, conversation: room, thread: thread ?? id, message: id, requester };
      const record = await eventually(async () => {
        const record = await api.database.automation.mentionTaskFor("default", id, connector);
        if (record?.state === "failed") assert.fail(record.reason ?? "Mention task failed before consent");
        if (record?.state === "waiting_for_input") return record;
      }, "Grant wait was never recorded");
      await Promise.all([tasks.start(input), tasks.start(input)]);
      assert.equal((await api.database.automation.mentionTaskFor("default", id, connector))?.id, record.id);
      const view = await detail(record.id, caller);
      assert.equal(view.waitReason, "grant");
      const details: AuthorizationDetail[] = view.authorization_details;
      const consent = new URL(view.grantUrl, caller.origin);
      const query = new URLSearchParams(consent.hash.split("?")[1]);
      assert.equal(query.get("client_id"), connector);
      // The link binds what it asks by a digest; the task's view says what that is (AGP-083).
      assert.equal(query.get("authorization_details"), null);
      assert.equal(query.get("nonce"), createHash("sha256").update(JSON.stringify(details)).digest("base64url"));
      assert.deepEqual(details, mentionGrantDetails({ thread: thread ?? id, files }));
      const other = await call(mentionTaskCapabilities.get, { id: record.id }, requester === "ada" ? bob : ada);
      assert.ok(other.failed || !other.body.grantUrl && !other.body.authorization_details);
      assert.equal(record.grantExpiresAt - record.createdAt, 7 * 86_400_000);
      return { id, task: record.id, async approve() {
        const redirect = await approveMentionConsent(consentApi, view.grantUrl, caller);
        assert.equal(redirect, "/#/chat/" + room + "/task/" + record.id);
      } };
    }
    const state = (task: string, expected: string) => eventually(async () => {
      const value = await detail(task);
      if (value.state === "failed" && expected !== "failed") assert.fail(value.reason ?? "Task failed");
      return value.state === expected ? value : undefined;
    }, "Task did not reach " + expected);
    const sends = () => stub.requests.filter(row => row.method === "SendMessage");
    const sent = (task: string) => eventually(async () => sends().find(row => row.params.message?.parts.some(part => part.data?.task === task)), "SendMessage did not arrive");
    async function redeem(reference: string) {
      const values = { grant_type: TASK_TOKEN_EXCHANGE, subject_token: reference, subject_token_type: TASK_REFERENCE_TOKEN_TYPE, client_id: connector };
      const result = await post(routes.oauthToken, new URLSearchParams(values));
      assert.equal(result.status, 200, "Identity exchanges the reference sent by Automation");
      assert.equal((await post(routes.oauthToken, new URLSearchParams(values))).body.error, "invalid_grant");
      bearers.push(result.body.access_token);
      return bearer(result.body.access_token);
    }
    // The bearer goes through the ordinary entry, where the pipeline holds it to the task's reach (#470).
    async function readNamedFile(task: string, id: string, headers: Headers) {
      const principal = await authenticate({ headers });
      assert.equal(principal?.via?.task, task);
      assert.equal(principal?.user.id, "ada");
      const record = await readTask("default", task);
      assert.ok(record?.reach.targets.some(ref => ref.type === "drive.file" && ref.id === id));
      return await call("drive.file.read", { id }, headers);
    }
    await t.test("unreadable attachments and guests are refused before dispatch (CAT-62, CAT-65)", async () => {
      const before = sends().length;
      const restricted = randomUUID(), guestMention = randomUUID();
      const fileRefusal = await call("chat.message.send", { ...draft, id: restricted, files: [file] }, bob);
      assert.ok(fileRefusal.failed);
      assert.match(fileRefusal.body.message, /only send files you can open/i);
      const guestRefusal = await call("chat.message.send", { ...draftIn(guestRoom), id: guestMention }, guest);
      assert.ok(guestRefusal.failed);
      assert.match(guestRefusal.body.message, /guests cannot mention an app/i);
      for (const [room, message] of [[conversation, restricted], [guestRoom, guestMention]]) {
        assert.equal(await api.database.automation.mentionTaskFor("default", message, connector), undefined);
        assert.ok((await call("chat.message.get", { conversation: room, message })).failed);
      }
      assert.equal(sends().length, before);
    });
    await t.test("first consent starts the task and a lost acknowledgement preserves its original bearer (AGP-AT-07, CAT-60, CAT-61, CAT-64)", async t => {
      stub.finish(false);
      const remoteCount = stub.remoteTasks.size;
      const entry = await waiting([file]);
      assert.equal((await api.database.apps.client(connector))?.taskOnly, true);
      assert.equal(await api.database.apps.grantOf("default", "ada", connector), undefined);
      let release!: () => void;
      stub.loseNextResponseAfter(new Promise<void>(resolve => { release = resolve; }));
      let request: Request, access: Headers;
      try {
        await entry.approve();
        request = await sent(entry.task);
        access = await redeem(request.params.message!.parts.find(part => part.data)!.data!.credential.reference);
      } finally { release(); }
      const parts = request.params.message!.parts;
      const data = parts.find(part => part.data)!.data!;
      assert.equal(data.thread.id, entry.id);
      assert.equal(data.thread.conversation, conversation);
      assert.deepEqual(data.files.map(row => row.id), [file]);
      assert.ok(data.credential.tokenEndpoint.endsWith("/workspace-api/oauth/token"));
      const deliveries = await eventually(async () => {
        const matches = sends().filter(row => row.params.message?.parts.some(part => part.data?.task === entry.task));
        return matches.length >= 2 ? matches : undefined;
      }, "Automation did not retry the unacknowledged send");
      assert.equal(deliveries.length, 2);
      const retry = deliveries[1].params.message!;
      assert.ok(retry.messageId === request.params.message!.messageId);
      assert.ok(retry.parts.find(part => part.data)?.data?.credential.reference === data.credential.reference);
      assert.equal(stub.remoteTasks.size, remoteCount + 1);
      assert.equal(data.credential.clientId, connector);
      const spent = await post(routes.oauthToken, new URLSearchParams({ grant_type: TASK_TOKEN_EXCHANGE,
        subject_token_type: TASK_REFERENCE_TOKEN_TYPE, subject_token: data.credential.reference, client_id: connector }));
      assert.equal(spent.body.error, "invalid_grant");
      await t.test("the bearer redeemed on the first delivery still reads the named sheet after redelivery", async () => {
        const response = await readNamedFile(entry.task, file, access);
        assert.ok(!response.failed, response.body?.message);
        // HTTP encodes the returned snapshot string as JSON. MCP returns the content itself as a text part.
        const body = channel === "http" ? JSON.parse(response.body) : response.body;
        assert.deepEqual(typeof body === "string" ? JSON.parse(body) : body, snapshot);
        assert.deepEqual((await detail(entry.task)).read, [{ workspace: "default", type: "drive.file", id: file }]);
      });
      assert.ok(parts.some(part => part.text === draft.text));
      assert.ok(!JSON.stringify(parts).includes("Private workbook title"));
      assert.ok(!JSON.stringify(parts).includes(snapshot.name));
      await state(entry.task, "running");
      await eventually(async () => (await replies(entry.id)).find(row => row.task?.task === entry.task && row.task.state === "running"), "No running state in the thread");
      stub.finish(true);
      const completed = await state(entry.task, "completed");
      assert.equal(completed.answer, answer);
      assert.equal(await authenticate({ headers: access }), undefined);
      const tokenHash = createHash("sha256").update(access.authorization.slice(7)).digest("hex");
      await eventually(async () => (await api.database.apps.token(tokenHash))?.revokedAt, "Identity did not revoke the ended task credential");
      assert.equal((await api.capability("drive.file.read", { id: file }, access)).status, 401);
      assert.ok(!(await replies(entry.id, bob)).some(row => row.text === answer));
      const restricted = await detail(entry.task, bob);
      assert.equal(restricted.answer, undefined);
      assert.equal(restricted.read, undefined);
      assert.equal(sends().filter(row => row.params.message?.parts.some(part => part.data?.task === entry.task)).length, 2);
      // The task appears in its author's My agents with the outside agent's reviewed name and place (AGP-087, AGP-042).
      const myAgents = await ok("identity.agent.list", {}) as { agents: { kind: string; id: string; name: string; items: unknown[] }[] };
      const listedAgent = myAgents.agents.find(entry => entry.kind === "app" && entry.id === connector);
      assert.equal(listedAgent?.name, "Analyst");
      assert.ok((listedAgent?.items.length ?? 0) >= 3);
      const activity = await ok("identity.activity.list", { task: entry.task }) as { tasks: { id: string; agent: { kind: string; id: string; name: string }; from: { kind: string }; steps: { capability?: string }[] }[] };
      assert.equal(activity.tasks.length, 1);
      assert.deepEqual([activity.tasks[0].id, activity.tasks[0].agent, activity.tasks[0].from],
        [entry.task, { kind: "app", id: connector, name: "Analyst" }, { kind: "mention" }]);
      const stepCapabilities = activity.tasks[0].steps.map(step => step.capability);
      assert.ok(stepCapabilities.includes("automation.mentiontask.dispatch"), "My agents activity includes dispatch");
      assert.ok(stepCapabilities.includes("drive.file.read"), "My agents activity includes the agent's file read");
      assert.equal((await call("identity.activity.list", { task: entry.task }, bob)).failed, true);
    });
    await t.test("the agent reads its own thread through Chat's acts and its answer is posted there (AGP-085, AGP-087)", async () => {
      stub.finish(false);
      const entry = await waiting();
      await entry.approve();
      const request = await sent(entry.task);
      const access = await redeem(request.params.message!.parts.find(part => part.data)!.data!.credential.reference);
      try {
        // Its thread, by Chat's own acts: read on chat.thread[thread], which the author's item covers.
        const thread = await call("chat.message.list", { conversation, thread: entry.id }, access);
        assert.equal(thread.failed, false, thread.body?.message);
        assert.equal(thread.body.root.id, entry.id);
        // Nothing else of the conversation: its timeline, another thread, one message by its id.
        const other = (await ok("chat.message.send", { conversation, text: "Another thread" })).id;
        for (const [capability, input] of [["chat.message.list", { conversation }], ["chat.message.list", { conversation, thread: other }],
          ["chat.message.get", { conversation, message: entry.id }]] as const) {
          const refused = await call(capability, input, access);
          assert.equal(refused.failed, true, capability);
          assert.equal(refused.body.code, "forbidden", capability);
        }
        // An empty thread root names no thread: it neither reads the timeline nor replies in it.
        for (const [capability, input] of [["chat.message.list", { conversation, thread: "" }], ["chat.message.send", { conversation, thread: "", text: "In no thread" }]] as const) {
          const refused = await call(capability, input, access);
          assert.deepEqual([refused.failed, refused.body.code], [true, "invalid_input"], capability);
        }
      } finally { stub.finish(true); }
      assert.equal((await state(entry.task, "completed")).answer, answer);
      const read = await eventually(async () => (await api.database.automation.mentionTask("default", entry.task))?.reads, "The task kept no record of its reads");
      assert.deepEqual(read.resources, [{ workspace: "default", type: "chat.thread", id: entry.id }]);
      const posted = await eventually(async () => (await replies(entry.id, bob)).find(row => row.text === answer), "The answer made from its own thread was not posted");
      assert.equal(posted.sender.kind, "app");
    });
    await t.test("a task's bearer learns nothing of a conversation through the file check (AGP-084)", async () => {
      stub.finish(false);
      const entry = await waiting([file]);
      await entry.approve();
      const request = await sent(entry.task);
      const access = await redeem(request.params.message!.parts.find(part => part.data)!.data!.credential.reference);
      try {
        // The file is in the task's reach; the conversation whose members and guests the check answers about is not.
        for (const room of [guestRoom, conversation]) {
          const refused = await call("chat.file.check", { conversation: room, files: [file] }, access);
          assert.equal(refused.failed, true, room);
          assert.equal(refused.body.code, "forbidden", room);
          assert.equal(refused.body.external, undefined);
        }
        // Ada herself still checks her files before sending them.
        assert.equal((await ok("chat.file.check", { conversation: guestRoom, files: [file] })).external, true);
      } finally { stub.finish(true); }
      await state(entry.task, "completed");
    });
    await t.test("with a guest in the conversation the answer goes to its author alone, and the thread says why (CHAT-103)", async () => {
      // The reply item is for the organization's people; a guest is not among them, so Chat does not post it.
      const entry = await waiting([], undefined, "ada", guestRoom);
      await entry.approve();
      const done = await state(entry.task, "completed");
      assert.equal(done.answer, answer);
      assert.match(done.reason, /guest/i);
      const status = await eventually(async () => (await replies(entry.id, bob, guestRoom)).find(row => row.task?.task === entry.task && row.task.state === "completed"),
        "No completed state in the thread");
      assert.equal((status.task as { kept?: string }).kept, "audience");
      assert.ok(!(await replies(entry.id, bob, guestRoom)).some(row => row.text === answer));
      assert.ok(!(await replies(entry.id, ada, guestRoom)).some(row => row.text === answer));
      assert.equal((await detail(entry.task, bob)).answer, undefined);
      // Told to its author, with the way to the task's page.
      const told = await eventually(async () => (await ok("notifications.notification.list", { app: "chat" })).notifications
        .find((row: { link?: string }) => row.link === "/#/chat/" + encodeURIComponent(guestRoom) + "/task/" + encodeURIComponent(entry.task)), "The author was not told");
      assert.match(told.title, /privately/);
      assert.ok(!(await ok("notifications.notification.list", { app: "chat" }, bob)).notifications.some((row: { link?: string }) => row.link === told.link));
    });
    await t.test("a first grant that reaches seven days expires and ends in the thread (AGP-032)", async () => {
      const entry = await waiting();
      const task = await api.database.automation.mentionTask("default", entry.task);
      assert.ok(task);
      // Advance the persisted deadline; the worker makes the expiry decision on its next ordinary retry.
      assert.ok(await api.database.automation.updateMentionTask({ ...task, grantExpiresAt: Date.now(), sequence: task.sequence + 1 }, task.sequence));
      await state(entry.task, "cancelled");
      await eventually(async () => (await replies(entry.id)).find(row => row.task?.task === entry.task && row.task.state === "cancelled"), "No cancellation state in the thread");
    });
    await t.test("an unconfirmed private file read keeps the answer with the requester (CAT-64)", async () => {
      const before = (await api.database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 100 })).length;
      const entry = await waiting([file]);
      assert.equal((await ok("chat.message.get", { conversation, message: entry.id }, bob)).files[0].state, "restricted");
      await entry.approve();
      await state(entry.task, "completed");
      assert.equal((await detail(entry.task)).answer, answer);
      assert.deepEqual(await detail(entry.task, bob), { id: entry.task, conversation, thread: entry.id, state: "completed" });
      assert.ok(!(await replies(entry.id, bob)).some(row => row.text === answer));
      assert.equal((await api.database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 100 })).length, before + 1);
    });
    await t.test("an existing grant admits a second mention and its shared sheet answer returns as the app (AGP-AT-07)", async () => {
      const original = await waiting([file]);
      await original.approve();
      await state(original.task, "completed");
      const first = await api.database.automation.mentionTask("default", original.task);
      assert.ok(first?.grant && first.reach.items.length);
      await ok("chat.file.grant", { conversation, files: [file], to: "conversation", role: "viewer" });
      stub.finish(false);
      const message = await ok("chat.message.send", { ...draft, thread: original.id, files: [file] });
      const task = await eventually(async () => api.database.automation.mentionTaskFor("default", message.id, connector), "Second mention was never admitted");
      try {
        const request = await sent(task.id);
        const access = await redeem(request.params.message!.parts.find(part => part.data)!.data!.credential.reference);
        assert.equal((await readNamedFile(task.id, file, access)).failed, false);
      } finally { stub.finish(true); }
      assert.equal((await state(task.id, "completed")).answer, answer);
      const posted = await eventually(async () => (await replies(original.id, bob)).find(row => row.text === answer), "No shared answer was posted");
      assert.equal(posted.sender.kind, "app");
      assert.equal(posted.sender.id, connector);
      const queued = await api.database.work.tasks.get(task.id);
      assert.equal(queued?.grantId, first.grant);
      assert.deepEqual(queued?.actor.reach?.items, first.reach.items);
      const changes = await api.database.work.outbox.list({ workspace: "default", type: "automation.mentiontask.changed", limit: 1000 });
      const states = changes.filter(row => row.subject === task.id).map(row => (row.data as { state: string }).state);
      assert.ok(states.includes("queued") && states.includes("completed") && !states.includes("waiting_for_input"));
    });
    await t.test("removing the mention reply preserves the visible task state in its thread (CHAT-102)", async () => {
      const root = await ok("chat.message.send", { conversation, text: "Quarterly review" });
      const entry = await waiting([], root.id);
      await entry.approve();
      await state(entry.task, "completed");
      await eventually(async () => (await replies(root.id, bob)).find(row => row.task?.task === entry.task && row.task.state === "completed"), "No completed state in the thread");
      await ok("chat.message.remove", { conversation, message: entry.id });
      for (const reader of [ada, bob]) {
        assert.deepEqual(await detail(entry.task, reader), { id: entry.task, conversation, thread: root.id, state: "completed" });
      }
    });
    await t.test("two authors cannot bind the same remote task on one connector (AGP-002)", async () => {
      const remote = randomUUID();
      stub.firstTask(remote);
      stub.finish(true);
      try {
        const first = await waiting();
        const second = await waiting([], undefined, "bob");
        await Promise.all([first.approve(), second.approve()]);
        const [a, b] = await eventually(async () => {
          const records = await Promise.all([api.database.automation.mentionTask("default", first.task), api.database.automation.mentionTask("default", second.task)]);
          if (records.every(row => row && ["completed", "failed"].includes(row.state))) return records;
        }, "The two owners did not receive their A2A outcomes");
        assert.ok(a && b);
        assert.deepEqual([a.state, b.state].sort(), ["completed", "failed"]);
        const winner = a.state === "completed" ? a : b;
        const refused = a.state === "failed" ? a : b;
        assert.equal(winner.remoteId, remote);
        assert.equal(refused.remoteId, undefined);
        assert.match(refused.reason!, /already bound to another mention/);
        assert.equal(refused.answer, undefined);
        assert.ok(!(await replies(refused.thread)).some(message => message.text === answer));
      } finally { stub.firstTask(undefined); }
    });
    await t.test("local cancellation ends the bearer and a restarted worker confirms the remote cancellation (CAT-60)", async () => {
      stub.finish(false);
      const entry = await waiting();
      await entry.approve();
      const request = await sent(entry.task);
      const access = await redeem(request.params.message!.parts.find(part => part.data)!.data!.credential.reference);
      const cancellations = () => stub.requests.filter(row => row.method === "CancelTask" && row.params.id === request.params.message!.messageId);
      stub.confirmCancellation(false);
      try {
        await eventually(async () => (await api.database.automation.mentionTask("default", entry.task))?.remoteId, "Remote id was not recorded");
        await ok(mentionTaskCapabilities.cancel, { id: entry.task });
        await state(entry.task, "cancelled");
        await eventually(async () => cancellations()[0], "CancelTask did not arrive");
        assert.equal(await authenticate({ headers: access }), undefined);
        assert.equal((await api.database.automation.mentionTask("default", entry.task))?.cancelPending, true);
        await api.server.close();
      } finally { stub.confirmCancellation(true); }
      const attempts = cancellations().length;
      api = await startServer();
      base = await api.server.app.listen({ port: listening, host: "127.0.0.1" });
      const confirmed = await eventually(async () => {
        const saved = await api.database.automation.mentionTask("default", entry.task);
        return saved?.cancelPending === false ? saved : undefined;
      }, "The restarted worker did not confirm cancellation");
      assert.equal(confirmed.state, "cancelled");
      assert.ok(cancellations().length > attempts);
      assert.equal(await authenticate({ headers: access }), undefined);
    });
    await t.test("the requester answers a waiting agent on the same remote task (CHAT-102)", async () => {
      stub.ask(true);
      try {
        const privateFile = (await setup("office.document.create", { kind: "sheet", name: "Question source" }, ada)).id;
        const entry = await waiting([privateFile]);
        await entry.approve();
        const first = await sent(entry.task);
        await eventually(async () => (await detail(entry.task)).waitReason === "input" ? true : undefined, "No input request");
        assert.equal((await detail(entry.task)).question, "Which tab?");
        assert.equal((await detail(entry.task, bob)).question, undefined);
        const reply = { id: entry.task, answer: "Summary" };
        assert.ok((await call(mentionTaskCapabilities.answer, reply, bob)).failed);
        await ok(mentionTaskCapabilities.answer, reply);
        await state(entry.task, "completed");
        const continuation = sends().find(row => row.params.message?.taskId === first.params.message!.messageId);
        assert.ok(continuation?.params.message?.parts.some(part => part.text === reply.answer));
      } finally { stub.ask(false); }
    });
    await t.test("revoking the author's file access during the grant wait stops dispatch (CAT-63)", async () => {
      const id = (await setup("office.document.create", { kind: "sheet", name: "Revocable file" })).id;
      const subject = { kind: "user", id: "ada" };
      await setup("drive.access.grant", { id, subject, role: "viewer" });
      const entry = await waiting([id]);
      await setup("drive.access.revoke", { id, subject });
      const before = sends().length;
      await state(entry.task, "failed");
      assert.equal(sends().length, before);
    });
    await t.test("revoking access after dispatch refuses the file read and the first poll (CAT-63)", async () => {
      const id = (await setup("office.document.create", { kind: "sheet", name: "File revoked during work" })).id;
      await api.database.files.putContent("default", id, { kind: "snapshot", body: JSON.stringify(snapshot) });
      const subject = { kind: "user", id: "ada" };
      await setup("drive.access.grant", { id, subject, role: "viewer" });
      const entry = await waiting([id]);
      let release!: () => void;
      const response = new Promise<void>(resolve => { release = resolve; });
      stub.finish(false);
      stub.holdSend(response);
      let remote: string;
      try {
        await entry.approve();
        const request = await sent(entry.task);
        const message = request.params.message!;
        remote = message.messageId;
        const access = await redeem(message.parts.find(part => part.data)!.data!.credential.reference);
        const first = await readNamedFile(entry.task, id, access);
        assert.equal(first.failed, false, first.body?.message);
        await setup("drive.access.revoke", { id, subject });
        const denied = await readNamedFile(entry.task, id, access);
        assert.equal(denied.failed, true);
        // Drive hides a file the reader can no longer see: the retry reads nothing of it (CAT-63).
        assert.equal(denied.body.code, "not_found");
      } finally {
        release();
        stub.holdSend();
      }
      const failed = await state(entry.task, "failed");
      assert.equal(failed.reason, "The requester can no longer read the message or a named file.");
      assert.equal(failed.answer, undefined);
      assert.equal(failed.read, undefined);
      assert.equal((await detail(entry.task, bob)).reason, undefined);
      assert.ok(!stub.requests.some(request => request.method === "GetTask" && request.params.id === remote));
      assert.equal(await readTask("default", entry.task), undefined);
    });
    await t.test("organization policy refuses external dispatch before any send (CAT-66)", async () => {
      const entry = await waiting();
      const version = channel === "http" ? 0 : 2;
      await setup("admin.setting.change", { key: "copilot.agentExternalActions", value: "forbidden", expectedVersion: version });
      try {
        const before = sends().length;
        await entry.approve();
        const failed = await state(entry.task, "failed");
        assert.match(failed.reason, /copilot\.agentExternalActions/);
        assert.deepEqual(await detail(entry.task, bob), { id: entry.task, conversation, thread: entry.id, state: "failed" });
        assert.equal(sends().length, before);
      } finally {
        await setup("admin.setting.change", { key: "copilot.agentExternalActions", value: "allowed", expectedVersion: version + 1 });
      }
    });
    await t.test("a file kept inside the company cannot be sent to an outside agent (CAT-66)", async () => {
      const entry = await waiting([file]);
      const version = channel === "http" ? 0 : 2;
      await setup("admin.setting.change", { key: "models.policy.privateData", value: ["files"], expectedVersion: version });
      try {
        const before = sends().length;
        await entry.approve();
        assert.match((await state(entry.task, "failed")).reason, /models\.policy\.privateData/);
        assert.equal(sends().length, before);
      } finally {
        await setup("admin.setting.change", { key: "models.policy.privateData", value: [], expectedVersion: version + 1 });
      }
    });
    await t.test("reapproving a moved connector leaves its old bearers and unused references invalid (R6)", async () => {
      const used = await waiting();
      const unused = await waiting();
      let resolveRelease = () => {};
      const release = { promise: new Promise<void>(resolve => { resolveRelease = resolve; }), resolve: () => resolveRelease() };
      stub.holdSend(release.promise);
      try {
        await used.approve();
        await unused.approve();
        const first = await sent(used.task);
        const access = await redeem(first.params.message!.parts.find(part => part.data)!.data!.credential.reference);
        assert.equal((await authenticate({ headers: access }))?.via?.task, used.task);
        const second = await sent(unused.task);
        const reference = second.params.message!.parts.find(part => part.data)!.data!.credential.reference;
        const expectRevoked = async () => {
          for (const id of [used.task, unused.task]) {
            assert.equal((await api.database.automation.mentionTask("default", id))?.state, "running");
          }
          assert.ok(!await authenticate({ headers: access }));
          const exchange = await post(routes.oauthToken, new URLSearchParams({ grant_type: TASK_TOKEN_EXCHANGE,
            subject_token_type: TASK_REFERENCE_TOKEN_TYPE, subject_token: reference, client_id: connector }));
          assert.equal(exchange.body.error, "invalid_grant");
        };
        const current = (await api.database.automation.connector("default", connector))!;
        const moved = await setup("automation.admin.connector.update", { id: connector, expectedVersion: current.version, address: address + "-replacement" });
        assert.equal(moved.review, "changed");
        await expectRevoked();
        const reviewed = await setup("automation.admin.connector.update", { id: connector, expectedVersion: moved.version, review: "allowed" });
        assert.equal(reviewed.review, "allowed");
        await expectRevoked();
      } finally { release.resolve(); stub.holdSend(); }
      await Promise.all([state(used.task, "failed"), state(unused.task, "failed")]);
    });
  });
  await t.test("credentials stay out of stored Chat, audit, outbox and request logs on both deliveries (A3)", async () => {
    const deliveries = stub.requests.filter(row => row.method === "SendMessage");
    const references = deliveries.flatMap(row => row.params.message!.parts.flatMap(part => part.data ? [part.data.credential.reference] : []));
    assert.ok(bearers.length >= 4 && references.length >= bearers.length);
    const containsSecret = (value: unknown, secrets: string[]) => {
      const serialized = JSON.stringify(value);
      return secrets.some(secret => serialized.includes(secret));
    };
    for (const rpc of stub.requests) {
      assert.equal(containsSecret(rpc, bearers), false);
      const copy = structuredClone(rpc);
      if (rpc.method === "SendMessage") {
        const data = copy.params.message!.parts.filter(part => part.data);
        assert.equal(data.length, 1);
        assert.ok(data[0].data!.credential.reference);
        data[0].data!.credential.reference = "";
      }
      assert.equal(containsSecret(copy, references), false);
    }

    const secrets = [...references, ...bearers];
    const filter = { workspace: "default", limit: 10000 };
    const audit = await api.database.work.audit.list(filter);
    const events = await api.database.work.outbox.list(filter);
    assert.ok(audit.length < filter.limit && audit.some(row => row.capability === "drive.file.download" && row.delegation?.task));
    assert.ok(events.length < filter.limit && events.some(row => row.type === "automation.mentiontask.changed"));
    assert.ok(lines.some(line => { const row = JSON.parse(line); return row.msg === "request" && row.route === routes.oauthToken; }));
    for (const surface of [audit, events, lines, stub.destinations]) assert.equal(containsSecret(surface, secrets), false);

    // Reload both stores: SQL indexes attachments and task state, while Matrix keeps the bodies, edits and metadata.
    const spaces = await api.database.chat.allConversations("default", 100);
    // One room per channel for the organization's people, and one with a guest.
    assert.equal(spaces.length, 4);
    const messages = await api.database.chat.messagesAfter("default", 0, 1000);
    assert.ok(messages.length < 1000 && messages.some(row => row.files.length));
    assert.ok(messages.some(row => row.app?.state === "completed") && messages.some(row => row.app && !row.app.state));
    assert.equal(containsSecret(messages, secrets), false);
    type Room = { events: { event_id: string; content: { body?: string } }[] };
    const rooms = await eventually(async () => {
      // The in-process Matrix fixture replaces this file synchronously. Close the Windows handle before its next timer.
      const { rooms } = JSON.parse(readFileSync(matrixData, "utf8")) as { rooms: Record<string, Room> };
      for (const space of spaces) {
        const room = rooms[space.room!];
        if (!room) return;
        // The answer was posted where everyone may read it, and never in the room with a guest (CHAT-103).
        const withGuest = space.name.endsWith(" with a guest");
        if (withGuest) assert.ok(!room.events.some(event => event.content.body === answer), "An answer reached the room with a guest");
        else if (!room.events.some(event => event.content.body === answer)) return;
        const ids = new Set(room.events.map(event => event.event_id));
        if (messages.some(row => row.conversation === space.id && !row.notice && (!ids.has(row.eventId) || row.editEvent && !ids.has(row.editEvent)))) return;
      }
      return rooms;
    }, "The homeserver did not persist the indexed messages and revisions");
    assert.equal(containsSecret(rooms, secrets), false);
    // Nothing on the outside agent's path asked for a model: none is configured, and no call was recorded (AGP-072).
    assert.deepEqual(await api.database.models.usage("default", { limit: 10 }), []);
  });
});
