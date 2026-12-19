import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { TaskView } from "@open-workspace/core/task";
import { Unrecorded } from "../audit.ts";
import { memoryTasks } from "./memory.ts";
import { backoff, createTasks, RetryLater, type QueueDefinition, type TaskKind } from "./queue.ts";

/* The queues' rules (W14): order, shares, limits, retries, waiting for a service, cancelling, restarts. */

const ada: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r1" };
const grace: ExecutionContext = { ...ada, workspace: "globex", actor: { id: "grace", name: "Grace", kind: "person" }, requestId: "r2" };
const queue = (change: Partial<QueueDefinition> = {}): QueueDefinition => ({
  name: "work", concurrency: 2, timeoutMs: 1000, maxWaiting: 100, maxWaitingPerOrganization: 100, organizationShare: 10, ...change,
});

function setup(change: Partial<QueueDefinition> = {}, contextOf?: (task: { actor: { id: string } }) => Promise<ExecutionContext | undefined>) {
  let clock = 1_000;
  const repository = memoryTasks();
  const ended: TaskView[] = [];
  const tasks = createTasks({ repository, now: () => clock, leaseMs: 300, onEnded: (task) => ended.push(task), ...(contextOf ? { contextOf } : {}) });
  tasks.defineQueue(queue(change));
  return { tasks, repository, ended, advance: (ms: number) => { clock += ms; }, at: () => clock };
}
const kind = (run: TaskKind["run"], change: Partial<TaskKind> = {}): TaskKind => ({ kind: "test.thing.do", queue: "work", description: "Does a thing.", run, ...change });

test("only an internal refresh awaiting its first lease can cover a later change", async () => {
  const { tasks, repository } = setup();
  tasks.define(kind(async () => { await nextTurn(); }));
  const system: ExecutionContext = { ...ada, actor: SYSTEM_ACTOR, channel: "automation", scopes: ["read"] };
  const request = (key: string, context = system, refresh = true) =>
    tasks.enqueuePage!("test.thing.do", [{ key, input: { id: "doc" }, refresh }], context, "interactive");
  const jobs = () => repository.list({ workspace: system.workspace, queue: "work", limit: 10 });
  await request("first");
  await request("second");
  const [first] = await jobs();
  assert.equal((await jobs()).length, 1);
  assert.equal(await repository.get(first.id, "other"), undefined);
  assert.deepEqual(first.input, { id: "doc" });
  await tasks.tick();
  assert.equal((await tasks.get(first.id))?.state, "running");
  await request("third");
  await request("fourth");
  const pending = (await jobs()).find(job => job.state === "queued")!;
  assert.equal((await jobs()).length, 2);
  assert.equal((await tasks.enqueue(first.kind, first.input, system, { priority: "interactive", idempotencyKey: "first" })).id, first.id);
  await request("other", { ...system, workspace: grace.workspace });
  await request("other-scopes", { ...system, scopes: [] });
  await assert.rejects(request("person", ada), { code: "forbidden" });
  await request("event", system, false);
  await request("next", system, false);
  assert.equal((await jobs()).length, 5);
  await tasks.cancel(pending.id);
  await request("after-cancel");
  assert.equal((await jobs()).length, 6);
  await tasks.idle();
});

test("foreground SQLite activity leaves one slot for indexing and restores capacity when idle", async () => {
  let foreground = true;
  let indexed = 0;
  const tasks = createTasks({ repository: memoryTasks(), foreground: () => foreground });
  tasks.defineQueue(queue({ concurrency: 4, sharesDatabase: true }));
  tasks.define(kind(async () => { indexed++; }));
  for (let i = 0; i < 6; i++) await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.tick();
  await tasks.idle();
  assert.equal(indexed, 1);
  await tasks.tick();
  await tasks.idle();
  assert.equal(indexed, 2);
  foreground = false;
  await tasks.tick();
  await tasks.idle();
  assert.equal(indexed, 6);
});

