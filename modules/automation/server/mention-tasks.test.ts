import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import type { MentionTaskView } from "@open-workspace/core/mention-task";
import { taskEvents } from "@open-workspace/core/task";
import type { AgentRunRequest, AgentRuns } from "@open-workspace/server-core/agent-runs";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { announceEndings } from "@open-workspace/server-core/tasks/events";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryAutomation } from "./memory.ts";
import { mentionReach, startMentionDispatch } from "./mention-dispatch.ts";
import { mentionChanged, startMentionTasks } from "./mention-tasks.ts";
import { canReadAnswer, mentionViews, taskReads } from "./mention-view.ts";
import { mentionableConnectors } from "./mentionable.ts";
import type { Connector } from "./repository.ts";

/** Chat's thread page as `mentionMessage` reads it: the root, or the message asked about. */
const threadPage = (input: Record<string, unknown>, message: Record<string, unknown>) =>
  ({ root: { ...message, id: message.id ?? input.thread }, messages: [{ ...message, id: typeof input.around === "string" ? input.around : message.id }] });

test("mention details and answers follow the reader and the current source", async () => {
  const repository = memoryAutomation();
  const registry = createRegistry();
  const person: ExecutionContext = { workspace: "org", actor: { id: "ada", name: "Ada", kind: "person" },
    channel: "mcp", requestId: "request", scopes: ["read", "write"] };
  const app = { ...person, delegation: { client: "app", grant: "grant", name: "App" } };
  const record = { id: "task", author: "ada", workspace: "org", conversation: "room", thread: "root", message: "root", connector: "outside",
    files: [], reach: mentionReach("org", "root", []), state: "waiting_for_input" as const, waitReason: "grant" as const,
    grantUrl: "/#/authorize", sequence: 0, createdAt: 0, grantExpiresAt: 100 };
  await repository.addMentionTask(record);
  let removed = false;
  let stateVisible = true;
  registry.register([{ definition: { acts: [{ act: "read", resource: "test.fixture" }], id: "chat.message.list", module: "chat", version: 1, kind: "query", execution: "inline", effect: "none",
    openWorld: false, idempotent: true, channels: ["mcp"], requires: { scopes: ["read"] }, description: "Read visible thread messages.",
    input: { type: "object" }, output: { type: "object" } }, run: input => input.limit === 1 ? threadPage(input, { id: record.message, files: [], removed })
      : { messages: stateVisible ? [{ task: { task: record.id } }] : [] } }]);
  registry.register(mentionViews(repository, registry, undefined, async () => assert.fail("The app must not submit an answer")));
  // An app reads and answers a task only by an item its person approved; the fixtures' own reads need one as well.
  const item = { id: "item", grant: "grant", confirm: false, source: "consent" as const, grantedBy: "ada", createdAt: 0 };
  registry.registerGrantStore({ async consume() {}, async bindTask() {}, items: async () => [
    { ...item, acts: ["read", "respond"], resource: { kind: "workspace.task" } }, { ...item, id: "fixture", acts: ["read"], resource: { kind: "test.fixture" } }] });
  const read = async (caller: ExecutionContext) => await registry.execute(mentionTaskCapabilities.get, { id: record.id }, caller) as MentionTaskView;
  assert.equal((await read(person)).grantUrl, record.grantUrl);
  const privateView = await read(app);
  assert.equal(privateView.grantUrl, undefined);
  assert.equal(privateView.authorization_details, undefined);
  assert.equal(privateView.canCancel, false);

  await repository.updateMentionTask({ ...record, sequence: 1, waitReason: "input", remoteId: "remote", question: "Which tab?" }, record.sequence);
  assert.equal((await read(app)).question, "Which tab?");
  await assert.rejects(registry.execute(mentionTaskCapabilities.answer, { id: record.id, answer: "Summary" }, app), { code: "forbidden" });
  removed = true;
  assert.deepEqual(await read(person), { id: "task", conversation: "room", thread: "root", state: "waiting_for_input" });
  await assert.rejects(registry.execute(mentionTaskCapabilities.answer, { id: record.id, answer: "Summary" }, person), { code: "forbidden" });
  stateVisible = false;
  await assert.rejects(read(person), { code: "not_found" });
});

