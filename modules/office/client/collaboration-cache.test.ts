import assert from "node:assert/strict";
import test from "node:test";
import { flushCollaborationCache } from "./collaboration-cache.ts";

test("a save drains writes scheduled during an earlier acknowledgement and ignores other users' remaining writes", async () => {
  const tasks = new Map([["user/unit", 1], ["other/unit", 2]]);
  let drains = 0;
  let finishFirst!: () => void;
  const cache = {
    saveTaskMap: tasks,
    async exhaustSavingTask() {
      if (++drains === 1) {
        await new Promise<void>((resolve) => { finishFirst = resolve; });
        tasks.set("user/unit", 3);
      } else tasks.delete("user/unit");
    },
  };
  const save = flushCollaborationCache(cache, "user/unit", Date.now() + 1_000);
  assert.equal(drains, 1);
  finishFirst();
  await save;
  assert.equal(drains, 2);
  assert.ok(tasks.has("other/unit"));
});

test("an unresponsive browser store cannot hang export, and a failed write can be retried", async () => {
  const tasks = new Map([["unit", 1]]);
  const blocked = { saveTaskMap: tasks, exhaustSavingTask: () => new Promise<void>(() => {}) };
  await assert.rejects(flushCollaborationCache(blocked, "unit", Date.now() + 20), /in time/);
  const failed = { saveTaskMap: tasks, exhaustSavingTask: async () => { throw new Error("write failed"); } };
  await assert.rejects(flushCollaborationCache(failed, "unit", Date.now() + 1_000), /write failed/);
  await flushCollaborationCache({ saveTaskMap: tasks, async exhaustSavingTask() { tasks.delete("unit"); } }, "unit", Date.now() + 1_000);
  assert.equal(tasks.size, 0);
});
