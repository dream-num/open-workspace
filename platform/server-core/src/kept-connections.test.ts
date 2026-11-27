import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { memoryCluster } from "./cluster/repository.ts";
import { keptConnections, type KeptConnectionSource, type KeptConnectionStatus } from "./kept-connections.ts";

/** A source whose connections stay open until aborted, or end at once when `failing` names them. */
function source(wanted: string[]) {
  const open = new Map<string, string>();
  const reports: [string, KeptConnectionStatus][] = [];
  const failing = new Set<string>();
  let holds = 0;
  const entry: KeptConnectionSource = {
    name: "test",
    wanted: async () => wanted,
    async hold(key, signal, report) {
      holds++;
      if (failing.has(key)) return { reason: "dropped" };
      await report({ state: "connected" });
      open.set(key, "open");
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      open.delete(key);
      return { reason: "stopped" };
    },
    async report(key, status) { reports.push([key, status]); },
  };
  return { entry, open, reports, failing, holds: () => holds, wanted };
}

test("one process holds each connection; a stop gives it back at once, and a holder that vanishes loses it when its lease lapses", async () => {
  let clock = 1_000;
  const leases = memoryCluster(() => clock);
  const first = source(["a", "b"]), second = source(["a", "b"]);
  const one = keptConnections({ leases, holder: "one", leaseMs: 1_000, intervalMs: 60_000, backoff: () => 5 });
  const two = keptConnections({ leases, holder: "two", leaseMs: 1_000, intervalMs: 60_000, backoff: () => 5 });
  one.add(first.entry);
  two.add(second.entry);
  await one.round();
  await two.round();
  await wait(5);
  assert.deepEqual(one.held("test").sort(), ["a", "b"]);
  assert.deepEqual(two.held("test"), [], "the second process holds nothing the first holds");
  assert.deepEqual([...first.open.keys()].sort(), ["a", "b"]);
  assert.deepEqual(await one.leaseOf("test", "a"), { holder: "one", until: 2_000 });

  // A connection no longer wanted is closed and its lease given back.
  first.wanted.splice(1, 1);
  await one.round();
  assert.deepEqual(one.held("test"), ["a"]);
  assert.equal(first.open.has("b"), false);
  assert.equal(await one.leaseOf("test", "b"), undefined);
  await two.round();
  await wait(5);
  assert.deepEqual(two.held("test"), ["b"]);

  // A clean stop closes what it holds and gives the leases back: the other takes them at the next round.
  await one.stop();
  assert.equal(first.open.size, 0);
  assert.equal(await one.leaseOf("test", "a"), undefined);
  await two.round();
  await wait(5);
  assert.deepEqual(two.held("test").sort(), ["a", "b"]);

  // A third process that comes while the second still renews gets nothing; once the second stops renewing (as a
  // killed process does), the lease lapses and the third takes it.
  const third = source(["a", "b"]);
  const three = keptConnections({ leases, holder: "three", leaseMs: 1_000, intervalMs: 60_000, backoff: () => 5 });
  three.add(third.entry);
  await three.round();
  assert.deepEqual(three.held("test"), []);
  clock += 1_001;
  await three.round();
  await wait(5);
  assert.deepEqual(three.held("test").sort(), ["a", "b"]);
  // The one that was cut off learns it at its next round and lets go without touching the new holder's lease.
  await two.round();
  assert.deepEqual(two.held("test"), []);
  assert.equal(second.open.size, 0);
  assert.equal((await three.leaseOf("test", "a"))?.holder, "three");
  await two.stop();
  assert.equal((await three.leaseOf("test", "a"))?.holder, "three");
  await three.stop();
});

test("a connection that ends is opened again after its backoff, and says why while it waits", async () => {
  const leases = memoryCluster(() => 1_000);
  const only = source(["a"]);
  only.failing.add("a");
  const keeper = keptConnections({ leases, holder: "one", leaseMs: 1_000, intervalMs: 60_000, backoff: () => 10 });
  keeper.add(only.entry);
  await keeper.round();
  await wait(60);
  assert.ok(only.holds() >= 3, "it was opened again");
  assert.deepEqual(only.reports[0], ["a", { state: "reconnecting", reason: "dropped" }]);
  only.failing.delete("a");
  await wait(30);
  assert.deepEqual(only.reports.at(-1), ["a", { state: "connected" }]);
  assert.ok(only.open.has("a"));
  await keeper.stop();
  assert.equal(only.open.size, 0);
});
