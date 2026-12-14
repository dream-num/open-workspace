import assert from "node:assert/strict";
import { test } from "node:test";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { taskEvents } from "@open-workspace/core/task";
import type { Authorization } from "../authorization.ts";
import { sealer } from "../config/secrets.ts";
import { createEvents } from "../events/bus.ts";
import { memoryOutbox } from "../events/repository.ts";
import { announceEndings } from "../tasks/events.ts";
import { memoryTasks } from "../tasks/memory.ts";
import { createTasks } from "../tasks/queue.ts";
import { memorySubscriptions } from "./repository.ts";
import { createSubscriptions, retrySchedule, type SubscriptionOptions } from "./service.ts";
import { verify, type Answer, type Outgoing } from "./webhooks.ts";

/*
 * Outside subscriptions on the workspace's queues (X1): what is delivered to whom, signed how, tried again when, and
 * what a subscriber reads back from its cursor. The clock is the test's, so an hour passes at once (AGT-04).
 */

const HOUR = 3_600_000;
const ada: ExecutionContext = {
  workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r-ada",
  delegation: { client: "c-sync", name: "Ada's sync", grant: "g-ada" },
};
const hedy: ExecutionContext = { workspace: "acme", role: "admin", actor: { id: "hedy", name: "Hedy", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r-hedy" };
const bob: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "bob", name: "Bob", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r-bob" };

function setup(options: Partial<SubscriptionOptions> = {}) {
  let clock = Date.UTC(2026, 10, 22, 9);
  const now = () => clock;
  const outbox = memoryOutbox();
  const repository = memorySubscriptions();
  let events: ReturnType<typeof createEvents>;
  const tasks = createTasks({ repository: memoryTasks(), now, async contextOf(task) {
    const context = { ...ada, actor: task.actor, workspace: task.workspace, scopes: task.scopes, delegation: undefined };
    if (!task.grantId) return context;
    const current = await delegation(task.grantId, task.actor);
    return current ? { ...context, delegation: current.via } : undefined;
  }, ending: (task) => announceEndings(events)(task) });
  events = createEvents({ outbox, tasks, now });
  events.declare("files", [{
    type: "files.file.created", version: 1, description: "A file was made.", resource: "drive.file",
    data: { type: "object", properties: { id: { type: "string" }, parentId: { type: ["string", "null"] } } },
  }]);
  events.declare("workspace", taskEvents);

  // Who may read which file: Ada reads what is in her folders, until a folder is taken from her.
  const readable = new Map<string, Set<string>>([["ada", new Set(["folder", "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9"])], ["hedy", new Set()]]);
  const authorization = {
    async check(context: ExecutionContext, resource: { type: string; id: string }) {
      if (resource.type !== "drive.file") throw new WorkspaceError("unsupported", `Nothing here decides access to ${resource.type}.`);
      if (!readable.get(context.actor.id)?.has(resource.id)) throw new WorkspaceError("not_found", "There is no such file.");
      return {};
    },
  } as unknown as Authorization;
  const grants = new Set(["g-ada"]);
  const delegation = async (grant: string, user: { id: string; name: string }): Promise<Principal | null> => grants.has(grant)
    ? { user, kind: "person", scopes: ["read", "write"], workspace: { id: "acme", name: "Acme", role: "member" }, via: { client: "c-sync", name: "Ada's sync", grant } } : null;
  const roles = new Map([["hedy", "admin" as const]]);

  // The receiver: answers what the test says, and keeps every request with its time.
  const received: (Outgoing & { at: number })[] = [];
  let answer: (outgoing: Outgoing) => Partial<Answer> = () => ({ status: 204 });
  const transport = async (outgoing: Outgoing): Promise<Answer> => {
    received.push({ ...outgoing, at: clock });
    return { durationMs: 3, ...answer(outgoing) };
  };
  const subscriptions = createSubscriptions({
    repository, outbox, events, tasks, sealer: sealer(Buffer.alloc(32, 7)), authorization: () => authorization, delegation,
    roleOf: async (_workspace, user) => roles.get(user), transport, now, random: () => 0.5, testing: false, ...options,
  });
  /** Hands on what was published and runs what is due, until nothing more is. */
  async function settle() {
    for (let round = 0; round < 6; round++) {
      await events.dispatch();
      await tasks.tick();
      await tasks.idle();
    }
  }
  const made = (context: ExecutionContext, id: string, parentId: string | null = "folder") =>
    events.publish(context, "files.file.created", { id, parentId }, { subject: id });
  return {
    subscriptions, events, tasks, repository, outbox, received, readable, grants, roles, settle, made,
    answer: (next: typeof answer) => { answer = next; },
    advance: (ms: number) => { clock += ms; },
    now,
  };
}

const bodies = (received: { body: string }[]) => received.map((entry) => JSON.parse(entry.body) as EventEnvelope);
const code = (expected: string, pattern?: RegExp) => (error: unknown) => isWorkspaceError(error) && error.code === expected && (!pattern || pattern.test(error.message));

test("RT1: an outside subscription scan lasts one workspace and one dispatch", async () => {
  const { repository, events, made } = setup();
  const active = repository.active.bind(repository);
  const scanned: string[] = [];
  repository.active = async workspace => {
    scanned.push(workspace);
    return active(workspace);
  };
  await made(ada, "first");
  await made(ada, "second");
  await made({ ...ada, workspace: "other" }, "third");
  await events.dispatch();
  assert.deepEqual(scanned.sort(), ["acme", "other"]);
  await made(ada, "later");
  await events.dispatch();
  assert.deepEqual(scanned, ["acme", "other", "acme"]);
});

test("an app subscribes for its person, an administrator for themselves, and nobody else; the secret is shown once", async () => {
  const { subscriptions, outbox, advance } = setup();
  const address = "https://93.184.215.14/hooks";
  await assert.rejects(subscriptions.create(bob, { address, types: ["files.file.created"] }), code("forbidden", /through an app/));
  await assert.rejects(subscriptions.create(ada, { address: "http://93.184.215.14/hooks", types: ["files.file.created"] }), code("invalid_input", /https/));
  await assert.rejects(subscriptions.create(ada, { address: "https://10.0.0.8/hooks", types: ["files.file.created"] }), code("invalid_input", /private network/));
  await assert.rejects(subscriptions.create(ada, { address, types: ["files.file.burned"] }), code("invalid_input", /No kind of event/));
  await assert.rejects(subscriptions.create(ada, { address, types: ["files.*"], resource: { type: "drive.file", id: "someone-elses" } }), code("not_found"));

  const made = await subscriptions.create(ada, { address, types: ["files.*"], resource: { type: "drive.file", id: "folder" }, description: "New files" });
  assert.match(made.secret, /^whsec_/);
  assert.deepEqual(made.owner, { kind: "app", user: { id: "ada", name: "Ada" }, app: { client: "c-sync", name: "Ada's sync" } });
  const read = await subscriptions.get(ada, made.id);
  assert.equal("secret" in read, false, "the secret is not shown again");
  assert.deepEqual({ ...read, secret: made.secret }, made);
  advance(1000);
  const hedys = await subscriptions.create(hedy, { address, types: ["*"] });
  assert.equal(hedys.owner.kind, "administrator");

  // Each sees their own; the administrator sees the organization's; a person without an app sees none.
  assert.deepEqual((await subscriptions.list(ada, {})).map((entry) => entry.id), [made.id]);
  assert.deepEqual((await subscriptions.list(hedy, {})).map((entry) => entry.id), [hedys.id, made.id]);
  assert.deepEqual(await subscriptions.list(bob, {}), []);
  await assert.rejects(subscriptions.get(bob, made.id), code("not_found"));
  await assert.rejects(subscriptions.get({ ...ada, delegation: { ...ada.delegation!, grant: "g-other" } }, made.id), code("not_found"), "another app of Ada's does not see it");

  const types = (await outbox.list({ workspace: "acme", limit: 10 })).map((event) => event.type);
  assert.deepEqual(types, ["workspace.subscription.created", "workspace.subscription.created"]);
});

test("new files in a folder are delivered signed, once each, only while the app's person may read them and its grant stands (AGT-03)", async () => {
  const { subscriptions, received, readable, grants, made, settle, repository, outbox } = setup();
  const subscription = await subscriptions.create(ada, { address: "https://93.184.215.14/hooks", types: ["files.file.created"], resource: { type: "drive.file", id: "folder" } });
  await made(bob, "f1");
  await made(bob, "elsewhere", "other-folder");
  await settle();
  assert.deepEqual(bodies(received).map((event) => event.subject), ["f1"], "only the files made in the folder");
  const [first] = received;
  assert.equal(first.headers["content-type"], "application/cloudevents+json; charset=utf-8");
  assert.equal(first.headers["webhook-id"], bodies(received)[0].id);
  assert.equal(verify(subscription.secret, first.headers, first.body, Number(first.headers["webhook-timestamp"]) * 1000), true);
  assert.equal(verify(subscription.secret, first.headers, first.body.replace("f1", "f9"), Number(first.headers["webhook-timestamp"]) * 1000), false, "a changed body fails the receiver's check");
  const log = await subscriptions.deliveries(ada, { subscription: subscription.id });
  assert.deepEqual(log.map((entry) => [entry.outcome, entry.status, entry.attempt]), [["delivered", 204, 1]]);

  // A file Ada may not read is not delivered, nor logged.
  readable.get("ada")!.delete("f2");
  await made(bob, "f2");
  await settle();
  assert.equal(received.length, 1);
  assert.equal((await subscriptions.deliveries(ada, { subscription: subscription.id })).length, 1);

  // Ada loses access to the folder: nothing more about it.
  readable.get("ada")!.delete("folder");
  await made(bob, "f3");
  await settle();
  assert.equal(received.length, 1);
  readable.get("ada")!.add("folder");

  // Pending deliveries stop once the grant is taken back, and the subscription says why.
  await made(bob, "f4");
  await made(bob, "f5");
  grants.delete("g-ada");
  await settle();
  assert.equal(received.length, 1);
  const after = (await repository.get(subscription.id))!;
  assert.equal(after.state, "paused");
  assert.equal(after.paused?.reason, "lapsed");
  assert.match(after.paused!.message, /Ada's sync was taken back/);
  const paused = (await outbox.list({ workspace: "acme", type: "workspace.subscription.paused", limit: 5 }))[0];
  assert.deepEqual(paused.data, { id: subscription.id, reason: "lapsed", message: after.paused!.message });
});

test("an address away for an hour is tried again with growing pauses and the same id, and the cursor gives each missed event once (AGT-04)", async () => {
  const { subscriptions, received, made, settle, advance, answer, tasks } = setup();
  const subscription = await subscriptions.create(ada, { address: "https://93.184.215.14/hooks", types: ["files.file.created"] });
  await made(bob, "f1");
  await settle();
  const lastDelivered = bodies(received)[0].id;

  answer(() => ({ error: "ECONNREFUSED: connect ECONNREFUSED 93.184.215.14:443" }));
  await made(bob, "f2");
  await made(bob, "f3");
  // An hour goes by, a minute at a time.
  for (let minute = 0; minute < 60; minute++) {
    advance(60_000);
    await settle();
  }
  const missed = bodies(received.slice(1));
  const byEvent = new Map<string, typeof received>();
  for (const entry of received.slice(1)) byEvent.set(entry.headers["webhook-id"], [...byEvent.get(entry.headers["webhook-id"]) ?? [], entry]);
  assert.equal(byEvent.size, 2);
  for (const attempts of byEvent.values()) {
    assert.equal(attempts.length, 4, "at once, after 5 seconds, 5 minutes and half an hour; the next is hours away");
    const pauses = attempts.slice(1).map((entry, index) => entry.at - attempts[index].at);
    assert.ok(pauses.every((pause, index) => index === 0 || pause > pauses[index - 1]), `the pauses grow: ${pauses}`);
    assert.equal(new Set(attempts.map((entry) => entry.body)).size, 1, "every attempt carries the same event");
  }
  assert.deepEqual(new Set(missed.map((event) => event.subject)), new Set(["f2", "f3"]));
  const log = await subscriptions.deliveries(ada, { subscription: subscription.id, limit: 50 });
  assert.equal(log[0].outcome, "retrying");
  assert.ok(log[0].retryAt! > log[0].at + HOUR);
  assert.equal((await subscriptions.get(ada, subscription.id)).failures, 8);
  assert.equal((await tasks.list({ workspace: "acme", queue: "events.outside", states: ["waiting"], limit: 10 })).length, 2);

  // Back again, the subscriber reads what it missed from its cursor: each event once, oldest first.
  answer(() => ({ status: 200 }));
  const page = await subscriptions.read(ada, { subscription: subscription.id, after: lastDelivered });
  assert.deepEqual(page.events.map((event) => event.subject), ["f2", "f3"]);
  assert.equal(page.more, false);
  assert.deepEqual((await subscriptions.read(ada, { subscription: subscription.id, after: page.cursor })).events, []);
});

test("recent events page backwards across visible records within retention", async () => {
  const { subscriptions, made, advance } = setup();
  await made(ada, "f1");
  advance(8 * 24 * HOUR);
  await made(ada, "f2");
  await made(bob, "private");
  await made(ada, "f3");
  const filter = { newestFirst: true, types: ["files.file.created"], limit: 1 };
  const latest = await subscriptions.read(ada, filter);
  assert.deepEqual(latest.events.map(event => event.subject), ["f3"]);
  const earlier = await subscriptions.read(ada, { ...filter, after: latest.cursor });
  assert.deepEqual(earlier.events.map(event => event.subject), ["f2"]);
  assert.equal(earlier.more, false);
});

test("Retry-After is honoured, 410 Gone pauses at once, and a delivery whose attempts are all used pauses the subscription", async () => {
  const { subscriptions, received, made, settle, advance, answer, repository, outbox, tasks } = setup();
  const subscription = await subscriptions.create(ada, { address: "https://93.184.215.14/hooks", types: ["files.file.created"] });

  answer(() => ({ status: 429, retryAfterMs: 90_000 }));
  await made(bob, "f1");
  await settle();
  const waiting = (await tasks.list({ workspace: "acme", queue: "events.outside", limit: 1 }))[0];
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.runAfter! - received[0].at, 90_000, "the address said when to come back");
  advance(60_000);
  await settle();
  assert.equal(received.length, 1, "and is not asked before");
  advance(30_000);
  await settle();
  assert.equal(received.length, 2);

  // Failing for good: after its last attempt the subscription pauses and tells its owner.
  answer(() => ({ status: 500 }));
  for (const pause of retrySchedule) {
    advance(pause * 1.2);
    await settle();
  }
  advance(HOUR);
  await settle();
  const stopped = (await repository.get(subscription.id))!;
  assert.deepEqual([stopped.state, stopped.paused?.reason], ["paused", "failing"]);
  assert.match(stopped.paused!.message, /failed 8 times/);
  assert.equal((await tasks.list({ workspace: "acme", queue: "events.outside", limit: 1 }))[0].state, "failed");
  assert.equal((await outbox.list({ workspace: "acme", type: "workspace.subscription.paused", limit: 1 })).length, 1);
  const count = received.length;
  await made(bob, "f2");
  await settle();
  assert.equal(received.length, count, "a paused subscription is delivered nothing");

  // Resumed, it delivers again; an address that answers Gone pauses it at the first answer.
  answer(() => ({ status: 410 }));
  assert.equal((await subscriptions.update(ada, { id: subscription.id, state: "active" })).failures, 0);
  await made(bob, "f3");
  await settle();
  assert.deepEqual([(await repository.get(subscription.id))?.state, (await repository.get(subscription.id))?.paused?.reason], ["paused", "gone"]);
  assert.equal(received.length, count + 1);
});

test("a rotated secret signs beside the previous one for a day, and a test delivery is logged as one", async () => {
  const { subscriptions, received, made, settle, advance, answer } = setup();
  const subscription = await subscriptions.create(ada, { address: "https://93.184.215.14/hooks", types: ["files.file.created"] });
  const rotated = await subscriptions.rotate(ada, subscription.id);
  assert.notEqual(rotated.secret, subscription.secret);
  assert.ok(rotated.previousSecretUntil);
  await made(bob, "f1");
  await settle();
  const [during] = received;
  const at = Number(during.headers["webhook-timestamp"]) * 1000;
  assert.equal(verify(subscription.secret, during.headers, during.body, at) && verify(rotated.secret, during.headers, during.body, at), true);
  advance(25 * HOUR);
  await made(bob, "f2");
  await settle();
  const later = received[1];
  assert.equal(verify(subscription.secret, later.headers, later.body, Number(later.headers["webhook-timestamp"]) * 1000), false, "the previous secret no longer signs");
  assert.equal(verify(rotated.secret, later.headers, later.body, Number(later.headers["webhook-timestamp"]) * 1000), true);

  answer(() => ({ status: 503 }));
  const tested = await subscriptions.test(ada, subscription.id);
  assert.deepEqual([tested.delivered, tested.status], [false, 503]);
  assert.equal(JSON.parse(received[2].body).type, "workspace.subscription.tested");
  const log = await subscriptions.deliveries(ada, { subscription: subscription.id });
  assert.deepEqual([log[0].test, log[0].outcome, log[0].event], [true, "failed", tested.event]);
  assert.equal((await subscriptions.get(ada, subscription.id)).failures, 0, "a test does not count against the subscription");
  await assert.rejects(subscriptions.test(bob, subscription.id), code("not_found"));
});

test("a task asked for with a callback has its end delivered once, signed, to that address (AGT-06)", async () => {
  const { subscriptions, tasks, received, settle, repository } = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  tasks.defineQueue({ name: "exports", concurrency: 2, timeoutMs: 10_000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 2 });
  tasks.define({ kind: "office.workbook.export", queue: "exports", description: "Exports a workbook.", run: async () => { await gate; return { file: "pdf-1" }; } });

  const answered = await subscriptions.withCallback(ada, "https://93.184.215.14/done", (id) =>
    tasks.enqueue("office.workbook.export", { book: "b1" }, ada, { id, idempotencyKey: "export-b1" }));
  assert.ok(answered.callback?.secret?.startsWith("whsec_"));
  const again = await subscriptions.withCallback(ada, "https://93.184.215.14/done", (id) =>
    tasks.enqueue("office.workbook.export", { book: "b1" }, ada, { id, idempotencyKey: "export-b1" }));
  assert.deepEqual([again.id, again.callback], [answered.id, { subscription: answered.callback!.subscription }], "the same call again: the same task and callback, the secret not shown twice");
  assert.equal((await repository.list({ workspace: "acme", kind: "callback", limit: 10 })).length, 1);

  // Another export with a callback is cancelled before it runs: its callback says so.
  const other = await subscriptions.withCallback(ada, "https://93.184.215.14/other", (id) => tasks.enqueue("office.workbook.export", { book: "b2" }, ada, { id }));
  await tasks.cancel(other.id);

  release();
  await settle();
  const delivered = bodies(received);
  assert.deepEqual(delivered.map((event) => [event.type, event.subject]).sort(), [["workspace.task.cancelled", other.id], ["workspace.task.completed", answered.id]]);
  const done = received.find((entry) => entry.address.endsWith("/done"))!;
  assert.equal(verify(answered.callback!.secret!, done.headers, done.body, Number(done.headers["webhook-timestamp"]) * 1000), true);
  assert.deepEqual(JSON.parse(done.body).data, { id: answered.id, kind: "office.workbook.export", state: "done" });
  assert.equal((await repository.get(answered.callback!.subscription))?.state, "ended", "a callback ends with its delivery");
  await settle();
  assert.equal(received.length, 2, "and is not delivered again");
});

test("events of a service the organization turned off are not delivered, and a reader's cursor keeps to the days the organization keeps", async () => {
  const off = new Set<string>();
  const { subscriptions, received, made, settle, advance } = setup({ modulesOff: async () => off, retentionDays: async () => 2 });
  const subscription = await subscriptions.create(ada, { address: "https://93.184.215.14/hooks", types: ["files.*"] });
  off.add("files");
  const first = await made(bob, "f1");
  await settle();
  assert.equal(received.length, 0);
  assert.deepEqual((await subscriptions.read(ada, { subscription: subscription.id })).events, []);
  off.delete("files");

  await made(bob, "f2");
  advance(3 * 24 * HOUR);
  await assert.rejects(subscriptions.read(ada, { after: first.id }), code("precondition_failed", /older than the 2 days/));
  await assert.rejects(subscriptions.read(ada, { after: "no-such-event" }), code("precondition_failed", /names no event/));
  await made(bob, "f3");
  const page = await subscriptions.read(ada, { types: ["files.file.created"] });
  assert.deepEqual(page.events.map((event) => event.subject), ["f3"], "only what the organization still keeps");
  // A reader is given only what it may read: the administrator reads the subscription she made, and not a file she cannot.
  await subscriptions.create(hedy, { address: "https://93.184.215.14/all", types: ["*"] });
  assert.deepEqual((await subscriptions.read(hedy, {})).events.map((event) => event.type), ["workspace.subscription.created"]);
});
