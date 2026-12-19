import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createEvents, DISPATCH_PAGE } from "./events/bus.ts";
import { memoryOutbox } from "./events/repository.ts";
import { memoryTasks } from "./tasks/memory.ts";
import { createTasks } from "./tasks/queue.ts";
import { startWorker } from "./worker.ts";

test("W14: a slow outbox poll does not accumulate overdue rounds and recovers after failure", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const tasks = createTasks({ repository: memoryTasks() });
  const outbox = memoryOutbox();
  let calls = 0, errors = 0;
  const events = createEvents({ tasks, outbox: {
    ...outbox, async undispatched(limit) {
      calls++;
      if (calls === 1) {
        await flush();
        throw Error("Temporary storage failure");
      }
      return outbox.undispatched(limit);
    },
  } });
  const worker = startWorker({ tasks, events, intervalMs: 100, onError: () => { errors++; } });
  try {
    t.mock.timers.tick(100);
    await flush();
    t.mock.timers.tick(1000);
    await flush();
    await flush();
    assert.equal(calls, 1);
    assert.equal(errors, 1);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(calls, 2);
    await worker.round();
    assert.equal(calls, 3);
  } finally {
    await worker.stop();
  }
});

test("W14: draining stops independent task polls while the outbox is still dispatching", async () => {
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "work", concurrency: 1, timeoutMs: 1000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 1 });
  tasks.define({ kind: "test.thing.do", queue: "work", description: "Does a thing.", async run() {} });
  const events = createEvents({ tasks, outbox: memoryOutbox() });
  const worker = startWorker({ tasks, intervalMs: 1000, events: { ...events, async dispatch() { await flush(); return 0; } } });
  const round = worker.round();
  const draining = worker.drain(1000);
  const task = await tasks.enqueue("test.thing.do", {}, {
    workspace: "acme", actor: { kind: "person", id: "ada", name: "Ada" }, scopes: ["write"], channel: "http", requestId: "last",
  });
  await tasks.tick();
  await Promise.all([round, draining]);
  assert.equal((await tasks.get(task.id))?.attempts, 0);
});

test("W14: foreground reads bound automatic handoff without stopping delivery or explicit rounds", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let busy = true;
  const foreground = () => busy;
  const tasks = createTasks({ repository: memoryTasks(), foreground });
  const events = createEvents({ tasks, outbox: memoryOutbox() });
  const sizes: number[] = [];
  let sweeps = 0;
  const worker = startWorker({ tasks, intervalMs: 100, foreground, async purge() { sweeps++; },
    events: { ...events, async dispatch(limit = DISPATCH_PAGE) { sizes.push(limit); return limit; } } });
  try {
    t.mock.timers.tick(100);
    await flush();
    assert.equal(sizes.length, 1);
    assert.equal(sweeps, 0);
    assert.ok(sizes[0] > 0 && sizes[0] < DISPATCH_PAGE);
    await worker.round();
    assert.equal(sizes[1], DISPATCH_PAGE);
    busy = false;
    t.mock.timers.tick(100);
    for (let i = 0; i < 8; i++) await flush();
    assert.deepEqual(sizes.slice(2), Array(4).fill(DISPATCH_PAGE));
    assert.equal(sweeps, 1);
  } finally {
    await worker.stop();
  }
});

test("W14: a busy pool still hands off one page and catches up once pressure clears", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const tasks = createTasks({ repository: memoryTasks() });
  const events = createEvents({ tasks, outbox: memoryOutbox() });
  let waiting = 1, pages = 0;
  const worker = startWorker({ tasks, intervalMs: 100, databasePool: () => ({ waiting }),
    events: { ...events, async dispatch() { pages++; return DISPATCH_PAGE; } } });
  try {
    t.mock.timers.tick(100);
    await flush();
    assert.equal(pages, 1);
    waiting = 0;
    t.mock.timers.tick(100);
    for (let i = 0; i < 8; i++) await flush();
    assert.equal(pages, 5);
  } finally {
    await worker.stop();
  }
});

test("W14: full outbox pages catch up in bounded turns and a partial page ends the pass", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const tasks = createTasks({ repository: memoryTasks() });
  const events = createEvents({ tasks, outbox: memoryOutbox() });
  let calls = 0;
  const worker = startWorker({ tasks, intervalMs: 100,
    events: { ...events, async dispatch() { return ++calls === 6 ? 1 : DISPATCH_PAGE; } } });
  try {
    for (const expected of [4, 6]) {
      t.mock.timers.tick(100);
      for (let i = 0; i < 8; i++) await flush();
      assert.equal(calls, expected);
    }
  } finally {
    await worker.stop();
  }
});