async function toolTasks(runs: AgentRuns, timeoutMs = 30_000) {
  const repository = memoryAutomation();
  const registry = createRegistry();
  let clock = 1000;
  const now = () => clock;
  let events: ReturnType<typeof createEvents>;
  const tasks = createTasks({ repository: memoryTasks(), now, ending: task => announceEndings(events)(task) });
  tasks.defineQueue({ name: "automation", concurrency: 1, timeoutMs, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 1 });
  events = createEvents({ outbox: memoryOutbox(), tasks, now });
  events.declare("workspace", taskEvents);
  events.declare("automation", [mentionChanged]);
  const tool: Connector = { workspace: "org", id: "lookup", kind: "mcp", name: "Lookup", address: "https://lookup.example.org",
    audience: { everyone: true, people: [], groups: [], places: ["chat"] }, operations: [
      { name: "find", reads: true, input: { type: "object" }, state: "allowed", seenAt: 1 },
      { name: "remove", reads: false, input: { type: "object" }, state: "off", seenAt: 1 },
    ], data: { kinds: ["*"], private: false }, signIn: { kind: "none" }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "owner" };
  await repository.putConnector(tool);
  const mentionable = mentionableConnectors(repository, undefined, async () => true);
  const dispatch = startMentionDispatch({ repository, registry, mentionable, now, origin: () => "https://workspace.example.org",
    credentials: () => undefined, timeoutMs: async () => 30_000 });
  const author: ExecutionContext = { workspace: "org", actor: { kind: "person", id: "ada", name: "Ada" },
    channel: "http", scopes: ["read", "write"], requestId: "request" };
  const prompt = "@Lookup find the report";
  let removed = false;
  registry.register([{ definition: { acts: [{ act: "read", resource: "test.fixture" }], id: "chat.message.list", kind: "query", module: "chat", version: 1, channels: ["http", "automation"], requires: { scopes: ["read"] },
    execution: "inline", effect: "none", idempotent: true, description: "Read the message as its author.", input: { type: "object" }, output: { type: "object" } },
    run: input => threadPage(input, ({ id: input.message, text: prompt, sender: author.actor, files: [], removed })) }]);
  const posted: string[] = [];
  const provider = startMentionTasks({ repository, registry, mentionable, tasks, events, dispatch, now, runs: () => runs,
    grantDays: async () => 7,
    posts: () => ({ async post(input) { posted.push(input.text); return input.id!; }, async setState() { return "state"; } }),
  });
  registry.register(provider.capabilities);
  async function mention(message = "message") {
    await provider.start({ workspace: "org", conversation: "room", thread: message, message, connector: tool.id, requester: author.actor.id });
    return (await repository.mentionTaskFor("org", message, tool.id))!.id;
  }
  async function tick() { await events.dispatch(); await tasks.tick(); await tasks.idle(); }
  return { repository, registry, tasks, tool, mention, tick, author, prompt, posted,
    advance(ms: number) { clock += ms; }, removeSource() { removed = true; } };
}

test("a mentioned tool receives the requesting member's admitted operations and posts its answer once", async () => {
  const requests: AgentRunRequest[] = [];
  const answer = "a".repeat(4095) + "\u{1f4c4}" + " report";
  const site = await toolTasks({
    async start(request, context, report) {
      assert.equal(context.actor.id, "ada");
      assert.equal(context.delegation, undefined);
      requests.push(request);
      await report({ state: "running" });
      await report({ state: "completed", answer, read: [] });
    }, async answer() { assert.fail("This read does not ask for approval."); },
  });
  const { repository, tool, posted, prompt } = site;
  const id = await site.mention();
  await repository.putConnector({ ...tool, operations: tool.operations.map(operation => ({ ...operation, state: "allowed" })) }, tool.version);
  await site.tick();
  assert.equal(await site.mention(), id);
  const record = await repository.mentionTask("org", id);
  assert.equal(record?.state, "completed");
  assert.deepEqual(requests, [{ task: record.id, prompt, connector: tool.id, operations: ["find"] }]);
  assert.deepEqual(posted, ["a".repeat(4095), "\u{1f4c4} report"]);
});