test("foreground delivery drains a bounded batch without borrowing index slots or exceeding active leases", async () => {
  const tasks = createTasks({ repository: memoryTasks(), foreground: () => true });
  let delivered = 0;
  let indexed = 0;
  let hold = true;
  tasks.defineQueue(queue({ name: "delivery", sharesDatabase: true, concurrency: 8, foregroundConcurrency: 4 }));
  tasks.defineQueue(queue({ name: "index", sharesDatabase: true, concurrency: 8 }));
  tasks.define(kind(async () => {
    delivered++;
    while (hold) await nextTurn();
  }, { kind: "test.deliver", queue: "delivery" }));
  tasks.define(kind(async () => { indexed++; }, { kind: "test.index", queue: "index" }));
  for (let i = 0; i < 8; i++) {
    await tasks.enqueue("test.deliver", {}, ada);
    await tasks.enqueue("test.index", {}, ada);
  }
  try {
    await tasks.tick();
    await nextTurn();
    assert.equal(delivered, 4);
    assert.equal(indexed, 1);
    await tasks.tick();
    await nextTurn();
    assert.equal(delivered, 4);
    assert.equal(indexed, 2);
  } finally {
    hold = false;
    await tasks.idle();
  }
  await tasks.tick();
  await tasks.idle();
  assert.equal(delivered, 8);
  assert.equal(indexed, 3);
});

test("database pressure reduces only shared queue leases and recovers on the next pass", async () => {
  const pool = { max: 8, open: 8, idle: 0, waiting: 1 };
  const tasks = createTasks({ repository: memoryTasks(), databasePool: () => pool });
  const ran: string[] = [];
  tasks.defineQueue(queue({ concurrency: 4, sharesDatabase: true }));
  tasks.defineQueue(queue({ name: "other" }));
  tasks.define(kind(async () => { ran.push("shared"); }));
  tasks.define(kind(async () => { ran.push("other"); }, { kind: "test.other.do", queue: "other" }));
  for (let i = 0; i < 6; i++) await tasks.enqueue("test.thing.do", {}, ada);
  for (let i = 0; i < 2; i++) await tasks.enqueue("test.other.do", {}, ada);
  await tasks.tick();
  await tasks.idle();
  assert.equal(ran.filter(name => name === "shared").length, 1);
  assert.equal(ran.filter(name => name === "other").length, 2);
  pool.waiting = 0;
  pool.idle = 4;
  await tasks.tick();
  await tasks.idle();
  assert.equal(ran.length, 5);
  pool.idle = 8;
  await tasks.tick();
  await tasks.idle();
  assert.equal(ran.length, 8);
});

test("embedded event and index queues share one foreground reserve and both make progress", async () => {
  const pool = { max: 8, open: 8, idle: 8, waiting: 0 };
  const tasks = createTasks({ repository: memoryTasks(), databasePool: () => pool });
  const running: string[] = [];
  let hold = true;
  for (const name of ["events-test", "index-test"]) {
    tasks.defineQueue(queue({ name, concurrency: 4, sharesDatabase: true }));
    tasks.define(kind(async () => {
      running.push(name);
      while (hold) await nextTurn();
    }, { kind: "test." + name, queue: name }));
    for (let i = 0; i < 4; i++) await tasks.enqueue("test." + name, {}, ada);
  }
  try {
    await tasks.tick();
    assert.equal(running.length, 4);
    assert.equal(new Set(running).size, 2);
    pool.waiting = 1;
    await tasks.tick();
    assert.equal(running.length, 4);
  } finally {
    hold = false;
    await tasks.idle();
  }
  await tasks.tick();
  await tasks.idle();
  assert.equal(running.length, 6);
});

test("a burst fills the free slots, then yields to interactive work before taking another batch", async () => {
  const { tasks, ended } = setup({ concurrency: 2 });
  tasks.define(kind(async () => {}));
  tasks.start(60_000);
  try {
    for (let i = 0; i < 6; i++) await tasks.enqueue("test.thing.do", {}, ada);
    await nextTurn();
    assert.equal(ended.length, 2);
    await nextTurn();
    await nextTurn();
    assert.equal(ended.length, 6);
  } finally {
    await tasks.stop();
  }
});

