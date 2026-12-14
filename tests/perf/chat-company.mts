/*
 * RT1. Run alone with node --test tests/perf/chat-company.mts. The small fixture uses
 * SQLite. CHAT_COMPANY_FULL=1 selects 10,000 accounts on a disposable PostgreSQL.
 * Keep the population fixed while varying CHAT_LOAD_RATE and CHAT_LOAD_SECONDS.
 * CHAT_COMPANY_HOT=1 concentrates DMs and teams on the first person.
 * CHAT_COMPANY_PAGING=1 exercises a second reader page. Set CHAT_LOAD_PUSH_P95_MS
 * to enforce a delivery objective on a dedicated load host. CHAT_COMPANY_NODES=2..8
 * requires CHAT_COMPANY_REDIS pointing at an isolated test bus.
 * CHAT_COMPANY_STAGE selects write, push, notify, read, mark, client, focus or full (default).
 * CHAT_COMPANY_PROFILE selects legacy, challenge, office, busy, heavy, peak or hot-room.
 * CHAT_COMPANY_PENDING bounds unanswered posts independently of the broadcast cap.
 * CHAT_COMPANY_PG_CALLS=1 measures driver calls through drain on local PostgreSQL peers.
 * A push-only run injects synthetic envelopes into the test bus of a single
 * process. No HTTP endpoint or production bus accepts the synthetic input.
 */
import assert from "node:assert/strict";
import { focusedReader } from "./chat-reader.mts";
import { plannedTraffic, traffic, trafficProfile } from "./chat-traffic.mts";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { accountsServer, PAGE, type Headers } from "../../apps/api/src/testing.ts";
import { CONVERSATION, defaultSpaceSettings, type ChatMessage, type ConversationView } from "../../modules/chat/contracts/index.ts";
import { directKey } from "../../modules/chat/server/rules.ts";
import { BUILTIN_ROOM_PREFIX } from "../../modules/chat/server/providers/builtin.ts";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "../../platform/core/src/live.ts";
import type { EventEnvelope } from "../../platform/core/src/event.ts";
import { busChannels, createBusNetwork } from "../../platform/server-core/src/bus/bus.ts";
import { affinityOwners } from "../../platform/server-core/src/cluster/gateway.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { countQueries, type QueryTiming } from "./chat-company-queries.mts";