test("a late approval reattaches to the same task once while unrelated work uses its worker slot", async () => {
  const limit = 100;
  const attempts: string[] = [];
  let approved = false, writes = 0, unrelated = 0;
  const site = await toolTasks({
    async start(request, _context, report, signal) {
      attempts.push(request.task);
      if (attempts.length === 1) {
        await report({ state: "running" });
        await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
        assert.equal(signal!.reason.message, "timeout");
        signal!.throwIfAborted();
      }
      if (attempts.length === 2) return report({ state: "running" });
      if (!approved) return report({ state: "waiting_for_input", ask: "approval", question: "May I send the report?" });
      writes++;
      await report({ state: "completed", answer: "Sent", read: [] });
    },
    async answer(decision, context) {
      assert.deepEqual(decision, { task: id, ask: "approval", allow: true });
      assert.equal(context.actor.id, "ada");
      assert.equal(approved, false);
      approved = true;
    },
  }, limit);
  const id = await site.mention();
  const read = () => site.registry.execute(mentionTaskCapabilities.get, { id }, site.author) as Promise<MentionTaskView>;
  await site.tick();
  assert.equal((await read()).state, "running");
  site.advance(1000);
  await site.tick();
  assert.equal((await site.tasks.get(id))?.waitingFor, "Waiting for the Workspace Agent.");
  site.advance(1000);
  await site.tick();
  const waiting = await read();
  assert.deepEqual(waiting.ask, { id: "approval", question: "May I send the report?" });
  assert.equal((await site.tasks.get(id))?.state, "waiting");
  site.tasks.define({ kind: "automation.other.run", queue: "automation", description: "Run unrelated work.", async run() { unrelated++; } });
  await site.tasks.enqueue("automation.other.run", {}, site.author);
  site.advance(limit + 1);
  await site.tick();
  assert.equal(unrelated, 1);
  assert.equal(writes, 0);
  const decision = { id, ask: waiting.ask!.id, allow: true };
  await site.registry.execute(mentionTaskCapabilities.answer, decision, site.author);
  assert.equal((await read()).state, "running");
  await assert.rejects(site.registry.execute(mentionTaskCapabilities.answer, decision, site.author), { code: "conflict" });
  site.advance(1000);
  await site.tick();
  await site.tick();
  assert.equal((await read()).state, "completed");
  assert.equal((await site.tasks.get(id))?.state, "done");
  assert.deepEqual(attempts, [id, id, id, id]);
  assert.equal(writes, 1);
  assert.deepEqual(site.posted, ["Sent"]);
});

test("cancelling a parked tool task stops its bound run even after the source was removed", async () => {
  const cancelled: string[] = [];
  const site = await toolTasks({
    async start(request, context, report, signal) {
      if (signal?.aborted) {
        assert.equal(signal.reason.message, "cancelled");
        assert.equal(context.actor.id, "ada");
        assert.equal(context.workspace, "org");
        assert.equal(request.connector, "lookup");
        cancelled.push(request.task);
        return report({ state: "cancelled" });
      }
      await report({ state: "waiting_for_input", ask: "approval", question: "May I send?" });
    }, async answer() { assert.fail(); },
  });
  const id = await site.mention();
  await site.tick();
  assert.equal((await site.tasks.get(id))?.state, "waiting");
  site.removeSource();
  await site.tasks.cancel(id);
  await site.tick();
  assert.equal((await site.repository.mentionTask("org", id))?.state, "cancelled");
  assert.deepEqual(cancelled, [id]);
  assert.deepEqual(site.posted, []);
});

test("a missing model at dispatch fails the task and tells the author why", async () => {
  const site = await toolTasks({
    async start() { return { reason: "no_model" }; }, async answer() { assert.fail(); },
  });
  const id = await site.mention();
  await site.tick();
  assert.equal((await site.tasks.get(id))?.state, "failed");
  const read = (context: ExecutionContext) => site.registry.execute(mentionTaskCapabilities.get, { id }, context) as Promise<MentionTaskView>;
  assert.equal((await read(site.author)).reason, "No model is configured for the Workspace Agent.");
  assert.deepEqual(await read({ ...site.author, actor: { ...site.author.actor, id: "bob" } }), {
    id, conversation: "room", thread: "message", state: "failed",
  });
});

test("a reported personal connection and an incomplete read report keep the answer with the requester", async () => {
  const repository = memoryAutomation();
  const registry = createRegistry();
  registry.register([{ definition: { acts: [{ act: "read", resource: "test.fixture" }], id: "chat.message.list", module: "chat", version: 1, kind: "query", execution: "inline", effect: "none",
    openWorld: false, idempotent: true, channels: ["http"], requires: { scopes: ["read"] }, description: "Read the source message.",
    input: { type: "object" }, output: { type: "object" } }, run: (input: Record<string, unknown>) => threadPage(input, ({ files: [] })) }]);
  registry.register(mentionViews(repository, registry, undefined, async () => assert.fail()));
  const context = (id: string): ExecutionContext => ({ workspace: "org", actor: { id, name: id, kind: "person" },
    channel: "http", requestId: "request", scopes: ["read"] });
  const resource = { workspace: "org", type: "sales.opportunity", id: "renewal", source: { connection: "ada-sales", id: "acme" } };
  for (const reads of [{ resources: [resource] }, { resources: [], incomplete: true as const }]) {
    const id = reads.incomplete ? "unknown" : "sales";
    const record = { id, workspace: "org", conversation: "room", message: id, thread: id, author: "ada", connector: "sales", operations: ["list"],
      state: "completed" as const, files: [], reach: mentionReach("org", id, []), sequence: 1, createdAt: 0, grantExpiresAt: 100,
      reads, answer: "Acme renewal" };
    await repository.addMentionTask(record);
    assert.equal(await canReadAnswer(registry, record, reads, context("ada"), "thread"), false);
    const author = await registry.execute(mentionTaskCapabilities.get, { id }, context("ada")) as MentionTaskView;
    assert.equal(author.answer, record.answer);
    assert.deepEqual(author.read, reads.incomplete ? undefined : reads.resources);
    assert.deepEqual(await registry.execute(mentionTaskCapabilities.get, { id }, context("bob")),
      { id, conversation: "room", thread: id, state: "completed" });
  }
});

