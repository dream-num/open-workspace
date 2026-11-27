import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { BUS_RETRY_SECONDS, createBusNetwork, createMemoryBus } from "./bus.ts";
import { createCache, createNotices } from "./notices.ts";

/* The bus between machines (bus.ts) and the notices that drop cached copies (notices.ts), on the bus in memory. */

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
/** Waits, at most a second, until what is expected has been heard: on a loaded machine 10 ms is not always enough. */
const heardAll = async (done: () => boolean) => { for (let tries = 0; tries < 100 && !done(); tries++) await settle(); };

test("a message published reaches every machine subscribed to its channel, the publisher's included, and no other channel", async () => {
  const network = createBusNetwork();
  const [first, second] = [network.connect(), network.connect()];
  const heard: string[] = [];
  first.subscribe("notes", (message) => heard.push(`first ${message}`));
  const stop = second.subscribe("notes", (message) => heard.push(`second ${message}`));
  second.subscribe("other", (message) => heard.push(`other ${message}`));
  assert.equal(await first.publish("notes", "one"), true);
  await heardAll(() => heard.length >= 2);
  await settle();
  assert.deepEqual(heard.sort(), ["first one", "second one"]);
  stop();
  await second.publish("notes", "two");
  await heardAll(() => heard.length >= 3);
  await settle();
  assert.deepEqual(heard.slice(2), ["first two"], "a machine that stopped listening hears nothing more");
  await second.close();
  await first.publish("other", "three");
  await settle();
  assert.equal(heard.length, 3, "a closed bus hears nothing");
});

test("a value put by one machine is taken once, by whichever machine asks first, and runs out unless taken", async () => {
  let clock = 1_000;
  const network = createBusNetwork({ now: () => clock });
  const [first, second] = [network.connect(), network.connect()];
  await first.once.put("ticket-1", "for ada", 60_000);
  await first.once.put("ticket-2", "for grace", 1_000);
  assert.equal(await second.once.take("ticket-1"), "for ada");
  assert.equal(await first.once.take("ticket-1"), undefined, "a value is taken once");
  clock += 1_000;
  assert.equal(await second.once.take("ticket-2"), undefined, "a value not taken in time runs out");
});

test("CL-06: a bus that is down refuses what may not begin without it with a retryable 503, sends nothing, and says since when once it is back", async () => {
  let clock = 1_000;
  const network = createBusNetwork({ now: () => clock });
  const [first, second] = [network.connect(), network.connect()];
  const heard: string[] = [];
  const resumed: number[] = [];
  second.subscribe("notes", (message) => heard.push(message));
  second.onResume((since) => resumed.push(since));
  first.ready();

  network.stop();
  assert.equal(first.state(), "down");
  assert.throws(() => first.ready(), (error: unknown) => {
    assert.ok(isWorkspaceError(error));
    assert.equal(error.code, "unavailable");
    assert.deepEqual([error.toBody().retryable, error.toBody().retryAfter], [true, BUS_RETRY_SECONDS]);
    return true;
  });
  assert.equal(await first.publish("notes", "lost"), false, "a message is a hint: publishing while down says it did not leave, and throws nothing");
  await assert.rejects(first.presence.put("room", "ada", "here", 1000), /not answering/);
  await assert.rejects(first.once.take("ticket"), /not answering/);

  clock = 5_000;
  network.start();
  await first.publish("notes", "back");
  await settle();
  assert.deepEqual(heard, ["back"]);
  assert.deepEqual(resumed, [1_000], "each machine learns since when it may have missed something");
  assert.equal(first.state(), "up");
});

