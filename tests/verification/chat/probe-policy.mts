import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { admin, api, fixtureCredential, matrix, passed, room } from "./http.mts";

const owner = await admin();
const prefix = "m1auth" + randomBytes(3).toString("hex");
const key = fixtureCredential("M1_PROBE_JWT_KEY");
const call = async (method, path, actor, body) => passed(await matrix(method, path, actor, body), method + " " + path);
const encode = encodeURIComponent;
const sign = (sub, claims = {}) => {
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const message = b64({ alg: "HS256", typ: "JWT" }) + "." + b64({
    sub, iss: "m1-workspace", aud: "m1-chat", exp: Math.floor(Date.now() / 1000) + 90, ...claims,
  });
  return message + "." + createHmac("sha256", key).update(message).digest("base64url");
};
const login = (sub, device_id, claims) => matrix("POST", api + "/login", null,
  { type: "org.matrix.login.jwt", token: sign(sub, claims), device_id });
const user = async (suffix, device) => passed(await login(prefix + suffix, device), "fixture login " + suffix);
const member = await user("member", "MEMBER1");
const member2 = await user("member", "MEMBER2");
assert.equal(member.user_id, member2.user_id);
assert.ok(member.access_token !== member2.access_token, "each device gets a distinct session");
assert.equal((await login(prefix + "member", "BAD", { aud: "wrong" })).status, 403);
assert.equal((await login(prefix + "member", "BAD", { exp: 1 })).status, 403);

const group = async (actor) => (await call("POST", api + "/createRoom", actor, {
  preset: "private_chat", visibility: "private",
  initial_state: [{ type: "m.room.history_visibility", state_key: "", content: { history_visibility: "joined" } }],
  power_level_content_override: { invite: 50, kick: 50, state_default: 50 },
})).room_id;
const id = await group(owner);
const outside = await user("outside", "OUTSIDE");
const guest = await user("guest", "GUEST1");
const last = await user("last", "LAST1");
const all = await user("all", "ALL1");
const target = room(id);
const send = (body, txn) => call("PUT", target + "/send/m.room.message/" + txn, owner, { msgtype: "m.text", body });
const find = (text, actor) => call("POST", api + "/user_directory/search", actor, { search_term: text, limit: 20 });
const enter = async (actor) => {
  await call("POST", target + "/invite", owner, { user_id: actor.user_id });
  await call("POST", api + "/join/" + encode(id), actor, {});
};
const openingEvents = [];
for (let index = 0; index < 25; index++) openingEvents.push((await send("History event " + index, "history-" + index)).event_id);
for (const actor of [member, guest, last, all]) await enter(actor);
const current = await send("After joins", "after-joins");
const directHistory = async (actor) => {
  const chunk = (await call("GET", target + "/messages?dir=b&limit=100", actor)).chunk;
  return chunk.filter(({ type }) => type === "m.room.message").map(({ event_id }) => event_id);
};
for (const actor of [member, guest, last, all]) assert.deepEqual(await directHistory(actor), [current.event_id]);
const archive = new Map([[guest.user_id, 0], [last.user_id, 20], [all.user_id, 25]]);
const earlierHistory = async (actor) => {
  const identity = (await call("GET", api + "/account/whoami", actor)).user_id;
  const { joined_rooms } = await call("GET", api + "/joined_rooms", actor);
  if (!joined_rooms.includes(id) || !archive.has(identity)) return [];
  const count = archive.get(identity);
  if (count === 0) return [];
  const events = await directHistory(owner);
  return events.filter((event) => openingEvents.slice(-count).includes(event)).reverse();
};
for (const [suffix, actor, count] of [["guest", guest, 0], ["last", last, 20], ["all", all, 25]]) {
  assert.equal((await earlierHistory(actor)).length, count);
  const second = await user(suffix, suffix.toUpperCase() + "2");
  assert.deepEqual(await earlierHistory(second), (await earlierHistory(actor)));
  assert.deepEqual(await directHistory(second), [current.event_id]);
}
assert.deepEqual(await earlierHistory(outside), []);
const search = await call("POST", api + "/search", guest, { search_categories: { room_events: { search_term: "history", filter: { rooms: [id] } } } });
const historySearch = search.search_categories.room_events;
assert.equal(historySearch.results.length, 0);
console.log("late_history", JSON.stringify({ directPreJoin: 0, grantedOnBothDevices: [0, 20, 25], directSearchResults: historySearch.results.length, directSearchCount: historySearch.count }));
const invites = await matrix("POST", target + "/invite", guest, { user_id: outside.user_id });
const kicks = await matrix("POST", target + "/kick", guest, { user_id: member.user_id });
const rename = await matrix("PUT", target + "/state/m.room.name", guest, { name: "Forbidden change" });
for (const operation of [invites, kicks, rename]) assert.equal(operation.status, 403);
const matches = (await find(prefix + "outside", guest)).results;
assert(!matches.some(({ user_id }) => user_id === outside.user_id));
const profile = await matrix("GET", api + "/profile/" + encode(outside.user_id), guest);
console.log("guest_checks", JSON.stringify({ invite: invites.status, kick: kicks.status, rename: rename.status, outsideDirectoryHits: matches.length, outsideProfile: profile.status }));

const devices = "/_synapse/admin/v2/users/" + encode(member.user_id) + "/devices";
const native = await matrix("PUT", "/_synapse/admin/v1/suspend/" + encode(member.user_id), owner, { suspend: true });
const nativeSync = await matrix("GET", api + "/sync", member);
console.log("native_suspend", JSON.stringify({ status: native.status, sync: nativeSync.status }));
const since = nativeSync.body.next_batch;
const pending = since ? Promise.all([member, member2].map((session) => matrix("GET", api + "/sync?timeout=3000&since=" + encode(since), session))) : Promise.resolve([]);
await new Promise((resolve) => setTimeout(resolve, 100));
const revokedAt = performance.now();
const kick = await matrix("POST", target + "/kick", owner, { user_id: member.user_id });
assert.equal(kick.status, 200);
const seenAfter = await send("After removal", "after-removal");
const direct = await matrix("GET", target + "/event/" + encode(seenAfter.event_id), member);
assert([403, 404].includes(direct.status));
const cutOffMs = Math.round(performance.now() - revokedAt);
const list = await matrix("GET", devices, owner);
let revoke = [];
if (list.status === 200) {
  revoke = await Promise.all(list.body.devices.map(({ device_id }) => matrix("DELETE", devices + "/" + encode(device_id), owner)));
}
const expired = await Promise.all([member, member2].map((session) => matrix("GET", api + "/account/whoami", session)));
const observed = await pending;
assert(observed.every(({ body }) => !JSON.stringify(body).includes(seenAfter.event_id)));
assert.deepEqual(expired.map(({ status }) => status), [401, 401]);
console.log("revoke", JSON.stringify({ cutOffMs, directRead: direct.status, preexistingSyncsReceivedNewEvent: false, devices: list.status, deletions: revoke.map(({ status }) => status), whoami: expired.map(({ status }) => status), elapsedForTwoSessionsMs: Math.round(performance.now() - revokedAt) }));
await writeFile(new URL("./restore-fixture.json", import.meta.url), JSON.stringify({ roomId: id, eventId: current.event_id, body: "After joins", grantSetSize: archive.size }), { mode: 0o600 });
