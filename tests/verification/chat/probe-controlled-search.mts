import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { api, base, matrix, passed, register, room } from "./http.mts";

type Actor = Awaited<ReturnType<typeof register>>;
type Hit = { eventId: string; body: string };
type Session = { actor: Actor; firstEvent?: number };
type Cursor = { session: Session; term: string; from: string };

const privateOrigin = Boolean(process.env.M1_PROBE_SOCKET);
if (privateOrigin) {
  await assert.rejects(fetch(base + "/_matrix/client/versions", { signal: AbortSignal.timeout(2000) }),
    (error) => error instanceof TypeError && (error.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED",
    "the private homeserver must refuse its fixture TCP address");
}

const suffix = randomBytes(4).toString("hex");
const owner = await register("m1controlledowner" + suffix);
const roomId = await createRoom("Controlled search");
const outsideRoomId = await createRoom("Unrelated search");
const positions = new Map<string, number>();
const sessions = new Map<string, Session>();
const cursors = new Map<string, Cursor>();
const earlierIds = [];
const joinedIds = [];
const historySize = 25;
const recentHistorySize = 20;
const pageSize = 7;

async function createRoom(name: string) {
  return passed(await matrix("POST", api + "/createRoom", owner, {
    name, visibility: "private", preset: "private_chat",
    initial_state: [{ type: "m.room.history_visibility", state_key: "", content: { history_visibility: "joined" } }],
  }), "create room").room_id;
}

async function send(target: string, body: string) {
  const txnId = randomBytes(12).toString("hex");
  const sent = passed(await matrix("PUT", room(target) + "/send/m.room.message/" + txnId, owner, {
    msgtype: "m.text", body,
  }), "send a fixture message");
  if (target === roomId) positions.set(sent.event_id, positions.size);
  return sent.event_id;
}

async function workspaceSession(name: string, earlier?: number) {
  const actor = await register("m1controlled" + name + suffix);
  const token = randomBytes(24).toString("hex");
  if (earlier === undefined) sessions.set(token, { actor });
  else {
    passed(await matrix("POST", room(roomId) + "/invite", owner, { user_id: actor.user_id }), "invite fixture user");
    passed(await matrix("POST", api + "/join/" + encodeURIComponent(roomId), actor, {}), "join fixture room");
    sessions.set(token, { actor, firstEvent: positions.size - earlier });
  }
  return token;
}

for (let i = 0; i < historySize; i += 1) {
  const boundaryTerm = i < historySize - recentHistorySize || i >= historySize - pageSize ? " boundarycase" : "";
  earlierIds.push(await send(roomId, "earlierhistory sharedhistory " + i + boundaryTerm));
}
const noHistory = await workspaceSession("none", 0);
const recent = await workspaceSession("recent", recentHistorySize);
const full = await workspaceSession("full", historySize);
const outsider = await workspaceSession("outsider");
for (let i = 0; i < 2; i += 1) joinedIds.push(await send(roomId, "sharedhistory after join " + i));
await send(outsideRoomId, "earlierhistory sharedhistory outside this room");

async function canRead(session: Session, target: string) {
  if (target !== roomId || session.firstEvent === undefined) return false;
  const joined = await matrix("GET", api + "/joined_rooms", session.actor);
  return joined.status === 200 && joined.body.joined_rooms.includes(target);
}

async function readPage(firstEvent: number, term: string, from?: string) {
  const hits: Hit[] = [];
  const visited = new Set<string | undefined>();
  for (;;) {
    assert.ok(!visited.has(from), "upstream search cursor repeated");
    assert.ok(visited.size <= positions.size, "upstream search did not terminate");
    visited.add(from);
    const path = api + "/search" + (from ? "?next_batch=" + encodeURIComponent(from) : "");
    // shortcut: one upstream event per page keeps the lookahead cursor simple. Batch and revalidate candidates for production.
    const search = passed(await matrix("POST", path, owner, {
      search_categories: { room_events: { search_term: term, order_by: "recent", filter: { rooms: [roomId], limit: 1 } } },
    }), "search on the private homeserver connection").search_categories.room_events;
    assert.ok(search.results.length <= 1, "homeserver exceeded the fixture page limit");
    const event = search.results[0]?.result;
    if (event?.room_id === roomId) {
      const position = positions.get(event.event_id);
      if (position !== undefined && position >= firstEvent && typeof event.content?.body === "string") {
        if (hits.length === pageSize) return { hits, resumeAt: from };
        hits.push({ eventId: event.event_id, body: event.content.body });
      }
    }
    if (!search.next_batch) return { hits };
    from = search.next_batch;
  }
}

function reply(response: ServerResponse, status: number, value: object) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
}