test("a burst wakes just the affected queues and a full poll still finds work from a different process", async (t) => {
  const { tasks, repository, ended, at } = setup({ concurrency: 1 });
  tasks.defineQueue(queue({ name: "other" }));
  tasks.defineQueue(queue({ name: "remote" }));
  const remote = kind(async () => {}, { kind: "test.remote.do", queue: "remote" });
  tasks.define(remote);
  tasks.define(kind(async () => {}));
  tasks.define(kind(async () => {}, { kind: "test.other.do", queue: "other" }));
  const producer = createTasks({ repository, now: at });
  producer.defineQueue(queue({ name: "remote" }));
  producer.define(remote);
  tasks.start(60_000);
  t.after(() => tasks.stop());
  await nextTurn();
  const scans = t.mock.method(repository, "running");
  await producer.enqueue(remote.kind, {}, grace);
  await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.enqueue("test.other.do", {}, grace);
  await nextTurn();
  assert.deepEqual(scans.mock.calls.map(call => call.arguments[0]), ["work", "other"]);
  await nextTurn();
  await nextTurn();
  assert.equal(ended.length, 3, "a freed slot starts the next task without the timer");
  assert.equal(scans.mock.calls.some(call => call.arguments[0] === "remote"), false);
  await tasks.tick();
  await tasks.idle();
  assert.equal(ended.at(-1)?.kind, remote.kind);
});

test("a full poll arriving during a local wake-up still checks every queue", async t => {
  const { tasks, repository, ended, advance } = setup();
  tasks.defineQueue(queue({ name: "later" }));
  tasks.define(kind(async () => {}));
  tasks.define(kind(async () => {}, { kind: "test.later.do", queue: "later" }));
  await tasks.enqueue("test.later.do", {}, grace, { runAfter: 1100 });
  tasks.start(60_000);
  t.after(() => tasks.stop());
  await nextTurn();
  const running = repository.running;
  const scans = t.mock.method(repository, "running");
  scans.mock.mockImplementationOnce(async (name, now) => {
    await nextTurn();
    return running(name, now);
  });
  await tasks.enqueue("test.thing.do", {}, ada);
  await nextTurn();
  advance(100);
  await tasks.tick();
  await tasks.idle();
  assert.deepEqual(ended.map(task => task.kind).sort(), ["test.later.do", "test.thing.do"]);
});

test("a rate-limited queue counts starts until the minute expires", async () => {
  const { tasks, advance, ended } = setup({ perMinute: 1 });
  tasks.define(kind(async () => {}));
  await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.enqueue("test.thing.do", {}, grace);
  await tasks.tick();
  await tasks.idle();
  advance(59_999);
  await tasks.tick();
  await tasks.idle();
  assert.equal(ended.length, 1);
  advance(1);
  await tasks.tick();
  await tasks.idle();
  assert.equal(ended.length, 2);
});

test("a task runs as the one who asked, in its turn, and answers with its output", async () => {
  const { tasks } = setup();
  const seen: ExecutionContext[] = [];
  tasks.define(kind(async (input: { n: number }, { context }) => { seen.push(context); return { doubled: input.n * 2 }; }));
  const first = await tasks.enqueue("test.thing.do", { n: 2 }, ada);
  const second = await tasks.enqueue("test.thing.do", { n: 3 }, ada, { priority: "interactive" });
  assert.deepEqual([first.state, first.position, second.position], ["queued", 0, 0]);
  assert.equal((await tasks.get(first.id))?.position, 1, "interactive work goes before batch work");
  await tasks.tick();
  await tasks.idle();
  const done = (await tasks.get(first.id))!;
  assert.deepEqual([done.state, done.output, done.attempts], ["done", { doubled: 4 }, 1]);
  assert.deepEqual([seen[0].actor.id, seen[0].workspace, seen[0].taskId], ["ada", "acme", second.id]);
});

test("an owning module wakes the original principal's parked task exactly once", async () => {
  const { tasks, advance } = setup();
  const seen: string[] = [];
  tasks.define(kind(async (_input, { context }) => { seen.push(context.actor.id); }));
  const task = await tasks.enqueue("test.thing.do", {}, ada, { waitingFor: "The source to finish." });
  assert.deepEqual([task.state, task.waitingFor, task.runAfter], ["waiting", "The source to finish.", undefined]);
  advance(86_400_000);
  await tasks.tick();
  assert.deepEqual(seen, []);
  assert.equal(await tasks.wake(task.id, "A different decision."), false);
  await tasks.wake(task.id, "The source to finish.");
  await tasks.wake(task.id, "The source to finish.");
  await tasks.tick();
  await tasks.idle();
  assert.deepEqual(seen, ["ada"]);
  assert.equal(await tasks.wake(task.id), false);
});

