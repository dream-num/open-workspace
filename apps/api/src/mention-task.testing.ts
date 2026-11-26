import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { automationModule } from "@open-workspace/automation-server";
import { sendOutside } from "@open-workspace/automation-server/testing";
import { TASK_REFERENCE_TOKEN_TYPE, TASK_TOKEN_EXCHANGE } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { AuthorizationDetail } from "@open-workspace/core/grant";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import { APPS_REPOSITORY, type AppsRepository } from "@open-workspace/identity-server/apps-repository";
import { IDENTITY, type Identity } from "@open-workspace/server-core/identity";
import { MENTION_TASKS, type MentionTasks } from "@open-workspace/server-core/mention-tasks";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASK_BEARER, MENTION_TASK_RECORD, type AuthenticateTaskBearer, type ReadMentionTask } from "@open-workspace/server-core/task-credentials";
import { mentionConsentFixture, mentionThreadFixture } from "./mention-task-fixture.ts";
import { installed } from "./server.ts";
import { accountsServer, bearer, type Headers } from "./testing.ts";

type ResultPart = { text?: string; data?: { task: string; files: { id: string; url: string }[]; thread: { id: string; conversation: string; url: string }; credential: { reference: string; tokenEndpoint: string } } };
type Request = { method: string; id: string; params: { id?: string; message?: { messageId: string; taskId?: string; parts: ResultPart[] } } };
type Reply = { id: string; text: string; task?: { task: string; state: string }; sender: { kind: string; id: string } };
const address = "https://93.184.216.34/a2a";
const answer = "@Analyst says <b>done</b>";
const [engine, directory] = process.argv.slice(2);
assert.ok(directory && ["sqlite", "postgres"].includes(engine));

async function eventually<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const until = Date.now() + 20_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await wait(80);
  } while (Date.now() < until);
  assert.fail(what);
}

async function outsideAgent(t: TestContext, consent: ReturnType<typeof mentionConsentFixture>) {
  const requests: Request[] = [];
  let complete = false;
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
    assert.equal(request.headers.authorization, undefined);
    let body = "";
    for await (const chunk of request) body += chunk;
    const rpc: Request = JSON.parse(body);
    requests.push(rpc);
    if (rpc.method === "SendMessage" && pendingSend) await pendingSend;
    let state = "WORKING";
    if (rpc.method === "CancelTask") state = "CANCELED";
    else if (rpc.params.message?.taskId || rpc.method === "GetTask" && complete) state = "COMPLETED";
    else if (ask) state = "INPUT_REQUIRED";
    const task = { id: rpc.params.id ?? rpc.params.message?.taskId ?? firstTaskId ?? rpc.params.message?.messageId,
      status: { state: "TASK_STATE_" + state, ...(state === "INPUT_REQUIRED" && { message: { parts: [{ text: "Which tab?" }] } }) },
      ...(state === "COMPLETED" && { artifacts: [{ parts: [{ text: answer }] }] }) };
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "SendMessage" ? { task } : task }));
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => stub.close(() => resolve())));
  const local = stub.address();
  assert.ok(local && typeof local !== "string");
  const automation = automationModule(outgoing => {
    const target = new URL(outgoing.url);
    assert.equal(target.origin, new URL(address).origin);
    assert.deepEqual(outgoing.rules, { loopback: false, privateNetworks: false });
    return sendOutside({ ...outgoing, url: "http://127.0.0.1:" + local.port + target.pathname, rules: { ...outgoing.rules, loopback: true } });
  }, consent);
  return { automation, requests, finish(value: boolean) { complete = value; }, ask(value: boolean) { ask = value; },
    firstTask(id?: string) { firstTaskId = id; },
    holdSend(until?: Promise<void>) { pendingSend = until; } };
}

