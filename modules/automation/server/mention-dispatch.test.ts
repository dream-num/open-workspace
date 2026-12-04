import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { GrantItem } from "@open-workspace/core/grant";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { localIdentity } from "@open-workspace/server-core/identity";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryAutomation } from "./memory.ts";
import { mentionReach, startMentionDispatch } from "./mention-dispatch.ts";
import { mentionChanged, startMentionTasks } from "./mention-tasks.ts";
import { mentionableConnectors } from "./mentionable.ts";
import type { OutsideRequest, OutsideTransport } from "./outside.ts";
import type { Connector, StoredMentionTask } from "./repository.ts";

/** Chat's thread page as `mentionMessage` reads it: the root, or the message asked about. */
const threadPage = (input: Record<string, unknown>, message: Record<string, unknown>) =>
  ({ root: { ...message, id: message.id ?? input.thread }, messages: [{ ...message, id: typeof input.around === "string" ? input.around : message.id }] });

const context: ExecutionContext = { workspace: "org", actor: { kind: "person", id: "ada", name: "Ada" }, scopes: ["read", "write"], role: "member", channel: "automation", requestId: "request" };
const connector: Connector = {
  workspace: context.workspace, id: "assistant", name: "Assistant", kind: "agent", enabled: true, review: "allowed", address: "https://example.org/",
  audience: { everyone: true, places: ["chat"], people: [], groups: [] }, data: { private: false, kinds: ["*"] },
  signIn: { kind: "none" }, operations: [], createdAt: 0, changedAt: 0, changedBy: "admin", version: 1,
};
const threadItem: GrantItem = {
  grant: "grant", id: "thread-item", acts: ["read", "reply"], resource: { kind: "chat.thread", id: "thread" },
  confirm: false, source: "consent", createdAt: 0, grantedBy: "ada",
};
const task: StoredMentionTask = {
  workspace: context.workspace, id: "task", author: context.actor.id, connector: connector.id, endpoint: connector.address,
  sequence: 1, createdAt: 0, grantExpiresAt: 10, state: "running", thread: "thread", message: "source", conversation: "room",
  files: [], reach: mentionReach(context.workspace, "thread", [], [threadItem.id]), deadline: 8,
};

/** `signedOutAt` plays Identity's sign-out of the author from the organization: work begun before it is no one's. */
async function fixture(transport?: OutsideTransport, signedOutAt?: number) {
  const repository = memoryAutomation();
  await repository.putConnector(connector);
  const registry = createRegistry({ checkOutputs: true, authorize: async () => {} });
  registry.registerAgentPolicy({ async decide() { return { decision: "allowed", because: "Approved for testing", rule: { level: "organization", key: "external" } }; } });
  const workspace = { id: context.workspace, name: "Example", role: "member" as const };
  const since: (number | undefined)[] = [];
  const identity = { ...localIdentity(async () => workspace), delegation: async (_grant: string, _user: unknown, _trust?: string, begun?: number) => {
    since.push(begun);
    if (signedOutAt !== undefined && (begun === undefined || begun <= signedOutAt)) return null;
    return { kind: "person" as const, user: context.actor, scopes: context.scopes, workspace, via: { grant: threadItem.grant, client: connector.id, name: connector.name } };
  } };
  const items = [{ ...threadItem }];
  // Independent reads let a test revoke AP2's live grant even when the consent lookup still sees its original item.
  let live = items;
  const consumed: string[] = [];
  const once = new Set<string>();
  registry.registerGrantStore({ async items() { return live.filter(item => item.revokedAt === undefined); },
    async consume(_caller, at, used) {
      for (const id of used.keys()) {
        consumed.push(id);
        if (once.has(id)) live.find(item => item.id === id)!.revokedAt = at;
      }
    }, async bindTask() {} });
  registry.registerAgentResources({ targets: () => undefined, async covers(_caller, item, _workspace, act, target) {
    return item.acts.includes(act) && item.resource.kind === target.type && item.resource.id === target.id;
  } });
  let references = 0;
  const credentials = { async end() {}, async grantItems() { return items; }, async consentUrl() { return undefined; }, async reference() { references++; return "one-use"; } };
  const api = startMentionDispatch({
    repository, registry, identity, credentials: () => credentials, mentionable: mentionableConnectors(repository, undefined, async () => true),
    now: () => 3, timeoutMs: async () => 30_000, origin: () => "https://workspace.test", checkSending: async () => {}, transport,
  });
  registry.register(api.capabilities);
  return { api, repository, registry, items, consumed, once, since, current(items: GrantItem[]) { live = items; }, references: () => references };
}