test("one organization's tasks wait while another's run, past its share", async () => {
  const { tasks } = setup({ concurrency: 3, organizationShare: 1 });
  const running: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  tasks.define(kind(async (_input, { context }) => { running.push(context.workspace); await gate; }));
  for (let index = 0; index < 20; index++) await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.enqueue("test.thing.do", {}, grace);
  await tasks.tick();
  assert.deepEqual(running.sort(), ["acme", "globex"]);
  release();
  await tasks.idle();
});

test("no organization takes a slot from a queue whose share is zero", async () => {
  const { tasks } = setup({ organizationShare: 0 });
  tasks.define(kind(async () => "should not run"));
  const task = await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.tick();
  assert.deepEqual([(await tasks.get(task.id))?.state, task.position], ["queued", 0]);
});

test("a full queue, or an organization's full share of it, refuses new work clearly", async () => {
  const { tasks } = setup({ maxWaiting: 2, maxWaitingPerOrganization: 1 });
  tasks.define(kind(async () => undefined));
  await tasks.enqueue("test.thing.do", {}, ada);
  await assert.rejects(tasks.enqueue("test.thing.do", {}, ada), (error: WorkspaceError) => error.code === "rate_limited" && /as many work tasks waiting/.test(error.message));
  await tasks.enqueue("test.thing.do", {}, grace);
  await assert.rejects(tasks.enqueue("test.thing.do", {}, { ...grace, workspace: "initech" }), /The work queue is full/);
  // The same key answers the task asked for first, full or not.
  const keyed = await tasks.list({ limit: 10 });
  assert.equal(keyed.length, 2);
});

test("asking twice with one key gives one task", async () => {
  const { tasks } = setup();
  let runs = 0;
  tasks.define(kind(async () => { runs++; }));
  const first = await tasks.enqueue("test.thing.do", {}, ada, { idempotencyKey: "rule-1:event-1" });
  const again = await tasks.enqueue("test.thing.do", {}, ada, { idempotencyKey: "rule-1:event-1" });
  assert.equal(again.id, first.id);
  await tasks.tick();
  await tasks.idle();
  await tasks.enqueue("test.thing.do", {}, ada, { idempotencyKey: "rule-1:event-1" });
  await tasks.tick();
  await tasks.idle();
  assert.equal(runs, 1);
});

test("a failed attempt is tried again after a growing pause; a refusal no attempt can change fails at once", async () => {
  const { tasks, advance } = setup();
  let calls = 0;
  tasks.define(kind(async () => { calls++; if (calls < 3) throw new Error("flaky"); return "ok"; }, { maxAttempts: 3 }));
  tasks.define(kind(async () => { throw new WorkspaceError("not_found", "The file is gone."); }, { kind: "test.thing.fail" }));
  const flaky = await tasks.enqueue("test.thing.do", {}, ada);
  const doomed = await tasks.enqueue("test.thing.fail", {}, ada);
  await tasks.tick();
  await tasks.idle();
  const retrying = (await tasks.get(flaky.id))!;
  assert.deepEqual([retrying.state, retrying.error?.message], ["retrying", "flaky"]);
  assert.ok(retrying.runAfter! > 1000 && retrying.runAfter! <= 2000);
  assert.deepEqual([(await tasks.get(doomed.id))!.state, (await tasks.get(doomed.id))!.error], ["failed", { code: "not_found", message: "The file is gone." }]);
  advance(1_000); await tasks.tick(); await tasks.idle();
  advance(2_000); await tasks.tick(); await tasks.idle();
  assert.deepEqual([(await tasks.get(flaky.id))!.state, calls], ["done", 3]);
  assert.ok(backoff(1, () => 1) === 1000 && backoff(4, () => 1) === 8000 && backoff(20, () => 1) === 300_000 && backoff(2, () => 0) === 1000);
});

test("a change made and not recorded is not made a second time; a step with nothing done yet waits and is tried again", async () => {
  const { tasks, advance } = setup({ concurrency: 2 });
  let changes = 0;
  let reads = 0;
  tasks.define(kind(async () => { changes++; throw new Unrecorded(true); }, { maxAttempts: 3 }));
  tasks.define(kind(async () => { reads++; if (reads < 2) throw new Unrecorded(); return "read"; }, { kind: "test.thing.read", maxAttempts: 3 }));
  const changed = await tasks.enqueue("test.thing.do", {}, ada);
  const read = await tasks.enqueue("test.thing.read", {}, ada);
  await tasks.tick(); await tasks.idle();
  const ended = (await tasks.get(changed.id))!;
  assert.deepEqual([ended.state, ended.error?.code, ended.error?.retryable], ["failed", "unavailable", false]);
  assert.match(ended.error?.hint ?? "", /Read it back/);
  assert.equal((await tasks.get(read.id))!.state, "waiting");
  advance(60_000); await tasks.tick(); await tasks.idle();
  assert.deepEqual([(await tasks.get(read.id))!.state, changes, reads], ["done", 1, 2]);
});

