import assert from "node:assert/strict";
import test from "node:test";
import { flushCollaborationCache, waitForCollaborationFlush } from "./collaboration-cache.ts";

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

test("offline collaboration flushes the local cache and lets navigation leave immediately", async () => {
  const tasks = new Map([["user/unit", 1]]);
  let drained = 0;
  const cache = {
    saveTaskMap: tasks,
    async exhaustSavingTask() {
      drained += 1;
      tasks.delete("user/unit");
    },
  };
  // Offline with no pending server writes: drains cache and returns immediately even without allowOffline.
  await waitForCollaborationFlush({ status: () => "offline", pending: () => false, cache, cacheKey: "user/unit" }, { timeoutMs: 200, pollMs: 5 });
  assert.equal(drained, 1);

  // Offline with pending writes: navigation (allowOffline) drains cache and returns without hanging.
  tasks.set("user/unit", 2);
  await waitForCollaborationFlush({ status: () => "offline", pending: () => true, cache, cacheKey: "user/unit" }, { allowOffline: true, timeoutMs: 200, pollMs: 5 });
  assert.equal(drained, 2);

  // Offline with pending writes and strict flush (e.g. export): times out instead of pretending edits synced.
  await assert.rejects(
    waitForCollaborationFlush({ status: () => "offline", pending: () => true, cache, cacheKey: "user/unit" }, { timeoutMs: 30, pollMs: 5 }),
    /in time/,
  );

  // Online pending writes still wait until synced before returning.
  let synced = false;
  let polls = 0;
  await waitForCollaborationFlush(
    {
      status: () => {
        if (!synced && ++polls >= 3) synced = true;
        return synced ? "synced" : "pending";
      },
      pending: () => !synced,
      cache,
      cacheKey: "user/unit",
    },
    { allowOffline: true, timeoutMs: 500, pollMs: 5 },
  );
  assert.equal(synced, true);
  assert.equal(polls, 3);

  // Conflict rejects immediately.
  await assert.rejects(
    waitForCollaborationFlush({ status: () => "conflict", pending: () => false, cache, cacheKey: "user/unit" }, { allowOffline: true, timeoutMs: 200, pollMs: 5 }),
    /conflict/,
  );
});