const stage = process.env.CHAT_COMPANY_STAGE ?? "full";
assert.ok(["write", "push", "notify", "read", "mark", "full", "client", "focus"].includes(stage));
const client = stage === "client" || stage === "focus";
const sendLimit = Number(process.env.CHAT_COMPANY_PENDING ?? 32);
assert.ok([32, 64, 128, 256].includes(sendLimit));
const socketsEnabled = stage !== "write";
const synthetic = stage === "push";
const readBodies = client || stage === "read" || stage === "mark" || stage === "full";
const markReads = client || stage === "mark" || stage === "full";
const checkReceipts = client || stage === "full";
const linked = JSON.parse(process.env.CHAT_COMPANY_PEERS ?? "{}");
if (process.env.WORKSPACE_TEST_PG_PROJECTION === "1") await import("../../platform/database/src/testing/native-client.mts");
const native = process.env.WORKSPACE_TEST_PG_NATIVE ? await import("../../platform/database/src/testing/native-client.mts") : undefined;
type Sample = { micros: number; peakKiB: number; calls?: number; timing?: QueryTiming; native?: typeof import("../../platform/database/src/testing/native-client.mts").transportCounts };
const full = process.env.CHAT_COMPANY_FULL === "1";
const hot = process.env.CHAT_COMPANY_HOT === "1";
const paging = process.env.CHAT_COMPANY_PAGING === "1";
const nodes = Number(process.env.CHAT_COMPANY_NODES ?? 1);
assert.ok(Number.isInteger(nodes) && nodes >= 1 && nodes <= 8);
assert.ok(linked && typeof linked === "object" && !Array.isArray(linked));
for (const [index, link] of Object.entries(linked)) {
  assert.ok(/^[1-7]$/.test(index) && Number(index) < nodes && link && typeof link === "object", "Unexpected peer index");
}
if (synthetic) assert.equal(nodes, 1, "Synthetic delivery uses the isolated in-process bus");
const dedicated = Number(process.env.CHAT_COMPANY_LIVE ?? 0);
const worker = process.env.CHAT_COMPANY_WORKER === "separate";
const apis = nodes - dedicated - Number(worker);
assert.ok(Number.isInteger(dedicated) && dedicated >= 0 && apis >= 1);
const writers = Number(process.env.CHAT_COMPANY_WRITERS ?? 0);
assert.ok(Number.isInteger(writers) && writers >= 0 && writers <= apis);
const batchReads = process.env.CHAT_COMPANY_BATCH_READS === "1";
const direct = process.env.CHAT_COMPANY_DIRECT === "1";
const owners = affinityOwners(Array.from({ length: apis }, (_, i) => ({
  name: String(i), node: "api-" + i, address: "node-" + i + ":3010",
})), writers || apis);
// Isolate the cost of writing over a forwarded database connection. Leave
// socket placement, read-only calls and the final authorization unchanged.
const localWrites = process.env.CHAT_COMPANY_LOCAL_WRITES === "1";
if (localWrites) assert.equal(writers, 1);
const owner = (room: string, fallback: number) => {
  if (localWrites) return 0;
  return writers ? Number(owners.order(room)[0].name) : fallback;
};
const socketNode = (user: number) => dedicated ? apis + user % dedicated : user % apis;
const roles = (index: number) => {
  if (worker && index === nodes - 1) return "worker";
  if (index >= apis) return "live";
  return index === 0 && !worker ? "api,worker" : "api";
};
const bus = nodes === 1 ? "memory" : process.env.CHAT_COMPANY_REDIS?.trim();
assert.ok(nodes === 1 || (bus && /^rediss?:\/\//.test(bus)), "Use an isolated Redis test bus for multiple APIs");
const people = full ? 10000 : 100;
const department = full ? 500 : 20;
const rate = Number(process.env.CHAT_LOAD_RATE ?? 10);
const seconds = Number(process.env.CHAT_LOAD_SECONDS ?? 10);
const offered = rate * seconds;
const profile = trafficProfile(process.env.CHAT_COMPANY_PROFILE);
const target = process.env.CHAT_LOAD_PUSH_P95_MS === undefined ? undefined : Number(process.env.CHAT_LOAD_PUSH_P95_MS);
const ackTarget = process.env.CHAT_LOAD_ACK_P95_MS === undefined ? undefined : Number(process.env.CHAT_LOAD_ACK_P95_MS);
if (!socketsEnabled) assert.equal(target, undefined, "A write-only test cannot measure socket latency");
if (synthetic) assert.equal(ackTarget, undefined, "A push-only test cannot measure committed sends");
if (ackTarget !== undefined) assert.ok(Number.isFinite(ackTarget) && ackTarget > 0);
if (target !== undefined) assert.ok(Number.isFinite(target) && target > 0);
assert.ok(Number.isSafeInteger(rate) && rate > 0 && rate <= 200);
assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 7200);
const offset = full ? 100 : 20;
const span = people / 10;
const user = (i: number) => `res-${i}`;
const counts = { pair: people * 10, team: people, dept: people / department * 5, company: 1 };
type Kind = keyof typeof counts;

function conversation(kind: Kind, index: number) {
  const number = index % counts[kind];
  const size = { pair: 2, team: 10, dept: department, company: people }[kind];
  const stride = kind === "pair" ? Math.floor(number / people) + 1 : 1;
  const first = kind === "dept" ? number * department + Math.floor(number * department / people) * 13 : number;
  const members = Array.from({ length: size }, (_, i) => (first + i * stride) % people);
  if (hot && (kind === "pair" || kind === "team") && number >= offset && number < offset + span) members[0] = 0;
  return { id: `${kind}-${number}`, members };
}

// A fixed 100-offer mix otherwise gives every all-hands send to API zero on
// two or four nodes. Both delivery accounting and submission use this origin.
function origin(index: number, count: number) {
  return (index + Math.floor(index / 100)) % count;
}

function workload(index: number, model = profile) {
  const { kind, number, openList } = traffic(model, rate, index);
  const busy = hot && (kind === "pair" || kind === "team");
  const { id, members } = conversation(kind, busy ? offset + number % span : number);
  if (kind === "company") {
    // Rotate the focused readers by offered blocks even if the generator skips sends.
    const first = index % people;
    if (first) members.push(...members.splice(0, first));
  }
  // Concentrate incoming work. Alternating senders would exhaust one person's minute allowance.
  if (busy && index % (2 * rate) !== 0) [members[0], members[1]] = [members[1], members[0]];
  const readers = members.slice(1, kind === "company" ? (paging ? 56 : 21) : kind === "dept" ? 6 : 2);
  return { kind, id, members, readers, openList };
}

function percentile(values: number[], expected: number, fraction = 0.95) {
  return values.toSorted((a, b) => a - b)[Math.ceil(fraction * expected) - 1] ?? null;
}

// A later all-hands message may already have advanced another reader past
// this message. Follow the actual cursor until all the focused readers appear.
type ReaderPage = { readers: { id: string }[]; next?: string };
// Include just the fields the assertions consume. Activity-only responses
// and full conversation views share the same identifier.
type ProbeResponses = {
  "chat.conversation.list": Pick<ConversationView, "id">[];
  "chat.message.list": { messages: Pick<ChatMessage, "id" | "text" | "position" | "conversation">[]; newer: boolean };
  "chat.message.send": unknown;
  "chat.unread.get": unknown;
  "chat.read.mark": { moved: boolean };
  "chat.receipt.list": ReaderPage & { seen: string[]; counts?: { message: string; count: number }[] };
};

async function checkReaderPages(list: (after?: string) => Promise<ReaderPage>, author: string, focused: string[], eligible: ReadonlySet<string>) {
  const missing = new Set(focused);
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let after: string | undefined;
  do {
    const page = await list(after);
    assert.ok(page.readers.length <= 50);
    for (const { id } of page.readers) {
      assert.ok(eligible.has(id) && id !== author, "Unexpected reader");
      assert.ok(!seen.has(id), "Duplicate reader");
      seen.add(id);
      missing.delete(id);
    }
    if (!missing.size) return;
    assert.equal(page.readers.length, 50);
    assert.ok(page.next && !cursors.has(page.next), "Missing reader or repeated cursor");
    after = page.next;
    cursors.add(after);
  } while (missing.size);
}

test("RT1: the foreground probe renders a short gap without a duplicate activity or page request", async () => {
  const message = (position: number) => ({ id: String(position), position, conversation: "room", text: "Body " + position });
  const marks: string[] = [];
  const pane = focusedReader({
    conversation: "room", initial: 3,
    page: async () => assert.fail("Unexpected page"),
    activity: async () => assert.fail("Unexpected activity"),
    mark: async id => { marks.push(id); return { moved: true }; },
  });
  try {
    let shown = 0;
    const result = await pane.receive("9", "Body 9", {
      after: 6, message: message(9), catchUp: { after: 3, messages: [message(6)] },
      activity: { id: "room", last: { id: "9" } },
    }, () => { shown++; });
    assert.equal(result.moved, true);
    assert.equal(shown, 1);
    assert.equal(pane.accepted(), 1);
    assert.deepEqual(marks, ["9"]);
  } finally {
    pane.stop();
  }
});

test("RT1: concurrent marks can move a focused reader beyond page two", async () => {
  const ids = Array.from({ length: 101 }, (_, index) => user(index));
  const eligible = new Set(ids);
  const list = async (after = "0") => {
    const offset = Number(after);
    const readers = ids.slice(offset, offset + 50).map(id => ({ id }));
    return { readers, next: String(offset + 50) };
  };
  await checkReaderPages(list, "author", [ids[0], ids[100]], eligible);
  await assert.rejects(checkReaderPages(() => list(), "author", [ids[100]], eligible), /Duplicate reader/);
  await assert.rejects(checkReaderPages(list, ids[0], [ids[100]], eligible), /Unexpected reader/);
  await assert.rejects(checkReaderPages(list, "author", ["missing"], eligible));
});

// A long all-hands run produces millions of samples. Keep integer millisecond
// upper bounds and count missing deliveries in the percentile denominator.
function deliveryTimes() {
  const buckets = new Map<number, number>();
  let length = 0;
  return {
    get length() { return length; },
    add(ms: number) {
      const upper = Math.ceil(ms);
      buckets.set(upper, (buckets.get(upper) ?? 0) + 1);
      length++;
    },
    percentile(expected: number, fraction: number) {
      const rank = Math.ceil(expected * fraction);
      let seen = 0;
      for (const [ms, count] of [...buckets].sort(([a], [b]) => a - b)) {
        seen += count;
        if (seen >= rank) return ms;
      }
      return null;
    },
  };
}

test("RT1: all-hands posts rotate across APIs without changing membership", () => {
  for (const count of [2, 3, 4, 8]) {
    const visits = Array<number>(count).fill(0);
    for (let i = 0; i < count; i++) {
      const index = i * 100;
      visits[origin(index, count)]++;
      const room = workload(index, "legacy");
      assert.equal(room.kind, "company");
      assert.equal(new Set(room.members).size, people);
      assert.ok(!room.readers.includes(room.members[0]));
    }
    assert.deepEqual(visits, Array<number>(count).fill(1));
  }
});

test("RT1: rotating departments preserves the original challenge's delivery budget", () => {
  const legacy = plannedTraffic("legacy", 200, 3000, 10000, 500);
  const challenge = plannedTraffic("challenge", 200, 3000, 10000, 500);
  assert.equal(legacy.departments, 9);
  assert.equal(challenge.departments, 100);
  assert.deepEqual(challenge.posts, legacy.posts);
  assert.equal(challenge.deliveries, 447600);
  assert.equal(plannedTraffic("hot-room", 5, 300, 10000, 500).deliveries, 3000000);
  assert.throws(() => trafficProfile("invalid"));
});

test("RT1: company notices follow time and reader pages follow clicks", () => {
  for (const rate of [10, 50, 200]) {
    const count = rate * 60;
    const office = plannedTraffic("office", rate, count, 10000, 500);
    assert.equal(office.posts.company, 1);
    assert.equal(office.posts.pair, count * 0.9);
    assert.equal(plannedTraffic("busy", rate, count, 10000, 500).posts.company, 5);
    assert.equal(plannedTraffic("heavy", rate, count, 10000, 500).posts.company, 12);
    assert.equal(plannedTraffic("peak", rate, count, 10000, 500).posts.company, 60);
  }
  assert.equal(traffic("office", 10, 1).openList, false);
  assert.equal(traffic("legacy", 10, 1).openList, true);
});

test("RT1: missing deliveries count against the latency target", () => {
  const timings = deliveryTimes();
  for (let i = 0; i < 95; i++) timings.add(1.5);
  assert.equal(timings.percentile(100, 0.95), 2);
  assert.equal(timings.percentile(100, 0.99), null);
  for (let i = 0; i < 5; i++) timings.add(501);
  assert.equal(timings.percentile(100, 0.99), 501);
});

// A file-level hook runs after the API cleanup hooks. Stopping PostgreSQL while a
// worker or peer is draining can leave it retrying on a disconnected pool.
let pg: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
after(() => pg?.stop());

test("RT1: concurrent mixed fan-out, focused reads and private receipts in one company", async context => {
  pg = nodes > 1 || full || native || process.env.WORKSPACE_TEST_DATABASE_URL ? await startTestPostgres() : undefined;
  const sockets: WebSocket[] = [];
  context.after(() => { for (const socket of sockets) socket.close(); });
  const url = await pg?.database();
  const calls = url ? countQueries(context, native?.transportCounts) : undefined;
  const settings = (index: number) => ({
    WORKSPACE_CHAT_BATCH_READS: batchReads ? "1" : "0",
    WORKSPACE_BUS: bus ?? "memory", WORKSPACE_LIVE_DIRECT: direct ? "1" : "0",
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat",
    WORKSPACE_ROLES: roles(index), WORKSPACE_WORKER: "", WORKSPACE_WORKER_INTERVAL: "200",
    ...(url && {
      WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url,
      WORKSPACE_DATABASE_POOL: String(Math.floor(30 / nodes) + Number(index < 30 % nodes)),
    }),
  });
  const network = synthetic ? createBusNetwork() : undefined;
  const inbox = network?.connect();
  const publisher = network?.connect();
  const server = await accountsServer(context, settings(0), undefined, inbox && { bus: inbox });
  context.after(async () => { await publisher?.close(); await inbox?.close(); });
  const sessions: Headers[] = [];
  // Leave the original setup allowance in addition to the measured window.
  // The two-hour soak starts after seeding, socket handshakes and warm-up.
  const sessionMs = 7_200_000 + seconds * 1000;
  for (let i = 0; i <= people; i++) sessions.push(await server.person(user(i), "member", "default", sessionMs));
  const base = await server.server.app.listen({ port: Number(new URL(PAGE).port), host: "127.0.0.1" });
  const membership = Array<number>(people).fill(0);
  const at = Date.now();
  // Seed memberships through the repository, outside the measurement. All timed work uses HTTP and live.
  for (const kind of Object.keys(counts) as Kind[]) {
    for (let start = 0; start < counts[kind]; start += 100) {
      await server.database.chat.atomically("default", async store => {
        for (let j = start; j < Math.min(start + 100, counts[kind]); j++) {
          const { id, members } = conversation(kind, j);
          const creator = user(members[0]);
          const space = kind === "dept" || kind === "company";
          await store.putConversation({
            workspace: "default", id, name: kind === "pair" ? "" : id, room: BUILTIN_ROOM_PREFIX + id,
            kind: space ? "space" : kind === "pair" ? "direct" : "group",
            ...(kind === "pair" && { directKey: directKey(creator, user(members[1])) }),
            settings: defaultSpaceSettings, allowsGuests: false, discoverable: false, historyEnabled: true,
            createdBy: creator, createdAt: at, changedAt: at, lastActivityAt: at, lastPosition: 0, version: 1,
          });
          for (const i of members) {
            membership[i]++;
            await store.putMember({
              workspace: "default", conversation: id, user: user(i), role: space && i === members[0] ? "manager" : "member",
              state: "active", firstPosition: 0, history: { mode: "all" }, addedBy: creator, addedAt: at,
              notify: "default", muted: false, starred: false, clearedBeforePosition: 0, changedAt: at,
            });
          }
        }
      });
    }
  }
  assert.equal(membership.reduce((sum, n) => sum + n), people * 36);
  if (hot) assert.equal(membership[0], 36 + 2 * span);
  else assert.ok(membership.every(n => n === 36));
  const bases = [base];
  const peers: (() => Promise<Sample>)[] = [];
  for (let index = 1; index < nodes; index++) {
    const link = linked[index];
    if (link && roles(index) === "worker") throw new Error("Keep the worker on the driver.");
    const peer = fork(new URL(link ? "./chat-company-link.mts" : "./chat-company-peer.mts", import.meta.url), link ? [String(index)] : [], {
      execArgv: ["--experimental-strip-types"], windowsHide: true, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    const ended = once(peer, "exit");
    context.after(async () => {
      if (peer.connected) peer.disconnect();
      const [code] = await ended;
      assert.equal(code, 0);
    });
    const response = () => Promise.race([
      once(peer, "message", { signal: AbortSignal.timeout(90_000) }).then(([value]) => value),
      ended.then(() => { throw Error("A company API stopped before responding"); }),
    ]);
    assert.equal(await response(), "ready");
    peer.send(settings(index));
    const address = await response();
    assert.equal(typeof address, "string");
    bases.push(address);
    peers.push(async () => {
      peer.send("sample");
      return await response() as Sample;
    });
  }
  async function call<K extends keyof ProbeResponses>(i: number, capability: K, input: object, node = i % apis) {
    const response = await fetch(bases[node] + "/workspace-api/capabilities/" + capability, {
      method: "POST", headers: { ...sessions[i], "content-type": "application/json" },
      body: JSON.stringify(input), signal: AbortSignal.timeout(60_000),
    });
    assert.equal(response.status, 200, capability);
    return response.json() as Promise<ProbeResponses[K]>;
  }
  const login: Record<string, number> = {};
  for (const [name, capability, input] of [
    ["badge", "chat.unread.get", {}],
    ["first", "chat.conversation.list", { limit: 50 }],
    ["list", "chat.conversation.list", {}],
    ["activity", "chat.conversation.list", { ids: ["pair-0"], activityOnly: true }],
  ] as const) {
    const began = performance.now();
    const response = await call(0, capability, input);
    login[name] = performance.now() - began;
    if (name === "list" || name === "activity") {
      assert.ok(Array.isArray(response));
      assert.equal(response.length, name === "list" ? membership[0] : 1);
    }
  }
  assert.equal((await call(people, "chat.conversation.list", {})).length, 0);
  const pending = new Set<Promise<void>>();
  const failures: unknown[] = [];
  function track(work: Promise<void>) {
    const done = work.catch(error => { failures.push(error); }).finally(() => pending.delete(done));
    pending.add(done);
  }
  let push = deliveryTimes(), scheduled = deliveryTimes(), lag = deliveryTimes();
  const delivered = new Map<string, number>();
  const ack: number[] = [], body: number[] = [], lookup: number[] = [], summary: number[] = [];
  let groups = 0, expectedLookups = 0;
  const scheduledAck: number[] = [];
  const pages: number[] = [];
  const companyReaders = new Set<string>();
  const marksByPost = new Map<string, number>();
  let expected = 0, reads = 0, marked = 0, receipts = 0, resets = 0, closed = 0, wrong = 0, duplicate = 0;
  let posting = 0, broadcasts = 0, submitted = 0, advanced = 0;
  const blocked = { posting: 0, broadcasts: 0, both: 0, error: 0 };
  const sendsByApi = Array<number>(apis).fill(0);
  const messages = new Map<string, { index: number; senderNode: number; room: ReturnType<typeof workload>; start: number; due: number; missing: Set<number> }>();
  const readers = new Map<string, ReturnType<typeof focusedReader>>();
  const focused = new Map<number, string>();
  let hydrated = 0, pageRequests = 0, activityRequests = 0, markRequests = 0;
  context.after(() => { for (const pane of readers.values()) pane.stop(); });
  function pane(i: number, conversation: string) {
    const key = `${i}/${conversation}`;
    const existing = readers.get(key);
    if (existing) return existing;
    const reader = focusedReader({
      conversation,
      focus(after) {
        if (stage !== "focus" || focused.get(i) === conversation + "/" + after) return;
        focused.set(i, conversation + "/" + after);
        sockets[i].send(JSON.stringify({ type: "focus", view: { type: "chat.message.created", subject: conversation, after } }));
      },
      page(after) {
        pageRequests++;
        return call(i, "chat.message.list", { conversation, after, limit: 100 });
      },
      activity() {
        activityRequests++;
        return call(i, "chat.conversation.list", { ids: [conversation], activityOnly: true });
      },
      mark(message) {
        markRequests++;
        return call(i, "chat.read.mark", { conversation, message }, owner(conversation, i % apis));
      },
    });
    readers.set(key, reader);
    return reader;
  }
  async function read(i: number, id: string, room: ReturnType<typeof workload>, start: number, view?: unknown) {
    const conversation = room.id;
    let mark: { moved: boolean };
    if (client) {
      if (view) hydrated++;
      mark = await pane(i, conversation).receive(id, id, view, () => body.push(performance.now() - start));
    } else {
      pageRequests++;
      activityRequests++;
      const [page, rows] = await Promise.all([
        call(i, "chat.message.list", { conversation, limit: 50 }),
        call(i, "chat.conversation.list", { ids: [conversation], activityOnly: true }),
      ]);
      assert.equal(rows[0].id, conversation);
      assert.ok(page.messages.some(message => message.id === id && message.text === id));
      body.push(performance.now() - start);
      if (!markReads) return;
      markRequests++;
      mark = await call(i, "chat.read.mark", { conversation, message: id }, owner(conversation, i % apis));
    }
    if (mark.moved) advanced++;
    marked++;
    if (!checkReceipts) return;
    if (paging && room.kind === "company" && room.openList) {
      const n = (marksByPost.get(id) ?? 0) + 1;
      marksByPost.set(id, n);
      if (n === room.readers.length) {
        const began = performance.now();
        const list = (after?: string) => call(room.members[0], "chat.receipt.list", { conversation, messages: [id], after });
        await checkReaderPages(list, user(room.members[0]), room.readers.map(user), companyReaders);
        pages.push(performance.now() - began);
      }
    }
    // One viewer opens the group list, or the author checks a direct receipt. Never poll per recipient.
    if (i !== room.readers[0]) return;
    if (room.kind === "pair" || room.openList) {
      const began = performance.now();
      const result = await call(room.members[0], "chat.receipt.list", { conversation, messages: [id] });
      if (room.kind === "pair") assert.ok(result.seen.includes(id));
      else if (room.kind === "company") {
        const author = room.members[0];
        await checkReaderPages(after => after
          ? call(author, "chat.receipt.list", { conversation, messages: [id], after }) : Promise.resolve(result),
        user(author), [user(i)], companyReaders);
      }
      else assert.ok(result.readers.some(person => person.id === user(i)));
      lookup.push(performance.now() - began);
    }
    if (room.kind !== "pair") {
      const requested = performance.now();
      const status = await call(room.members[0], "chat.receipt.list", { conversation, messages: [id], summary: true });
      assert.equal(status.readers.length, 0);
      assert.ok(status.counts);
      assert.equal(status.counts.length, 1);
      assert.equal(status.counts[0].message, id);
      const maximum = room.kind === "company" ? companyReaders.size - 1 : room.readers.length;
      assert.ok(status.counts[0].count >= 1 && status.counts[0].count <= maximum);
      summary.push(performance.now() - requested);
    }
  }
  let remote = deliveryTimes(), expectedRemote = 0;
  const shards = bases.map((_, index) => ({ index, sockets: 0, expected: 0, times: deliveryTimes() }));
  const probes = new Set<string>();
  const subscribed = new Set<number>();
  async function inject(room: ReturnType<typeof workload>, id: string, liveCandidates?: string[]) {
    assert.ok(publisher);
    const sender = user(room.members[0]);
    const event: EventEnvelope = {
      specversion: "1.0", id, workspace: "default", source: "/workspaces/default/modules/chat", module: "chat",
      type: "chat.message.created", time: new Date().toISOString(), datacontenttype: "application/json", typeversion: 1,
      subject: room.id, resourcetype: CONVERSATION, actorid: sender, actorkind: "person", requestid: id, correlationid: id,
      data: { conversation: room.id, message: id, thread: null, sender },
    };
    assert.ok(await publisher.publish(busChannels.events, JSON.stringify({ from: "fixture", event, liveCandidates })));
  }
  async function open(i: number) {
    const shard = shards[socketNode(i)];
    const ws = new WebSocket(bases[shard.index].replace("http:", "ws:") + LIVE_ROUTE, { protocols: [LIVE_PROTOCOL], headers: sessions[i] });
    sockets.push(ws);
    ws.onclose = () => { closed++; };
    ws.onmessage = ({ data }) => {
      const frame: LiveServerMessage = JSON.parse(String(data));
      if (frame.type === "reset") resets++;
      if (frame.type === "error") failures.push(Error(frame.code));
      if (frame.type !== "event") return;
      const event = frame.event;
      if (event.type === "chat.read.changed" || event.type === "chat.notification.created") {
        if (event.subject !== user(i)) wrong++;
        if (event.type === "chat.read.changed") receipts++;
      }
      if (event.type !== "chat.message.created") return;
      const id = (event.data as { message: string }).message;
      if (synthetic && probes.has(id)) {
        if (i >= people) wrong++;
        else subscribed.add(i);
        return;
      }
      const item = messages.get(id);
      if (!item) {
        // Keep only the workload index after delivery. A late duplicate still has a known audience.
        const index = delivered.get(id);
        const room = index === undefined ? undefined : workload(index);
        if (room && event.subject === room.id && room.members.includes(i)) duplicate++;
        else wrong++;
        return;
      }
      if (event.subject !== item.room.id) { wrong++; return; }
      if (!item.missing.delete(i)) {
        if (item.room.members.includes(i)) duplicate++;
        else wrong++;
        return;
      }
      const latency = performance.now() - item.start;
      push.add(latency);
      scheduled.add(latency + item.start - item.due);
      shard.times.add(latency);
      if (shard.index !== item.senderNode) remote.add(latency);
      if (!item.missing.size) {
        broadcasts--;
        messages.delete(id);
        delivered.set(id, item.index);
      }
      if (frame.view && stage !== "focus") wrong++;
      if (readBodies && item.room.readers.includes(i)) track(read(i, id, item.room, item.start, frame.view));
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(Error("Live connection failed"));
    });
    if (i < people) shard.sockets++;
    ws.send(JSON.stringify({ type: "subscribe", types: ["chat.*"] }));
  }
  for (let i = 0; socketsEnabled && i <= people; i += 32) {
    await Promise.all(Array.from({ length: Math.min(32, people + 1 - i) }, (_, j) => open(i + j)));
  }
  if (publisher) {
    // A completed handshake does not say whether the hub has received the
    // subscription. An in-process publication can overtake the last sockets.
    const company = workload(0);
    const until = performance.now() + 20_000;
    while (subscribed.size < people && performance.now() < until) {
      const id = randomUUID();
      probes.add(id);
      await inject(company, id, company.members.filter(i => !subscribed.has(i)).map(user));
      await sleep(250);
    }
    assert.equal(subscribed.size, people, "Every member must receive a probe before warm-up");
  }
  const launch = (index: number, due = performance.now()) => {
    const room = workload(index);
    if (room.kind === "company") {
      companyReaders.add(user(room.members[0]));
      for (const i of room.readers) companyReaders.add(user(i));
    }
    const id = randomUUID();
    const start = performance.now();
    const missing = new Set(socketsEnabled ? room.members : []);
    lag.add(Math.max(0, start - due));
    const senderNode = owner(room.id, origin(index, apis));
    sendsByApi[senderNode]++;
    if (socketsEnabled) {
      messages.set(id, { index, senderNode, room, start, due, missing });
      broadcasts++;
    }
    posting++;
    expected += missing.size;
    for (const i of missing) {
      const shard = shards[socketNode(i)];
      shard.expected++;
      if (shard.index !== senderNode) expectedRemote++;
    }
    if (client) for (const i of room.readers) pane(i, room.id).focus();
    if (readBodies) reads += room.readers.length;
    if (checkReceipts && room.kind !== "pair") groups++;
    if (checkReceipts && (room.kind === "pair" || room.openList)) expectedLookups++;
    if (publisher) {
      track(inject(room, id, room.kind === "company" ? undefined : room.members.map(user))
        .finally(() => { posting--; }));
      return;
    }
    track(call(room.members[0], "chat.message.send", { conversation: room.id, id, text: id }, senderNode)
      .then(() => {
        const end = performance.now();
        ack.push(end - start);
        scheduledAck.push(end - due);
      }).finally(() => { posting--; }));
  };
  async function drain() {
    const began = performance.now();
    const until = began + 20_000;
    while ((pending.size || broadcasts || body.length < reads || (markReads && marked < reads)) && performance.now() < until) await sleep(25);
    const elapsed = Math.round(performance.now() - began);
    await sleep(450);
    if (failures.length) throw failures[0];
    return elapsed;
  }
  launch(0);
  await drain();
  assert.equal(push.length, socketsEnabled ? people : 0);
  // The first company broadcast must cover each shard, excluding the observer.
  for (const shard of shards) {
    assert.equal(shard.times.length, shard.sockets);
    shard.expected = 0;
    shard.times = deliveryTimes();
  }
  assert.equal(body.length, reads);
  assert.equal(marked, markReads ? reads : 0);
  assert.equal(lookup.length, Number(checkReceipts));
  assert.equal(summary.length, Number(checkReceipts));
  assert.equal(pages.length, Number(checkReceipts && paging));
  pages.length = 0;
  marksByPost.clear();
  push = deliveryTimes();
  scheduled = deliveryTimes();
  lag = deliveryTimes();
  remote = deliveryTimes();
  expectedRemote = 0;
  delivered.clear();
  sendsByApi.fill(0);
  ack.length = body.length = lookup.length = summary.length = groups = 0;
  scheduledAck.length = expectedLookups = 0;
  const plan = plannedTraffic(profile, rate, offered, people, department);
  expected = reads = marked = advanced = receipts = 0;
  hydrated = pageRequests = activityRequests = markRequests = 0;
  const accepted = () => [...readers.values()].reduce((n, pane) => n + pane.accepted(), 0);
  const warmViews = accepted();
  const initial = await Promise.all(peers.map(sample => sample()));
  const firstCalls = calls?.read();
  const firstTimes = [calls?.timing?.(), ...initial.map(sample => sample.timing)];
  const baseline = native && { ...native.transportCounts };
  const start = performance.now();
  const cpu = process.cpuUsage();
  let nextSample = 60_000;
  for (let j = 0; j < offered; j++) {
    const due = start + j * 1000 / rate;
    const delay = due - performance.now();
    if (delay > 0) await sleep(delay);
    const elapsed = performance.now() - start;
    if (elapsed >= nextSample) {
      const used = process.cpuUsage(cpu);
      console.log(JSON.stringify({
        elapsed, offered: j, submitted, posting, broadcasts, outstandingReads: reads - (markReads ? marked : body.length), missing: expected - push.length,
        processCores: (used.user + used.system) / elapsed / 1000, processRssMiB: process.memoryUsage.rss() / 1048576,
      }));
      nextSample += 60_000;
    }
    if (resets || closed || failures.length) {
      blocked.error++;
      continue;
    }
    if (posting >= sendLimit || broadcasts >= 96) {
      if (posting >= sendLimit && broadcasts >= 96) blocked.both++;
      else if (posting >= sendLimit) blocked.posting++;
      else blocked.broadcasts++;
      continue;
    }
    launch(profile === "legacy" ? submitted : j, due);
    submitted++;
  }
  await sleep(Math.max(0, start + seconds * 1000 - performance.now()));
  const atEnd = { acknowledged: ack.length, received: push.length, marked, broadcasts, lookups: lookup.length, summaries: summary.length };
  const used = process.cpuUsage(cpu);
  const stopped = performance.now();
  const [samples, drainMs] = await Promise.all([Promise.all(peers.map(sample => sample())), drain()]);
  // CPU ends at cutoff. Query totals include the remaining delivery and read work.
  const drained = calls ? await Promise.all(peers.map(sample => sample())) : [];
  const callsByApi = calls && firstCalls !== undefined ? [calls.read() - firstCalls, ...drained.map((sample, i) => {
    const start = initial[i].calls;
    return sample.calls === undefined || start === undefined ? null : sample.calls - start;
  })] : undefined;
  const meanCallMsByApi = calls?.timing && [calls.timing(), ...drained.map(sample => sample.timing)].map((end, i) => {
    const start = firstTimes[i];
    return start && end && end.completed > start.completed ? (end.elapsed - start.elapsed) / (end.completed - start.completed) : null;
  });
  const driverCalls = callsByApi?.every(value => value !== null) ? callsByApi.reduce((total, count) => total + count, 0) : undefined;
  const nativeIo = native && baseline ? [native.transportCounts, ...samples.map(s => s.native)].map((current, i) => {
    const previous = i ? initial[i - 1].native : baseline;
    assert.ok(current && previous && current.opened > 0, "Every process must use native PostgreSQL");
    return { statements: current.statements - previous.statements, commits: current.commits - previous.commits,
      atomic: current.atomic - previous.atomic, projected: current.projected - previous.projected };
  }) : undefined;
  const peerUsage = samples.map(({ micros, peakKiB }, index) => ({
    cores: (micros - initial[index].micros) / (stopped - start) / 1000, peakKiB,
  }));
  const expectedMarks = markReads ? reads : 0;
  const expectedSends = synthetic ? 0 : submitted;
  const expectedBroadcasts = socketsEnabled ? submitted : 0;
  const ack95 = percentile(ack, expectedSends);
  const scheduledAck95 = percentile(scheduledAck, expectedSends);
  const timely = ackTarget === undefined || (ack95 !== null && ack95 <= ackTarget && scheduledAck95 !== null && scheduledAck95 <= ackTarget);
  const push95 = push.percentile(expected, 0.95);
  const scheduled95 = scheduled.percentile(expected, 0.95);
  console.log(JSON.stringify({
    profile, plan, stage, sendLimit, hydrated, acceptedViews: accepted() - warmViews, pageRequests, activityRequests, markRequests,
    plannedDeliveryFraction: socketsEnabled ? atEnd.received / plan.deliveries : undefined,
    scheduledAck95, ack99: percentile(ack, expectedSends, 0.99),
    callsByApi, meanCallMsByApi, driverCalls, callsPerPost: driverCalls !== undefined && submitted ? driverCalls / submitted : undefined,
    nodes, linkedPeers: Object.keys(linked), writers, localWrites, direct, batchReads, nativeIo, sendsByApi, roles: bases.map((_, index) => roles(index)), peerUsage, expectedRemote, receivedRemote: remote.length, remote95: remote.percentile(expectedRemote, 0.95),
    shards: shards.map(({ index, sockets, expected, times }) => ({
      index, sockets, expected, received: times.length, push95: times.percentile(expected, 0.95),
    })),
    people, counts, hot, login, rate, seconds, offered, submitted, atEnd, acknowledged: ack.length, expected, received: push.length,
    drainMs, lookups: lookup.length, lookup95: percentile(lookup, expectedLookups),
    summaries: summary.length, summary95: percentile(summary, groups),
    pages: pages.length, pages95: percentile(pages, marksByPost.size),
    reads, bodyReads: body.length, expectedMarks, marked, advanced, noOp: marked - advanced, receipts, wrong, duplicate, closed, resets, ack95,
    skipped: offered - submitted, blocked, complete: delivered.size, pending: pending.size,
    push95, push99: push.percentile(expected, 0.99), body95: percentile(body, reads),
    scheduled95, launchLag95: lag.percentile(submitted, 0.95),
    ackPerSecond: atEnd.acknowledged / seconds, deliveredPerSecond: atEnd.received / seconds,
    withinTarget: timely && submitted === offered && delivered.size === expectedBroadcasts && remote.length === expectedRemote
      && push.length === expected && ack.length === expectedSends && !pending.size && body.length === reads && marked === expectedMarks
      && lookup.length === expectedLookups && summary.length === groups && pages.length === marksByPost.size
      && !(wrong + duplicate + closed + resets) && (target === undefined || (push95 !== null && push95 <= target && scheduled95 !== null && scheduled95 <= target)),
    processCores: (used.user + used.system) / (stopped - start) / 1000, processPeakKiB: process.resourceUsage().maxRSS,
  }));
  assert.equal(submitted, offered);
  if (socketsEnabled) assert.equal(expected, plan.deliveries);
  assert.equal(ack.length, expectedSends);
  assert.equal(push.length, expected);
  assert.equal(remote.length, expectedRemote);
  for (const shard of shards) assert.equal(shard.times.length, shard.expected);
  assert.equal(delivered.size, expectedBroadcasts);
  assert.equal(pending.size, 0);
  assert.equal(body.length, reads);
  assert.equal(marked, expectedMarks);
  assert.equal(lookup.length, expectedLookups);
  assert.equal(summary.length, groups);
  assert.equal(pages.length, marksByPost.size);
  assert.equal(wrong + duplicate + closed + resets, 0);
  assert.ok(timely, `Send p95 (actual ${ack95}, scheduled ${scheduledAck95}) exceeds ${ackTarget} ms`);
  if (target !== undefined) {
    assert.ok(push95 !== null && push95 <= target, `Delivery p95 of ${push95} ms exceeds ${target} ms`);
    assert.ok(scheduled95 !== null && scheduled95 <= target, `Scheduled delivery p95 of ${scheduled95} ms exceeds ${target} ms`);
  }
});