test("presence expires unless it is put again, and is the same seen from every machine", async () => {
  let clock = 0;
  const network = createBusNetwork({ now: () => clock });
  const [first, second] = [network.connect(), network.connect()];
  await first.presence.put("sheet-1", "ada", "first", 30_000);
  await second.presence.put("sheet-1", "grace", "second", 10_000);
  assert.deepEqual((await second.presence.list("sheet-1")).map(({ member, value }) => [member, value]), [["ada", "first"], ["grace", "second"]]);
  clock = 15_000;
  assert.deepEqual((await first.presence.list("sheet-1")).map(({ member }) => member), ["ada"], "grace did not say she was still there");
  await first.presence.put("sheet-1", "ada", "first", 30_000);
  clock = 40_000;
  assert.deepEqual((await first.presence.list("sheet-1")).map(({ member, expiresAt }) => [member, expiresAt]), [["ada", 45_000]]);
  await second.presence.remove("sheet-1", "ada");
  assert.deepEqual(await first.presence.list("sheet-1"), []);
});

test("the bus of one machine keeps everything in the process and is never down", async () => {
  const bus = createMemoryBus();
  assert.equal(bus.shared, false);
  const heard: string[] = [];
  bus.subscribe("notes", (message) => heard.push(message));
  await bus.publish("notes", "one");
  await settle();
  assert.deepEqual(heard, ["one"]);
  bus.ready();
});

test("a notice drops a cached copy on every machine: at once on the one that made the change, through the bus on the others", async () => {
  const network = createBusNetwork();
  const store = new Map([["acme", 1]]);
  const reads: string[] = [];
  const machine = (name: string) => {
    const notices = createNotices(network.connect(), { node: name });
    const cache = createCache({ notices, topic: "notes", ttlMs: 60_000, load: async (key) => { reads.push(`${name} ${key}`); return store.get(key); } });
    return { notices, cache };
  };
  const [first, second] = [machine("first"), machine("second")];
  assert.equal(await first.cache.get("acme"), 1);
  assert.equal(await second.cache.get("acme"), 1);
  assert.equal(await first.cache.get("acme"), 1);
  assert.deepEqual(reads, ["first acme", "second acme"], "a copy is read once while it is fresh");

  store.set("acme", 2);
  first.notices.notify("notes", "acme");
  assert.equal(await first.cache.get("acme"), 2, "the machine that made the change reads it at once");
  await settle();
  assert.equal(await second.cache.get("acme"), 2, "the other drops its copy when the notice arrives");
  first.notices.notify("notes", "globex");
  await settle();
  assert.equal(reads.length, 4, "a notice of another key leaves the copy");
});

test("while the bus is down a cache keeps nothing, and when it is back every copy is dropped, since notices were lost", async () => {
  const network = createBusNetwork();
  const notices = createNotices(network.connect(), { node: "first" });
  let value = 1;
  let reads = 0;
  const cache = createCache({ notices, topic: "notes", ttlMs: 60_000, load: async () => { reads++; return value; } });
  await cache.get("acme");
  network.stop();
  value = 2;
  assert.equal(await cache.get("acme"), 2);
  assert.equal(await cache.get("acme"), 2);
  assert.equal(reads, 3, "read each time while notices cannot arrive");
  network.start();
  await cache.get("acme");
  value = 3;
  network.stop();
  network.start();
  assert.equal(await cache.get("acme"), 3, "dropped when the bus came back");
});

test("a copy runs out by itself, so a lost notice only delays a change; a read under way when a notice comes is not kept", async () => {
  let clock = 0;
  const notices = createNotices(createMemoryBus());
  let value = 1;
  let gate: Promise<void> | undefined;
  const cache = createCache({
    notices, topic: "notes", ttlMs: 5_000, now: () => clock,
    load: async () => { const seen = value; await gate; return seen; },
  });
  await cache.get("acme");
  value = 2;
  assert.equal(await cache.get("acme"), 1);
  clock = 5_000;
  assert.equal(await cache.get("acme"), 2, "the copy ran out");

  value = 3;
  let open = () => {};
  gate = new Promise<void>((resolve) => { open = resolve; });
  const under = cache.get("other");
  notices.notify("notes", "other");
  open();
  gate = undefined;
  assert.equal(await under, 3);
  value = 4;
  assert.equal(await cache.get("other"), 4, "what was read before the notice was answered but not kept");
});
