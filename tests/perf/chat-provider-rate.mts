/* Direct transport control for CAT-27. Run only against the disposable, pinned
 * Tuwunel of tests/support/matrix.mjs; the fixed signing key is a test fixture.
 * The workspace server, worker, browser, and Matrix SDK are outside the timed
 * messages. CHAT_NATIVE_HISTORY_DB optionally names the SQLite database paired
 * with a fresh copy of the deep-history fixture. Only its room ID is read.
 * CHAT_NATIVE_EVENT_TIMING=1 reads the resulting event timestamps after the timed sends.
 */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { dirname, join } from "node:path";
import { availableParallelism, totalmem } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { matrixProvider, personPart, RECORD } from "../../modules/chat/server/providers/matrix.ts";

const base = new URL(process.env.WORKSPACE_CHAT_MATRIX_URL ?? "http://127.0.0.1:13313");
assert.equal(base.hostname, "127.0.0.1");
assert.equal(process.env.WORKSPACE_TEST_MATRIX, "tuwunel");
const key = "only-for-tests-chat-key";
const issuer = "open-workspace", audience = "open-workspace-chat";
const workspace = "default", count = 1_000, size = 500, rate = 100;
const agent = new Agent({ keepAlive: true, maxSockets: 1200 });
const users = Array.from({ length: count }, (_, i) => "perf-" + String(i).padStart(4, "0"));
const provider = matrixProvider(async () => ({ url: base.origin, jwtKey: key, issuer, audience }));

function fixtureLogin(user: string) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claim = encode({ alg: "HS256", typ: "JWT" }) + "." + encode({
    sub: personPart(workspace, user), iss: issuer, aud: audience, exp: Math.floor(Date.now()/1000) + 3600,
  });
  return { type: "org.matrix.login.jwt", token: claim + "." + createHmac("sha256", key).update(claim).digest("base64url"), device_id: "CAT27NATIVE" };
}

function matrix(method: string, path: string, body: object, token?: string, onWrite?: () => void, onHeaders?: () => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request(new URL("/_matrix/client/v3" + path, base), {
      method, agent, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      signal: AbortSignal.timeout(120_000),
    }, res => {
      onHeaders?.();
      let value = "";
      res.setEncoding("utf8").on("data", chunk => { value += chunk; }).once("error", reject).once("end", () => {
        try {
          assert.equal(res.statusCode, 200, "Matrix returned HTTP " + res.statusCode);
          resolve(JSON.parse(value));
        } catch (error) { reject(error); }
      });
    });
    if (onWrite) req.once("finish", onWrite);
    req.once("error", reject);
    req.end(JSON.stringify(body));
  });
}

function providerUsage() {
  const pid = process.env.CHAT_PROVIDER_PID;
  if (!pid || !/^\d+$/.test(pid)) return null;
  const raw = readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
  const rss = readFileSync("/proc/" + pid + "/status", "utf8").match(/^VmRSS:\s+(\d+) kB/m);
  return { cpuTicks: Number(fields[11]) + Number(fields[12]), rssKiB: rss ? Number(rss[1]) : null };
}

