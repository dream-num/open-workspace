import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Calls } from "@open-workspace/server-core/calls";
import { actConditionProblems } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { meetCapabilities } from "./capabilities.ts";
import { memoryMeet } from "./memory.ts";
import { createMeetService, MEETING_ORIGIN, newCode } from "./service.ts";

/*
 * Meet's rules for who comes into a meeting (RTC-022, RTC-026), asked as RTC asks them at every join: hosts and
 * co-hosts, people invited, members by the meeting's access, guests who ask, and a meeting that keeps guests out.
 */

const as = (user: string, role: ExecutionContext["role"] = "member"): ExecutionContext => ({
  workspace: "default", role, actor: { id: user, name: user, kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r",
});
const calls = { origin() {}, async running() { return undefined; }, async participant() { return undefined; } } as unknown as Calls;
const call = { id: "c1" } as CallView;

async function meetingWith(access: "open" | "trusted" | "restricted", guests = true) {
  const repository = memoryMeet();
  const service = createMeetService({ repository, calls, defaults: async () => ({ access: "trusted", guests: true }) });
  const meeting = await service.create(as("ada"), { title: "Plan", access, guests, invitees: ["grace"], cohosts: ["hedy"] });
  const rules = service.rules.find((entry) => entry.type === MEETING_ORIGIN)!;
  return { service, meeting, ask: (context: ExecutionContext) => rules.admit(context, { type: MEETING_ORIGIN, id: meeting.id }, call) };
}

test("scheduled rooms publish once on success and keep their queued retry when Calendar is unavailable", async () => {
  const queued: string[] = [], published: string[] = [], cancelled: string[] = [];
  let unavailable = false;
  const service = createMeetService({
    repository: memoryMeet(), calls, defaults: async () => ({ access: "trusted", guests: true }),
    calendar: {
      available: () => true,
      async enqueue(_context, id) { queued.push(id); return id; },
      async cancelRetry(id) { cancelled.push(id); },
      async publish(_context, meeting) {
        if (unavailable) throw new Error("Calendar is unavailable");
        published.push(meeting.id);
      },
    },
  });
  const host = as("ada"), start = Date.UTC(2027, 0, 4, 9);
  await service.create(host, {});
  await service.create(host, { start, calendarEvent: false });
  const scheduled = await service.create(host, { start });
  unavailable = true;
  const deferred = await service.create(host, { start });
  assert.deepEqual(queued, [scheduled.id, deferred.id]);
  assert.deepEqual(published, [scheduled.id]);
  assert.deepEqual(cancelled, [scheduled.id]);
  assert.equal((await service.get(host, { meeting: deferred.id })).id, deferred.id);
});

test("every Meet capability declares its grantable acts and resources", async () => {
  const { service } = await meetingWith("trusted");
  const definitions = meetCapabilities(service).map(capability => capability.definition);
  for (const { id, input, acts } of definitions) {
    assert.ok(acts?.length, id);
    assert.deepEqual(actConditionProblems(acts, input), [], id);
    for (const { act, resource, undo } of acts) {
      assert.ok(isGrantAct(act), id);
      assert.ok(isGrantResourceKind(resource), id);
      // RTC owns both undo commands. The API catalog test resolves them across modules.
      if (undo) assert.ok(["rtc.call.leave", "rtc.call.end"].includes(undo), id);
    }
  }
});

test("hosts, co-hosts and people invited come in; members by the access; guests ask; restricted makes members ask", async () => {
  const trusted = await meetingWith("trusted");
  assert.deepEqual(await trusted.ask(as("ada")), { outcome: "admit", role: "host", reason: "Hosts the meeting", source: "meeting.host" });
  assert.equal((await trusted.ask(as("hedy"))).role, "cohost");
  assert.equal((await trusted.ask(as("grace"))).source, "meeting.invitee");
  assert.equal((await trusted.ask(as("alan"))).outcome, "admit", "a member, with trusted access");
  assert.deepEqual([(await trusted.ask(as("gus", "guest"))).outcome, (await trusted.ask(as("gus", "guest"))).role], ["wait", "guest"]);
  assert.equal((await trusted.ask(as("grace", "guest"))).outcome, "admit", "a guest invited by name comes in");

  const restricted = await meetingWith("restricted");
  assert.deepEqual([(await restricted.ask(as("alan"))).outcome, (await restricted.ask(as("alan"))).source], ["wait", "meeting.access.restricted"]);
  assert.equal((await restricted.ask(as("grace"))).outcome, "admit");

  const closed = await meetingWith("open", false);
  assert.equal((await closed.ask(as("alan"))).source, "meeting.access.open");
  assert.equal((await closed.ask(as("gus", "guest"))).outcome, "deny", "a meeting that keeps guests out refuses them");
});

test("a meeting is found by its code as typed or linked, by its id only for the people it names, and never across organizations", async () => {
  const { service, meeting } = await meetingWith("trusted");
  assert.match(meeting.code, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  assert.notEqual(newCode(), newCode());
  assert.equal((await service.get(as("alan"), { code: meeting.code.toUpperCase().replaceAll("-", "") })).id, meeting.id);
  assert.equal((await service.get(as("alan"), { code: `https://example.com/#/meet/${meeting.code}` })).you, "none");
  await assert.rejects(service.get(as("alan"), { meeting: meeting.id }), { code: "not_found" });
  assert.equal((await service.get(as("grace"), { meeting: meeting.id })).you, "invited");
  await assert.rejects(service.get({ ...as("alan"), workspace: "other" }, { code: meeting.code }), { code: "not_found" });
  await assert.rejects(service.get(as("alan"), { code: "not-a-code" }), { code: "invalid_input" });
  await assert.rejects(service.update(as("alan"), meeting.id, { title: "Mine" }), { code: "not_found" });
  await assert.rejects(service.update(as("grace"), meeting.id, { title: "Mine" }), { code: "forbidden" });
  await assert.rejects(service.update(as("hedy"), meeting.id, { cohosts: ["alan"] }), { code: "forbidden" }, "only the host names co-hosts");
  await assert.rejects(service.update(as("ada"), meeting.id, { title: "Old" }, meeting.revision - 1), { code: "conflict" });
  await assert.rejects(service.create(as("gus", "guest"), {}), { code: "forbidden" });
});

test("guest access and scheduling are checked on every decision, including named invitees", async () => {
  let guests = true;
  const service = createMeetService({ repository: memoryMeet(), calls, defaults: async () => ({ access: "trusted", guests }) });
  const meeting = await service.create(as("host"), { start: 200, end: 300, invitees: ["guest"], cohosts: ["helper"] });
  const rules = service.rules.find((entry) => entry.type === MEETING_ORIGIN)!;
  const origin = { type: MEETING_ORIGIN, id: meeting.id };
  assert.equal((await rules.admit(as("guest", "guest"), origin, call)).outcome, "admit");
  guests = false;
  assert.equal((await rules.admit(as("guest", "guest"), origin, call)).outcome, "deny");
  assert.equal((await rules.admit(as("helper", "guest"), origin, call)).outcome, "deny");
  const lobby = await service.get(as("stranger"), { code: meeting.code });
  assert.deepEqual(lobby.invitees, []);
  assert.deepEqual(lobby.cohosts, []);
  assert.deepEqual(meeting.invitees, ["guest"]);
  await assert.rejects(service.startSession(as("guest"), { meeting: meeting.id }), { code: "forbidden" });
  await assert.rejects(service.update(as("host"), meeting.id, { start: 301 }), { code: "invalid_input" });
  assert.equal((await service.get(as("host"), { meeting: meeting.id })).revision, 1);
});

/* G7 (GLB-028, GLB-050): a meeting's own zone, the occurrence a join belongs to, and its languages kept apart. */

const inZone = (user: string, timeZone: string, uiLocale = "en-US"): ExecutionContext => ({
  ...as(user), localization: { uiLocale, formatLocale: uiLocale, timeZone } as ExecutionContext["localization"],
});

test("a meeting keeps the organizer's zone when it is made, refuses a zone nobody knows, and its readers' zones move nothing", async () => {
  const service = createMeetService({ repository: memoryMeet(), calls, defaults: async () => ({ access: "trusted", guests: true }), now: () => Date.parse("2026-11-01T00:00:00Z") });
  const start = Date.parse("2026-12-03T01:00:00Z"), end = Date.parse("2026-12-03T02:00:00Z");
  const made = await service.create(inZone("ada", "Asia/Shanghai"), { title: "Review", start, end, invitees: ["grace"] });
  assert.equal(made.timeZone, "Asia/Shanghai");
  assert.deepEqual([made.startAt, made.endAt], ["2026-12-03T01:00:00.000Z", "2026-12-03T02:00:00.000Z"]);
  assert.deepEqual(made.local, { start: "2026-12-03T09:00:00", end: "2026-12-03T10:00:00" }, "the wall clock it was planned on, in its own zone");
  assert.deepEqual(made.occurrence, { start: made.startAt, end: made.endAt, local: "2026-12-03T09:00:00" });
  const seen = await service.get(inZone("grace", "America/New_York", "zh-CN"), { meeting: made.id });
  assert.deepEqual([seen.timeZone, seen.startAt, seen.local], [made.timeZone, made.startAt, made.local], "a reader in another zone gets the same meeting");
  await assert.rejects(service.create(inZone("ada", "Asia/Shanghai"), { timeZone: "Mars/Olympus" }), { code: "invalid_input" });
  await assert.rejects(service.update(as("ada"), made.id, { timeZone: "Nowhere" }), { code: "invalid_input" });
  assert.equal((await service.create(as("ada"), {})).timeZone, "UTC", "a caller with no zone of their own makes a meeting in UTC, never the server's");
});

test("a recurring meeting is joined at the occurrence its rule gives on its own wall clock, across a change of daylight saving time", async () => {
  let at = Date.parse("2026-03-10T12:00:00Z");
  const running = new Map<string, CallView>();
  const live = {
    origin() {}, async running() { return running.get("m"); }, async participant() { return undefined; },
    async start() { const made = { id: "c1", state: "active" } as CallView; running.set("m", made); return made; },
    async join() { return { admission: "admitted" }; },
  } as unknown as Calls;
  const service = createMeetService({ repository: memoryMeet(), calls: live, defaults: async () => ({ access: "trusted", guests: true }), now: () => at });
  // Mondays at 09:00 in London, made in winter: 09:00 GMT is 09:00Z, and from 29 March it is 08:00Z.
  const weekly = await service.create(inZone("ada", "Europe/London"), {
    title: "Weekly", start: Date.parse("2026-03-02T09:00:00Z"), end: Date.parse("2026-03-02T09:30:00Z"), recurrence: "FREQ=WEEKLY;BYDAY=MO",
  });
  assert.deepEqual(weekly.occurrence, { start: "2026-03-16T09:00:00.000Z", end: "2026-03-16T09:30:00.000Z", local: "2026-03-16T09:00:00" });
  at = Date.parse("2026-04-01T12:00:00Z");
  const after = await service.get(as("ada"), { meeting: weekly.id });
  assert.deepEqual(after.occurrence, { start: "2026-04-06T08:00:00.000Z", end: "2026-04-06T08:30:00.000Z", local: "2026-04-06T09:00:00" }, "09:00 on the meeting's wall clock, an hour earlier in UTC");
  at = Date.parse("2026-04-06T08:10:00Z");
  const { meeting } = await service.join(inZone("hedy", "Asia/Tokyo"), { code: weekly.code }, {});
  assert.equal(meeting.occurrence?.start, "2026-04-06T08:00:00.000Z", "a join during an occurrence belongs to that occurrence");
  const ended = await service.create(as("ada"), { start: Date.parse("2026-01-05T09:00:00Z"), end: Date.parse("2026-01-05T10:00:00Z"), recurrence: "FREQ=WEEKLY;COUNT=2", timeZone: "Europe/London" });
  assert.equal(ended.occurrence, undefined, "a series that is over names no occurrence");
});

test("the caption and transcription languages are the meeting's own, apart from each other and from anyone's interface language", async () => {
  const service = createMeetService({ repository: memoryMeet(), calls, defaults: async () => ({ access: "trusted", guests: true }) });
  const made = await service.create(inZone("ada", "Europe/Paris", "fr-FR"), { title: "Sync" });
  assert.deepEqual(made.languages, {}, "nothing is taken from the organizer's interface language");
  const changed = await service.update(as("ada"), made.id, { languages: { caption: "en-us", transcription: "zh-cn" } });
  assert.deepEqual(changed.languages, { caption: "en-US", transcription: "zh-CN" });
  const reader = await service.get(inZone("grace", "Asia/Tokyo", "ja-JP"), { code: made.code });
  assert.deepEqual(reader.languages, { caption: "en-US", transcription: "zh-CN" }, "a reader's own language changes nothing of the meeting's");
  await assert.rejects(service.update(as("ada"), made.id, { languages: { caption: "not a language" } }), { code: "invalid_input" });
  assert.deepEqual((await service.update(as("ada"), made.id, { languages: {} })).languages, {}, "{} clears both");
});

test("a meeting's schedule for its recording: the host organizes it, co-hosts and invitees are invited, and the occurrence is the one a time belongs to (R5)", async () => {
  const service = createMeetService({ repository: memoryMeet(), calls, defaults: async () => ({ access: "trusted", guests: true }) });
  const start = Date.parse("2026-12-07T09:00:00Z"), end = Date.parse("2026-12-07T10:00:00Z");
  const once = await service.create(as("ada"), { title: "Review", start, end, invitees: ["grace", "ada"], cohosts: ["hedy"] });
  assert.deepEqual(await service.schedule("default", once.id, start + 60_000),
    { organizer: "ada", timeZone: "UTC", invitees: ["hedy", "grace"], scheduled: { start, end, timeZone: "UTC" } });
  const weekly = await service.create(as("ada"), { title: "Weekly", start, end, recurrence: "FREQ=WEEKLY;BYDAY=MO" });
  const week = 7 * 86_400_000;
  assert.deepEqual((await service.schedule("default", weekly.id, start + 2 * week + 30 * 60_000))?.scheduled, { start: start + 2 * week, end: end + 2 * week, timeZone: "UTC" });
  // Between two occurrences, the one named does not hold the time: a recording made then starts outside it.
  const between = end + 60_000, near = (await service.schedule("default", weekly.id, between))?.scheduled;
  assert.ok(near && !(near.start <= between && between < near.end), JSON.stringify(near));
  const instant = await service.create(inZone("ada", "Pacific/Auckland"), { title: "Now" });
  assert.deepEqual(await service.schedule("default", instant.id, Date.now()), { organizer: "ada", timeZone: "Pacific/Auckland", invitees: [] });
  assert.equal(await service.schedule("default", "gone", Date.now()), undefined);
});

test("only a named member can preview up to three active people, without call metadata", async () => {
  const people: Awaited<ReturnType<NonNullable<Calls["participants"]>>> = [];
  const service = createMeetService({
    repository: memoryMeet(), defaults: async () => ({ access: "trusted", guests: true }),
    calls: { ...calls, running: async () => call, participants: async () => people },
  });
  const meeting = await service.create(as("ada"), { title: "Sync", invitees: ["grace"], cohosts: ["hedy"] });
  const preview = { code: meeting.code, lobby: true };
  const person = (id: string): typeof people[number] => ({
    id, user: { id, name: id }, admission: "admitted", role: "participant",
    stopped: { audio: false, video: false, screen: false },
    endpoints: [{ id: "private", clientKind: "page", mode: "publish", state: "connected" }],
  });
  const grace = person("grace");
  people.push(grace, ...["one", "two", "three", "four"].map(person),
    { ...person("agent"), kind: "agent" }, { ...person("waiting"), admission: "waiting" },
    { ...person("gone"), endpoints: [] }, { ...person("left"), admission: "left" });
  const visible = (await service.get(as("grace"), preview)).lobby;
  assert.deepEqual(visible, { count: 4, people: ["one", "two", "three"].map(id => ({ id, name: id })) });
  for (const user of ["ada", "hedy"]) assert.equal((await service.get(as(user), preview)).lobby?.count, 5);
  assert.equal((await service.get(as("ada"), { code: meeting.code })).lobby, undefined);
  for (const caller of [as("uninvited"), as("grace", "guest"), { ...as("grace"), role: undefined }]) {
    assert.equal((await service.get(caller, preview)).lobby, undefined);
  }
  for (const status of ["waiting", "denied", "removed"] as const) {
    grace.admission = status;
    assert.equal((await service.get(as("grace"), preview)).lobby, undefined);
  }
});
