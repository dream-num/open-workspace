import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn, setTimeout as wait } from "node:timers/promises";
import type { ClusterRepository } from "./cluster/repository.ts";
import type { KeptConnectionSource, KeptConnectionStatus } from "./kept-connections.ts";
import { keptConnections } from "./kept-connections.ts";

/*
 * The keeper with real clocks and short leases (300 ms; a holder treats its lease as lapsed 60 ms early): one holder
 * per connection, a clean stop handing over at once, a holder that stops renewing (paused, cut off from the database,
 * or killed without giving its leases back) closing its connection by its own deadline and never opening it again,
 * while another takes it over under a later fence.
 */

const leaseMs = 300;

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await wait(5);
  }
  assert.ok(await check(), what);
}

/** A source whose connections stay open until aborted, or end at once when `failing` names them. */
function source(wanted: string[], options: { afterMs?: number } = {}) {
  const open = new Map<string, number>();
  const reports: [string, KeptConnectionStatus][] = [];
  const failing = new Set<string>();
  const aborts: unknown[] = [];
  const fences = new Map<string, number[]>();
  let holds = 0;
  const entry: KeptConnectionSource = {
    name: "test",
    wanted: async () => wanted,
    async hold(key, { signal, fence, report }) {
      holds++;
      fences.set(key, [...fences.get(key) ?? [], fence]);
      if (failing.has(key)) return { reason: "dropped", ...(options.afterMs === undefined ? {} : { afterMs: options.afterMs }) };
      await report({ state: "connected" });
      open.set(key, fence);
      await new Promise<void>((resolve) => signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true }));
      aborts.push(signal.reason);
      open.delete(key);
      return { reason: "stopped" };
    },
    async report(key, status) { reports.push([key, status]); },
  };
  return { entry, open, reports, failing, aborts, fences, holds: () => holds, wanted };
}

/** The lease store, with a switch that makes renewing throw, as a database that cannot be reached does. */
function wrap(real: ClusterRepository) {
  let broken = false;
  const leases: ClusterRepository = { ...real, async takeLease(...args) {
    if (broken) throw new Error("The database cannot be reached.");
    return real.takeLease(...args);
  } };
  return { leases, break: (on = true) => { broken = on; } };
}

/**
 * The keeper's scenarios on one store of leases: the memory one here, SQLite's and PostgreSQL's in platform/database.
 * `make` answers an empty store each time.
 */
