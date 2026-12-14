/*
 * Built-in Chat through HTTP and real live connections in two rooms (CHAT_LOAD_ROOMS=1 for one). Run alone with
 * node --test tests/perf/chat-builtin.mts. WORKSPACE_TEST_DATABASE_URL selects a
 * disposable PostgreSQL fixture. Without it this exercises SQLite. Set CHAT_LOAD_OPEN=1 to
 * drain message pages, refresh the sidebar and send read marks while writers are active.
 * CHAT_LOAD_OPEN_READERS restricts those actions to a subset of subscribers in each room.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { timelineArrivals } from "../../modules/chat/client/arrivals.ts";
import { conversationRefresh } from "../../modules/chat/client/conversation-refresh.ts";
import { accountsServer, PAGE, type Headers } from "../../apps/api/src/testing.ts";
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
  const setup = await accountsServer(context, {
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "200",
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat",
    ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database(), WORKSPACE_DATABASE_POOL: "30" } : {}),
    ...(process.env.WORKSPACE_LIVE_ROUTER ? { WORKSPACE_LIVE_ROUTER: process.env.WORKSPACE_LIVE_ROUTER } : {}),
  });
  await setup.server.app.listen({ port: Number(new URL(PAGE).port), host: "127.0.0.1" });
  const users = Array.from({ length: people }, (_, index) => `load-${index}`);
  const sessions: Headers[] = [];
  for (const user of users) sessions.push(await setup.person(user, "member", "default", 3600_000));
  async function capability(index: number, name: string, input: object) {
    const response = await fetch(`${PAGE}/workspace-api/capabilities/${name}`, {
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
  let receipts = 0;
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
    for (let reader = 0; reader < readers; reader++) {
      const user = first + (reader + 1) % size;
      const headers = sessions[user];
      const timeline = reader < active ? openTimeline(user, room.id) : undefined;
      if (timeline) timelines.push(timeline);
      const socket = new WebSocket(PAGE.replace("http:", "ws:") + LIVE_ROUTE, { protocols: [LIVE_PROTOCOL], headers });
      context.after(() => socket.close());
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Live connection failed"));
      });
      socket.onmessage = ({ data }) => {
        const message: LiveServerMessage = JSON.parse(String(data));
        if (message.type === "reset") resets++;
        if (message.type !== "event") return;
        if (message.event.type === "chat.read.changed" || message.event.type === "chat.notification.created") {
          if (message.event.subject !== users[user]) wrongInbox++;
          if (message.event.type === "chat.read.changed") receipts++;
        }
        if (message.event.type !== "chat.message.created") return;
        if (message.event.subject !== room.id) { wrongRoom++; return; }
        const id = (message.event.data as { message: string }).message;
        const times = received.get(id) ?? new Map<number, number>();
        if (times.has(reader)) duplicates++;
        else { times.set(reader, performance.now()); delivered++; }
        received.set(id, times);
        if (launches.has(id)) timeline?.changed();
      };
      socket.send(JSON.stringify({ type: "subscribe", types: opened ? ["chat.*"] : ["chat.message.created"] }));
    }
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
  const cpu = process.cpuUsage();
  const started = performance.now();
  const sample = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 200);
  context.after(() => clearInterval(sample));
  const acknowledgements: number[] = [];
  const sends: Promise<void>[] = [];
  const failures: unknown[] = [];
  for (let i = 0; i < seconds * rate; i++) {
    const due = started + i * 1000 / rate;
    if (due > performance.now()) await sleep(due - performance.now());
    const group = i % groups;
    const sender = group * size + Math.floor(i / groups) % size;
    const id = randomUUID();
    const launched = performance.now();
    launches.set(id, launched);
    sends.push(capability(sender, "chat.message.send", { conversation: rooms[group], id, text: `Load ${i}` })
      .then(() => { acknowledgements.push(performance.now() - launched); }, error => { failures.push(error); }));
  }
  await Promise.all(sends);
  const done = performance.now();
  while (delivered < readers * acknowledgements.length && performance.now() < done + 30_000) await sleep(25);
  if (opened) {
    while (!readErrors.length && drained < groups * active && performance.now() < done + 30_000) await sleep(25);
    await sleep(550);
    while (pending && performance.now() < done + 35_000) await sleep(25);
  }
  const used = process.cpuUsage(cpu);
  const live = [...launches].flatMap(([id, at]) => [...received.get(id)?.values() ?? []].map(time => time - at));
  console.log(JSON.stringify({
    database: postgres ? "postgres" : "sqlite", people, groups, readersPerRoom: readers, rate, seconds, sent: sends.length,
    acknowledged: acknowledgements.length, failed: failures.length, received: live.length, duplicates, wrongRoom, wrongInbox, resets, receipts,
    acknowledgementsPerSecond: acknowledgements.length * 1000 / (done - started),
    sendP95Ms: p95(acknowledgements, sends.length), liveP95Ms: p95(live, readers * sends.length),
    processCores: (used.user + used.system) / 1000 / (performance.now() - started), peakRss,
    ...(opened && { activePerRoom: active, pages, marks, refreshes, bodies: bodies.length, bodyP95Ms: p95(bodies, active * sends.length), repeated, drained, readErrors: readErrors.length }),
  }));
  if (failures.length) throw failures[0];
  if (opened) {
    if (readErrors.length) throw readErrors[0];
    assert.equal(bodies.length, active * sends.length);
    assert.equal(drained, groups * active);
    assert.equal(repeated + pending, 0);
  }
  assert.equal(live.length, readers * sends.length);
  assert.equal(duplicates + wrongRoom + wrongInbox + resets, 0);
});