test("a delegated thread read contributes to the answer while the worker's placement check does not", async () => {
  const audit = memoryAudit();
  const task = { id: "mention", author: "ada", workspace: "org", conversation: "room", thread: "root", message: "msg", connector: "agent",
    files: [], reach: mentionReach("org", "root", []), grant: "grant", state: "running" as const, sequence: 1, createdAt: 0, grantExpiresAt: 100 };
  const receipt = { id: "placement", requestId: "worker", workspace: task.workspace, at: 1, actor: { kind: "person" as const, id: task.author, name: "Ada" },
    delegation: { client: task.connector, name: "Agent", grant: task.grant, task: task.id }, outcome: "done" as const };
  await audit.add({ ...receipt, taskId: task.id, channel: "automation", capability: "chat.message.get" });
  assert.deepEqual(await taskReads(task, audit), { resources: [] });
  await audit.add({ ...receipt, id: "read", requestId: "remote", channel: "mcp", capability: "chat.message.list" });
  const reads = await taskReads(task, audit);
  assert.deepEqual(reads, { resources: [{ workspace: "org", type: "chat.thread", id: "root" }] });
  assert.equal(await canReadAnswer(createRegistry(), task, reads, { ...receipt, scopes: ["read"], channel: "automation" }, "thread"), false);
});

test("an A2A answer with an unconfirmed file read stays private and still requires access to that file", async () => {
  const audit = memoryAudit(), registry = createRegistry();
  const files = ["sheet"];
  const task = { id: "mention", author: "ada", workspace: "org", conversation: "room", thread: "root", message: "msg", connector: "agent",
    files, reach: mentionReach("org", "root", files), grant: "grant", state: "running" as const, sequence: 1, createdAt: 0, grantExpiresAt: 100 };
  const caller: ExecutionContext = { workspace: task.workspace, actor: { kind: "person", id: task.author, name: "Ada" },
    requestId: "read", channel: "http", scopes: ["read"] };
  const file = { workspace: task.workspace, type: "drive.file", id: files[0] };
  const receipt = { ...caller, at: 1, delegation: { client: task.connector, name: "Agent", grant: task.grant, task: task.id }, outcome: "done" as const };
  let hasAccess = true;
  registry.register([{ definition: { acts: [{ act: "read", resource: "test.fixture" }], id: "chat.file.check", module: "chat", version: 1, kind: "query", execution: "inline", effect: "none",
    idempotent: true, channels: ["http"], requires: { scopes: ["read"] }, description: "Check each file in the room.",
    input: { type: "object" }, output: { type: "object" } }, run: input => {
    assert.deepEqual(input.files, files);
    return { files: [{ file: { id: file.id, state: hasAccess ? "ok" : "restricted" }, cannotOpen: [] }] };
  } }]);
  const noReceipt = { resources: [], incomplete: true };
  assert.deepEqual(await taskReads(task, audit), noReceipt);
  assert.deepEqual(await taskReads({ ...task, reads: { resources: [] } }, audit), noReceipt);
  assert.deepEqual(await taskReads(task, { ...audit, async list() { throw Error("Audit unavailable"); } }), noReceipt);

  const read = { ...receipt, id: "read", capability: "drive.file.read" };
  const download = { ...receipt, id: "download", capability: "drive.file.download", operation: { resource: file } };
  await audit.add(read);
  const unconfirmed = await taskReads(task, audit);
  assert.deepEqual(unconfirmed, noReceipt);
  assert.equal(await canReadAnswer(registry, task, unconfirmed, caller, "thread"), false);
  assert.equal(await canReadAnswer(registry, task, unconfirmed, { ...caller, actor: { ...caller.actor, id: "bob" } }, "reader"), false);
  assert.equal(await canReadAnswer(registry, task, unconfirmed, caller, "reader"), true);
  hasAccess = false;
  assert.equal(await canReadAnswer(registry, task, unconfirmed, caller, "reader"), false);

  const downloadOnly = memoryAudit();
  await downloadOnly.add(download);
  assert.deepEqual(await taskReads(task, downloadOnly), { resources: [file], incomplete: true });
  await audit.add(download);
  assert.deepEqual(await taskReads(task, audit), { resources: [file] });
  assert.deepEqual(await taskReads({ ...task, files: [...files, "second"] }, audit), { resources: [file], incomplete: true });
  assert.deepEqual(await taskReads({ ...task, grant: undefined, operations: ["search"], reads: { resources: [] } }, audit), { resources: [] });
});
