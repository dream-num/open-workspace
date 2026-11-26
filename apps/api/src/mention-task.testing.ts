import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { automationModule } from "@open-workspace/automation-server";
import { sendOutside } from "@open-workspace/automation-server/testing";
import type { TaskCredential } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { AuthorizationDetail } from "@open-workspace/core/grant";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { APPS_REPOSITORY } from "@open-workspace/identity-server/apps-repository";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { MENTION_TASKS, type MentionTasks } from "@open-workspace/server-core/mention-tasks";
import { PLATFORM_API, token, type ServerModule } from "@open-workspace/server-core/module";
import { mentionThreadFixture } from "./mention-task-fixture.ts";
import { installed } from "./server.ts";
import { accountsServer, bearer, type Headers } from "./testing.ts";

type Binding = Omit<TaskCredential, "scopes">;
type ReadTask = (workspace: string, id: string) => Promise<MentionTask | undefined>;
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

async function outsideAgent(t: TestContext) {
  const requests: Request[] = [];
  let complete = false;
  let ask = false;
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
    const task = { id: rpc.params.id ?? rpc.params.message?.taskId ?? rpc.params.message?.messageId,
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
  });
  return { automation, requests, finish(value: boolean) { complete = value; }, ask(value: boolean) { ask = value; },
    holdSend(until?: Promise<void>) { pendingSend = until; } };
}

