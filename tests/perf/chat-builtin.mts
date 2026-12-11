/*
 * Built-in Chat through the HTTP API and real live connections in two rooms. Run alone with
 * node --test tests/perf/chat-builtin.mts. WORKSPACE_TEST_DATABASE_URL selects a
 * disposable PostgreSQL fixture. Without it this exercises SQLite.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { accountsServer, PAGE, type Headers } from "../../apps/api/src/testing.ts";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "../../platform/core/src/live.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";

const people = Number(process.env.CHAT_LOAD_PEOPLE ?? 1000);
const readers = Number(process.env.CHAT_LOAD_READERS ?? 1);
assert.ok(Number.isInteger(readers) && readers > 0 && readers <= people / 2);
const seconds = Number(process.env.CHAT_LOAD_SECONDS ?? 10);
const rate = Number(process.env.CHAT_LOAD_RATE ?? 100);
assert.ok(Number.isInteger(people) && people >= 6 && people <= 1000 && people % 2 === 0);
assert.ok(Number.isInteger(seconds) && seconds > 0 && seconds <= 60);
assert.ok(Number.isInteger(rate) && rate > 0 && rate <= 100);

function p95(values: number[]) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? null;
}

test("RT1: HTTP sends and WebSocket receipts in two built-in spaces", async (context) => {
  const postgres = process.env.WORKSPACE_TEST_DATABASE_URL ? await startTestPostgres() : undefined;
  if (postgres) after(() => postgres.stop());
  const setup = await accountsServer(context, {
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "200",
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat",
    ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database(), WORKSPACE_DATABASE_POOL: "30" } : {}),
    ...(process.env.WORKSPACE_LIVE_ROUTER ? { WORKSPACE_LIVE_ROUTER: process.env.WORKSPACE_LIVE_ROUTER } : {}),
  });
  await setup.server.app.listen({ port: Number(new URL(PAGE).port), host: "127.0.0.1" });
  const half = people / 2;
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
  const rooms: string[] = [];
  const received = new Map<string, Map<number, number>>();
  let delivered = 0;
  let duplicates = 0;
  let wrongRoom = 0;
  for (const first of [0, half]) {
    const room = await capability(first, "chat.conversation.create", {
      kind: "space", name: `Room ${first}`, people: users.slice(first + 1, first + half),
    });
    rooms.push(room.id);
    for (let reader = 0; reader < readers; reader++) {
      const headers = sessions[first + (reader + 1) % half];
      const socket = new WebSocket(PAGE.replace("http:", "ws:") + LIVE_ROUTE, { protocols: [LIVE_PROTOCOL], headers });
      context.after(() => socket.close());
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Live connection failed"));
      });
      socket.onmessage = ({ data }) => {
        const message: LiveServerMessage = JSON.parse(String(data));
        if (message.type !== "event" || message.event.type !== "chat.message.created") return;
        if (message.event.subject !== room.id) { wrongRoom++; return; }
        const id = (message.event.data as { message: string }).message;
        const times = received.get(id) ?? new Map<number, number>();
        if (times.has(reader)) duplicates++;
        else { times.set(reader, performance.now()); delivered++; }
        received.set(id, times);
      };
      socket.send(JSON.stringify({ type: "subscribe", types: ["chat.message.created"] }));
    }
    const warm = randomUUID();
    await capability(first, "chat.message.send", { conversation: room.id, id: warm, text: "Warm up" });
    const deadline = performance.now() + 10_000;
    while (received.get(warm)?.size !== readers && performance.now() < deadline) await sleep(10);
    assert.equal(received.get(warm)?.size, readers, "all readers must receive the warm-up");
    received.delete(warm);
    delivered = 0;
  }

  const started = performance.now();
  const launches = new Map<string, number>();
  const acknowledgements: number[] = [];
  const sends: Promise<void>[] = [];
  const failures: unknown[] = [];
  for (let i = 0; i < seconds * rate; i++) {
    const due = started + i * 1000 / rate;
    if (due > performance.now()) await sleep(due - performance.now());
    const group = i % 2;
    const sender = group * half + Math.floor(i / 2) % half;
    const id = randomUUID();
    const launched = performance.now();
    launches.set(id, launched);
    sends.push(capability(sender, "chat.message.send", { conversation: rooms[group], id, text: `Load ${i}` })
      .then(() => { acknowledgements.push(performance.now() - launched); }, error => { failures.push(error); }));
  }
  await Promise.all(sends);
  const done = performance.now();
  while (delivered < readers * acknowledgements.length && performance.now() < done + 30_000) await sleep(25);
  const live = [...launches].flatMap(([id, at]) => [...received.get(id)?.values() ?? []].map(time => time - at));
  console.log(JSON.stringify({
    database: postgres ? "postgres" : "sqlite", people, readersPerRoom: readers, rate, seconds, sent: sends.length,
    acknowledged: acknowledgements.length, failed: failures.length, received: live.length, duplicates, wrongRoom,
    acknowledgementsPerSecond: acknowledgements.length * 1000 / (done - started),
    sendP95Ms: p95(acknowledgements), liveP95Ms: p95(live),
  }));
  if (failures.length) throw failures[0];
  assert.equal(live.length, readers * sends.length);
  assert.equal(duplicates + wrongRoom, 0);
});