export function keptConnectionsContract(name: string, make: () => Promise<ClusterRepository>) {
  const store = async () => wrap(await make());
  const keeper = (leases: ClusterRepository, holder: string, backoff = 5) => keptConnections({ leases, holder, leaseMs, intervalMs: 60_000, backoff: () => backoff });

  test(`${name}: one process holds each connection, gives it back on a clean stop, and the next holds it under a later fence`, async () => {
    const { leases } = await store();
    const first = source(["a", "b"]), second = source(["a", "b"]);
    // This handoff exercises explicit release. Use the normal lease while both database rounds run.
    const one = keptConnections({ leases, holder: "one" });
    const two = keptConnections({ leases, holder: "two" });
    one.add(first.entry);
    two.add(second.entry);
    await one.round();
    await two.round();
    await until(() => first.open.size === 2, "the first holds both");
    assert.deepEqual(two.held("test"), [], "the second holds nothing the first holds");
    const lease = await one.leaseOf("test", "a");
    assert.equal(lease?.holder, "one");
    assert.equal(lease?.fence, first.open.get("a"), "the fence is when the lease was taken");

    // A connection no longer wanted is closed as unwanted and its lease given back.
    first.wanted.splice(1, 1);
    await one.round();
    await until(() => !first.open.has("b"), "b closed");
    assert.deepEqual(first.aborts, ["unwanted"]);
    await wait(5);
    assert.equal(await one.leaseOf("test", "b"), undefined);

    await one.stop();
    assert.equal(first.open.size, 0);
    assert.deepEqual(first.aborts, ["unwanted", "stopping"]);
    assert.equal(await one.leaseOf("test", "a"), undefined, "given back");
    await wait(2);
    await two.round();
    await until(() => second.open.size === 2, "the second takes both at once");
    assert.ok(second.open.get("a")! > first.fences.get("a")![0], "a later fence");
    await two.stop();
  });

  test(`${name}: a holder that stops renewing closes by its own deadline and never opens again, and another takes over`, async () => {
    const { leases } = await store();
    // The first's connection ends and waits longer than its lease before opening again: as a process paused past its lease.
    const first = source(["a"], { afterMs: 2 * leaseMs }), second = source(["a"]);
    const one = keeper(leases, "one"), two = keeper(leases, "two");
    one.add(first.entry);
    two.add(second.entry);
    first.failing.add("a");
    // As in the worker, take another round when a slow acquisition outlives its local deadline.
    await until(async () => {
      await one.round();
      return first.holds() === 1;
    }, "held once");
    // The first is not renewed again: paused, cut off, or killed without giving its lease back.
    await wait(leaseMs + 20);
    const takeOver = async () => {
      await two.round();
      return second.open.has("a");
    };
    await until(takeOver, "the second takes it over once the lease lapsed");
    assert.ok(second.fences.get("a")![0] > first.fences.get("a")![0]);
    // When the first wakes from its wait, its deadline has passed: it opens nothing again.
    first.failing.delete("a");
    await wait(2 * leaseMs);
    assert.equal(first.holds(), 1, "never held again");
    assert.deepEqual(one.held("test"), []);
    // Its next round finds the lease another's, renewed meanwhile, and touches nothing.
    await until(takeOver, "the second holds the renewed lease");
    await one.round();
    assert.equal((await two.leaseOf("test", "a"))?.holder, "two");
    assert.equal(first.open.size, 0);
    await one.stop();
    assert.equal((await two.leaseOf("test", "a"))?.holder, "two", "stopping does not give back what another holds");
    await two.stop();
  });

  test(`${name}: a renewal that throws leaves the connection open only until its deadline`, async (t) => {
    const { leases, break: breakStore } = await store();
    let elapsed = 0;
    let alarm: { at: number; expire(): void } | undefined;
    const advance = (milliseconds: number) => {
      elapsed += milliseconds;
      if (alarm && elapsed >= alarm.at) alarm.expire();
    };
    const only = source(["a"]);
    // The deadline clock belongs to the keeper; database queries and the driver's own timers still run normally.
    const one = keptConnections({ leases, holder: "one", leaseMs, clock: () => elapsed, deadlineTimer(delay, expire) {
      alarm = { at: elapsed + delay, expire };
      return () => { alarm = undefined; };
    } });
    t.after(() => one.stop());
    one.add(only.entry);
    await one.round();
    assert.ok(only.open.has("a"), "open");
    advance(leaseMs / 3);
    breakStore();
    await one.round();
    advance(leaseMs * 4 / 5 - elapsed - 1);
    await nextTurn();
    assert.ok(only.open.has("a"), "still open a millisecond before the safety deadline");
    advance(1);
    await nextTurn();
    assert.equal(only.open.has("a"), false, "closed at the safety deadline without another round");
    assert.deepEqual(only.aborts, ["lost"]);
    assert.equal(only.holds(), 1);
    // A delayed worker can miss the first recovery round even after the database answers again.
    breakStore(false);
    const wanted = only.entry.wanted;
    only.entry.wanted = async () => { advance(leaseMs); return wanted(); };
    await one.round();
    assert.equal(only.holds(), 1, "a late round cannot open the connection");
    only.entry.wanted = wanted;
    await one.round();
    assert.ok(only.open.has("a"), "a timely round opens it again");
    assert.equal(only.holds(), 2);
  });

  test(`${name}: each process takes its share of new connections, and one more`, async () => {
    const { leases } = await store();
    const keys = ["a", "b", "c", "d", "e", "f"];
    const idle = keeper(leases, "idle"), one = keeper(leases, "one"), two = keeper(leases, "two");
    idle.add(source([]).entry);
    const first = source(keys), second = source(keys);
    one.add(first.entry);
    two.add(second.entry);
    await idle.round();
    await one.round();
    assert.equal(one.held("test").length, 4, "two processes known: 6 / 2 + 1");
    await two.round();
    assert.equal(two.held("test").length, 2, "the rest");
    await Promise.all([idle.stop(), one.stop(), two.stop()]);
  });

  test(`${name}: a connection that ends is opened again after its backoff, and says why while it waits`, async () => {
    const { leases } = await store();
    const only = source(["a"]);
    only.failing.add("a");
    const one = keptConnections({ leases, holder: "one", leaseMs: 60_000, intervalMs: 60_000, backoff: () => 10 });
    one.add(only.entry);
    await one.round();
    await wait(60);
    assert.ok(only.holds() >= 3, "it was opened again");
    assert.deepEqual(only.reports[0], ["a", { state: "reconnecting", reason: "dropped" }]);
    only.failing.delete("a");
    await until(() => only.open.has("a"), "connected");
    assert.deepEqual(only.reports.at(-1), ["a", { state: "connected" }]);
    await one.stop();
    assert.equal(only.open.size, 0);
  });

  test(`${name}: a later holder's fence is later, though the process that takes it read the time before the other let go`, async () => {
    const { leases } = await store();
    let stale: number | undefined;
    // The first process reads the database's time once and keeps it: as a round that read it before another process
    // took the lease, held it and gave it back.
    const late: ClusterRepository = { ...leases, now: async () => stale ??= await leases.now() };
    await late.now();
    await wait(5);
    const second = source(["a"]), first = source(["a"]);
    const two = keeper(leases, "two"), one = keeper(late, "one");
    two.add(second.entry);
    one.add(first.entry);
    await two.round();
    await until(() => second.open.has("a"), "the second holds it");
    await two.stop();
    await wait(2);
    await one.round();
    await until(() => first.open.has("a"), "the first takes it");
    assert.ok(first.open.get("a")! > second.fences.get("a")![0], "its fence is later than the one before");
    await one.stop();
  });

  test(`${name}: a holding that finds a later fence gives its lease back, and the next take has a fresh one`, async (t) => {
    const { leases } = await store();
    // Place the source's simulated prior write ahead of the *actual* first acquisition, however late it arrives.
    let written: number | undefined;
    const fences: number[] = [];
    let opened: number | undefined;
    const entry: KeptConnectionSource = {
      name: "test", wanted: async () => ["a"],
      async hold(_key, { signal, fence }) {
        fences.push(fence);
        written ??= fence + 1;
        if (fence < written) return { reason: "starting", stale: true };
        opened = fence;
        await new Promise<void>((resolve) => signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true }));
        return { reason: "stopped" };
      },
    };
    const one = keptConnections({ leases, holder: "one", leaseMs, clock: () => 0 });
    t.after(() => one.stop());
    one.add(entry);
    await one.round();
    assert.equal(fences.length, 1);
    assert.equal(opened, undefined, "the stale fence never opened the connection");
    // An expired row would be invisible to leaseOf; this holding must actually give the stored lease back.
    await until(async () => await leases.lease("kept:test:a") === undefined, "its lease given back");
    await until(async () => await leases.now() > fences[0], "the store can issue a later fence");
    await one.round();
    assert.equal(fences.length, 2);
    assert.equal(opened, fences[1], "the fresh fence opened the connection");
    assert.ok(fences[1] > fences[0]);
  });

  test(`${name}: a late acquisition cannot count as an open connection on the next round`, async (t) => {
    const { leases } = await store();
    const start = await leases.now();
    let elapsed = 0;
    const one = keptConnections({ leases: { ...leases, now: async () => start + elapsed }, holder: "one", leaseMs, clock: () => elapsed });
    t.after(() => one.stop());
    const first = source(["a"]);
    one.add({ ...first.entry, async wanted() {
      // The first round paused past its safety deadline. The database lease can still be renewed by the next round.
      if (elapsed === 0) elapsed = leaseMs - 1;
      return first.wanted;
    } });
    await one.round();
    assert.equal(first.holds(), 0, "a late acquisition opens nothing");
    assert.deepEqual(one.held("test"), [], "it cannot be renewed as a live holding");
    await one.round();
    await until(() => first.open.has("a"), "a timely round opens the connection");
    assert.equal(first.holds(), 1);

    // A later pause can also expire an existing holding before its timer gets to close it.
    elapsed += leaseMs - 1;
    await one.round();
    await until(() => first.holds() === 2, "a fresh holding replaces the expired one");
    assert.deepEqual(first.aborts, ["lost"]);
  });

  test(`${name}: a connection still closing is not opened again until it has closed`, async (t) => {
    const { leases, break: breakStore } = await store();
    const events: string[] = [];
    let finishClosing!: () => void;
    const mayClose = new Promise<void>((resolve) => { finishClosing = resolve; });
    let open = 0, most = 0;
    const entry: KeptConnectionSource = {
      name: "test", wanted: async () => ["a"],
      async hold(_key, { signal }) {
        open++;
        most = Math.max(most, open);
        events.push("open");
        await new Promise<void>((resolve) => signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true }));
        // Keep the first source closing until the test has completed a recovery round.
        await mayClose;
        events.push("closed");
        open--;
        return { reason: "stopped" };
      },
    };
    const one = keeper(leases, "one");
    one.add(entry);
    t.after(async () => { finishClosing(); await one.stop(); });
    const roundUntilOpen = async () => { await one.round(); return open === 1; };
    await until(roundUntilOpen, "open");
    breakStore();
    await one.round();
    // The deadline passes: the holding is aborted and closing. The lease lapses meanwhile, unclaimed.
    await until(() => one.held("test").length === 0, "aborted at its deadline");
    await until(async () => await one.leaseOf("test", "a") === undefined, "lease lapsed");
    breakStore(false);
    await one.round();
    assert.equal(one.held("test").length, 0, "not taken again while the last holding closes");
    finishClosing();
    await until(() => events.includes("closed"), "closed");
    // Workers take another round if the first recovery attempt missed its lease deadline.
    await until(roundUntilOpen, "open again");
    assert.equal(most, 1, "never two holdings at once");
    assert.deepEqual(events, ["open", "closed", "open"]);
  });
  test(`${name}: a source with a lease of its own is renewed and taken over by its own lengths, beside the keeper's`, async () => {
    const { leases } = await store();
    // The keeper's lease lasts a minute and its rounds are a minute apart; the short source's lease is 300 ms, renewed every 60.
    const make = (holder: string) => keptConnections({ leases, holder, leaseMs: 60_000, intervalMs: 60_000, backoff: () => 5 });
    const short = (wanted: string[]) => { const made = source(wanted); made.entry.name = "short"; made.entry.lease = { leaseMs, intervalMs: 60 }; return made; };
    const one = make("one"), two = make("two");
    const slow = source(["s"]), quick = short(["q"]), second = short(["q"]);
    one.add(slow.entry);
    one.add(quick.entry);
    assert.throws(() => make("three").add({ ...short([]).entry, lease: { leaseMs: 100, intervalMs: 80 } }), /at least two of its rounds/);
    await one.round();
    await until(() => slow.open.has("s") && quick.open.has("q"), "both are held by the first");
    const first = await one.leaseOf("short", "q"), long = await one.leaseOf("test", "s");
    assert.ok(first && long && first.until - first.fence <= 2 * leaseMs && long.until - long.fence >= 59_000, "each lease has its source's length");
    // The first is not renewed again, as a process that died: the short holding closes by its own deadline, the other stands.
    await wait(leaseMs + 20);
    assert.ok(!quick.open.has("q") && slow.open.has("s"), "the short lease lapsed by its own length, the keeper's did not");
    two.add(second.entry);
    await until(async () => { await two.round(); return second.open.has("q"); }, "another process takes the short connection over");
    assert.ok(second.fences.get("q")![0] > first.fence, "under a later fence");
    assert.equal((await two.leaseOf("test", "s"))?.holder, "one", "the keeper's own lease is still the first's");
    await one.stop();
    await two.stop();

    // Started, the source is renewed by a timer of its own interval, long before the keeper's next round a minute away.
    const three = make("three"), timed = short(["t"]);
    three.add(timed.entry);
    three.start();
    await until(() => timed.open.has("t"), "held once started");
    const taken = await three.leaseOf("short", "t");
    await wait(2 * leaseMs);
    const renewed = await three.leaseOf("short", "t");
    assert.equal(renewed?.holder, "three");
    assert.equal(renewed?.fence, taken?.fence, "the same holding, renewed past its first length");
    assert.ok(timed.open.has("t") && timed.holds() === 1, "never closed and opened again");
    // A source added after the start gets its rounds too.
    const late = source(["l"]);
    late.entry.name = "late";
    late.entry.lease = { leaseMs, intervalMs: 50 };
    three.add(late.entry);
    await until(() => late.open.has("l"), "a source added after the start is held");
    await three.stop();
  });
  test(`${name}: a process that dies holding more than a share is replaced on every connection within a lease and two rounds`, async () => {
    const { leases } = await store();
    const keys = ["a", "b", "c", "d", "e", "f"], interval = 60;
    // The keeper's own lengths are a minute; the source's lease is short, and the process's own lease follows it.
    const make = (holder: string) => keptConnections({ leases, holder, leaseMs: 60_000, intervalMs: 60_000, backoff: () => 5 });
    const short = () => { const made = source(keys); made.entry.name = "short"; made.entry.lease = { leaseMs, intervalMs: interval }; return made; };
    const one = make("one"), two = make("two"), first = short(), second = short();
    one.add(first.entry);
    two.add(second.entry);
    // Alone, the first takes every connection: more than a share of two.
    await until(async () => { await one.round(); return first.open.size === keys.length; }, "the first holds every connection");
    await two.round();
    assert.equal(second.open.size, 0, "the second takes none that another holds");
    const own = await leases.lease("kept-process:two");
    assert.ok(own && own.expiresAt - await leases.now() <= leaseMs, "a process's own lease is the shortest a source names");
    // The first dies without letting anything go, and is still counted as a process for a minute, as one whose lease
    // was taken at the keeper's length would be: the second's share is half the connections, and it takes all.
    const at = await leases.now();
    await leases.takeLease("kept-process:one", "one", at, at + 60_000);
    const died = Date.now();
    two.start();
    await until(() => second.open.size === keys.length, "the second holds every connection the first left");
    const took = Date.now() - died;
    assert.ok(took <= leaseMs + 2 * interval + 400, `every connection was taken over ${took} ms after its holder died`);
    assert.deepEqual(two.held("short").sort(), keys);
    await two.stop();
  });
  test(`${name}: an unheld self-lease on a short-lease source is recovered even when share is already full`, async (t) => {
    const { leases } = await store();
    const keys = ["a", "b", "c", "d", "e", "f"];
    // Start alone with 4 keys so `two` holds 4 connections cleanly.
    const second = source(keys.slice(0, 4));
    second.entry.name = "short";
    second.entry.lease = { leaseMs, intervalMs: 60 };
    const two = keptConnections({ leases, holder: "two", leaseMs: 60_000, intervalMs: 60_000, clock: () => 0 });
    t.after(() => two.stop());
    two.add(second.entry);
    await two.round();
    await until(() => second.open.size === 4, "the process holds four connections");
    // Now add another live process so `share` (ceil(6 / 2) + 1 = 4) leaves `room === 0`, and simulate two remaining
    // keys whose database leases belong to `two` (one still live, one expired) without a local holding—as after a
    // stalled round that passed its local safety deadline or closed locally on timeout.
    const at = await leases.now();
    await leases.takeLease("kept-process:other", "other", at, at + 60_000);
    await leases.takeLease("kept:short:e", "two", at, at + leaseMs);
    await leases.takeLease("kept:short:f", "two", at - leaseMs - 10, at - 10);
    second.wanted.push("e", "f");
    await two.round();
    await until(() => second.open.size === keys.length, "unheld self-leased connections are recovered even when room is 0");
    assert.deepEqual(two.held("short").sort(), keys);
  });
  test(`${name}: connections of a source with the keeper's lengths that a dead process left are divided by the share`, async () => {
    const { leases } = await store();
    const keys = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const one = keeper(leases, "one"), two = keeper(leases, "two"), three = keeper(leases, "three");
    const first = source(keys), second = source(keys), third = source(keys);
    one.add(first.entry); two.add(second.entry); three.add(third.entry);
    await until(async () => { await one.round(); return first.open.size === keys.length; }, "the first, alone, holds every connection");
    await two.round();
    await three.round();
    assert.equal(second.open.size + third.open.size, 0);
    // The first dies without letting go. Its leases and its own lapse; the two that are left, whose own leases their
    // rounds kept renewing meanwhile, share what it held.
    await wait(leaseMs + 20);
    const at = await leases.now();
    for (const alive of ["two", "three"]) await leases.takeLease(`kept-process:${alive}`, alive, at, at + leaseMs);
    await until(async () => {
      await two.round();
      await three.round();
      return second.open.size + third.open.size === keys.length;
    }, "every connection is held again");
    const share = Math.ceil(keys.length / 2) + 1;
    assert.ok(second.open.size <= share && third.open.size >= keys.length - share, `divided ${second.open.size} and ${third.open.size}, not all by the first to look`);
    assert.ok(third.open.size > 0);
    await two.stop();
    await three.stop();
  });
}