test("a service that asks to be left alone is left alone, and one out of reach rests the queue", async () => {
  const { tasks, advance } = setup({ concurrency: 1, breaker: { failures: 2, cooldownMs: 10_000 } });
  let answer: "busy" | "down" | "up" = "busy";
  tasks.define(kind(async () => {
    if (answer === "busy") throw new RetryLater("The service asked to come back in 30 seconds.", 30_000);
    if (answer === "down") throw new RetryLater("The service does not answer.", 1_000, { unavailable: true });
    return "ok";
  }, { maxAttempts: 10 }));
  const task = await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.tick(); await tasks.idle();
  let now = (await tasks.get(task.id))!;
  assert.deepEqual([now.state, now.waitingFor, now.runAfter], ["waiting", "The service asked to come back in 30 seconds.", 31_000]);
  answer = "down";
  advance(30_000); await tasks.tick(); await tasks.idle();
  advance(1_000); await tasks.tick(); await tasks.idle();
  assert.ok((await tasks.stats())[0].restingUntil, "two failures in a row rest the queue");
  answer = "up";
  advance(1_000); await tasks.tick(); await tasks.idle();
  assert.equal((await tasks.get(task.id))!.state, "waiting", "a resting queue takes nothing");
  advance(10_000); await tasks.tick(); await tasks.idle();
  now = (await tasks.get(task.id))!;
  assert.deepEqual([now.state, now.output], ["done", "ok"]);
});

test("an opted-in task can outlast its service outage while its ordinary failures keep their limit", async () => {
  const { tasks, advance } = setup();
  let ready = false;
  tasks.define(kind(async () => {
    if (!ready) throw new WorkspaceError("rate_limited", "Try again in five seconds.", { retryable: true, retryAfter: 5 });
    return "finished";
  }, { waitForService: true, maxAttempts: 2 }));
  const queued = await tasks.enqueue("test.thing.do", {}, ada);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await tasks.tick(); await tasks.idle();
    const waiting = await tasks.get(queued.id);
    assert.deepEqual([waiting?.attempts, waiting?.state, waiting?.runAfter], [attempt, "waiting", 1000 + attempt * 5000]);
    advance(5000);
  }
  ready = true;
  await tasks.tick(); await tasks.idle();
  assert.equal((await tasks.get(queued.id))?.state, "done");
});

test("an attempt that takes too long is stopped and tried again", async () => {
  const { tasks } = setup({ timeoutMs: 30 });
  tasks.define(kind(async (_input, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined)))));
  const task = await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.tick(); await tasks.idle();
  const after = (await tasks.get(task.id))!;
  assert.equal(after.state, "waiting");
  assert.match(after.error!.message, /took longer than 0.03 seconds/);
});

test("a waiting task is cancelled at once, a running one when it stops, and a failed one can be tried again", async () => {
  const { tasks, ended } = setup();
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  tasks.define(kind(async (_input, { signal }) => { started(); await new Promise((resolve) => signal.addEventListener("abort", resolve)); throw new Error("stopped"); }));
  const busy = await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.tick();
  await running;
  const waiting = await tasks.enqueue("test.thing.do", {}, ada, { runAfter: 99_999 });
  assert.equal((await tasks.cancel(waiting.id))?.state, "cancelled");
  assert.equal((await tasks.cancel(busy.id))?.cancelRequested, true);
  await tasks.idle();
  assert.equal((await tasks.get(busy.id))?.state, "cancelled");
  assert.deepEqual(ended.map((task) => task.state), ["cancelled", "cancelled"]);
  assert.equal((await tasks.retry(busy.id))?.state, "queued");
});

