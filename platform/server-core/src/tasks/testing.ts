import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { productLocalization } from "../localization.ts";
import { createTasks } from "./queue.ts";
import type { TaskRecord, TaskRepository } from "./repository.ts";

/* What every task repository does, run against each (memory here, both databases in platform/database). */

const base = (id: string, change: Partial<TaskRecord> = {}): TaskRecord => ({
  id, workspace: "default", kind: "test.thing.do", queue: "test", priority: "batch", state: "queued", input: { id },
  attempts: 0, maxAttempts: 3, runAfter: 100, actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"],
  requestId: `r-${id}`, correlationId: `c-${id}`, cancelRequested: false, createdAt: 100, ...change,
});

export function taskRepositoryContract(name: string, make: () => TaskRepository | Promise<TaskRepository>) {
  test(`${name}: an idempotent handoff waits out a full queue without losing the parent or duplicating the child (W14)`, async () => {
    const repository = await make();
    let clock = 1000, completed = 0;
    const tasks = createTasks({ repository, now: () => clock });
    const caller: ExecutionContext = { workspace: "default", actor: base("one").actor, scopes: ["read"], channel: "automation", requestId: "handoff" };
    const limits = { concurrency: 1, organizationShare: 1, maxWaiting: 10, maxWaitingPerOrganization: 1, timeoutMs: 5000 };
    tasks.defineQueue({ name: "source", ...limits });
    tasks.defineQueue({ name: "index", ...limits });
    tasks.define({ kind: "test.index.add", queue: "index", description: "Index a resource.", async run() { completed++; } });
    const blocker = await tasks.enqueue("test.index.add", {}, caller, { waitingFor: "Room to drain" });
    const deliver = () => tasks.enqueue("test.index.add", {}, caller, { idempotencyKey: "resource", waitForCapacity: true });
    tasks.define({ kind: "test.thing.do", queue: "source", description: "Hand off an event.", maxAttempts: 1,
      async run() { await deliver(); } });
    const parent = await tasks.enqueue("test.thing.do", {}, caller);
    for (let i = 0; i < 3; i++) {
      await tasks.tick();
      await tasks.idle();
      assert.equal((await tasks.get(parent.id))?.state, "waiting");
      clock += 10_000;
    }
    await tasks.cancel(blocker.id);
    await tasks.tick();
    await tasks.idle();
    assert.equal((await tasks.get(parent.id))?.state, "done");
    const replay = await deliver();
    await tasks.tick();
    await tasks.idle();
    assert.equal((await tasks.get(replay.id))?.state, "done");
    assert.equal(completed, 1);
  });

  test(`${name}: tasks are added once per key, listed newest first, and kept as they were given`, async () => {
    const store = await make();
    const localization = { ...productLocalization, timeZone: "Asia/Tokyo" };
    const first = await store.add(base("t1", { idempotencyKey: "k", input: { nested: [1, "two"] }, localization }));
    assert.equal(first.id, "t1");
    assert.equal((await store.add(base("t2", { idempotencyKey: "k", createdAt: 101 }))).id, "t1");
    // The same key in another organization, or for another kind, is another task.
    assert.equal((await store.add(base("t3", { idempotencyKey: "k", workspace: "other", createdAt: 102 }))).id, "t3");
    assert.equal((await store.add(base("t4", { idempotencyKey: "k", kind: "test.other.do", createdAt: 103 }))).id, "t4");
    assert.equal((await store.byKey("default", "test.thing.do", "k"))?.id, "t1");
    assert.equal((await store.byKey("other", "test.thing.do", "k"))?.id, "t3");
    assert.equal(await store.byKey("other", "test.other.do", "k"), undefined);
    assert.deepEqual((await store.get("t1"))?.input, { nested: [1, "two"] });
    assert.deepEqual((await store.get("t1"))?.actor, { id: "ada", name: "Ada", kind: "person" });
    assert.deepEqual((await store.get("t1"))?.localization, localization);
    // The grant of the app that asked is kept, for the worker to ask about before each attempt (AT-13).
    await store.add(base("t5", { grantId: "g-1", createdAt: 99 }));
    assert.equal((await store.get("t5"))?.grantId, "g-1");
    assert.equal((await store.get("t5"))?.localization, undefined);
    assert.equal((await store.get("t1"))?.grantId, undefined);
    assert.deepEqual((await store.list({ limit: 10 })).map((task) => task.id), ["t4", "t3", "t1", "t5"]);
    assert.deepEqual((await store.list({ workspace: "default", limit: 10, before: 103 })).map((task) => task.id), ["t1", "t5"]);
    assert.equal(await store.get("t2"), undefined);
  });

  test(`${name}: a waiting task is woken, and a task in any other state is left as it is (AP3)`, async () => {
    const store = await make();
    await store.add(base("waits"));
    await store.add(base("queued", { createdAt: 200, runAfter: 9000 }));
    await store.take("waits", "w:1", 1000, 10_000);
    assert.equal(await store.wake("waits", 1100), false, "a running task is not waiting");
    await store.reschedule("waits", "w:1", { state: "waiting", runAfter: 50_000, waitingFor: "A decision on request r1." });
    assert.deepEqual((await store.due("test", 2000, 10)).map((task) => task.id), []);
    assert.equal(await store.wake("waits", 2000), true);
    assert.equal(await store.wake("queued", 2000), false);
    assert.equal(await store.wake("nobody", 2000), false);
    assert.deepEqual((await store.due("test", 2000, 10)).map((task) => task.id), ["waits"]);
    assert.equal((await store.get("waits"))?.waitingFor, "A decision on request r1.");
  });

  test(`${name}: the tasks a removed machine held go back at once, and it can neither renew nor finish them (N2)`, async () => {
    const store = await make();
    await store.add(base("held", { createdAt: 100 }));
    await store.add(base("other", { createdAt: 200 }));
    await store.add(base("waits", { createdAt: 300 }));
    await store.take("held", "node-a/host:1:x:1", 1000, 10_000);
    await store.take("other", "node-b/host:2:y:1", 1000, 10_000);
    assert.deepEqual((await store.due("test", 1500, 10)).map((task) => task.id), ["waits"]);
    assert.equal(await store.releaseHeld("node-a/", 1500), 1);
    assert.deepEqual((await store.due("test", 1500, 10)).map((task) => task.id), ["held", "waits"], "given back as if its lease ran out");
    assert.deepEqual(await store.renew("held", "node-a/host:1:x:1", 20_000), { held: false, cancelRequested: false });
    assert.equal(await store.finish("held", "node-a/host:1:x:1", { state: "done", at: 1600 }), false);
    await store.take("held", "node-b/host:2:y:2", 1600, 10_000);
    assert.equal(await store.finish("held", "node-b/host:2:y:2", { state: "done", at: 1700 }), true, "and another machine does it");
    assert.equal(await store.releaseHeld("node-a/", 1800), 0);
  });

  test(`${name}: a task whose worker died is taken by another worker once its lease lapses, and done once (N2, CL-04)`, async () => {
    const store = await make();
    let clock = 1_000;
    const now = () => clock;
    // The first worker's machine is cut off while it runs the task: it stands for a machine that died. It comes back
    // after the other worker did the task, and finds that everything it would still do is refused.
    let cut = false;
    const dying = new Proxy(store, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => cut ? Promise.reject(new Error("The database is out of reach.")) : (value as (...given: unknown[]) => unknown).apply(target, args);
      },
    });
    const queue = { name: "test", concurrency: 1, timeoutMs: 60_000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 10 };
    const ended: { state: string; output?: unknown }[] = [];
    const made: string[] = [];
    let wake!: () => void;
    const comesBack = new Promise<void>((resolve) => { wake = resolve; });
    const worker = (repository: TaskRepository, node: string) => {
      const tasks = createTasks({ repository, now, leaseMs: 300, leasePrefix: `${node}/`, onEnded: (task) => ended.push({ state: task.state, output: task.output }) });
      tasks.defineQueue(queue);
      tasks.define({
        kind: "test.thing.do", queue: "test", description: "Makes one thing.",
        async run(_input, run) {
          if (node === "node-a") await comesBack;
          // What the task makes is kept only under the lease that holds it, as an artifact kept with its task's checkpoint.
          await run.saveCheckpoint({ madeBy: node });
          made.push(node);
          return { madeBy: node };
        },
      });
      return tasks;
    };
    const first = worker(dying, "node-a");
    const second = worker(store, "node-b");
    const task = await second.enqueue("test.thing.do", {}, { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r-takeover" });
    await first.tick();
    const held = (await store.get(task.id))!;
    assert.deepEqual([held.state, held.attempts, held.leaseOwner?.startsWith("node-a/")], ["running", 1, true]);
    cut = true;

    // While its lease holds, the other worker leaves the task alone.
    clock += 100;
    await second.tick();
    await second.idle();
    assert.deepEqual([(await store.get(task.id))!.state, made], ["running", []]);
    // Once it lapses, the other worker takes it and does it.
    clock += 300;
    await second.tick();
    await second.idle();
    const done = (await store.get(task.id))!;
    assert.deepEqual([done.state, done.attempts, done.output, done.checkpoint], ["done", 2, { madeBy: "node-b" }, { madeBy: "node-b" }]);

    // The first machine comes back: it can neither keep what it made nor end the task again.
    cut = false;
    wake();
    await first.idle();
    const after = (await store.get(task.id))!;
    assert.deepEqual([after.state, after.attempts, after.output, after.checkpoint], ["done", 2, { madeBy: "node-b" }, { madeBy: "node-b" }]);
    assert.deepEqual(made, ["node-b"], "made once");
    assert.deepEqual(ended, [{ state: "done", output: { madeBy: "node-b" } }], "ended once");
  });

  test(`${name}: the public queue position reflects organization shares, due retries and expired leases`, async () => {
    const store = await make();
    for (let i = 0; i < 20; i++) await store.add(base("long-" + i, { createdAt: 100 + i }));
    const short = await store.add(base("short", { workspace: "other", createdAt: 200 }));
    let at = 1000;
    const tasks = createTasks({ repository: store, now: () => at });
    tasks.defineQueue({ name: "test", concurrency: 2, maxWaiting: 100, maxWaitingPerOrganization: 50, timeoutMs: 1000, organizationShare: 1 });
    assert.equal((await tasks.get(short.id))?.position, 1, "only the first of the twenty can enter this scheduling round");
    assert.equal(await store.ahead(short, 1000, 2), 2);
    await store.take("long-0", "worker", 1000, 2000);
    assert.equal(await store.ahead(short, 2000, 1), 0, "the first organization still holds its only slot");
    assert.equal(await store.ahead(short, 2001, 1), 1, "an expired lease rejoins due work");
    await store.add(base("retry", { workspace: "other", priority: "interactive", state: "retrying", runAfter: 3000 }));
    assert.equal(await store.ahead(short, 2001, 1), 1, "a future retry cannot move the current position");
    at = 3000;
    assert.equal((await tasks.get(short.id))?.position, 3, "the due same-organization retry shifts the short task into the next round");
  });

  test(`${name}: due tasks come interactive first, then oldest, and a lease is taken, renewed and lost`, async () => {
    const store = await make();
    await store.add(base("old", { createdAt: 100 }));
    await store.add(base("new", { createdAt: 200 }));
    await store.add(base("now", { createdAt: 300, priority: "interactive" }));
    await store.add(base("later", { createdAt: 50, runAfter: 10_000 }));
    await store.add(base("elsewhere", { queue: "other" }));
    assert.deepEqual((await store.due("test", 1000, 10)).map((task) => task.id), ["now", "old", "new"]);
    assert.equal(await store.waiting("test"), 4);
    assert.equal(await store.ahead((await store.get("new"))!, 1000, 10), 2);
    await store.take("now", "p1", 1000, 2000);
    const taken = (await store.get("now"))!;
    assert.deepEqual([taken.state, taken.attempts, taken.leaseOwner, taken.leaseUntil, taken.startedAt], ["running", 1, "p1", 2000, 1000]);
    assert.deepEqual(await store.running("test", 1500), { default: 1 });
    assert.deepEqual((await store.due("test", 1500, 10)).map((task) => task.id), ["old", "new"]);
    assert.deepEqual(await store.renew("now", "p2", 3000), { held: false, cancelRequested: false });
    assert.deepEqual(await store.renew("now", "p1", 3000), { held: true, cancelRequested: false });
    assert.equal(await store.saveCheckpoint("now", "p1", 1600, { revision: 4 }), true);
    assert.equal(await store.saveCheckpoint("now", "p2", 1800, { stale: true }), false);
    assert.equal(await store.saveCheckpoint("now", "p1", 3500, { expired: true }), false);
    assert.deepEqual((await store.get("now"))?.checkpoint, { revision: 4 });
    // A lease that ran out lets another process take the task again.
    assert.deepEqual((await store.due("test", 3500, 10)).map((task) => task.id), ["now", "old", "new"]);
    assert.deepEqual(await store.running("test", 3500), {});
    await store.take("now", "p2", 3500, 4000);
    assert.equal(await store.saveCheckpoint("now", "p1", 3600, { stale: true }), false);
    assert.equal(await store.saveCheckpoint("now", "p2", 3600, { revision: 5 }), true);
    await store.cancel("now", 3650);
    assert.equal(await store.saveCheckpoint("now", "p2", 3700, { cancelled: true }), false);
    assert.deepEqual((await store.get("now"))?.checkpoint, { revision: 5 });
  });

  test(`${name}: a task its owner holds ends or goes back; one it does not hold is left alone`, async () => {
    const store = await make();
    await store.add(base("a"));
    await store.take("a", "p1", 1000, 2000);
    assert.equal(await store.finish("a", "p2", { state: "done", at: 1500 }), false);
    assert.equal(await store.reschedule("a", "p1", { state: "retrying", runAfter: 5000, error: { code: "internal", message: "Boom" } }), true);
    const back = (await store.get("a"))!;
    assert.deepEqual([back.state, back.runAfter, back.error, back.leaseOwner], ["retrying", 5000, { code: "internal", message: "Boom" }, undefined]);
    assert.deepEqual(await store.due("test", 4000, 10), []);
    await store.take("a", "p1", 5000, 6000);
    assert.equal((await store.get("a"))!.attempts, 2);
    assert.equal(await store.finish("a", "p1", { state: "done", output: { rows: 3 }, at: 5500 }), true);
    const done = (await store.get("a"))!;
    assert.deepEqual([done.state, done.output, done.endedAt, done.leaseOwner], ["done", { rows: 3 }, 5500, undefined]);
    assert.equal(await store.waiting("test"), 0);
  });

  test(`${name}: cancelling ends a waiting task and asks a running one to stop; retrying starts a failed one again`, async () => {
    const store = await make();
    await store.add(base("waits"));
    await store.add(base("runs"));
    await store.take("runs", "p1", 1000, 2000);
    assert.equal((await store.cancel("waits", 1100))?.state, "cancelled");
    assert.equal((await store.get("waits"))?.endedAt, 1100);
    assert.equal((await store.cancel("waits", 1150))?.endedAt, 1100);
    const asked = (await store.cancel("runs", 1100))!;
    assert.deepEqual([asked.state, asked.cancelRequested], ["running", true]);
    assert.deepEqual(await store.renew("runs", "p1", 3000), { held: true, cancelRequested: true });
    await store.finish("runs", "p1", { state: "failed", error: { code: "internal", message: "No" }, at: 1200 });
    const failed = await store.get("runs");
    assert.deepEqual(await store.cancel("runs", 1300), failed);
    const again = (await store.retry("runs", 2000))!;
    assert.deepEqual([again.state, again.attempts, again.runAfter, again.error, again.cancelRequested], ["queued", 0, 2000, undefined, false]);
    assert.equal(await store.cancel("nothing", 1), undefined);
    await store.purge(1150);
    assert.equal(await store.get("waits"), undefined, "an ended task is forgotten once it is old");
    assert.equal((await store.get("runs"))?.state, "queued");
    const counts = await store.counts();
    assert.deepEqual(counts.filter((entry) => entry.queue === "test"), [{ queue: "test", state: "queued", count: 1 }]);
  });

  test(`${name}: cancellation survives a worker rescheduling the task`, async () => {
    const store = await make();
    await store.add(base("runs"));
    await store.take("runs", "p1", 1000, 2000);
    const [answer] = await Promise.all([
      store.cancel("runs", 1100),
      store.reschedule("runs", "p1", { state: "waiting", runAfter: 3000, waitingFor: "a reply" }),
    ]);
    const saved = await store.get("runs");
    assert.ok(answer && saved);
    for (const [source, task] of [["cancel", answer], ["get", saved]] as const) {
      assert.ok(task.state === "cancelled" || task.cancelRequested,
        `${source} returned ${task.state} with cancelRequested=${task.cancelRequested}`);
    }
  });

  test(`${name}: what a transaction added is taken back when it fails`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.add(base("x"));
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.equal(await store.get("x"), undefined);
  });
}
