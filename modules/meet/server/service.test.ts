import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Calls } from "@open-workspace/server-core/calls";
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