async function serve(request: IncomingMessage, response: ServerResponse) {
  if (request.method !== "POST" || request.url !== "/chat/search") return reply(response, 404, { error: "Not found" });
  const session = sessions.get(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
  if (!session) return reply(response, 401, { error: "Sign-in required" });
  let body = "";
  for await (const part of request) {
    body += part;
    if (body.length > 2048) return reply(response, 413, { error: "Request too large" });
  }
  let input;
  try { input = JSON.parse(body); }
  catch { return reply(response, 400, { error: "Invalid search" }); }
  const { roomId: target, term, cursor } = input ?? {};
  if (typeof target !== "string" || typeof term !== "string" || !term.trim() || term.length > 100) {
    return reply(response, 400, { error: "Invalid search" });
  }
  const firstEvent = session.firstEvent;
  if (firstEvent === undefined || !await canRead(session, target)) return reply(response, 404, { error: "Not found" });
  let from: string | undefined;
  if (cursor !== undefined) {
    const previous = cursors.get(cursor);
    if (previous?.session !== session || previous.term !== term) return reply(response, 400, { error: "Invalid cursor" });
    from = previous.from;
  }
  const { hits, resumeAt } = await readPage(firstEvent, term, from);
  if (!await canRead(session, target)) return reply(response, 404, { error: "Not found" });
  if (resumeAt === undefined) return reply(response, 200, { hits });
  const nextCursor = randomBytes(24).toString("hex");
  cursors.set(nextCursor, { session, term, from: resumeAt });
  return reply(response, 200, { hits, nextCursor });
}

const ingress = createServer((request, response) => {
  serve(request, response).catch(() => reply(response, 502, { error: "Search failed" }));
});

await new Promise<void>((resolve, reject) => {
  ingress.once("error", reject);
  ingress.listen(0, "127.0.0.1", resolve);
});

try {
  const address = ingress.address();
  assert.ok(address && typeof address !== "string");
  const browserBase = "http://127.0.0.1:" + address.port;
  const query = async (token: string, term = "sharedhistory", cursor?: string, target = roomId, path = "/chat/search") => {
    const response = await fetch(browserBase + path, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: target, term, cursor }), signal: AbortSignal.timeout(12000),
    });
    return { status: response.status, body: await response.json() };
  };
  async function collect(token: string, term: string) {
    const ids: string[] = [];
    const pageLimit = Math.ceil(positions.size / pageSize);
    let pages = 0;
    let next: string | undefined;
    do {
      pages += 1;
      assert.ok(pages <= pageLimit, "workspace search exceeded the fixture page limit");
      const { status, body } = await query(token, term, next);
      assert.equal(status, 200);
      assert.deepEqual(Object.keys(body), body.nextCursor === undefined ? ["hits"] : ["hits", "nextCursor"]);
      assert.ok(body.hits.length <= pageSize);
      for (const hit of body.hits) {
        assert.deepEqual(Object.keys(hit), ["eventId", "body"]);
        assert.ok(!ids.includes(hit.eventId), "paging must not repeat results");
        ids.push(hit.eventId);
      }
      next = body.nextCursor;
      if (next !== undefined) {
        assert.equal(body.hits.length, pageSize);
        assert.match(next, /^[0-9a-f]{48}$/);
      }
      assert.ok(ids.length <= positions.size);
    } while (next);
    return ids;
  }

  const none = await collect(noHistory, "earlierhistory");
  const lastTwenty = await collect(recent, "earlierhistory");
  const all = await collect(full, "earlierhistory");
  assert.deepEqual(none, []);
  assert.deepEqual(lastTwenty, earlierIds.slice(-recentHistorySize).reverse());
  assert.deepEqual(all, earlierIds.slice().reverse());
  for (const [token, earlier] of [[noHistory, none], [recent, lastTwenty], [full, all]] as const) {
    assert.deepEqual(await collect(token, "sharedhistory"), [...joinedIds.slice().reverse(), ...earlier]);
  }
  const hiddenBoundaryIds = earlierIds.slice(0, historySize - recentHistorySize);
  const visibleBoundaryIds = earlierIds.slice(-pageSize);
  assert.deepEqual(await collect(full, "boundarycase"), [...hiddenBoundaryIds, ...visibleBoundaryIds].reverse());
  const exactPage = await query(recent, "boundarycase");
  assert.equal(exactPage.status, 200);
  assert.deepEqual(exactPage.body.hits.map((hit: Hit) => hit.eventId), visibleBoundaryIds.reverse());
  assert.deepEqual(Object.keys(exactPage.body), ["hits"], "hidden matches must leave no cursor after an exactly full page");
  assert.equal((await query(outsider)).status, 404);
  assert.equal((await query(full, "sharedhistory", undefined, outsideRoomId)).status, 404);
  assert.equal((await query("unauthenticated")).status, 401);
  for (const path of [api + "/search", "/_matrix/client/r0/search"]) {
    assert.equal((await query(sessions.get(noHistory)?.actor.access_token, "earlierhistory", undefined, roomId, path)).status, 404);
  }

  const first = await query(recent);
  assert.equal(first.status, 200);
  assert.ok(first.body.nextCursor);
  assert.equal((await query(full, "sharedhistory", first.body.nextCursor)).status, 400);
  assert.equal((await query(recent, "earlierhistory", first.body.nextCursor)).status, 400);
  const revoked = sessions.get(recent);
  assert.ok(revoked);
  passed(await matrix("POST", room(roomId) + "/kick", owner, { user_id: revoked.actor.user_id }), "revoke fixture membership");
  assert.equal((await query(recent, "sharedhistory", first.body.nextCursor)).status, 404);

  console.log(JSON.stringify({
    probe: "controlled-search",
    visiblePreJoin: [none.length, lastTwenty.length, all.length],
    visiblePostJoin: joinedIds.length,
    upstreamCountExposed: false,
    hiddenMatchesProducedCursor: false,
    ingressRawSearchDenied: true,
    unauthorizedRoomDenied: true,
    cursorScopeEnforced: true,
    revokedCursorDenied: true,
    originTransport: privateOrigin ? "unix-socket" : "loopback-http",
    originTcpRefused: privateOrigin,
  }));
} finally {
  await new Promise<void>((resolve, reject) => ingress.close((error) => error ? reject(error) : resolve()));
}