test("a mention grant cannot replace a revoked item or combine grants from different parents", async () => {
  const { api, items } = await fixture();
  items.push({ ...threadItem, id: "later" });
  items[0].revokedAt = 2;
  assert.equal(await api.grant(task, context), undefined);
  const first = { ...task, reach: { ...task.reach, items: [] } };
  assert.deepEqual(await api.grant(first, context), { id: threadItem.grant, items: ["later"] });
  items[1].acts = ["read"];
  items.push({ ...threadItem, id: "different", grant: "another", acts: ["reply"] });
  assert.equal(await api.grant(first, context), undefined);
});

test("AP2 admits a named file under the same file-read act Identity requests for Drive", async () => {
  const { api, items } = await fixture();
  const reach = mentionReach(context.workspace, task.thread, ["sheet"], [threadItem.id, "sheet-item"]);
  const named = { ...task, files: ["sheet"], reach };
  items.push({ ...threadItem, id: "sheet-item", acts: ["edit"], resource: { kind: "drive.file", id: "sheet" } });
  assert.equal(await api.grant(named, context), undefined);
  items[1].acts = ["read"];
  assert.deepEqual(await api.grant(named, context), { id: threadItem.grant, items: reach.items });
  assert.ok(await api.admittedContext(named, context, threadItem.grant));
});

test("a send without the author's reply item is refused before a credential is issued", async () => {
  const { api, items, references } = await fixture(async () => assert.fail("The refused send reached the transport"));
  // The reply is Chat's to post as the app; the author's reply item must still stand before each step (AGP-083).
  items[0].acts = ["read"];
  await assert.rejects(api.rpc(task, context, threadItem.grant, { method: "send", messageId: task.id, text: "Help" }),
    { code: "forbidden", message: "The author's grant no longer covers this thread and its named files." });
  assert.equal(references(), 0);
});

test("a task mentioned before its author was signed out of the organization is refused when the author signs in again (ADP-003)", async () => {
  // The author was signed out at 1; their app may have been signed in again since, but this task was made at 0.
  const { api, since, references } = await fixture(async () => assert.fail("A task from before the sign-out reached the transport"), 1);
  await assert.rejects(api.rpc(task, context, threadItem.grant, { method: "send", messageId: task.id, text: "Help" }),
    { code: "forbidden", message: "The author's grant no longer covers this thread and its named files." });
  assert.deepEqual(since, [task.createdAt]);
  assert.equal(references(), 0);
});

test("refusing the first send cannot consume a replacement grant or issue a credential", async () => {
  const { api, current, consumed, references } = await fixture(async () => assert.fail("A replacement reached the transport"));
  current([{ ...threadItem, id: "replacement" }]);
  await assert.rejects(api.rpc(task, context, threadItem.grant, { method: "send", messageId: task.id, text: "Help" }), { code: "forbidden" });
  assert.deepEqual(consumed, []);
  assert.equal(references(), 0);
});

test("a grant replaced between the worker's reach check and execution cannot be consumed", async t => {
  const { api, registry, current, consumed, references } = await fixture(async () => assert.fail("The raced send reached the transport"));
  let checked!: () => void;
  const afterCheck = new Promise<void>(resolve => { checked = resolve; });
  let replaced!: () => void;
  const afterReplacement = new Promise<void>(resolve => { replaced = resolve; });
  const recheck = registry.recheckTask.bind(registry);
  t.mock.method(registry, "recheckTask", async (...args: Parameters<typeof recheck>) => {
    await recheck(...args);
    checked();
    await afterReplacement;
  });
  const send = api.rpc(task, context, threadItem.grant, { method: "send", messageId: task.id, text: "Help" });
  await afterCheck;
  current([{ ...threadItem, id: "replacement" }]);
  replaced();
  await assert.rejects(send, { code: "forbidden", message: "Approve the read act on this resource for the app." });
  assert.deepEqual(consumed, []);
  assert.equal(references(), 0);
});

test("the first send consumes its admitted single-use item even when another covering item is available", async () => {
  const { api, current, once, consumed, references } = await fixture(async request => ({
    status: 200, truncated: false, headers: {}, text: JSON.stringify({ id: JSON.parse(request.body!).id, jsonrpc: "2.0",
      result: { task: { id: "remote", status: { state: "TASK_STATE_WORKING" } } } }),
  }));
  current([{ ...threadItem, id: "replacement" }, { ...threadItem }]);
  once.add(threadItem.id);
  const result = await api.rpc(task, context, threadItem.grant, { method: "send", messageId: task.id, text: "Help" });
  assert.equal(result.task, "remote");
  assert.deepEqual(consumed, [threadItem.id]);
  assert.equal(references(), 1);
});

