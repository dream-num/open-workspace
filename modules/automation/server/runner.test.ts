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