try {
  let oldRoom: { id: string; room: string } | undefined;
  if (process.env.CHAT_NATIVE_HISTORY_DB) {
    const dbPath = process.env.CHAT_NATIVE_HISTORY_DB;
    assert.equal(readFileSync(join(dirname(dbPath), "chat-history-fixture.txt"), "utf8"), "CAT-27 deep history v1\n");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT id, room_id, last_position FROM chat_conversations WHERE workspace_id = ? AND name = ?").get(workspace, "Deep history");
      assert.equal(row?.last_position, 100_001);
      oldRoom = { id: String(row.id), room: String(row.room_id) };
      users.splice(0, 2, "writer", "reader");
    } finally { db.close(); }
  }
  const rooms: { id: string; room: string }[] = [];
  for (let group = 0; group < 2; group++) {
    const members = users.slice(group*size,(group+1)*size).map((user, i) => ({ user, name: user, role: i === 0 ? "manager" as const : "member" as const }));
    if (group === 0 && oldRoom) {
      await provider.setMembers(workspace, oldRoom.room, members);
      rooms.push(oldRoom);
    } else {
      const id = randomUUID();
      rooms.push({ id, room: await provider.createRoom(workspace, { id, kind: "space", name: "Transport control " + group }, members) });
    }
  }
  const identities: { access_token: string; user_id: string }[] = [];
  for (let first = 0; first < count; first += 16) {
    identities.push(...await Promise.all(users.slice(first,first+16).map(user => matrix("POST", "/login", fixtureLogin(user)))));
  }
  const correlate = process.env.CHAT_NATIVE_EVENT_TIMING === "1";
  const wireAt: number[] = [];
  const headersAt: number[] = [];
  const before = providerUsage();
  const cpu = process.cpuUsage();
  const started = Date.now();
  const sent = [], writes: number[] = [], responses: number[] = [], launches: number[] = [];
  for (let n = 0; n < count; n++) {
    const due = started + n*1000/rate;
    if (due > Date.now()) await sleep(due - Date.now());
    const group = n%2, sender = group*size + Math.floor(n/2)%size, recipient = group*size + (sender+1)%size;
    const id = randomUUID(), mention = "@" + users[recipient];
    const launch = Date.now();
    launches.push(launch);
    let write: number;
    const ref = { kind: "person", id: users[recipient], resource: { workspace, type: "chat.conversation", id: rooms[group].id } };
    const body = { msgtype: "m.text", body: mention + " load " + n, "m.mentions": { user_ids: [identities[recipient].user_id] },
      [RECORD]: { id, mentions: [{ ref, start: 0, length: mention.length }], everyone: false, files: [] } };
    sent.push(matrix("PUT", "/rooms/" + encodeURIComponent(rooms[group].room) + "/send/m.room.message/" + id, body, identities[sender].access_token,
      () => {
        write = Date.now();
        writes.push(write - launch);
        if (correlate) wireAt[n] = write;
      }, () => {
        const headers = Date.now();
        responses.push(headers - write);
        if (correlate) headersAt[n] = headers;
      }));
  }
  const settled = await Promise.allSettled(sent);
  const done = Date.now();
  const confirmed = settled.filter(result => result.status === "fulfilled" && typeof result.value.event_id === "string").length;
  const summary = (values: number[]) => {
    const ordered = values.toSorted((a,b) => a-b);
    return { count: ordered.length, medianMs: ordered[Math.ceil(ordered.length * 0.5)-1], p95Ms: ordered[Math.ceil(ordered.length * 0.95)-1] };
  };
  const after = providerUsage();
  console.log("CHAT_NATIVE_TRANSPORT", JSON.stringify({
    provider: "Tuwunel 2.0.0", node: process.version, logicalCPUs: availableParallelism(), machineMemory: totalmem(),
    initialHistory: oldRoom ? 100_000 : 0, warmSenders: identities.length, membersPerSpace: size, offeredRate: (count-1)*1000/(launches.at(-1)!-launches[0]),
    acknowledged: confirmed, completionsPerSecond: confirmed*1000/(done-started), launchToWire: summary(writes), wireToHeaders: summary(responses),
    clientCpuUs: process.cpuUsage(cpu), providerBefore: before, providerAfter: after, clockTicksPerSecond: process.env.CHAT_CLOCK_TICKS,
  }));
  assert.equal(confirmed, count);
  if (correlate) {
    // Read the two timelines only after the last timed confirmation. The public event IDs match
    // the client transactions even when other room events appear in the paginated results.
    const confirmedIds = new Set<string>();
    const events = new Map<string, number>();
    for (const group of [0, 1]) {
      const pending = new Set<string>();
      for (const [n, result] of settled.entries()) {
        if (n % 2 !== group) continue;
        assert.ok(result.status === "fulfilled");
        const id = result.value.event_id;
        assert.ok(typeof id === "string" && id.length > 0);
        assert.ok(!confirmedIds.has(id), "Every send should confirm a distinct event ID");
        confirmedIds.add(id);
        pending.add(id);
      }
      assert.equal(pending.size, size, "Every sender in this room should confirm one event");
      let cursor: string | undefined;
      for (let page = 0; page < 30 && pending.size; page++) {
        const path = new URL(`/_matrix/client/v3/rooms/${encodeURIComponent(rooms[group].room)}/messages`, base);
        path.search = new URLSearchParams({ dir: "b", limit: "100", ...(cursor ? { from: cursor } : {}) }).toString();
        const response = await fetch(path, { headers: { authorization: "Bearer " + identities[group * size].access_token }, signal: AbortSignal.timeout(30_000) });
        assert.equal(response.status, 200);
        const data = await response.json() as { chunk: { event_id: string; origin_server_ts: number }[]; end?: string };
        for (const event of data.chunk) {
          if (!pending.delete(event.event_id)) continue;
          assert.ok(Number.isFinite(event.origin_server_ts));
          events.set(event.event_id, event.origin_server_ts);
        }
        if (!data.end || data.end === cursor) break;
        cursor = data.end;
      }
      assert.equal(pending.size, 0, "Every confirmed event should be readable by its room member");
    }
    assert.equal(confirmedIds.size, count);
    assert.equal(events.size, count, "Every distinct confirmed event should be visible");
    const beforeEvent: number[] = [];
    const afterEvent: number[] = [];
    for (const [n, result] of settled.entries()) {
      assert.ok(result.status === "fulfilled");
      assert.ok(Number.isFinite(wireAt[n]), "Every send should have a socket write timestamp");
      assert.ok(Number.isFinite(headersAt[n]), "Every send should have a response header timestamp");
      const origin = events.get(String(result.value.event_id))!;
      beforeEvent.push(origin - wireAt[n]);
      afterEvent.push(headersAt[n] - origin);
    }
    console.log("CHAT_NATIVE_EVENT_TIMING", JSON.stringify({ wireToEventOrigin: summary(beforeEvent), eventOriginToHeaders: summary(afterEvent) }));
  }
} finally {
  await provider.close();
  agent.destroy();
}
