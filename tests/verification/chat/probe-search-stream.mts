import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { api, matrix, passed, register, room } from "./http.mts";

const encode = encodeURIComponent;
const suffix = randomBytes(4).toString("hex");
const fixtures = new URL("./search-stream-state/", import.meta.url);
const fixture = (name) => new URL(name, fixtures);
const persist = async (name, data) => {
  const temp = fixture(name + ".tmp");
  await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
  await rename(temp, fixture(name));
};
const load = async (name) => JSON.parse(await readFile(fixture(name), "utf8"));

async function createRoom(actor, name) {
  const result = await matrix("POST", api + "/createRoom", actor, {
    name,
    visibility: "private",
    preset: "private_chat",
    initial_state: [{ type: "m.room.history_visibility", state_key: "", content: { history_visibility: "joined" } }],
  });
  return passed(result, "create room").room_id;
}

async function send(actor, roomId, txnId, body) {
  const result = await matrix("PUT", room(roomId) + "/send/m.room.message/" + encode(txnId), actor, {
    msgtype: "m.text",
    body,
  });
  return passed(result, "send a fixture message").event_id;
}

async function search(actor, term, rooms, next) {
  const path = api + "/search" + (next ? "?next_batch=" + encode(next) : "");
  const result = await matrix("POST", path, actor, {
    search_categories: {
      room_events: { search_term: term, order_by: "recent", filter: { limit: 50, ...(rooms && { rooms }) } },
    },
  });
  return result;
}
function hits(result) {
  return passed(result, "Search").search_categories.room_events;
}
const time = (ms) => Number(ms.toFixed(2));

async function searchProbe() {
  const owner = await register("m1searchowner" + suffix);
  const outsider = await register("m1searchoutside" + suffix);
  const term = "workspacefixture" + suffix;
  const rooms = await Promise.all([1, 2, 3].map((i) => createRoom(owner, "Private search " + i)));
  const outsideRoom = await createRoom(outsider, "Private outsider search");
  const documents = [
    "The team reviewed the budget at the end of the meeting.",
    "The release plan includes a review of the project schedule.",
    "The next draft of the proposal is ready for the working group.",
  ];
  const allExpected = new Set();
  const seedStarted = performance.now();
  await Promise.all(rooms.map(async (roomId, roomIndex) => {
    for (let i = 1; i <= 350; i += 1) {
      const eventId = await send(owner, roomId, "item" + roomIndex + "-" + i, documents[roomIndex] + " " + term + " " + i);
      allExpected.add(eventId);
    }
  }));
  const outside = await send(outsider, outsideRoom, "control", "Control conversation " + term);
  const seedMs = performance.now() - seedStarted;
  assert.equal(allExpected.size, 1050);

  const fullStarted = performance.now();
  const seen = new Set();
  const tokens = new Set();
  let next;
  let pages = 0;
  let firstPageMs;
  let reportedCount;
  do {
    const result = hits(await search(owner, term, undefined, next));
    pages += 1;
    if (pages === 1) {
      firstPageMs = performance.now() - fullStarted;
      reportedCount = result.count;
    }
    for (const { result: { room_id, event_id } } of result.results ?? []) {
      assert.ok(rooms.includes(room_id), "search may only return member rooms");
      assert.ok(allExpected.has(event_id), "unexpected fixture event");
      assert.ok(!seen.has(event_id), "pagination returned a duplicate event");
      seen.add(event_id);
    }
    next = result.next_batch;
    if (next) {
      assert.ok(!tokens.has(next), "search cursor repeated");
      tokens.add(next);
    }
    assert.ok(pages <= 100, "search pagination did not terminate");
  } while (next);
  const fullMs = performance.now() - fullStarted;
  assert.deepEqual(seen, allExpected, "all expected messages must be searchable");
  const outsideHits = hits(await search(outsider, term));
  assert.deepEqual(outsideHits.results.map((hit) => hit.result.event_id), [outside]);
  const explicit = await search(outsider, term, [rooms[0]]);
  if (explicit.status === 200) assert.equal(hits(explicit).results?.length ?? 0, 0);
  else assert.ok([403, 404].includes(explicit.status), "unexpected unauthorized search status " + explicit.status);
  const timings = [];
  for (let i = 0; i < 20; i += 1) {
    const started = performance.now();
    const result = hits(await search(owner, term));
    timings.push(performance.now() - started);
    assert.equal(result.results.length, 50, "expected a full first page");
  }
  timings.sort((a, b) => a - b);
  console.log(JSON.stringify({
    probe: "search",
    count: seen.size,
    rooms: new Set(rooms).size,
    pages,
    totalIndexed: allExpected.size + 1,
    reportedCount,
    outsiderHits: outsideHits.results.length,
    outsiderFilteredStatus: explicit.status,
    seedMs: time(seedMs),
    firstPageMs: time(firstPageMs),
    allPagesMs: time(fullMs),
    p50FirstPageMs: time(timings[9]),
    p95FirstPageMs: time(timings[18]),
    samples: timings.length,
  }));
}

async function sync(actor, since) {
  return passed(await matrix("GET", api + "/sync?timeout=0" + (since ? "&since=" + encode(since) : ""), actor), "incremental sync");
}
async function prepareStream() {
  await mkdir(fixtures, { recursive: true });
  const sender = await register("m1searchsender" + suffix);
  const watcher = await register("m1searchwatcher" + suffix);
  const roomId = await createRoom(sender, "Private event replay");
  passed(await matrix("POST", room(roomId) + "/invite", sender, { user_id: watcher.user_id }), "invite watcher");
  passed(await matrix("POST", room(roomId) + "/join", watcher, {}), "join as watcher");
  const initial = await sync(watcher);
  assert.ok(initial.next_batch);
  const event = await send(sender, roomId, "probe-replay", "Synthetic durable effects");
  await persist("fixture.json", { watcher, roomId, event, cursor: initial.next_batch });
  await persist("effects.json", {});
}
async function consumeStream(interrupted) {
  const { watcher, roomId, event, cursor } = await load("fixture.json");
  const response = await sync(watcher, cursor);
  assert.ok(response.next_batch !== cursor);
  const events = response.rooms.join[roomId].timeline.events;
  assert.deepEqual(events.filter((item) => item.type === "m.room.message").map((item) => item.event_id), [event]);
  const effects = await load("effects.json");
  const alreadyHandled = Object.hasOwn(effects, event);
  if (!alreadyHandled) {
    // In this fixture, one persistent record represents the two downstream effects.
    effects[event] = { audit: 1, notification: 1 };
    await persist("effects.json", effects);
  }
  if (interrupted) {
    assert.equal(alreadyHandled, false);
    console.log(JSON.stringify({ probe: "stream-stage", recordWritten: true, checkpointWritten: false }));
    return;
  }

  // A new process reads the original cursor and sees the same stable event ID.
  assert.equal(alreadyHandled, true);
  assert.equal(Object.keys(effects).length, 1);
  assert.deepEqual(effects[event], { audit: 1, notification: 1 });
  await persist("checkpoint.json", { cursor: response.next_batch });
  const after = await sync(watcher, (await load("checkpoint.json")).cursor);
  const later = after.rooms?.join?.[roomId]?.timeline?.events ?? [];
  assert.ok(!later.some((item) => item.event_id === event));
  console.log(JSON.stringify({ probe: "stream-resume", replayed: 1, auditRecords: 1, notificationRecords: 1, duplicatesAfterCheckpoint: 0 }));
}

await ({ search: searchProbe, prepare: prepareStream, stage: () => consumeStream(true), resume: () => consumeStream(false) })[process.argv[2]]();
