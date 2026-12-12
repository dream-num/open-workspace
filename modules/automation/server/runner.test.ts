import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, flowEvents } from "@open-workspace/automation-contracts";
import type { EventEnvelope } from "@open-workspace/core/event";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryAutomation } from "./memory.ts";
import { startRunner } from "./runner.ts";

test("event redelivery retries a failed task enqueue and keeps one run and task", async (t) => {
  const repository = memoryAutomation();
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "automation", concurrency: 1, organizationShare: 1, timeoutMs: 1000, maxWaiting: 100, maxWaitingPerOrganization: 100 });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("automation", Object.values(flowEvents));
  const owner = { id: "ada", name: "Ada" };
  const event: EventEnvelope = {
    specversion: "1.0", id: "event1", type: "notes.note.created", source: "/workspaces/default/modules/notes", data: {},
    time: new Date(0).toISOString(), datacontenttype: "application/json", typeversion: 1, workspace: "default", module: "notes",
    actorid: owner.id, actorkind: "person", requestid: "request1", correlationid: "chain1",
  };
  await repository.putDocumentFlow({ id: "f1", name: "Notes", workspace: "default", owner, createdAt: 0, enabled: true, enabledBy: owner, activeRevision: 1, starterEvent: event.type });
  await repository.putRevision({ flow: "f1", workspace: "default", revision: 1, savedAt: 0, verified: true, definition: {
    document: { dsl: flowDslVersion, namespace: "default", name: "notes", version: "1.0.0" }, schedule: { on: { one: { with: { type: event.type } } } }, do: [],
  } });
  let blocked = ["notes"];
  const runner = startRunner({ repository, tasks, events, registry: createRegistry(), blocked: async () => blocked,
    limits: async () => ({ runsPerDay: 30, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 }) });
  const runs = () => repository.documentRuns("default", { flow: "f1", limit: 10 });
  await runner.starting(event);
  assert.deepEqual(await runs(), []);
  blocked = [];
  const enqueue = t.mock.method(tasks, "enqueue", async () => { throw new Error("queue unavailable"); });
  await assert.rejects(runner.starting(event), /queue unavailable/);
  assert.deepEqual(await runs(), []);
  enqueue.mock.restore();
  await runner.starting(event);
  await runner.starting(event);
  const kept = await runs();
  assert.equal(kept.length, 1);
  assert.ok(kept[0].task);
  assert.equal((await tasks.get(kept[0].task))?.state, "queued");
});

test("a Chat event cannot start an old revision or actor after its source read", async t => {
  const repository = memoryAutomation();
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "automation", concurrency: 1, organizationShare: 1, timeoutMs: 1000, maxWaiting: 100, maxWaitingPerOrganization: 100 });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  const enqueue = t.mock.method(tasks, "enqueue");
  const owner = { id: "ada", name: "Ada" };
  const event: EventEnvelope = {
    specversion: "1.0", id: "post", type: "chat.message.created", source: "/chat", data: { conversation: "room", message: "post" },
    time: new Date(0).toISOString(), datacontenttype: "application/json", typeversion: 1, workspace: "default", module: "chat",
    actorid: "sender", actorkind: "person", requestid: "request", correlationid: "chain",
  };
  const flow = { id: "f1", workspace: event.workspace, name: "Chat", owner, createdAt: 0, enabled: true, enabledBy: owner, activeRevision: 1, starterEvent: event.type };
  await repository.putRevision({ flow: flow.id, workspace: flow.workspace, revision: 1, savedAt: 0, verified: true, definition: {
    document: { dsl: flowDslVersion, namespace: "default", name: "chat", version: "1.0.0" }, schedule: { on: { one: { with: { type: event.type } } } }, do: [],
  } });
  let change: Partial<typeof flow> = {};
  let serviceActive = true;
  const runner = startRunner({ repository, tasks, events, registry: createRegistry(), blocked: async () => [],
    limits: async () => ({ runsPerDay: 30, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 }),
    standing: async () => serviceActive ? undefined : "The service account was disabled.",
    acceptsChat: async (reader) => {
      if (reader.actor.kind === "service") serviceActive = false;
      else await repository.putDocumentFlow({ ...flow, ...change });
      return true;
    },
  });
  for (change of [{ enabled: false }, { activeRevision: 2 }, { enabledBy: { id: "bea", name: "Bea" } }]) {
    await repository.putDocumentFlow(flow);
    await runner.starting(event);
    assert.deepEqual(await repository.documentRuns(flow.workspace, { flow: flow.id, limit: 10 }), []);
  }
  await repository.putDocumentFlow({ ...flow, enabledBy: { ...owner, kind: "service" } });
  await runner.starting(event);
  assert.equal(serviceActive, false);
  assert.deepEqual(await repository.documentRuns(flow.workspace, { flow: flow.id, limit: 10 }), []);
  assert.equal(enqueue.mock.callCount(), 0);
});

