/*
 * Built-in Chat through HTTP and real live connections in two rooms (CHAT_LOAD_ROOMS=1 for one). Run alone with
 * node --test tests/perf/chat-builtin.mts. WORKSPACE_TEST_DATABASE_URL selects a
 * disposable PostgreSQL fixture. Without it this exercises SQLite. Set CHAT_LOAD_OPEN=1 to
 * drain message pages, refresh the sidebar and send read marks while writers are active.
 * CHAT_LOAD_OPEN_READERS restricts those actions to a subset of subscribers in each room.
 * CHAT_LOAD_NATIVE selects the loopback example. CHAT_LOAD_BUS adds a second
 * API process on a disposable Redis bus with half the same database pool budget each.
 * CHAT_LOAD_PROBES=1 replaces one post per second with a mention and marks
 * that post read from HTTP while a second device listens for the change.
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { timelineArrivals } from "../../modules/chat/client/arrivals.ts";
import { conversationRefresh } from "../../modules/chat/client/conversation-refresh.ts";
import type { Headers } from "../../apps/api/src/testing.ts";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "../../platform/core/src/live.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";

const groups = Number(process.env.CHAT_LOAD_ROOMS ?? 2);
assert.ok(groups === 1 || groups === 2);
const people = Number(process.env.CHAT_LOAD_PEOPLE ?? 1000);
const size = people / groups;
const readers = Number(process.env.CHAT_LOAD_READERS ?? 1);
assert.ok(Number.isInteger(readers) && readers > 0 && readers <= size);
const active = Number(process.env.CHAT_LOAD_OPEN_READERS ?? (process.env.CHAT_LOAD_OPEN === "1" ? readers : 0));
assert.ok(Number.isInteger(active) && active >= 0 && active <= readers);
const opened = active > 0;
const seconds = Number(process.env.CHAT_LOAD_SECONDS ?? 10);
const rate = Number(process.env.CHAT_LOAD_RATE ?? 100);
const probes = process.env.CHAT_LOAD_PROBES === "1";
if (probes) assert.ok(!opened && readers === size && size > seconds + 1 && groups <= rate);
assert.ok(Number.isInteger(people) && people >= 6 && people <= 10000 && Number.isInteger(size));
assert.ok(Number.isInteger(seconds) && seconds > 0 && seconds <= 60);
assert.ok(Number.isInteger(rate) && rate > 0 && rate <= 100);

function p95(values: number[], expected: number) {
  // Missing deliveries belong beyond the observation window, even if every received frame was fast.
  return values.toSorted((a, b) => a - b)[Math.ceil(expected * 0.95) - 1] ?? null;
}

test("RT1: HTTP sends and WebSocket receipts in built-in spaces", async (context) => {
  const postgres = process.env.WORKSPACE_TEST_DATABASE_URL ? await startTestPostgres() : undefined;
  if (postgres) after(() => postgres.stop());
  const users = Array.from({ length: people }, (_, index) => `load-${index}`);
  const database = await postgres?.database();
  const bus = process.env.CHAT_LOAD_BUS;
  const native = process.env.CHAT_LOAD_NATIVE;
  assert.ok(!bus || database, "cluster load requires a shared PostgreSQL fixture");
  async function host(secondary: boolean) {
    const child = fork(new URL("./live-host.mts", import.meta.url), [], { execArgv: ["--experimental-strip-types"], env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    const exited = once(child, "exit");
    context.after(async () => {
      if (child.connected) child.disconnect();
      assert.equal((await exited)[0], 0);
    });
    async function receive() {
      const controller = new AbortController();
      const gone = () => controller.abort();
      child.once("exit", gone);
      try { return (await once(child, "message", { signal: controller.signal }))[0]; }
      finally { child.off("exit", gone); }
    }
    child.send({ users, database, secondary, bus, native });
    const ready = await receive();
    return { ...ready, sample() { child.send("sample"); return receive(); } };
  }
  const hosts = [await host(false)];
  if (bus) hosts.push(await host(true));
  const sessions: Headers[] = hosts[0].sessions;
  async function capability(index: number, name: string, input: object) {
    const response = await fetch(`${hosts[index % hosts.length].address}/workspace-api/capabilities/${name}`, {
      method: "POST", headers: { ...sessions[index], "content-type": "application/json" },
      body: JSON.stringify(input), signal: AbortSignal.timeout(120_000),
    });
    const result = await response.json();
    assert.equal(response.status, 200, `${name}: ${response.status} ${result.code}`);
    return result;
  }
  const launches = new Map<string, number>();
  const bodies: number[] = [];
  const readErrors: unknown[] = [];
  let pages = 0;
  let refreshes = 0;
  let marks = 0;
  let pending = 0;
  let drained = 0;
  let repeated = 0;
  let peakRss = 0;
  type Entry = { id: string; position: number; text: string; conversation: string };
  function openTimeline(user: number, conversation: string) {
    const seen = new Set<string>();
    const sidebar = conversationRefresh({
      list: async filter => {
        pending++;
        refreshes++;
        try { return await capability(user, "chat.conversation.list", filter); }
        catch (error) { readErrors.push(error); throw error; }
        finally { pending--; }
      },
      activity: async ids => {
        pending++;
        refreshes++;
        try { return await capability(user, "chat.conversation.list", { ids, activityOnly: true }); }
        catch (error) { readErrors.push(error); throw error; }
        finally { pending--; }
      },
      show() {},
      reloadExtras() {},
    });
    const stream = timelineArrivals<Entry>({
      list(after) {
        pages++;
        return capability(user, "chat.message.list", { after, conversation, limit: 100 });
      },
      append(messages) {
        for (const message of messages) {
          const start = launches.get(message.id);
          if (start === undefined) continue;
          assert.equal(message.conversation, conversation);
          assert.ok(message.text.startsWith("Load "));
          if (seen.has(message.id)) repeated++;
          else bodies.push(performance.now() - start);
          seen.add(message.id);
        }
        stream.rendered(messages.at(-1));
      },
      async mark(message) {
        const count = seen.size;
        try {
          await capability(user, "chat.read.mark", { conversation, message });
          marks++;
          if (count === seconds * rate / groups) drained++;
          sidebar.changed(conversation);
        } catch (error) { readErrors.push(error); }
      },
      canRead: () => true,
      retry: () => false,
      failed: error => readErrors.push(error),
    });
    context.after(() => { stream.stop(); sidebar.stop(); });
    return {
      start(position: number) {
        stream.start([{ id: "", position, text: "", conversation }], position);
        sidebar.reload();
      },
      changed() { stream.changed(); sidebar.changed(conversation); },
    };
  }
  const rooms: string[] = [];
  const received = new Map<string, Map<number, number>>();
  let delivered = 0;
  let duplicates = 0;
  let wrongRoom = 0;
  let wrongInbox = 0;
  let resets = 0;
  let disconnects = 0;
  const reasons = new Map<string, number>();
  const shards = Array.from({ length: groups }, () => hosts.map(() => ({ received: 0, resets: 0, firstResetMs: -1 })));
  let measuredAt: number | undefined;
  let receipts = 0;
  let unchanged = 0;
  const mentions = new Map<string, number>();
  const marking = new Map<number, number>();
  const notices: number[] = [];
  const positions: number[] = [];
  const updates: Promise<void>[] = [];
  for (let first = 0; first < people; first += size) {
    const room = await capability(first, "chat.conversation.create", {
      kind: "space", name: `Room ${first}`, people: users.slice(first + 1, first + Math.min(500, size)),
    });
    for (let offset = 500; offset < size; offset += 400) {
      await capability(first, "chat.member.add", {
        conversation: room.id, people: users.slice(first + offset, first + Math.min(offset + 400, size)), history: { mode: "all" },
      });
    }
    const view = await capability(first, "chat.conversation.get", { conversation: room.id });
    assert.equal(view.memberCount, size);
    rooms.push(room.id);
    const timelines: ReturnType<typeof openTimeline>[] = [];
    const subscribed = new Set<number>();
    for (let reader = 0; reader < readers; reader++) {
      const user = first + (reader + 1) % size;
      const headers = sessions[user];
      const shard = shards[first / size][user % hosts.length];
      const timeline = reader < active ? openTimeline(user, room.id) : undefined;
      if (timeline) timelines.push(timeline);
      const socket = new WebSocket(hosts[user % hosts.length].live.replace("http:", "ws:") + LIVE_ROUTE, { protocols: [LIVE_PROTOCOL], headers });
      context.after(() => socket.close());
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Live connection failed"));
      });
      socket.onclose = () => { disconnects++; };
      socket.onmessage = ({ data }) => {
        const message: LiveServerMessage = JSON.parse(String(data));
        if (message.type === "error" && message.code === "invalid_input") subscribed.add(reader);
        if (message.type === "reset") {
          shard.resets++;
          if (shard.firstResetMs < 0) shard.firstResetMs = measuredAt === undefined ? 0 : Math.ceil(performance.now() - measuredAt);
          resets++;
          reasons.set(message.reason, (reasons.get(message.reason) ?? 0) + 1);
        }
        if (message.type !== "event") return;
        if (message.event.type === "chat.read.changed" || message.event.type === "chat.notification.created") {
          if (message.event.subject !== users[user]) wrongInbox++;
          if (message.event.type === "chat.read.changed") receipts++;
          if (probes && message.event.type === "chat.notification.created") {
            const id = (message.event.data as { message: string }).message;
            if (mentions.get(id) === user) {
              notices.push(performance.now() - launches.get(id)!);
              mentions.delete(id);
            }
          }
          if (probes && message.event.type === "chat.read.changed" && marking.has(user)) {
            positions.push(performance.now() - marking.get(user)!);
            marking.delete(user);
          }
        }
        if (message.event.type !== "chat.message.created") return;
        if (message.event.subject !== room.id) { wrongRoom++; return; }
        const id = (message.event.data as { message: string }).message;
        const times = received.get(id) ?? new Map<number, number>();
        if (times.has(reader)) duplicates++;
        else {
          times.set(reader, performance.now());
          delivered++;
          if (launches.has(id)) shard.received++;
        }
        received.set(id, times);
        if (launches.has(id)) timeline?.changed();
      };
      socket.send(JSON.stringify({ type: "subscribe", types: opened || probes ? ["chat.*"] : ["chat.message.created"] }));
      // Subscribe has no acknowledgment. The ordered reply to an invalid frame
      // proves the subscription reached the hub before the warm-up HTTP write.
      socket.send("{}");
    }
    const readyBy = performance.now() + 10_000;
    while (subscribed.size < readers && performance.now() < readyBy) await sleep(10);
    assert.equal(subscribed.size, readers, "all readers must have subscribed");
    const warm = randomUUID();
    const initial = await capability(first, "chat.message.send", { conversation: room.id, id: warm, text: "Warm up" });
    const deadline = performance.now() + 10_000;
    while (received.get(warm)?.size !== readers && performance.now() < deadline) await sleep(10);
    assert.equal(received.get(warm)?.size, readers, "all readers must receive the warm-up");
    for (const timeline of timelines) timeline.start(initial.position);
    received.delete(warm);
    delivered = 0;
  }

  if (opened) {
    assert.equal(seconds * rate % groups, 0, "give each room the same number of messages");
    while (pending) await sleep(20);
  }
  const before = await Promise.all(hosts.map(host => host.sample()));
  const wall = Date.now();
  const cpu = process.cpuUsage();
  const started = performance.now();
  measuredAt = started;
  const sample = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 200);
  context.after(() => clearInterval(sample));
  const acknowledgements: number[] = [];
  const drift: number[] = [];
  const sends: Promise<void>[] = [];
  const failures: unknown[] = [];
  for (let i = 0; i < seconds * rate; i++) {
    const due = started + i * 1000 / rate;
    if (due > performance.now()) await sleep(due - performance.now());
    const group = i % groups;
    // Reserve a distinct set of read probes. A later post from a sampled
    // reader could otherwise advance that reader past the requested message.
    const writers = probes ? size - seconds : size;
    const sender = group * size + Math.floor(i / groups) % writers;
    const id = randomUUID();
    const launched = performance.now();
    drift.push(launched - due);
    launches.set(id, launched);
    const conversation = rooms[group];
    const slot = Math.floor(i / rate);
    const sample = probes && i % rate === slot % groups;
    // A different user for each read. The change event identifies its user and
    // room but carries no message ID, so two outstanding marks would be ambiguous.
    const target = group * size + writers + slot;
    const text = sample ? "@" + users[target] : `Load ${i}`;
    const ref = { kind: "person", id: users[target], resource: { workspace: "default", type: "chat.conversation", id: conversation } };
    if (sample) mentions.set(id, target);
    sends.push(capability(sender, "chat.message.send", {
      conversation, id, text, ...(sample && { mentions: [{ start: 0, length: text.length, ref }] }),
    }).then(() => {
      acknowledgements.push(performance.now() - launched);
      if (!sample) return;
      marking.set(target, performance.now());
      updates.push(capability(target, "chat.read.mark", { conversation, message: id })
        .then(result => {
          marks++;
          if (!result.moved) {
            unchanged++;
            marking.delete(target);
          }
        }, error => { readErrors.push(error); }));
    }, error => { failures.push(error); }));
  }
  await Promise.all(sends);
  const done = performance.now();
  await Promise.all(updates);
  while ((delivered < readers * acknowledgements.length || mentions.size || marking.size) && performance.now() < done + 30_000) await sleep(25);
  if (opened) {
    while (!readErrors.length && drained < groups * active && performance.now() < done + 30_000) await sleep(25);
    await sleep(550);
    while (pending && performance.now() < done + 35_000) await sleep(25);
  }
  const used = process.cpuUsage(cpu);
  const elapsed = performance.now() - started;
  const end = Date.now();
  const samples = await Promise.all(hosts.map(host => host.sample()));
  const live = [...launches].flatMap(([id, at]) => [...received.get(id)?.values() ?? []].map(time => time - at));
  console.log(JSON.stringify({
    database: postgres ? "postgres" : "sqlite", people, groups, readersPerRoom: readers, rate, seconds, sent: sends.length,
    acknowledged: acknowledgements.length, failed: failures.length, received: live.length, duplicates, wrongRoom, wrongInbox, resets, receipts,
    acknowledgementsPerSecond: acknowledgements.length * 1000 / (done - started),
    sendP95Ms: p95(acknowledgements, sends.length), liveP95Ms: p95(live, readers * sends.length),
    transport: native ? "rust" : "node", wall, end,
    disconnects, resetReasons: Object.fromEntries(reasons), shards, launchP95Ms: p95(drift, sends.length),
    servers: samples.map((stats, i) => ({
      pid: hosts[i].pid, nativePid: hosts[i].nativePid,
      cores: (stats.micros - before[i].micros) / 1000 / elapsed, peakKiB: stats.peakKiB,
      calls: database ? stats.calls - before[i].calls : undefined,
      loopMaxMs: stats.loopMaxMs, loopP95Ms: stats.loopP95Ms, pipe: stats.pipe,
    })),
    driverCores: (used.user + used.system) / 1000 / elapsed, driverPeakRss: peakRss,
    ...(probes && { notices: notices.length, notificationP95Ms: p95(notices, seconds), marks, unchanged, positions: positions.length, readP95Ms: p95(positions, seconds) }),
    ...(opened && { activePerRoom: active, pages, marks, refreshes, bodies: bodies.length, bodyP95Ms: p95(bodies, active * sends.length), repeated, drained, readErrors: readErrors.length }),
  }));
  if (failures.length) throw failures[0];
  if (probes) {
    if (readErrors.length) throw readErrors[0];
    assert.equal(unchanged, 0, "every sampled read must advance its cursor");
    assert.deepEqual([notices.length, marks, positions.length], [seconds, seconds, seconds]);
  }
  if (opened) {
    if (readErrors.length) throw readErrors[0];
    assert.equal(bodies.length, active * sends.length);
    assert.equal(drained, groups * active);
    assert.equal(repeated + pending, 0);
  }
  assert.equal(live.length, readers * sends.length);
  assert.equal(duplicates + wrongRoom + wrongInbox + resets + disconnects, 0);
});
