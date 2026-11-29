import assert from "node:assert/strict";
import { test } from "node:test";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { wakeReleased } from "./chat-platform-task-page.ts";

test("a decision wakes the task when its worker parks just before the state is read", async () => {
  const store = memoryTasks();
  const id = "waiting-for-a-person";
  const now = 100;
  await store.add({ id, kind: "test.question", queue: "work", priority: "interactive", state: "queued", workspace: "default",
    actor: { kind: "person", id: "ada", name: "Ada" }, scopes: ["write"], input: {}, requestId: "r1", correlationId: "c1",
    createdAt: now, runAfter: now, attempts: 0, maxAttempts: 3, cancelRequested: false });
  await store.take(id, "worker", now, now + 1000);
  assert.equal((await store.get(id))?.state, "running");

  const tasks = createTasks({ now: () => now, repository: { ...store, async get(taskId) {
    // The worker gives back its attempt between the page's database operations.
    if ((await store.get(taskId))?.state === "running") {
      assert.ok(await store.reschedule(taskId, "worker", { state: "waiting", runAfter: now + 60_000 }));
    }
    return store.get(taskId);
  } } });

  await wakeReleased(tasks, id);
  assert.deepEqual((await store.due("work", now, 1)).map(task => task.id), [id]);
});
