// A stand-in Matrix homeserver for the tests of Chat (modules/chat), where Tuwunel cannot run: what
// tests/support/matrix.mjs starts when it cannot fetch and start the pinned Tuwunel release. It speaks the part of the
// Matrix Client-Server API (https://spec.matrix.org/v1.11/client-server-api/) the workspace's Matrix provider uses, as
// a homeserver configured like the one decision 0039 describes: JWT login only, registration closed, federation off,
// rooms by invitation, history visible to members from when they joined.
//
//   GET  /_matrix/client/versions, /_matrix/federation/v1/version
//   POST /_matrix/client/v3/login                  org.matrix.login.jwt (HS256), the user made at first login
//   GET  /_matrix/client/v3/account/whoami          POST /logout, /logout/all
//   POST /_matrix/client/v3/createRoom              POST /rooms/{room}/invite, /join, /leave, /kick, POST /join/{room}
//   PUT  /_matrix/client/v3/rooms/{room}/state/{type}/{key}       GET the same, GET /rooms/{room}/state
//   PUT  /_matrix/client/v3/rooms/{room}/send/{type}/{txn}        once per device and transaction id
//   PUT  /_matrix/client/v3/rooms/{room}/redact/{event}/{txn}
//   GET  /_matrix/client/v3/rooms/{room}/event/{event}, /messages, /joined_members; GET /joined_rooms
//   GET  /_matrix/client/v1/rooms/{room}/relations/{event}[/{rel}]
//   POST /_matrix/client/v3/search                  room events, by words, newest first
//   GET  /_matrix/client/v3/sync                    long polls; timelines after `since`
//   PUT  /_matrix/client/v3/profile/{user}/displayname
//   POST /_matrix/media/v3/upload                   the body as it is, answered with its mxc:// address
//   GET  /_matrix/client/v1/media/download/{server}/{id}          with a token only, as Matrix 1.11 asks
//
// It is strict where the provider could go wrong: who may do what by power level and membership, what a member may
// read by history visibility, the same transaction id answered with the same event. It is not for any other use.
// In a test's own process, createHomeserver({ beforeSend }) is awaited before each event is sent.
// Settings: PORT, MATRIX_SERVER_NAME, MATRIX_JWT_KEY, MATRIX_JWT_ISSUER, MATRIX_JWT_AUDIENCE, MATRIX_DATA (a file
// the state is kept in across restarts).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function createHomeserver(options = {}) {
  const serverName = options.serverName ?? "chat.test";
  const key = options.jwtKey ?? "";
  const issuer = options.jwtIssuer;
  const audience = options.jwtAudience;
  const dataFile = options.data;

  /** Everything the server keeps. Events are in one stream across rooms, numbered from 1. */
  let state = { stream: 0, users: {}, tokens: {}, rooms: {}, transactions: {}, media: {} };
  if (dataFile) {
    try { state = JSON.parse(readFileSync(dataFile, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  // A state file written before the stand-in kept media.
  state.media ??= {};
  /** The most one upload may hold, as Tuwunel's max_request_size is unless set: 20 MiB. */
  const MAX_UPLOAD = 20 * 1024 * 1024;
  let saving;
  function changed() {
    wake();
    if (!dataFile || saving) return;
    saving = setTimeout(() => {
      saving = undefined;
      mkdirSync(dirname(dataFile), { recursive: true });
      writeFileSync(`${dataFile}.part`, JSON.stringify(state));
      renameSync(`${dataFile}.part`, dataFile);
    }, 20);
  }

  // Long polls waiting for something new.
  const waiting = new Set();
  function wake() {
    for (const resolve of [...waiting]) resolve();
    waiting.clear();
  }

  class MatrixError extends Error {
    constructor(status, errcode, error, extra = {}) {
      super(error);
      this.status = status;
      this.errcode = errcode;
      this.extra = extra;
    }
  }
  const forbidden = (error) => new MatrixError(403, "M_FORBIDDEN", error);
  const notFound = (error = "Event not found.") => new MatrixError(404, "M_NOT_FOUND", error);
  const bad = (error) => new MatrixError(400, "M_BAD_JSON", error);
  const id = (sigil) => `${sigil}${randomBytes(12).toString("base64url")}`;

  function verifyJwt(token) {
    const parts = String(token ?? "").split(".");
    if (parts.length !== 3 || !key) throw forbidden("Invalid JWT.");
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    if (header.alg !== "HS256") throw forbidden("Invalid JWT algorithm.");
    const expected = createHmac("sha256", key).update(`${parts[0]}.${parts[1]}`).digest();
    const given = Buffer.from(parts[2], "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw forbidden("Invalid JWT signature.");
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    if (issuer && claims.iss !== issuer) throw forbidden("Invalid JWT issuer.");
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (audience && !audiences.includes(audience)) throw forbidden("Invalid JWT audience.");
    if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now()) throw forbidden("JWT expired.");
    if (typeof claims.sub !== "string" || !/^[a-z0-9._=\-/]+$/.test(claims.sub)) throw forbidden("Invalid JWT subject.");
    return claims;
  }

  function login(body) {
    if (body.type !== "org.matrix.login.jwt") throw new MatrixError(400, "M_UNKNOWN", "Only JWT login is enabled here.");
    const claims = verifyJwt(body.token);
    const user = `@${claims.sub}:${serverName}`;
    state.users[user] ??= { devices: {}, displayname: claims.sub };
    const device = body.device_id ?? id("").toUpperCase().slice(0, 10);
    // A device that logs in again gets a new token, and its old one ends.
    const old = state.users[user].devices[device];
    if (old) delete state.tokens[old];
    const token = `syt_${randomBytes(24).toString("base64url")}`;
    state.users[user].devices[device] = token;
    state.tokens[token] = { user, device };
    changed();
    return { user_id: user, access_token: token, device_id: device, home_server: serverName };
  }

  function who(request) {
    const header = request.headers.authorization ?? "";
    const token = /^Bearer (.+)$/.exec(header)?.[1] ?? new URL(request.url, "http://x").searchParams.get("access_token");
    if (!token) throw new MatrixError(401, "M_MISSING_TOKEN", "Missing access token.");
    const found = state.tokens[token];
    if (!found) throw new MatrixError(401, "M_UNKNOWN_TOKEN", "Unknown access token.", { soft_logout: false });
    return { ...found, token };
  }

  const room = (roomId) => {
    const found = state.rooms[roomId];
    if (!found) throw forbidden("You are not in this room.");
    return found;
  };
  const stateKey = (type, key) => `${type}\u0000${key}`;
  const current = (target, type, key = "") => target.state[stateKey(type, key)];
  const membershipOf = (target, user) => current(target, "m.room.member", user)?.content.membership ?? "leave";
  const powerLevels = (target) => current(target, "m.room.power_levels")?.content ?? {};
  const levelOf = (target, user) => {
    const levels = powerLevels(target);
    return levels.users?.[user] ?? levels.users_default ?? 0;
  };
  const needed = (target, action) => {
    const levels = powerLevels(target);
    const defaults = { invite: 0, kick: 50, ban: 50, redact: 50 };
    return levels[action] ?? defaults[action];
  };
  const neededFor = (target, type, isState) => {
    const levels = powerLevels(target);
    return levels.events?.[type] ?? (isState ? levels.state_default ?? 50 : levels.events_default ?? 0);
  };
  /** Whether a user was a member when an event happened: what history visibility `joined` lets them read. */
  function visibleTo(target, user, event) {
    const visibility = current(target, "m.room.history_visibility")?.content.history_visibility ?? "shared";
    const history = target.memberships[user] ?? [];
    // Membership as it was at the event.
    let at = "leave";
    for (const change of history) if (change.stream <= event.stream) at = change.membership;
    if (at === "join") return true;
    if (visibility === "world_readable") return true;
    if (visibility === "shared") return history.some((change) => change.membership === "join") && membershipOf(target, user) === "join";
    if (visibility === "invited") return at === "invite";
    return false;
  }

  function append(target, sender, type, content, extra = {}) {
    const event = {
      event_id: id("$"), type, sender, room_id: target.id, content, origin_server_ts: Date.now(), stream: ++state.stream, unsigned: {}, ...extra,
    };
    target.events.push(event);
    if (event.state_key !== undefined) {
      target.state[stateKey(type, event.state_key)] = event;
      if (type === "m.room.member") (target.memberships[event.state_key] ??= []).push({ stream: event.stream, membership: content.membership });
    }
    changed();
    return event;
  }
  const setState = (target, sender, type, key, content) => append(target, sender, type, content, { state_key: key });

  function requireJoined(target, user) {
    if (membershipOf(target, user) !== "join") throw forbidden("You are not joined to this room.");
  }

  function createRoom(user, body) {
    const roomId = `!${randomBytes(12).toString("base64url")}:${serverName}`;
    const target = { id: roomId, events: [], state: {}, memberships: {} };
    state.rooms[roomId] = target;
    setState(target, user, "m.room.create", "", { creator: user, room_version: "11", ...(body.creation_content ?? {}) });
    setState(target, user, "m.room.member", user, { membership: "join" });
    const levels = {
      users: { [user]: 100 }, users_default: 0, events: {}, events_default: 0, state_default: 50, ban: 50, kick: 50, redact: 50, invite: 0,
      ...(body.power_level_content_override ?? {}),
    };
    levels.users = { [user]: 100, ...(body.power_level_content_override?.users ?? {}) };
    setState(target, user, "m.room.power_levels", "", levels);
    const preset = body.preset ?? (body.visibility === "public" ? "public_chat" : "private_chat");
    setState(target, user, "m.room.join_rules", "", { join_rule: preset === "public_chat" ? "public" : "invite" });
    setState(target, user, "m.room.history_visibility", "", { history_visibility: "shared" });
    setState(target, user, "m.room.guest_access", "", { guest_access: "forbidden" });
    for (const event of body.initial_state ?? []) setState(target, user, event.type, event.state_key ?? "", event.content);
    if (body.name) setState(target, user, "m.room.name", "", { name: body.name });
    if (body.topic) setState(target, user, "m.room.topic", "", { topic: body.topic });
    for (const invited of body.invite ?? []) setState(target, user, "m.room.member", invited, { membership: "invite" });
    return { room_id: roomId };
  }

  /** Whether a value holds a number that is not an integer: canonical JSON has none, and a homeserver refuses the event. */
  const fraction = (value) => typeof value === "number" ? !Number.isInteger(value)
    : value !== null && typeof value === "object" ? Object.values(value).some(fraction) : false;

  function sendEvent(caller, roomId, type, txn, content) {
    const target = room(roomId);
    if (fraction(content)) throw bad("Failed to convert PDU to canonical JSON: float cannot be serialized as canonical JSON");
    const remembered = `${caller.user}\u0000${caller.device}\u0000${roomId}\u0000${txn}`;
    if (state.transactions[remembered]) return { event_id: state.transactions[remembered] };
    requireJoined(target, caller.user);
    if (levelOf(target, caller.user) < neededFor(target, type, false)) throw forbidden("You do not have permission to send this event.");
    const event = append(target, caller.user, type, content, { unsigned: { transaction_id: txn } });
    state.transactions[remembered] = event.event_id;
    return { event_id: event.event_id };
  }

  // What a redaction keeps of an event (room version 11).
  const keptKeys = { "m.room.member": ["membership"], "m.room.create": ["creator"], "m.room.join_rules": ["join_rule"], "m.room.history_visibility": ["history_visibility"],
    "m.room.power_levels": ["ban", "events", "events_default", "kick", "redact", "state_default", "users", "users_default", "invite"] };
  function redact(caller, roomId, eventId, txn, body) {
    const target = room(roomId);
    requireJoined(target, caller.user);
    const original = target.events.find((event) => event.event_id === eventId);
    if (!original) throw notFound();
    if (original.sender !== caller.user && levelOf(target, caller.user) < needed(target, "redact")) throw forbidden("You do not have permission to redact this event.");
    const remembered = `${caller.user}\u0000${caller.device}\u0000${roomId}\u0000redact\u0000${txn}`;
    if (state.transactions[remembered]) return { event_id: state.transactions[remembered] };
    const event = append(target, caller.user, "m.room.redaction", { ...(body.reason ? { reason: body.reason } : {}), redacts: eventId }, { redacts: eventId });
    const keep = keptKeys[original.type] ?? [];
    original.content = Object.fromEntries(Object.entries(original.content).filter(([name]) => keep.includes(name)));
    original.unsigned = { ...original.unsigned, redacted_because: client(event) };
    state.transactions[remembered] = event.event_id;
    return { event_id: event.event_id };
  }

  /** An event as clients are sent it. */
  const client = (event) => {
    const { stream: _stream, ...rest } = event;
    return rest;
  };
  const visible = (target, user, events) => events.filter((event) => visibleTo(target, user, event));

  function messages(caller, roomId, query) {
    const target = room(roomId);
    if (!target.memberships[caller.user]) throw forbidden("You are not in this room.");
    const dir = query.get("dir") ?? "b";
    const limit = Math.min(Number(query.get("limit") ?? 10), 1000);
    const from = query.get("from");
    const at = from ? Number(from.slice(1)) : dir === "b" ? Number.MAX_SAFE_INTEGER : 0;
    const filter = query.get("filter") ? JSON.parse(query.get("filter")) : {};
    const typeOk = (event) => (!filter.types || filter.types.includes(event.type)) && !(filter.not_types ?? []).includes(event.type);
    const ordered = dir === "b" ? [...target.events].reverse().filter((event) => event.stream < at) : target.events.filter((event) => event.stream >= at);
    const chunk = [];
    let last;
    for (const event of ordered) {
      if (chunk.length >= limit) break;
      last = event;
      if (typeOk(event) && visibleTo(target, caller.user, event)) chunk.push(event);
    }
    const end = last && ordered.indexOf(last) < ordered.length - 1 ? `s${dir === "b" ? last.stream : last.stream + 1}` : undefined;
    return { chunk: chunk.map(client), start: from ?? `s${at}`, ...(end ? { end } : {}) };
  }

  function relations(caller, roomId, eventId, relType) {
    const target = room(roomId);
    if (!target.memberships[caller.user]) throw forbidden("You are not in this room.");
    const chunk = target.events.filter((event) => event.content["m.relates_to"]?.event_id === eventId
      && (!relType || event.content["m.relates_to"].rel_type === relType) && visibleTo(target, caller.user, event)).reverse();
    return { chunk: chunk.map(client) };
  }

  function search(caller, body, nextBatch) {
    const room_events = body.search_categories?.room_events;
    if (!room_events) throw bad("Only room events can be searched here.");
    const words = String(room_events.search_term ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const rooms = room_events.filter?.rooms;
    const limit = Math.min(room_events.filter?.limit ?? 10, 100);
    const hits = [];
    for (const target of Object.values(state.rooms)) {
      if (rooms && !rooms.includes(target.id)) continue;
      if (membershipOf(target, caller.user) !== "join") continue;
      for (const event of target.events) {
        if (event.type !== "m.room.message" || typeof event.content.body !== "string") continue;
        const text = event.content.body.toLowerCase();
        if (words.length && words.every((word) => text.includes(word)) && visibleTo(target, caller.user, event)) hits.push(event);
      }
    }
    hits.sort((left, right) => right.stream - left.stream);
    const offset = nextBatch ? Number(nextBatch) : 0;
    const page = hits.slice(offset, offset + limit);
    return {
      search_categories: {
        room_events: {
          count: hits.length, results: page.map((event) => ({ rank: 1, result: client(event) })),
          ...(offset + limit < hits.length ? { next_batch: String(offset + limit) } : {}),
        },
      },
    };
  }

  async function sync(caller, query, signal) {
    const since = query.get("since") ? Number(query.get("since").slice(1)) : 0;
    const timeout = Math.min(Number(query.get("timeout") ?? 0), 30_000);
    const filter = query.get("filter") ? JSON.parse(query.get("filter")) : {};
    const limit = filter.room?.timeline?.limit ?? 20;
    const collect = () => {
      const join = {};
      const leave = {};
      const invite = {};
      for (const target of Object.values(state.rooms)) {
        const membership = membershipOf(target, caller.user);
        const fresh = target.events.filter((event) => event.stream > since);
        if (membership === "invite" && fresh.some((event) => event.type === "m.room.member" && event.state_key === caller.user)) {
          invite[target.id] = { invite_state: { events: Object.values(target.state).map(client) } };
          continue;
        }
        const seen = visible(target, caller.user, fresh);
        if (!seen.length) continue;
        const shown = since ? seen.slice(-limit) : limit === 0 ? [] : seen.slice(-limit);
        const entry = {
          timeline: { events: shown.map(client), limited: shown.length < seen.length, prev_batch: `s${shown[0]?.stream ?? state.stream}` },
          state: { events: since ? [] : Object.values(target.state).map(client) }, ephemeral: { events: [] }, account_data: { events: [] },
          unread_notifications: { notification_count: 0, highlight_count: 0 },
        };
        if (membership === "join") join[target.id] = entry;
        else if (since) leave[target.id] = entry;
      }
      return { join, leave, invite };
    };
    let rooms = collect();
    const empty = () => !Object.keys(rooms.join).length && !Object.keys(rooms.leave).length && !Object.keys(rooms.invite).length;
    if (since && empty() && timeout > 0) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); waiting.delete(done); resolve(); };
        const timer = setTimeout(done, timeout);
        waiting.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
      rooms = collect();
    }
    return { next_batch: `s${state.stream}`, rooms, account_data: { events: [] }, presence: { events: [] }, to_device: { events: [] } };
  }

  async function handle(request, url, body, signal) {
    const path = url.pathname;
    const method = request.method;
    const match = (pattern) => pattern.exec(path)?.slice(1).map(decodeURIComponent);
    if (path === "/_matrix/client/versions") return { versions: ["v1.1", "v1.2", "v1.3", "v1.4", "v1.5", "v1.6", "v1.7", "v1.8", "v1.9", "v1.10", "v1.11"], unstable_features: {} };
    if (path === "/_matrix/federation/v1/version") return { server: { name: "Open Workspace Matrix stand-in", version: "1.0.0" } };
    const v3 = "/_matrix/client/v3";
    if (path === `${v3}/login`) return method === "GET" ? { flows: [{ type: "org.matrix.login.jwt" }] } : login(body);
    if (path === `${v3}/register`) throw forbidden("Registration has been disabled.");
    const caller = who(request);
    if (path === `${v3}/account/whoami`) return { user_id: caller.user, device_id: caller.device };
    if (path === `${v3}/logout`) {
      delete state.tokens[caller.token];
      delete state.users[caller.user].devices[caller.device];
      changed();
      return {};
    }
    if (path === `${v3}/logout/all`) {
      for (const token of Object.values(state.users[caller.user].devices)) delete state.tokens[token];
      state.users[caller.user].devices = {};
      changed();
      return {};
    }
    if (path === `${v3}/createRoom` && method === "POST") return createRoom(caller.user, body);
    if (path === `${v3}/joined_rooms`) return { joined_rooms: Object.values(state.rooms).filter((target) => membershipOf(target, caller.user) === "join").map((target) => target.id) };
    if (path === `${v3}/sync`) return sync(caller, url.searchParams, signal);
    if (path === `${v3}/search` && method === "POST") return search(caller, body, url.searchParams.get("next_batch"));
    let found;
    if ((found = match(/^\/_matrix\/client\/v3\/profile\/([^/]+)\/displayname$/))) {
      const [user] = found;
      if (method === "PUT") {
        if (user !== caller.user) throw forbidden("You may only change your own name.");
        state.users[user].displayname = body.displayname;
        changed();
        return {};
      }
      return { displayname: state.users[user]?.displayname };
    }
    if ((found = match(/^\/_matrix\/client\/v3\/join\/([^/]+)$/)) || (found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/join$/))) {
      const target = room(found[0]);
      const membership = membershipOf(target, caller.user);
      if (membership === "join") return { room_id: target.id };
      if (membership !== "invite" && current(target, "m.room.join_rules")?.content.join_rule !== "public") throw forbidden("You are not invited to this room.");
      setState(target, caller.user, "m.room.member", caller.user, { membership: "join" });
      return { room_id: target.id };
    }
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/(invite|kick|leave)$/)) && method === "POST") {
      const [roomId, action] = found;
      const target = room(roomId);
      if (action === "leave") {
        if (membershipOf(target, caller.user) === "leave") return {};
        setState(target, caller.user, "m.room.member", caller.user, { membership: "leave" });
        return {};
      }
      requireJoined(target, caller.user);
      const user = body.user_id;
      if (action === "invite") {
        if (levelOf(target, caller.user) < needed(target, "invite")) throw forbidden("You do not have permission to invite.");
        const membership = membershipOf(target, user);
        if (membership === "join" || membership === "invite") return {};
        setState(target, caller.user, "m.room.member", user, { membership: "invite" });
        return {};
      }
      if (levelOf(target, caller.user) < needed(target, "kick") || levelOf(target, caller.user) <= levelOf(target, user)) throw forbidden("You do not have permission to kick.");
      if (membershipOf(target, user) === "leave") return {};
      setState(target, caller.user, "m.room.member", user, { membership: "leave", ...(body.reason ? { reason: body.reason } : {}) });
      return {};
    }
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/([^/]+)(?:\/([^/]*))?$/))) {
      const [roomId, type, key = ""] = found;
      const target = room(roomId);
      if (method === "PUT") {
        requireJoined(target, caller.user);
        if (levelOf(target, caller.user) < neededFor(target, type, true)) throw forbidden("You do not have permission to change the room's state.");
        if (type === "m.room.power_levels") {
          // Nobody gives more than they have, or changes someone at or above them.
          const mine = levelOf(target, caller.user);
          const before = powerLevels(target).users ?? {};
          for (const [user, level] of Object.entries({ ...before, ...(body.users ?? {}) })) {
            const changing = (before[user] ?? 0) !== (body.users?.[user] ?? 0);
            if (changing && user !== caller.user && ((body.users?.[user] ?? 0) > mine || (before[user] ?? 0) >= mine)) throw forbidden("You cannot change that power level.");
            void level;
          }
        }
        return { event_id: setState(target, caller.user, type, key, body).event_id };
      }
      if (membershipOf(target, caller.user) !== "join") throw forbidden("You are not joined to this room.");
      const event = current(target, type, key);
      if (!event) throw notFound("Event not found.");
      return event.content;
    }
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state$/))) {
      const target = room(found[0]);
      requireJoined(target, caller.user);
      return Object.values(target.state).map(client);
    }
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/send\/([^/]+)\/([^/]+)$/)) && method === "PUT") {
      // A test may hold a send back while something else happens, as a slow homeserver would.
      await options.beforeSend?.({ room: found[0], type: found[1], content: body });
      return sendEvent(caller, found[0], found[1], found[2], body);
    }
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/redact\/([^/]+)\/([^/]+)$/)) && method === "PUT") {
      return redact(caller, found[0], found[1], found[2], body);
    }
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/event\/([^/]+)$/))) {
      const target = room(found[0]);
      const event = target.events.find((each) => each.event_id === found[1]);
      if (!event || !visibleTo(target, caller.user, event)) throw notFound();
      return client(event);
    }
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/messages$/))) return messages(caller, found[0], url.searchParams);
    if ((found = match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/joined_members$/))) {
      const target = room(found[0]);
      requireJoined(target, caller.user);
      const joined = Object.keys(target.memberships).filter((user) => membershipOf(target, user) === "join");
      return { joined: Object.fromEntries(joined.map((user) => [user, { display_name: state.users[user]?.displayname ?? null }])) };
    }
    if ((found = match(/^\/_matrix\/client\/v1\/rooms\/([^/]+)\/relations\/([^/]+)(?:\/([^/]+))?(?:\/[^/]+)?$/))) {
      return relations(caller, found[0], found[1], found[2]);
    }
    throw new MatrixError(404, "M_UNRECOGNIZED", "Unrecognized request.");
  }

  /** Media: the one place where a body, or an answer, is bytes and not JSON. Answers whether the request was one. */
  function media(request, url, bytes, response) {
    const fail = (error) => { throw error; };
    if (url.pathname === "/_matrix/media/v3/upload" && request.method === "POST") {
      const caller = who(request);
      if (!bytes.byteLength) fail(bad("An upload needs a body."));
      if (bytes.byteLength > MAX_UPLOAD) fail(new MatrixError(413, "M_TOO_LARGE", "The upload is larger than this server takes."));
      const mediaId = randomBytes(18).toString("base64url");
      state.media[mediaId] = { type: String(request.headers["content-type"] ?? "application/octet-stream"), by: caller.user, data: bytes.toString("base64") };
      changed();
      response.writeHead(200, { "Content-Type": "application/json", Server: "matrix-stand-in" }).end(JSON.stringify({ content_uri: `mxc://${serverName}/${mediaId}` }));
      return true;
    }
    const found = /^\/_matrix\/client\/v1\/media\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (found && request.method === "GET") {
      who(request);
      const kept = decodeURIComponent(found[1]) === serverName ? state.media[decodeURIComponent(found[2])] : undefined;
      if (!kept) fail(notFound("Media not found."));
      response.writeHead(200, { "Content-Type": kept.type, "Cache-Control": "no-store", Server: "matrix-stand-in" }).end(Buffer.from(kept.data, "base64"));
      return true;
    }
    // Media without a token is no longer served (Matrix 1.11): the earlier address answers as a homeserver that froze it does.
    if (/^\/_matrix\/media\/v3\/download\//.test(url.pathname)) fail(notFound("Media is served to signed-in clients only."));
    return false;
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://stand-in");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    const send = (status, body) => {
      if (response.writableEnded) return;
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", Server: "matrix-stand-in" }).end(JSON.stringify(body));
    };
    try {
      if (media(request, url, bytes, response)) return;
      const text = bytes.toString("utf8");
      const body = text ? JSON.parse(text) : {};
      send(200, await handle(request, url, body, abort.signal));
    } catch (error) {
      if (error instanceof MatrixError) return send(error.status, { errcode: error.errcode, error: error.message, ...error.extra });
      if (error instanceof SyntaxError) return send(400, { errcode: "M_NOT_JSON", error: "The body is not JSON." });
      send(500, { errcode: "M_UNKNOWN", error: String(error?.message ?? error) });
    }
  });
  return {
    server,
    listen: (port, host = "127.0.0.1") => new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port))),
    close: () => new Promise((resolve) => { wake(); server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

// Run as a program: `node tests/support/matrix-homeserver.mjs`.
// Compared as file paths: a file URL is not `file://` plus the path on Windows, where this never matched and the
// stand-in ended before it listened.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const homeserver = createHomeserver({
    serverName: process.env.MATRIX_SERVER_NAME, jwtKey: process.env.MATRIX_JWT_KEY, jwtIssuer: process.env.MATRIX_JWT_ISSUER,
    jwtAudience: process.env.MATRIX_JWT_AUDIENCE, data: process.env.MATRIX_DATA,
  });
  const port = await homeserver.listen(Number(process.env.PORT ?? 3013));
  console.log(`Matrix stand-in on http://127.0.0.1:${port}`);
}
