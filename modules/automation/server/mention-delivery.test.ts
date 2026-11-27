import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import { taskEvents } from "@open-workspace/core/task";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks, RetryLater } from "@open-workspace/server-core/tasks";
import { announceEndings } from "@open-workspace/server-core/tasks/events";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { readContextTask } from "./a2a.ts";
import { memoryAutomation } from "./memory.ts";
import { mentionReach, startMentionDispatch } from "./mention-dispatch.ts";
import { mentionChanged, startMentionTasks } from "./mention-tasks.ts";
import { mentionableConnectors } from "./mentionable.ts";
import type { Connector, StoredMentionTask } from "./repository.ts";

/** Chat's thread page as `mentionMessage` reads it: the root, or the message asked about. */
const threadPage = (input: Record<string, unknown>, message: Record<string, unknown>) =>
  ({ root: { ...message, id: message.id ?? input.thread }, messages: [{ ...message, id: typeof input.around === "string" ? input.around : message.id }] });

const person = (id: string): ExecutionContext => ({ workspace: "org", actor: { id, name: id, kind: "person" },
  role: "member", channel: "http", scopes: ["read", "write"], requestId: id });
const agent: Connector = { workspace: "org", id: "agent", kind: "agent", name: "Analyst", address: "https://agent.example.org",
  audience: { everyone: true, people: [], groups: [], places: ["chat"] }, operations: [], review: "allowed",
  data: { kinds: ["*"], private: false }, signIn: { kind: "none" }, enabled: true, version: 1, createdAt: 0, changedAt: 0, changedBy: "owner" };

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(rpc: ReturnType<typeof startMentionDispatch>["rpc"]) {
  let clock = 1_000;
  const now = () => clock;
  const repository = memoryAutomation(), registry = createRegistry();
  const outbox = memoryOutbox();
  let events: ReturnType<typeof createEvents>;
  const tasks = createTasks({ repository: memoryTasks(), now, leaseMs: 150, ending: task => announceEndings(events)(task) });
  tasks.defineQueue({ name: "automation", concurrency: 2, timeoutMs: 30_000, maxWaiting: 20, maxWaitingPerOrganization: 20, organizationShare: 2 });
  events = createEvents({ tasks, outbox, now });
  events.declare("workspace", taskEvents);
  events.declare("automation", [mentionChanged]);
  await repository.putConnector(agent);
  const mentionable = mentionableConnectors(repository, undefined, async () => true);
  const dispatch = startMentionDispatch({ repository, registry, mentionable, now, origin: () => "https://workspace.example.org", credentials: () => undefined, timeoutMs: async () => 100_000 });
  const posted: string[] = [];
  const provider = startMentionTasks({ repository, registry, tasks, events, now, mentionable, audit: memoryAudit(),
    dispatch: { ...dispatch, grant: async task => ({ id: "grant-" + task.author, items: ["item"] }), rpc },
    grantDays: async () => 7, runs: () => undefined,
    posts: () => ({ async setState() { return "state"; }, async post(input) { posted.push(input.text); return input.id!; } }),
  });
  registry.register(provider.capabilities);
  registry.register([{ definition: { acts: [{ act: "read", resource: "test.fixture" }], id: "chat.message.list", kind: "query", module: "chat", version: 1, channels: ["http", "automation"],
    requires: { scopes: ["read"] }, execution: "inline", effect: "none", idempotent: true, description: "Read the mention.",
    input: { type: "object" }, output: { type: "object" } },
    run: (input, context) => threadPage(input, ({ id: input.message, text: "Review this", files: [], sender: context.actor })) }]);

  async function enqueue(author: string, remoteId?: string) {
    const task: StoredMentionTask = { workspace: "org", id: "task-" + author, author, connector: agent.id, conversation: "room", thread: author, message: author,
      files: [], reach: mentionReach("org", author, [], ["item"]), grant: "grant-" + author, endpoint: agent.address, remoteId,
      state: "running", sequence: 0, createdAt: now(), grantExpiresAt: 100_000, dispatchStartedAt: now(), deadline: 100_000 };
    await repository.addMentionTask(task);
    await tasks.enqueue("automation.mentiontask.run", {}, person(author), { id: task.id });
    return task.id;
  }
  async function tick() { await events.dispatch(); await tasks.tick(); await tasks.idle(); }
  return { enqueue, tick, tasks, repository, registry, posted, record: provider.record, advance(by = 10_000) { clock += by; }, now, read: (id: string) => repository.mentionTask("org", id) };
}

