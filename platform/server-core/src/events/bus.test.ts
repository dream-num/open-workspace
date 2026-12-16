import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createBusNetwork } from "../bus/bus.ts";
import { memoryTasks } from "../tasks/memory.ts";
import { createTasks } from "../tasks/queue.ts";
import { createEvents } from "./bus.ts";
import { memoryOutbox } from "./repository.ts";

/* Handing events on (bus.ts), as far as an organization's choice of services goes (EXT-11). */

const ada = (workspace: string): ExecutionContext => ({ workspace, role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${workspace}` });

test("a subscriber whose module an organization turned off is not handed that organization's events", async () => {
  const off = new Set<string>();
  const modulesOff = async (workspace: string) => workspace === "acme" ? off : new Set<string>();
  const tasks = createTasks({ repository: memoryTasks(), modulesOff });
  const events = createEvents({ outbox: memoryOutbox(), tasks, modulesOff });
  events.declare("notes", [{ type: "notes.note.added", version: 1, description: "A note was added.", data: { type: "object" } }]);
  const handed: string[] = [];
  events.subscribe({ name: "flows.starters", types: ["notes.*"], handle: async (event) => { handed.push(event.workspace); } });

  // Turned off before the events are handed on: no delivery is made for acme.
  off.add("flows");
  await events.publish(ada("acme"), "notes.note.added", {});
  await events.publish(ada("globex"), "notes.note.added", {});
  await events.dispatch();
  // Turned off after a delivery was made: it is skipped when it runs.
  off.delete("flows");
  await events.publish(ada("acme"), "notes.note.added", {});
  await events.dispatch();
  off.add("flows");
  await tasks.tick();
  await tasks.idle();
  assert.deepEqual(handed, ["globex"]);
});

test("dispatch reuses candidates only for one subscriber, workspace, type and pass", async () => {
  const tasks = createTasks({ repository: memoryTasks() });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("notes", ["added", "removed"].map(action => ({
    type: `notes.note.${action}`, version: 1, description: "A note changed.", data: { type: "object" },
  })));
  const selections: string[] = [];
  const queries: string[][] = [];
  const candidates = async (workspace: string, types: readonly string[]) => {
    queries.push([workspace, ...types]);
    return new Set(types);
  };
  const handed: string[] = [];
  let enabled = true;
  for (const name of ["first", "second"]) events.subscribe({
    name, types: ["notes.*"],
    async select(workspace, type, page, selection) {
      assert.ok((await selection!.read(candidates)).has(type));
      assert.ok(page.every(event => event.workspace === workspace && event.type === type));
      assert.equal(page.length, enabled && workspace === "acme" && type === "notes.note.added" ? 2 : 1);
      selections.push(`${name}:${workspace}:${type}`);
      const current = enabled && name === "first" && workspace === "acme" && type === "notes.note.added";
      return async event => current && event.subject === "visible";
    },
    async handle(event) { handed.push(event.id); },
  });
  const publish = (workspace: string, action: string, subject = "visible") =>
    events.publish(ada(workspace), `notes.note.${action}`, {}, { subject });
  await publish("acme", "added", "hidden");
  const visible = await publish("acme", "added");
  await publish("acme", "removed");
  await publish("globex", "added");
  await events.dispatch();
  assert.equal(selections.length, 6);
  enabled = false;
  await publish("acme", "added");
  await events.dispatch();
  assert.equal(selections.length, 8);
  assert.deepEqual(queries, [
    ["acme", "notes.note.added", "notes.note.removed"], ["globex", "notes.note.added"], ["acme", "notes.note.added"],
  ]);
  await tasks.tick();
  await tasks.idle();
  assert.deepEqual(handed, [visible.id]);
});

test("batch publication validates every subject, preserves order and drops a failed transaction", async () => {
  const outbox = memoryOutbox();
  const sizes: number[] = [];
  outbox.addBatch = async entries => {
    sizes.push(entries.length);
    for (const { event, at } of entries) await outbox.add(event, at);
  };
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  const type = "notes.note.added";
  events.declare("notes", [{ type, version: 1, description: "A note was added.", data: { type: "object" } }]);
  const entries = Array.from({ length: 103 }, (_, i) => ({ subject: String(i), data: { i } }));
  const context = ada("acme");
  const heard: string[] = [];
  events.listen(event => heard.push(event.subject!));
  await assert.rejects(outbox.atomically(() => events.publishBatch!(context, type, [...entries, { subject: "bad", data: null }])), /declaration/);
  assert.equal((await outbox.stats()).undispatched, 0);
  await outbox.atomically(() => events.publishBatch!(context, type, entries));
  const saved = await outbox.undispatched(200);
  assert.deepEqual(sizes, [100, 100, 3]);
  assert.deepEqual(saved.map(({ subject, data }) => ({ subject, data })), entries);
  assert.equal(new Set(saved.map(event => event.id)).size, entries.length);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, entries.map(entry => entry.subject));
});

test("RT1: one batch keeps a post before its private notifications without persisting recipient hints", async () => {
  const outbox = memoryOutbox();
  const batches: string[][] = [];
  outbox.addBatch = async entries => {
    batches.push(entries.map(({ event }) => event.type));
    assert.ok(entries.every(entry => !Object.hasOwn(entry, "liveCandidates")));
    for (const { event, at } of entries) await outbox.add(event, at);
  };
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  const types = ["notes.note.added", "notes.inbox.changed"];
  events.declare("notes", types.map(type => ({ type, version: 1, description: type, data: { type: "object" } })));
  const heard: unknown[] = [];
  events.listen((event, audience) => heard.push([event.type, audience]));
  const audience = ["ada"];
  const entries = [
    { type: types[0], subject: "note", data: {}, liveCandidates: audience },
    { type: types[1], subject: "ada", data: {} },
  ];
  await assert.rejects(outbox.atomically(() => events.publishTogether!(ada("acme"), [
    ...entries, { type: types[1], subject: "ada", data: null },
  ])), /declaration/);
  assert.deepEqual(batches, []);
  await outbox.atomically(async () => {
    await events.publishTogether!(ada("acme"), entries);
    audience.push("bob");
    assert.deepEqual(heard, []);
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(batches, [types]);
  assert.deepEqual(heard, [[types[0], ["ada"]], [types[1], undefined]]);
  for (const event of await outbox.undispatched(10)) assert.ok(!Object.hasOwn(event, "liveCandidates"));
});

test("RT1: recipient channels retain other listeners, multiple devices and the complete replay audience", async () => {
  const network = createBusNetwork();
  const type = "notes.post.added";
  function machine(node: string, direct = true) {
    const events = createEvents({
      outbox: memoryOutbox(), tasks: createTasks({ repository: memoryTasks() }),
      bus: { bus: network.connect(), node, directTypes: direct ? [type] : undefined },
    });
    events.declare("notes", [{ type, version: 1, description: "A note", data: { type: "object" } }]);
    return events;
  }
  const first = machine("API"), second = machine("live"), third = machine("other"), ordinary = machine("ordinary", false);
  const local: string[] = [], peer: string[] = [], outsider: string[] = [], observed: string[] = [];
  first.listenLive!(event => local.push(event.id));
  const received: (readonly string[] | undefined)[] = [];
  second.listenLive!((_, hints, actor) => { peer.push(actor ?? "room"); received.push(hints); });
  third.listenLive!(event => outsider.push(event.id));
  second.listen(event => observed.push(event.id));
  ordinary.listen(event => observed.push(event.id));
  const laptop = await second.reserveLive!("acme", "ada");
  const phone = await second.reserveLive!("acme", "ada");
  const grace = await second.reserveLive!("acme", "grace");
  const other = await third.reserveLive!("elsewhere", "ada");
  const send = async (liveCandidates?: string[]) => {
    const event = await first.publish(ada("acme"), type, {}, { subject: "n1", liveCandidates });
    // Confirm the transaction, then allow the network's queued delivery to run.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    return event.id;
  };
  const both = await send(["ada", "grace"]);
  assert.deepEqual(local, [both]);
  assert.deepEqual(observed, [both, both]);
  assert.deepEqual(peer, ["ada", "grace"]);
  assert.deepEqual(received, [["ada", "grace"], ["ada", "grace"]]);
  assert.deepEqual(outsider, []);
  laptop();
  laptop();
  await send(["ada", "ada"]);
  phone();
  await send(["ada"]);
  assert.deepEqual(peer, ["ada", "grace", "ada"]);
  const room = await send(["ada", "grace", "bob"]);
  const unknown = await send();
  assert.deepEqual(outsider, [room, unknown]);
  assert.deepEqual(peer.slice(-2), ["room", "room"]);
  grace();
  other();
});

for (const resumed of [false, true]) test(`RT1: a failed publication retries the oldest gap ${resumed ? "after an earlier resume" : "without disconnecting"}`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100;
  const bus = createBusNetwork().connect();
  let resume!: (since: number) => void;
  let didResume = false;
  const notices: number[] = [];
  const events = createEvents({
    outbox: memoryOutbox(), tasks: createTasks({ repository: memoryTasks() }), now: () => now,
    bus: { node: "api", bus: {
      ...bus,
      onResume(listener) { resume = listener; return () => {}; },
      async publish(_channel, text) {
        const { replaySince } = JSON.parse(text);
        if (replaySince === undefined) {
          if (resumed && !didResume) {
            resume(90);
            didResume = true;
          }
          return false;
        }
        notices.push(replaySince);
        return notices.length > 1;
      },
    } },
  });
  events.declare("notes", [{ type: "notes.note.added", version: 1, description: "A note was added.", data: { type: "object" } }]);
  await events.publish(ada("acme"), "notes.note.added", {});
  now = 200;
  await events.publish(ada("acme"), "notes.note.added", {});
  await flush();
  assert.equal(didResume, resumed);
  t.mock.timers.tick(250);
  await flush();
  assert.deepEqual(notices, [100]);
  t.mock.timers.tick(500);
  await flush();
  t.mock.timers.tick(10_000);
  assert.deepEqual(notices, [100, 100]);
});

test("RT1: a failed recipient reservation releases the subscription before retry", async () => {
  const bus = createBusNetwork().connect();
  let refuse = true, active = 0;
  const events = createEvents({
    outbox: memoryOutbox(), tasks: createTasks({ repository: memoryTasks() }),
    bus: { node: "live", directTypes: ["notes.post.added"], bus: {
      ...bus,
      subscribe(topic, listener) {
        const stop = bus.subscribe(topic, listener);
        if (!topic.includes(".recipient.")) return stop;
        active++;
        return () => { active--; stop(); };
      },
      async subscribed() { if (refuse) throw new Error("no acknowledgement"); },
    } },
  });
  await assert.rejects(events.reserveLive!("acme", "ada"), /acknowledgement/);
  assert.equal(active, 0);
  refuse = false;
  const release = await events.reserveLive!("acme", "ada");
  assert.equal(active, 1);
  release();
  assert.equal(active, 0);
});

test("RT1: ordered publication retains each caller and rejects cross-workspace batches", async () => {
  const outbox = memoryOutbox();
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  const type = "notes.note.added";
  events.declare("notes", [{ type, version: 1, description: type, data: { type: "object" } }]);
  const first = ada("acme");
  const second = { ...first, actor: { ...first.actor, id: "bob" }, requestId: "second" };
  const entry = (context: ExecutionContext) => ({ type, subject: "note", data: {}, context });
  await assert.rejects(events.publishOrdered!([entry(first), entry(ada("other"))]), /Mixed publication/);
  await outbox.atomically(() => events.publishOrdered!([entry(first), entry(second)]));
  assert.deepEqual((await outbox.undispatched(10)).map(row => [row.actorid, row.requestid]), [["ada", first.requestId], ["bob", "second"]]);
});

test("RT1: projected events wait for earlier replies and reconcile lost commits", async () => {
  const outbox = memoryOutbox();
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  outbox.project = async (ticket, entries) => {
    if (ticket === slow) await slow;
    const kept = new Set<string>();
    for (const { event, at } of entries) {
      if (event.subject === "paused") continue;
      await outbox.add(event, at);
      kept.add(event.id);
      if (event.subject === "uncertain") throw new Error("Lost commit reply");
    }
    return kept;
  };
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  const type = "notes.note.added";
  events.declare("notes", [{ type, version: 1, description: type, data: { type: "object" } }]);
  const entry = (subject: string) => ({ type, subject, data: {}, context: ada("acme") });
  const heard: string[] = [];
  events.listen(event => { heard.push(event.subject!); });
  const project = events.publishOrdered!.project!;
  const prepared: string[][] = [];
  const stop = events.prepareLive!(ids => prepared.push([...ids]));
  const first = project(slow, [{ ...entry("first"), liveCandidates: ["ada"] }]);
  assert.deepEqual(prepared, [["ada"]]);
  stop();
  await project({}, [entry("second"), entry("paused")]);
  await assert.rejects(project({}, [entry("uncertain")]), /Lost commit/);
  await assert.rejects(project({}, [entry("a"), { ...entry("b"), context: ada("other") }]), /Invalid projected/);
  assert.deepEqual(heard, []);
  await project({}, [{ ...entry("independent"), context: ada("other") }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, ["independent"]);
  release();
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, ["independent", "first", "second", "uncertain"]);
});

test("RT1: listeners keep publication order and verify only uncertain commit outcomes", async () => {
  const outbox = memoryOutbox();
  let release!: (kept: boolean) => void;
  let result: Promise<boolean | undefined> = new Promise<boolean>(resolve => { release = resolve; });
  outbox.commitOutcome = () => result;
  const checked: string[] = [];
  const atomic = outbox.atomically;
  outbox.atomically = change => atomic(store => change({
    ...store,
    async get(id) {
      checked.push(id);
      return store.get(id);
    },
  }));
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  const type = "notes.note.added";
  events.declare("notes", [{ type, version: 1, description: "A note was added.", data: { type: "object" } }]);
  const heard: string[] = [];
  events.listen(event => heard.push(event.subject!));
  const context = ada("acme");
  await events.publish(context, type, {}, { subject: "first" });
  result = Promise.resolve(true);
  await events.publishBatch!(context, type, ["second", "third"].map(subject => ({ subject, data: {} })));
  result = Promise.resolve(false);
  await events.publish(context, type, {}, { subject: "aborted" });
  result = Promise.resolve(undefined);
  const uncertain = await events.publish(context, type, {}, { subject: "uncertain" });
  assert.deepEqual(heard, []);
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, ["first", "second", "third", "uncertain"]);
  assert.deepEqual(checked, [uncertain.id]);
});

/* Listening (K2): told of each event once its change committed, in order, and never of one that was not kept. */

test("a listener hears an event once the transaction it was published in has committed, and never one that failed", async () => {
  const outbox = memoryOutbox();
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  events.declare("notes", [{ type: "notes.note.added", version: 1, description: "A note was added.", data: { type: "object" } }]);
  const heard: string[] = [];
  const stop = events.listen((event) => heard.push((event.data as { name: string }).name));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  // Published inside a change: not heard while the change is under way, heard once it is kept.
  await outbox.atomically(async () => {
    await events.publish(ada("acme"), "notes.note.added", { name: "first" });
    await events.publish(ada("acme"), "notes.note.added", { name: "second" });
    await settle();
    assert.deepEqual(heard, [], "nothing is heard before the change is committed");
  });
  await settle();
  assert.deepEqual(heard, ["first", "second"]);

  // A change that fails takes its event with it.
  await assert.rejects(outbox.atomically(async () => {
    await events.publish(ada("acme"), "notes.note.added", { name: "dropped" });
    throw new Error("changed my mind");
  }));
  // Published on its own, it is kept at once.
  await events.publish(ada("acme"), "notes.note.added", { name: "third" });
  await settle();
  assert.deepEqual(heard, ["first", "second", "third"]);

  stop();
  await events.publish(ada("acme"), "notes.note.added", { name: "unheard" });
  await settle();
  assert.deepEqual(heard, ["first", "second", "third"]);
});