test("a live run and its failure streak commit together, with pause limits read only on failure (FLW-032)", async t => {
  const repository = memoryAutomation();
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "automation", concurrency: 2, organizationShare: 2, timeoutMs: 1000, maxWaiting: 100, maxWaitingPerOrganization: 100 });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("automation", Object.values(flowEvents));
  const limits = t.mock.fn(async () => ({ runsPerDay: 30, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 2, pauseAfterFailingDays: 0 }));
  const runner = startRunner({ repository, tasks, events, registry: createRegistry(), blocked: async () => [], limits });
  const actor = { id: "ada", name: "Ada" };
  const run = (id: string) => ({ id, flow: "f1", workspace: "default", revision: 1, mode: "live" as const, state: "running" as const, at: 0, correlationId: id, actor });
  const flow = () => repository.documentFlow("default", "f1");
  await repository.putDocumentFlow({ id: "f1", name: "Notes", workspace: "default", owner: actor, createdAt: 0, enabled: true, enabledBy: actor, activeRevision: 1 });
  const failure = { code: "forbidden", message: "Declined." } as const;
  await runner.end(run("first"), "failed", failure);
  assert.equal((await flow())?.failing?.runs, 1);
  await runner.end({ ...run("preview"), mode: "test" }, "done");
  await runner.end({ ...run("proposal"), reportProposer: actor.id }, "failed", failure);
  await runner.end(run("cancelled"), "cancelled");
  assert.equal((await flow())?.failing?.runs, 1);

  const next = run("next");
  await repository.putDocumentRun(next);
  const write = t.mock.method(repository, "putDocumentFlow", async () => { throw new Error("write failed"); });
  await assert.rejects(runner.end(next, "done"), /write failed/);
  assert.equal((await repository.documentRun(next.workspace, next.id))?.state, "running");
  write.mock.restore();
  await runner.end(next, "done");
  assert.equal((await flow())?.failing, undefined);
  assert.equal(limits.mock.callCount(), 1);
  await runner.end(run("second"), "failed", failure);
  assert.equal((await flow())?.enabled, true);
  await runner.end(run("third"), "failed", failure);
  assert.equal((await flow())?.enabled, false);
});

test("a run that ends settles the requests its steps waited for, and nothing else (AP3)", async () => {
  const repository = memoryAutomation();
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "automation", concurrency: 1, organizationShare: 1, timeoutMs: 1000, maxWaiting: 100, maxWaitingPerOrganization: 100 });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("automation", Object.values(flowEvents));
  const runner = startRunner({ repository, tasks, events, registry: createRegistry(), blocked: async () => [],
    limits: async () => ({ runsPerDay: 30, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 }) });
  const actor = { id: "ada", name: "Ada", kind: "person" as const };
  const run = (id: string) => ({ id, flow: "f1", workspace: "default", revision: 1, mode: "live" as const, state: "waiting" as const, at: 0, correlationId: id, actor });
  const wait = (id: string, of: string, kind: "request" | "event") => ({
    id, workspace: "default", run: of, flow: "f1", step: `/do/0/${id}`, kind, state: "pending" as const, createdAt: 0, until: 1, eventType: kind === "request" ? `request-${id}` : "notes.note.created", actor,
  });
  for (const id of ["r1", "r2", "r3", "r4"]) await repository.putDocumentRun(run(id));
  await repository.addWait(wait("w1", "r1", "request"));
  await repository.addWait(wait("w2", "r1", "request"));
  await repository.addWait(wait("w3", "r1", "event"));
  await repository.addWait(wait("w4", "r2", "request"));
  await repository.addWait(wait("w5", "r3", "request"));
  await repository.addWait(wait("w6", "r4", "request"));
  const stateOf = async (id: string) => (await repository.wait("default", id))?.state;

  // Waiting again keeps them; cancelled, failed or done, the run waits for no request any more.
  await runner.end(run("r1"), "waiting");
  assert.deepEqual(await Promise.all(["w1", "w2"].map(stateOf)), ["pending", "pending"]);
  await runner.end(run("r1"), "cancelled");
  assert.deepEqual(await Promise.all(["w1", "w2", "w3", "w4"].map(stateOf)), ["cancelled", "cancelled", "pending", "pending"], "only the run's own requests are settled");
  await runner.end(run("r2"), "failed", { code: "forbidden", message: "Declined." });
  await runner.end(run("r3"), "done");
  assert.deepEqual(await Promise.all(["w4", "w5", "w6"].map(stateOf)), ["cancelled", "cancelled", "pending"]);
});