test("a lost initial response is reconciled after cancellation and working does not acknowledge CancelTask", async () => {
  const methods: string[] = [];
  let confirms = false;
  const at = await fixture(async (task, _author, _grant, request) => {
    methods.push(request.method);
    if (request.method === "send") {
      assert.equal(request.contextId, task.id);
      await at.tasks.cancel(task.id);
      throw new WorkspaceError("unavailable", "The response was lost after acceptance.");
    }
    if (request.method === "find") {
      assert.equal(request.contextId, task.id);
      return { state: "working", task: "accepted", text: "" };
    }
    assert.equal(request.method, "cancel");
    assert.equal(request.remote, "accepted");
    return { state: confirms ? "canceled" : "working", task: request.remote, text: "" };
  });
  const id = await at.enqueue("ada");
  await at.tick();
  await at.tick();
  assert.equal((await at.read(id))?.cancelPending, true);
  assert.deepEqual(methods, ["send", "find", "cancel"]);
  confirms = true;
  at.advance();
  await at.tick();
  assert.equal((await at.read(id))?.cancelPending, false);
  assert.deepEqual(methods, ["send", "find", "cancel", "cancel"]);
});

test("a late first response supplies the id after cancellation even if the agent cannot list tasks", async () => {
  const accepted = signal(), release = signal(), cancelled = signal();
  const at = await fixture(async (_task, _context, _grant, request) => {
    if (request.method === "send") {
      accepted.resolve();
      await release.promise;
      return { state: "working", task: "late", text: "" };
    }
    if (request.method === "find") throw new WorkspaceError("unsupported", "The agent does not list tasks.");
    assert.equal(request.method, "cancel");
    assert.equal(request.remote, "late");
    cancelled.resolve();
    return { state: "canceled", task: request.remote, text: "" };
  });
  const id = await at.enqueue("ada");
  await at.tasks.tick();
  await accepted.promise;
  try {
    await at.tasks.cancel(id);
    await at.tasks.idle();
    await at.tick();
    assert.equal((await at.read(id))?.cancelPending, true);
    assert.equal((await at.read(id))?.remoteId, undefined);
  } finally { release.resolve(); }
  await cancelled.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal((await at.read(id))?.cancelPending, false);
});

test("a worker interrupted as a continuation is acknowledged resumes its answer without a second send", async t => {
  const messages: string[] = [];
  const at = await fixture(async (_task, _context, _grant, request) => {
    assert.equal(request.method, "send");
    messages.push(request.messageId);
    return request.remote ? { state: "completed", task: "remote", text: "Summary" } : { state: "input-required", task: "remote", text: "Which tab?" };
  });
  const id = await at.enqueue("ada");
  await at.tick();
  await at.registry.execute(mentionTaskCapabilities.answer, { id, answer: "Totals" }, person("ada"));
  const atomic = at.repository.atomically.bind(at.repository);
  let interrupted = false;
  t.mock.method(at.repository, "atomically", async (work: Parameters<typeof atomic>[0]) => {
    const result = await atomic(work);
    if (!interrupted && (await at.read(id))?.reply === undefined) {
      interrupted = true;
      throw new RetryLater("The worker stopped immediately after committing the acknowledgement.", 0);
    }
    return result;
  });
  at.advance();
  await at.tick();
  assert.equal(interrupted, true);
  assert.equal((await at.read(id))?.answer, "Summary");
  assert.deepEqual(at.posted, []);
  await at.tick();
  assert.equal((await at.read(id))?.state, "completed");
  assert.deepEqual(at.posted, ["Summary"]);
  assert.equal(messages.length, 2);
  assert.notEqual(messages[0], messages[1]);
});

test("a cancelled mention cannot cancel another author's task from either lookup or a late response", async () => {
  const accepted = signal(), release = signal(), returned = signal();
  const cancelled: string[] = [];
  const at = await fixture(async (task, _context, _grant, request) => {
    if (request.method === "send" && task.author === "bob") {
      accepted.resolve();
      await release.promise;
      returned.resolve();
    }
    if (request.method === "cancel") cancelled.push(request.remote);
    return { state: "working", task: "owned-by-ada", text: "" };
  });
  const ada = await at.enqueue("ada");
  await at.tick();
  assert.equal((await at.read(ada))?.remoteId, "owned-by-ada");
  const bob = await at.enqueue("bob");
  await at.tasks.tick();
  await accepted.promise;
  try {
    await at.tasks.cancel(bob);
    await at.tasks.idle();
    await at.tick();
  } finally { release.resolve(); }
  await returned.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  const record = await at.read(bob);
  assert.equal(record?.state, "cancelled");
  assert.equal(record.remoteId, undefined);
  assert.equal(record.cancelPending, true);
  assert.match(record.reason!, /has not confirmed cancellation/);
  assert.deepEqual(cancelled, []);
});

test("recovery rejects an ambiguous or foreign A2A task list", () => {
  const task = { id: "remote", contextId: "local", status: { state: "TASK_STATE_WORKING" } };
  const response = (tasks: unknown[], nextPageToken = "") => ({ jsonrpc: "2.0", id: "query", result: { tasks, nextPageToken } });
  assert.equal(readContextTask(response([task]), "query", "local")?.kind, "result");
  assert.equal(readContextTask(response([]), "query", "local"), undefined);
  assert.throws(() => readContextTask(response([task]), "query", "other"), /another context/);
  assert.throws(() => readContextTask(response([task, task]), "query", "local"), /single task/);
  assert.throws(() => readContextTask(response([task], "more"), "query", "local"), /single task/);
});