test("AP2 rechecks a mention's original item ceiling when a replacement is granted after enqueue", async t => {
  const { api: dispatch, repository, registry, items, references } = await fixture(async () => assert.fail("The replacement reached the transport"));
  const queue = memoryTasks();
  const tasks = createTasks({ repository: queue, contextOf: async queued => ({ ...context, actor: queued.actor,
    delegation: queued.grantId ? { grant: queued.grantId, client: connector.id, name: connector.name } : undefined }) });
  tasks.defineQueue({ name: "automation", concurrency: 1, timeoutMs: 30_000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 1 });
  tasks.registerAgentCheck(registry.recheckTask);
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("automation", [mentionChanged]);
  registry.register([{ definition: { acts: [{ act: "read", resource: "test.fixture" }], id: "chat.message.list", module: "chat", version: 1, kind: "query", execution: "inline", effect: "none",
    openWorld: false, idempotent: true, channels: ["automation"], requires: { scopes: ["read"] }, description: "Read the source message.",
    input: { type: "object" }, output: { type: "object" } }, run: (input: Record<string, unknown>) => threadPage(input, ({ id: "thread", text: "Help", sender: context.actor, files: [] })) }]);
  const mentionable = mentionableConnectors(repository, undefined, async () => true);
  const provider = startMentionTasks({ repository, registry, mentionable, tasks, events, dispatch, now: () => 3,
    posts: () => ({ async post() { return "post"; }, async setState() { return "state"; } }), runs: () => undefined, grantDays: async () => 7 });
  const input = { workspace: context.workspace, conversation: "room", thread: "thread", message: "thread", connector: connector.id, requester: context.actor.id };
  const stopped = t.mock.method(tasks, "enqueue", () => { throw Error("Interrupted before enqueue"); }, { times: 1 });
  await assert.rejects(provider.start(input), /Interrupted before enqueue/);
  const draft = await repository.mentionTaskFor(context.workspace, input.message, connector.id);
  assert.ok(draft);
  assert.equal(await provider.record(context.workspace, draft.id, "consent"), undefined);
  stopped.mock.restore();
  await provider.start(input);
  const stored = await repository.mentionTaskFor(context.workspace, "thread", connector.id);
  assert.ok(stored);
  assert.equal(stored.id, draft.id);
  assert.equal((await provider.record(context.workspace, draft.id, "consent"))?.id, draft.id);
  assert.equal(await provider.record(context.workspace, draft.id), undefined);
  const queued = await queue.get(stored.id);
  assert.equal(queued?.grantId, threadItem.grant);
  assert.deepEqual(queued?.actor.reach?.items, [threadItem.id]);
  assert.deepEqual(queued?.actor.reach?.acts, [{ act: "read", resource: "chat.thread" }]);
  assert.deepEqual(stored.reach.items, [threadItem.id]);
  items[0].revokedAt = 3;
  items.push({ ...threadItem, id: "replacement" });
  await tasks.tick();
  await tasks.idle();
  assert.equal((await tasks.get(stored.id))?.error?.message, "Approve the read act on this resource for the app.");
  assert.equal(references(), 0);
});

test("the A2A transport gets the remaining time and only the task reference; failures keep their bodies private", async () => {
  let sent: OutsideRequest | undefined;
  const { api, references } = await fixture(async outgoing => {
    sent = outgoing;
    throw Error("remote diagnostic containing credential material");
  });
  await assert.rejects(api.rpc(task, context, threadItem.grant, { method: "send", messageId: "task", text: "Help" }), {
    code: "unavailable", message: "The outside agent could not be reached within the connection's time limit.",
  });
  assert.equal(sent?.timeoutMs, 5);
  assert.deepEqual(sent.rules, { privateNetworks: false, loopback: false });
  const request = JSON.parse(sent.body!);
  assert.deepEqual(request.params.message.parts[1].data.credential, { reference: "one-use", tokenEndpoint: "https://workspace.test/workspace-api/oauth/token", clientId: connector.id });
  assert.equal(references(), 1);
});

test("following a remote task refuses another task's answer and an address changed since admission", async () => {
  let calls = 0;
  const { api, repository } = await fixture(async request => {
    calls++;
    const body = JSON.parse(request.body!);
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ id: body.id, jsonrpc: "2.0",
      result: { id: "other", status: { state: "TASK_STATE_WORKING" } } }) };
  });
  const poll = { method: "get", remote: "expected" } as const;
  await assert.rejects(api.rpc(task, context, threadItem.grant, poll), { code: "invalid_input" });
  await repository.putConnector({ ...connector, address: "https://new.example.org/", version: 2 }, 1);
  await assert.rejects(api.rpc(task, context, threadItem.grant, poll), { code: "forbidden" });
  assert.equal(calls, 1);
});