test("a task whose actor left the organization does not run, and one a stopped process held is taken again", async () => {
  const left = setup({}, async (task) => task.actor.id === "ada" ? undefined : grace);
  left.tasks.define(kind(async () => "ran"));
  const task = await left.tasks.enqueue("test.thing.do", {}, ada);
  await left.tasks.tick(); await left.tasks.idle();
  assert.deepEqual((await left.tasks.get(task.id))!.error, { code: "forbidden", message: "Whoever asked for it no longer belongs to the organization.", detail: { resolution: "ask_admin" } });

  // A process took a task and stopped: its lease runs out and another takes it.
  const { tasks, repository, advance } = setup();
  tasks.define(kind(async () => "ran"));
  const held = await tasks.enqueue("test.thing.do", {}, ada);
  await repository.take(held.id, "a process that stopped", 1_000, 1_300);
  await tasks.tick(); await tasks.idle();
  assert.equal((await tasks.get(held.id))!.state, "running");
  advance(500);
  await tasks.tick(); await tasks.idle();
  assert.deepEqual([(await tasks.get(held.id))!.state, (await tasks.get(held.id))!.attempts], ["done", 2]);
});

test("a task asked for inside a transaction does not run inside it", async () => {
  const { tasks } = setup();
  const transaction = new AsyncLocalStorage<string>();
  let seen: string | undefined = "not run";
  tasks.define(kind(async () => { seen = transaction.getStore(); }));
  tasks.start(60_000);
  // The first pass, which start makes at once, has looked and found nothing.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await transaction.run("a transaction", () => tasks.enqueue("test.thing.do", {}, ada));
  for (let tries = 0; tries < 50 && seen === "not run"; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
  await tasks.stop();
  assert.equal(seen, undefined);
});

test("a task of a module its organization turned off stops at its next attempt, and the others run (EXT-11, AT-29)", async () => {
  const repository = memoryTasks();
  const off = new Set<string>();
  const tasks = createTasks({ repository, modulesOff: async (workspace) => workspace === "acme" ? off : new Set() });
  tasks.defineQueue(queue());
  let runs = 0;
  tasks.define(kind(async () => { runs++; }));
  const mine = await tasks.enqueue("test.thing.do", {}, ada);
  const theirs = await tasks.enqueue("test.thing.do", {}, grace);
  off.add("test");
  await tasks.tick();
  await tasks.idle();
  const stopped = (await tasks.get(mine.id))!;
  assert.deepEqual([stopped.state, stopped.error?.code, stopped.error?.detail], ["failed", "not_enabled", { resolution: "not_enabled" }]);
  assert.match(stopped.error!.message, /turned test off/);
  assert.deepEqual([(await tasks.get(theirs.id))!.state, runs], ["done", 1]);
});

test("a context that can no longer be made ends the task with the reason, and the task does nothing (AG-04, AT-13)", async () => {
  const { tasks } = setup({}, async () => { throw new WorkspaceError("forbidden", "The access of the app that asked for it was taken back."); });
  let runs = 0;
  tasks.define(kind(async () => { runs++; }));
  const asked = await tasks.enqueue("test.thing.do", {}, { ...ada, delegation: { client: "c1", name: "Sync", grant: "g1" } });
  assert.equal((await tasks.get(asked.id))?.state, "queued");
  await tasks.tick();
  await tasks.idle();
  const ended = (await tasks.get(asked.id))!;
  assert.deepEqual([ended.state, ended.error, runs], ["failed", { code: "forbidden", message: "The access of the app that asked for it was taken back.", detail: { resolution: "approve_yourself" } }, 0]);
});

test("a worker still checking access cannot start a task after returning its lease (N5, CL-05)", async (t) => {
  let checking = false;
  const ran: string[] = [];
  const { tasks, repository, at } = setup({}, async () => {
    checking = true;
    await t.waitFor(() => assert.ok(ran.includes("replacement")));
    return ada;
  });
  tasks.define(kind(async () => { ran.push("departing"); }));
  const other = createTasks({ repository, now: at });
  other.defineQueue(queue());
  other.define(kind(async () => { ran.push("replacement"); }));
  const task = await tasks.enqueue("test.thing.do", {}, ada);
  await tasks.tick();
  await t.waitFor(() => assert.ok(checking));
  const draining = tasks.drain(0);
  await t.waitFor(async () => assert.ok((await repository.get(task.id))!.leaseUntil! < at()));
  await other.tick();
  await other.idle();
  assert.equal(await draining, 1);
  assert.deepEqual(ran, ["replacement"]);
  assert.equal((await tasks.get(task.id))?.state, "done");
});

test("a worker asked to stop takes nothing new, lets what it holds finish in time, and gives back the rest at once (N5, CL-10)", async () => {
  const { tasks, repository, at } = setup({ concurrency: 3 });
  const ran: string[] = [];
  let finishQuick!: () => void;
  const quick = new Promise<void>((resolve) => { finishQuick = resolve; });
  tasks.define(kind(async (input: { name: string }, { signal }) => {
    ran.push(input.name);
    if (input.name === "quick") return await quick;
    // A slow one runs past the grace, until it is told to stop.
    await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }));
  const quickTask = await tasks.enqueue("test.thing.do", { name: "quick" }, ada);
  const slowTask = await tasks.enqueue("test.thing.do", { name: "slow" }, ada);
  await tasks.tick();
  const later = await tasks.enqueue("test.thing.do", { name: "later" }, ada);
  setTimeout(finishQuick, 20);
  assert.equal(await tasks.drain(200), 1, "the slow one was given back");
  assert.deepEqual(ran.sort(), ["quick", "slow"], "nothing new was taken");
  assert.equal((await tasks.get(quickTask.id))?.state, "done");
  assert.equal((await tasks.get(later.id))?.state, "queued");
  // Another worker takes the slow one at once, not after its lease would have run out.
  const other = createTasks({ repository, now: at, leaseMs: 300 });
  other.defineQueue(queue({ concurrency: 3 }));
  const again: string[] = [];
  other.define(kind(async (input: { name: string }) => { again.push(input.name); }));
  await other.tick();
  await other.idle();
  assert.deepEqual(again.sort(), ["later", "slow"]);
  const slow = (await tasks.get(slowTask.id))!;
  assert.deepEqual([slow.state, slow.attempts], ["done", 2]);
});

test("work that goes on after a wait runs as the task it goes on from: the same person, scopes and app, whoever asks", async () => {
  const { tasks, repository } = setup();
  tasks.define(kind(async () => ({})));
  const through: ExecutionContext = { ...ada, scopes: ["read"], delegation: { grant: "g-app", client: "app", name: "Ada's assistant" } };
  const first = await tasks.enqueue("test.thing.do", {}, through);
  // Whoever ends the wait, a callback with nobody's grant, asks for the next part as the person alone.
  const next = await tasks.enqueue("test.thing.do", {}, { ...ada, requestId: "r9" }, { like: first.id });
  const [earlier, later] = [await repository.get(first.id), await repository.get(next.id)];
  assert.deepEqual([later?.actor, later?.scopes, later?.grantId], [earlier?.actor, ["read"], "g-app"]);
  // An earlier task of another organization, or of another kind, is not gone on from.
  await assert.rejects(tasks.enqueue("test.thing.do", {}, grace, { like: first.id }), /no such task/);
  tasks.define(kind(async () => ({}), { kind: "test.other.do" }));
  await assert.rejects(tasks.enqueue("test.other.do", {}, ada, { like: first.id }), /no such task/);
});

test("a completed receipt continues only its exact target and result without revealing its input", async (t) => {
  const { tasks, repository } = setup();
  tasks.define(kind(async () => ({ state: "finished" })));
  const input = { target: "r1" }, first = await tasks.enqueue("test.thing.do", input, ada);
  const ahead = t.mock.method(repository, "ahead");
  const receipt = () => tasks.completed(first.id, ada.workspace, first.kind, input);
  assert.equal(await receipt(), undefined);
  assert.equal(ahead.mock.callCount(), 0, "checking a waiting job does not count its queue position");
  await tasks.tick();
  await tasks.idle();
  const done = await receipt();
  assert.ok(done);
  assert.equal("input" in done, false);
  assert.equal(await tasks.completed(first.id, ada.workspace, first.kind, { target: "r2" }), undefined);
  await assert.rejects(tasks.enqueue(first.kind, { target: "r2" }, ada, { like: done }), /no matching completed task/);
  await assert.rejects(tasks.enqueue(first.kind, input, ada, { like: { ...done, output: false } }), /no matching completed task/);
  assert.equal((await tasks.enqueue(first.kind, input, ada, { like: done })).state, "queued");
  await repository.purge(Number.MAX_SAFE_INTEGER);
  await assert.rejects(tasks.enqueue(first.kind, input, ada, { like: done }), /no matching completed task/);
});