test("only one of two concurrent first responses may bind a connector's remote task", async () => {
  const both = signal();
  let sent = 0;
  const at = await fixture(async (_task, _author, _grant, request) => {
    assert.equal(request.method, "send");
    if (++sent === 2) both.resolve();
    await both.promise;
    return { state: "completed", task: "shared-id", text: "Private result" };
  });
  const ada = await at.enqueue("ada"), bob = await at.enqueue("bob");
  await at.tick();
  const records = await Promise.all([at.read(ada), at.read(bob)]);
  const refused = records.find(row => row?.state === "failed");
  assert.match(refused?.reason ?? "", /already bound to another mention/);
  assert.equal(refused?.remoteId, undefined);
  assert.equal(records.find(row => row?.state === "completed")?.remoteId, "shared-id");
  assert.equal(at.posted.length, 1);
});

test("previously stored colliding remote ids cannot be polled or cancelled by either author", async () => {
  let calls = 0;
  const at = await fixture(async () => {
    calls++;
    return { state: "completed", task: "old-id", text: "Another member's answer" };
  });
  const ada = await at.enqueue("ada", "old-id"), bob = await at.enqueue("bob", "old-id");
  const older = (await at.read(bob))!;
  await at.repository.updateMentionTask({ ...older, question: "Private question", state: "waiting_for_input", waitReason: "input", sequence: older.sequence + 1 }, older.sequence);
  assert.equal(await at.record("org", bob), undefined);
  const view = await at.registry.execute(mentionTaskCapabilities.get, { id: bob }, person("bob"));
  assert.deepEqual(view, { id: bob, state: "waiting_for_input", conversation: "room", thread: "bob", reason: "The outside agent returned a task already bound to another mention." });
  await assert.rejects(at.registry.execute(mentionTaskCapabilities.answer, { id: bob, answer: "Continue" }, person("bob")), { code: "forbidden" });
  await at.tasks.cancel(ada);
  await at.tick();
  assert.equal((await at.read(ada))?.cancelPending, true);
  const failed = await at.read(bob);
  assert.equal(failed?.state, "failed");
  assert.match(failed.reason!, /already bound to another mention/);
  assert.equal(calls, 0);
  assert.deepEqual(at.posted, []);
});

test("the time limit stands still while the task waits for its author, within a waiting life of its own (CHAT-102)", async () => {
  const sent: string[] = [];
  const at = await fixture(async (_task, _author, _grant, request) => {
    if (request.method !== "send") return { state: "input-required", task: "remote", text: "Which day?" };
    sent.push(request.text);
    return sent.length === 1 ? { state: "input-required", task: "remote", text: "Which day?" } : { state: "completed", task: "remote", text: "Thursday it is" };
  });
  const id = await at.enqueue("ada");
  await at.tick();
  const waiting = await at.read(id);
  assert.deepEqual([waiting?.state, waiting?.waitReason, waiting?.pausedAt], ["waiting_for_input", "input", at.now()]);
  // Well past the agent's 99 seconds: the task still waits, and its credential still stands.
  at.advance(3_600_000);
  await at.tick();
  assert.equal((await at.read(id))?.state, "waiting_for_input");
  assert.equal((await at.record("org", id))?.id, id);
  const paused = at.now() - waiting!.pausedAt!;
  await at.registry.execute(mentionTaskCapabilities.answer, { id, answer: "Thursday" }, person("ada"));
  const resumed = await at.read(id);
  assert.equal(resumed?.pausedAt, undefined);
  assert.deepEqual([resumed?.deadline, resumed?.dispatchStartedAt], [waiting!.deadline! + paused, waiting!.dispatchStartedAt! + paused]);
  for (let round = 0; round < 5 && (await at.read(id))?.state !== "completed"; round++) { at.advance(1_000); await at.tick(); }
  assert.deepEqual(sent, ["Review this", "Thursday"]);
  assert.equal((await at.read(id))?.state, "completed");
});

test("a task that waits longer than its waiting life ends, saying the author did not answer", async () => {
  const at = await fixture(async () => ({ state: "input-required", task: "remote", text: "Which day?" }));
  const id = await at.enqueue("ada");
  await at.tick();
  assert.equal((await at.read(id))?.state, "waiting_for_input");
  at.advance(24 * 3_600_000);
  assert.equal(await at.record("org", id), undefined);
  await at.tick();
  const ended = await at.read(id);
  assert.deepEqual([ended?.state, ended?.reason], ["failed", "The author did not answer the agent's question in time."]);
});