test("lowering an agent's time limit shortens the original task deadline across polls", async () => {
  const budgets: number[] = [];
  const { api, repository } = await fixture(async request => {
    budgets.push(request.timeoutMs);
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ id: JSON.parse(request.body!).id, jsonrpc: "2.0",
      result: { id: "remote", status: { state: "TASK_STATE_WORKING" } } }) };
  });
  assert.equal(await api.timeoutMs(connector), 30_000);
  assert.equal(await api.timeoutMs({ ...connector, timeoutMs: 60_000 }), 30_000);
  const running = { ...task, dispatchStartedAt: 0, deadline: 30_000 };
  const poll = { method: "get", remote: "remote" } as const;
  await repository.putConnector({ ...connector, version: 2, timeoutMs: 6 }, 1);
  await api.rpc(running, context, threadItem.grant, poll);
  assert.deepEqual(budgets, [3]);
  await repository.putConnector({ ...connector, version: 3, timeoutMs: 2 }, 2);
  await assert.rejects(api.rpc(running, context, threadItem.grant, poll), { code: "precondition_failed" });
  assert.deepEqual(budgets, [3]);
});

test("after the work deadline a cancellation can find its original context and confirm the same task", async () => {
  const methods: string[] = [];
  const { api, references, current, items } = await fixture(async outgoing => {
    assert.equal(outgoing.timeoutMs, 30_000);
    const request = JSON.parse(outgoing.body!);
    methods.push(request.method);
    const found = { id: "remote", contextId: task.id, status: { state: "TASK_STATE_WORKING" } };
    let result;
    if (request.method === "ListTasks") {
      assert.deepEqual(request.params, { contextId: task.id, pageSize: 2, historyLength: 0, includeArtifacts: false });
      result = { tasks: [found], nextPageToken: "", totalSize: 1 };
    } else {
      assert.equal(request.method, "CancelTask");
      assert.equal(request.params.id, "remote");
      result = { ...found, status: { state: "TASK_STATE_CANCELED" } };
    }
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ id: request.id, jsonrpc: "2.0", result }) };
  });
  const ended = { ...task, state: "cancelled" as const, grant: threadItem.grant, remoteContext: task.id, cancelPending: true, deadline: 2 };
  // Identity closes its task reader at cancellation. AP2 must still authorize cleanup against the original live grant.
  items.length = 0;
  current([{ ...threadItem }]);
  const found = await api.rpc(ended, context, threadItem.grant, { method: "find", contextId: task.id });
  assert.equal(found.task, "remote");
  const bound = { ...ended, remoteId: found.task };
  const cancel = { method: "cancel" as const, remote: found.task };
  current([{ ...threadItem, id: "replacement" }]);
  await assert.rejects(api.rpc(bound, context, threadItem.grant, cancel), { code: "forbidden" });
  assert.deepEqual(methods, ["ListTasks"]);
  current([{ ...threadItem }]);
  const result = await api.rpc(bound, context, threadItem.grant, cancel);
  assert.equal(result.state, "canceled");
  assert.equal(references(), 0);
  assert.deepEqual(methods, ["ListTasks", "CancelTask"]);
});

test("an agent cannot substitute its own context for the unique context sent with a mention", async () => {
  const { api } = await fixture(async outgoing => {
    const request = JSON.parse(outgoing.body!);
    assert.equal(request.params.message.contextId, task.id);
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ id: request.id, jsonrpc: "2.0",
      result: { task: { id: "remote", contextId: "other", status: { state: "TASK_STATE_WORKING" } } } }) };
  });
  await assert.rejects(api.rpc({ ...task, remoteContext: task.id }, context, threadItem.grant,
    { method: "send", messageId: task.id, text: "Help", contextId: task.id }), { code: "invalid_input", message: "The agent answered for a different context." });
});

test("an item covers a mention's dispatch as it covers the pipeline's check, an item on a whole kind included", async () => {
  const { api, items } = await fixture();
  // The author granted reading and replying in every thread: the pipeline takes it, and so must the dispatch.
  items.splice(0, items.length, { ...threadItem, id: "every-thread", resource: { kind: "chat.thread" } });
  assert.deepEqual(await api.grant({ ...task, reach: { ...task.reach, items: [] } }, context), { id: threadItem.grant, items: ["every-thread"] });
  // To be confirmed, or limited to other people than the reply asks for, it covers nothing.
  items[0] = { ...items[0], confirm: true };
  assert.equal(await api.grant({ ...task, reach: { ...task.reach, items: [] } }, context), undefined);
  items[0] = { ...items[0], confirm: false, audience: ["grace"] };
  assert.equal(await api.grant({ ...task, reach: { ...task.reach, items: [] } }, context), undefined);
});