test(engine + ": Chat mentions become A2A tasks without a configured model", async t => {
  let apps: AppsRepository;
  const stub = await outsideAgent(t, mentionConsentFixture(() => apps));
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const key = "mention-task-fixture";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  let taskProvider: () => MentionTasks | undefined;
  let authenticate: AuthenticateTaskBearer;
  let readTask: ReadMentionTask;
  let identity: Identity;
  const fixture: ServerModule = {
    manifest: { id: "mentionfixture", platform: PLATFORM_API, version: "1", testing: true,
      requires: [APPS_REPOSITORY, IDENTITY, TASK_BEARER, MENTION_TASK_RECORD, MENTION_TASKS] },
    start(_context, services) {
      apps = services.get(APPS_REPOSITORY);
      identity = services.get(IDENTITY);
      authenticate = services.get(TASK_BEARER);
      readTask = services.get(MENTION_TASK_RECORD);
      taskProvider = () => services.get(MENTION_TASKS);
      return {};
    },
  };
  const api = await accountsServer(t, {
    WORKSPACE_DATA: directory, WORKSPACE_DATABASE: engine,
    ...(engine === "postgres" && { WORKSPACE_DATABASE_URL: process.env.WORKSPACE_TEST_DATABASE_URL! }),
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,files,drive,office,models,copilot,admin,automation,chat,mentionfixture,mentionthreadfixture",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: key, WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed",
  }, [...installed.map(module => module.manifest.id === "automation" ? stub.automation : module), mentionThreadFixture, fixture])
    .finally(() => t.after(() => matrix.close()));
  await api.database.accounts.addAdministrator("owner@example.com", Date.now());
  const owner = await api.person("owner", "owner", "default", 600_000);
  await api.database.accounts.claimAdministrator("owner@example.com", "owner");
  const ada = await api.person("ada", "member", "default", 600_000);
  const bob = await api.person("bob", "member", "default", 600_000);
  const guest = await api.person("guest", "guest", "default", 600_000);
  const setup = async (id: string, input: object, who = owner) => {
    const { status, body } = await api.capability(id, input, who);
    assert.equal(status, 200, id + ": " + body?.message);
    return body;
  };
  const group = (await setup("organization.group.save", { name: "Analysts" })).id;
  for (const member of ["ada", "bob"]) await setup("organization.group.add", { id: group, kind: "user", member });
  await setup("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, ada);
  await setup("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, bob);
  assert.equal((await api.capability("automation.admin.connector.create", { kind: "agent", address, timeoutMs: 0 }, owner)).status, 400);
  const agent = await setup("automation.admin.connector.create", { kind: "agent", address, timeoutMs: 90_000 });
  const connector: string = agent.id;
  assert.equal(agent.card.skills[0].name, "Review");
  assert.equal(agent.timeoutMs, 90_000);
  const admitted = await setup("automation.admin.connector.update", { id: connector, expectedVersion: agent.version,
    review: "allowed", timeoutMs: 60_000, audience: { groups: [group], places: ["chat"] } });
  assert.equal(admitted.timeoutMs, 60_000);

  // AP1 owns the client and the person's grant. Use its real rows while the connector-to-consent UI is assembled.
  await api.database.apps.putClient({ id: connector, name: agent.name, redirectUris: [], createdAt: Date.now() });
  const grant = randomUUID();
  await api.database.apps.putGrant({ id: grant, userId: "ada", clientId: connector, workspace: "default", scopes: ["read", "write"], createdAt: Date.now() });
  const bobGrant = randomUUID();
  await api.database.apps.putGrant({ id: bobGrant, userId: "bob", clientId: connector, workspace: "default", scopes: ["read", "write"], createdAt: Date.now() });

  for (const channel of ["http", "mcp"]) await t.test(channel, async t => {
    async function call(id: string, input: object, who: Headers = ada) {
      if (channel === "http") {
        const { status, body } = await api.capability(id, input, who);
        return { failed: status !== 200, body };
      }
      const response = await api.mcp("tools/call", { name: toolName(id), arguments: input }, who);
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
      assert.ok(!result.failed, id + ": " + result.body?.message);
      return result.body;
    }
    const conversation = (await ok("chat.conversation.create", { kind: "space", name: channel, people: ["bob", "guest"], allowsGuests: true })).id;
    const mention = { ref: { kind: "connector", id: connector, resource: { workspace: "default", type: "chat.conversation", id: conversation } }, start: 0, length: 8 };
    const draft = { conversation, text: "@Analyst review this", mentions: [mention] };
    const detail = (id: string, who = ada) => ok(mentionTaskCapabilities.get, { id }, who);
    const replies = async (thread: string, who = ada): Promise<Reply[]> => (await ok("chat.message.list", { conversation, thread }, who)).messages;
    const file = (await setup("office.document.create", { name: "Private workbook title", kind: "sheet" }, ada)).id;
    const snapshot = { name: "Workbook contents visible to the requester" };
    await api.database.files.putContent("default", file, { kind: "snapshot", body: JSON.stringify(snapshot) });
    async function waiting(files: string[] = [], thread?: string, requester = "ada") {
      const caller = requester === "ada" ? ada : bob;
      const id = randomUUID();
      const message = await ok("chat.message.send", { ...draft, files, thread, id }, caller);
      assert.equal(message.id, id);
      const tasks = taskProvider();
      assert.ok(tasks);
      const input = { workspace: "default", connector, conversation, thread: thread ?? id, message: id, requester };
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
      const consent = new URL(view.grantUrl);
      const query = new URLSearchParams(consent.hash.split("?")[1]);
      assert.equal(query.get("client_id"), connector);
      assert.deepEqual(JSON.parse(query.get("authorization_details")!), details);
      assert.ok(details.some(item => item.resource.id === (thread ?? id) && item.actions.includes("read") && item.actions.includes("reply")));
      for (const file of files) assert.ok(details.some(item => item.resource.id === file && item.actions.includes("drive.file.read")));
      const other = await call(mentionTaskCapabilities.get, { id: record.id }, requester === "ada" ? bob : ada);
      assert.ok(other.failed || !other.body.grantUrl && !other.body.authorization_details);
      assert.equal(record.grantExpiresAt - record.createdAt, 7 * 86_400_000);
      return { id, task: record.id, async approve() {
        for (const item of details) await api.database.apps.putGrantItem({ id: randomUUID(), grant: requester === "ada" ? grant : bobGrant, acts: item.actions, resource: item.resource,
          grantedBy: requester, source: "consent", createdAt: Date.now(), confirm: false });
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
      const values = { grant_type: TASK_TOKEN_EXCHANGE, subject_token: reference, subject_token_type: TASK_REFERENCE_TOKEN_TYPE };
      const result = await api.token(values);
      assert.equal(result.status, 200, "Identity exchanges the reference sent by Automation");
      assert.equal((await api.token(values)).body.error, "invalid_grant");
      return bearer(result.body.access_token);
    }
    // Until #459 connects the adapters, wire Identity's real authenticator to this one named file read.
    async function readNamedFile(task: string, id: string, headers: Headers) {
      const principal = await authenticate({ headers });
      assert.equal(principal?.via?.task, task);
      assert.equal(principal?.user.id, "ada");
      const record = await readTask("default", task);
      assert.ok(record?.reach.targets.some(ref => ref.type === "drive.file" && ref.id === id));
      const routed = await call("drive.file.read", { id }, headers);
      if (routed.body?.code !== "unauthenticated") return routed;
      const ordinary = identity.identify.bind(identity);
      const entry = t.mock.method(identity, "identify", (request?: Parameters<Identity["identify"]>[0]) =>
        request?.headers.authorization === headers.authorization ? authenticate(request) : ordinary(request));
      try {
        return await call("drive.file.read", { id }, headers);
      } finally { entry.mock.restore(); }
    }
    await t.test("unreadable attachments and guests are refused before dispatch (CAT-62, CAT-65)", async () => {
      const before = sends().length;
      const restricted = randomUUID(), guestMention = randomUUID();
      const fileRefusal = await call("chat.message.send", { ...draft, id: restricted, files: [file] }, bob);
      assert.ok(fileRefusal.failed);
      assert.match(fileRefusal.body.message, /only send files you can open/i);
      const guestRefusal = await call("chat.message.send", { ...draft, id: guestMention }, guest);
      assert.ok(guestRefusal.failed);
      assert.match(guestRefusal.body.message, /guests cannot mention an app/i);
      for (const message of [restricted, guestMention]) {
        assert.equal(await api.database.automation.mentionTaskFor("default", message, connector), undefined);
        assert.ok((await call("chat.message.get", { conversation, message })).failed);
      }
      assert.equal(sends().length, before);
    });
    await t.test("a private answer stays in the task and its credential ends (CAT-60, CAT-61, CAT-64)", async t => {
      stub.finish(false);
      const entry = await waiting([file]);
      await entry.approve();
      const request = await sent(entry.task);
      const parts = request.params.message!.parts;
      const data = parts.find(part => part.data)!.data!;
      assert.equal(data.thread.id, entry.id);
      assert.equal(data.thread.conversation, conversation);
      assert.deepEqual(data.files.map(row => row.id), [file]);
      assert.ok(data.credential.tokenEndpoint.endsWith("/workspace-api/oauth/token"));
      const access = await redeem(data.credential.reference);
      await t.test("the outside app reads the named sheet as the requester", async () => {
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
      assert.ok(!(JSON.stringify(parts) + JSON.stringify(await replies(entry.id))).includes(access.authorization.slice(7)), "The exchanged bearer stays out of Chat and the A2A envelope");
      assert.equal((await api.capability("drive.file.read", { id: file }, access)).status, 401);
      assert.ok(!(await replies(entry.id, bob)).some(row => row.text === answer));
      const restricted = await detail(entry.task, bob);
      assert.equal(restricted.answer, undefined);
      assert.equal(restricted.read, undefined);
      assert.equal(sends().filter(row => row.params.message?.parts.some(part => part.data?.task === entry.task)).length, 1);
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
    await t.test("a named private file that was never read leaves the app's text visible to both readers (AGP-AT-07, AGP-AT-08, CAT-64)", async () => {
      const before = (await api.database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 100 })).length;
      const entry = await waiting([file]);
      assert.equal((await ok("chat.message.get", { conversation, message: entry.id }, bob)).files[0].state, "restricted");
      await entry.approve();
      await state(entry.task, "completed");
      for (const reader of [ada, bob]) {
        const view = await detail(entry.task, reader);
        assert.deepEqual(view.read, []);
        assert.equal(view.answer, answer);
      }
      const posted = (await replies(entry.id, bob)).filter(row => row.text === answer);
      assert.equal(posted.length, 1);
      assert.equal(posted[0].sender.kind, "app");
      assert.equal(posted[0].sender.id, connector);
      assert.equal((await api.database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 100 })).length, before + 1);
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
    await t.test("the author cancels a running remote task from its thread (CAT-60)", async () => {
      stub.finish(false);
      const entry = await waiting();
      await entry.approve();
      const request = await sent(entry.task);
      await state(entry.task, "running");
      await ok(mentionTaskCapabilities.cancel, { id: entry.task });
      await state(entry.task, "cancelled");
      await eventually(async () => stub.requests.find(row => row.method === "CancelTask" && row.params.id === request.params.message!.messageId), "CancelTask did not arrive");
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
        assert.equal((await detail(entry.task, bob)).question, "Which tab?");
        const reply = { id: entry.task, answer: "Summary" };
        assert.ok((await call(mentionTaskCapabilities.answer, reply, bob)).failed);
        await ok(mentionTaskCapabilities.answer, reply);
        await state(entry.task, "completed");
        const continuation = sends().find(row => row.params.message?.taskId === first.params.message!.messageId);
        assert.ok(continuation?.params.message?.parts.some(part => part.text === reply.answer));
      } finally { stub.ask(false); }
    });
    await t.test("revoking the author's file access stops the next remote call (CAT-63)", async () => {
      const id = (await setup("office.document.create", { kind: "sheet", name: "Revocable file" })).id;
      const subject = { kind: "user", id: "ada" };
      await setup("drive.access.grant", { id, subject, role: "viewer" });
      const entry = await waiting([id]);
      await setup("drive.access.revoke", { id, subject });
      const before = sends().length;
      await entry.approve();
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
        assert.deepEqual([denied.body.code, denied.body.detail?.resolution], ["forbidden", "ask_resource_owner"]);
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
  });
});