test(engine + ": Chat mentions become A2A tasks without a configured model", async t => {
  const stub = await outsideAgent(t);
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const key = "mention-task-fixture";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  let readTask: ReadTask;
  let taskProvider: () => MentionTasks | undefined;
  const references = new Map<string, Binding>();
  const redeemed = new Map<string, Binding>();
  const ended = new Set<string>();
  const credentials = token("identity.task-credentials", "fixture for one task's credential");
  const fixture: ServerModule = {
    manifest: { id: "mentionfixture", platform: PLATFORM_API, version: "1", testing: true, provides: [credentials], requires: [APPS_REPOSITORY, IDENTITY], optional: [MENTION_TASKS] },
    start(_context, services) {
      const apps = services.get(APPS_REPOSITORY);
      const identity = services.get(IDENTITY);
      const identify = identity.identify.bind(identity);
      t.mock.method(identity, "identify", async (...args: Parameters<typeof identify>) => {
        const binding = redeemed.get(args[0]?.headers.authorization ?? "");
        if (!binding) return identify(...args);
        if (!await readTask(binding.workspace, binding.task)) return;
        const parent = (await apps.grantsOf(binding.person)).find(entry => entry.grant.clientId === binding.client && entry.grant.workspace === binding.workspace);
        const principal = parent && await identity.delegation?.(parent.grant.id, { id: binding.person, name: binding.person });
        if (principal?.via) return { ...principal, via: { ...principal.via, task: binding.task } };
      });
      taskProvider = () => services.find(MENTION_TASKS);
      services.provide(credentials, {
        registerTasks(read: ReadTask) { readTask = read; },
        grantItems(binding: Binding) { return apps.grantItemsOf(binding.person, binding.workspace, binding.client); },
        async consentUrl(binding: Binding, details: AuthorizationDetail[]) {
          return "/#/authorize?" + new URLSearchParams({ client_id: binding.client, authorization_details: JSON.stringify(details) });
        },
        async reference(binding: Binding) {
          const task = await readTask(binding.workspace, binding.task);
          assert.ok(task && task.author === binding.person && task.connector === binding.client);
          assert.ok(!ended.has(task.id));
          const reference = randomUUID();
          references.set(reference, binding);
          return reference;
        },
        async end(_workspace: string, id: string) {
          ended.add(id);
          for (const [reference, binding] of references) if (binding.task === id) references.delete(reference);
          for (const [header, binding] of redeemed) if (binding.task === id) redeemed.delete(header);
        },
      });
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

  for (const channel of ["http", "mcp"]) await t.test(channel, async t => {
    async function call(id: string, input: object, who: Headers = ada) {
      if (channel === "http") {
        const { status, body } = await api.capability(id, input, who);
        return { failed: status !== 200, body };
      }
      const { result, error } = (await api.mcp("tools/call", { name: toolName(id), arguments: input }, who)).body;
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
    async function waiting(files: string[] = [], thread?: string) {
      const id = randomUUID();
      const message = await ok("chat.message.send", { ...draft, files, thread, id });
      assert.equal(message.id, id);
      const tasks = taskProvider();
      assert.ok(tasks);
      const input = { workspace: "default", connector, conversation, thread: thread ?? id, message: id, requester: "ada" };
      const record = await eventually(async () => {
        const record = await api.database.automation.mentionTaskFor("default", id, connector);
        if (record?.state === "failed") assert.fail(record.reason ?? "Mention task failed before consent");
        if (record?.state === "waiting_for_input") return record;
      }, "Grant wait was never recorded");
      await Promise.all([tasks.start(input), tasks.start(input)]);
      assert.equal((await api.database.automation.mentionTaskFor("default", id, connector))?.id, record.id);
      const view = await detail(record.id);
      assert.equal(view.waitReason, "grant");
      const details: AuthorizationDetail[] = view.authorization_details;
      const consent = new URL(view.grantUrl);
      const query = new URLSearchParams(consent.hash.split("?")[1]);
      assert.equal(query.get("client_id"), connector);
      assert.deepEqual(JSON.parse(query.get("authorization_details")!), details);
      assert.ok(details.some(item => item.resource.id === (thread ?? id) && item.actions.includes("chat.message.get") && item.actions.includes("chat.message.send")));
      for (const file of files) assert.ok(details.some(item => item.resource.id === file && item.actions.includes("drive.file.read")));
      const other = await call(mentionTaskCapabilities.get, { id: record.id }, bob);
      assert.ok(other.failed || !other.body.grantUrl && !other.body.authorization_details);
      assert.equal(record.grantExpiresAt - record.createdAt, 7 * 86_400_000);
      return { id, task: record.id, async approve() {
        for (const item of details) await api.database.apps.putGrantItem({ id: randomUUID(), grant, acts: item.actions, resource: item.resource,
          grantedBy: "ada", source: "consent", createdAt: Date.now(), confirm: false });
      } };
    }
    const state = (task: string, expected: string) => eventually(async () => {
      const value = await detail(task);
      if (value.state === "failed" && expected !== "failed") assert.fail(value.reason ?? "Task failed");
      return value.state === expected ? value : undefined;
    }, "Task did not reach " + expected);
    const sends = () => stub.requests.filter(row => row.method === "SendMessage");
    const sent = (task: string) => eventually(async () => sends().find(row => row.params.message?.parts.some(part => part.data?.task === task)), "SendMessage did not arrive");
    // Stand in for stream A's reference exchange. Reads still use the real protocol, pipeline and Drive.
    function redeem(reference: string) {
      const binding = references.get(reference);
      assert.ok(binding);
      references.delete(reference);
      const access = bearer(randomUUID());
      redeemed.set(access.authorization, binding);
      return access;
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
      assert.deepEqual(references.get(data.credential.reference), { workspace: "default", person: "ada", task: entry.task, client: connector });
      assert.ok(data.credential.tokenEndpoint.endsWith("/workspace-api/oauth/token"));
      const access = redeem(data.credential.reference);
      await t.test("the outside app reads the named sheet as the requester", async () => {
        const response = await call("drive.file.read", { id: file }, access);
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
      await eventually(async () => ended.has(entry.task) ? true : undefined, "Credential was not ended");
      assert.equal(references.has(data.credential.reference), false);
      assert.equal(redeemed.has(access.authorization), false);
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
    await t.test("a shared answer is app text and a mention inside it starts nothing (AGP-AT-07, AGP-AT-08)", async () => {
      const before = (await api.database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 100 })).length;
      await ok("chat.file.grant", { conversation, files: [file], to: "members", role: "viewer" });
      const entry = await waiting([file]);
      await entry.approve();
      await state(entry.task, "completed");
      const posted = (await replies(entry.id, bob)).filter(row => row.text === answer);
      assert.equal(posted.length, 1);
      assert.equal(posted[0].sender.kind, "app");
      assert.equal(posted[0].sender.id, connector);
      assert.equal((await api.database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 100 })).length, before + 1);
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
        assert.deepEqual(await detail(entry.task, bob), { id: entry.task, conversation, thread: entry.id, state: "waiting_for_input" });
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
        const access = redeem(message.parts.find(part => part.data)!.data!.credential.reference);
        await ok("drive.file.read", { id }, access);
        await setup("drive.access.revoke", { id, subject });
        assert.ok((await call("drive.file.read", { id }, access)).failed);
      } finally {
        release();
        stub.holdSend();
      }
      await state(entry.task, "failed");
      assert.ok(!stub.requests.some(request => request.method === "GetTask" && request.params.id === remote));
      await eventually(async () => ended.has(entry.task) ? true : undefined, "Revocation did not end the credential");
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
