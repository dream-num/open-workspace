import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import type { ParticipantView } from "./call.ts";
import {
  AGENDA_DEFAULTS, callAgendaCapabilities, callAgendaEvents, computeTimekeeping, formatClosingSummary,
  formatDecisionAnnouncement, isUtteranceOffTopic, meetingAgendaViewSchema, missingInviteeIds, parseCalendarAgenda,
  raisedHandQueue, type MeetingAgenda,
} from "./call-agenda.ts";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";

const ajv = new Ajv();

const participant = (id: string, userId: string, name: string, extra: Partial<ParticipantView> = {}): ParticipantView => ({
  id, user: { id: userId, name }, role: "participant", admission: "admitted", endpoints: [],
  stopped: { audio: false, video: false, screen: false }, ...extra,
});

test("computeTimekeeping tracks 80% warning, overrun, extension and closing threshold deterministically (AGH-143, HAT-43)", () => {
  const start = 1_000_000;
  const agenda: Pick<MeetingAgenda, "phase" | "currentItemId" | "items"> = {
    phase: "active",
    currentItemId: "i1",
    items: [{ id: "i1", title: "Budget", minutes: 10, status: "current", startedAt: start, decisions: [], actions: [] }],
  };
  const at7Min = computeTimekeeping(agenda, start + 7 * 60_000, { meetingEnd: start + 30 * 60_000 });
  assert.equal(at7Min.warningReached, false);
  assert.equal(at7Min.overrun, false);
  assert.equal(at7Min.remainingSeconds, 180);
  assert.equal(at7Min.closingSoon, false);

  const at8Min = computeTimekeeping(agenda, start + 8 * 60_000, { meetingEnd: start + 30 * 60_000 });
  assert.equal(at8Min.percentUsed, 80);
  assert.equal(at8Min.warningReached, true);
  assert.equal(at8Min.overrun, false);

  const at11Min = computeTimekeeping(agenda, start + 11 * 60_000, { meetingEnd: start + 15 * 60_000 });
  assert.equal(at11Min.overrun, true);
  assert.equal(at11Min.remainingSeconds, -60);
  assert.equal(at11Min.closingSoon, true, "4 minutes before end is within 5-minute closing threshold");
});

test("raisedHandQueue orders admitted humans strictly by hand timestamp and ignores agents (AGH-144, HAT-44)", () => {
  const queue = raisedHandQueue([
    participant("p-ada", "ada", "Ada", { hand: 300, handRevision: 4 }),
    participant("p-bob", "bob", "Bob", { hand: 100, handRevision: 2 }),
    participant("p-carol", "carol", "Carol", { hand: 200, handRevision: 3 }),
    participant("p-agent", "agent-ada", "Mochi", { kind: "agent", hand: 50 }),
    participant("p-wait", "dave", "Dave", { admission: "waiting", hand: 10 }),
  ]);
  assert.deepEqual(queue.map((entry) => [entry.user.id, entry.position, entry.handRevision]), [
    ["bob", 1, 2],
    ["carol", 2, 3],
    ["ada", 3, 4],
  ]);
});

test("missingInviteeIds lists invited people not currently admitted (AGH-141, HAT-42)", () => {
  const missing = missingInviteeIds(
    { host: "ada", cohosts: ["hedy"], invitees: ["bob", "carol", "dana"] },
    [participant("p1", "ada", "Ada"), participant("p2", "bob", "Bob"), participant("p3", "carol", "Carol", { admission: "left" })],
  );
  assert.deepEqual(missing, ["hedy", "carol", "dana"]);
});

test("parseCalendarAgenda reads goal, minutes and owner names from Calendar descriptions (AGH-140)", () => {
  const parsed = parseCalendarAgenda("Goal: Finalize Q4 launch\n1. Roadmap review (10 min) - Bob\n2. Budget sign-off (15m)\n- Open risks - Carol\n");
  assert.deepEqual(parsed, {
    goal: "Finalize Q4 launch",
    items: [
      { title: "Roadmap review", minutes: 10, ownerName: "Bob" },
      { title: "Budget sign-off", minutes: 15 },
      { title: "Open risks", minutes: AGENDA_DEFAULTS.defaultItemMinutes, ownerName: "Carol" },
    ],
  });
});

test("isUtteranceOffTopic distinguishes unrelated talk from item topic and ignores short filler (AGH-145)", () => {
  const item = { title: "Q4 budget review", notes: "Forecasting cloud costs and hiring" };
  assert.equal(isUtteranceOffTopic("Okay sounds good", item), false);
  assert.equal(isUtteranceOffTopic("Our cloud costs for the budget look reasonable", item), false);
  assert.equal(isUtteranceOffTopic("Should we renovate the office kitchen espresso machine next spring", item), true);
});

test("decision announcement and closing summary keep unnamed owners and dates open (AGH-146, AGH-147, HAT-46)", () => {
  assert.match(formatDecisionAnnouncement("Launch", { kind: "action", text: "Send release notes", dueDate: "2026-12-12", corrected: true }), /no owner assigned yet.*due 2026-12-12/);
  const summary = formatClosingSummary({
    workspace: "default", meeting: "m1", phase: "closing", autoAdvance: false, revision: 3, updatedAt: 1000,
    items: [{
      id: "i1", title: "Launch", minutes: 10, status: "done",
      decisions: [{ id: "d1", text: "Ship on Friday", confirmed: true, recordedAt: 100, recordedBy: "ada" }],
      actions: [{ id: "a1", text: "Prepare checklist", confirmed: true, recordedAt: 100, recordedBy: "ada" }],
    }],
    parked: [{ id: "pk1", text: "Office snack menu", raisedBy: "bob", raisedByName: "Bob", at: 200 }],
  }, "Monday 10:00 UTC");
  assert.match(summary, /Ship on Friday \(confirmed\)/);
  assert.match(summary, /Prepare checklist \(owner open, date open\)/);
  assert.match(summary, /Office snack menu \(raised by Bob\)/);
  assert.match(summary, /Next meeting: Monday 10:00 UTC/);
});

test("MA5 capability schemas have no top-level oneOf/anyOf/allOf and valid ids/events (AGH-045, AGH-046)", () => {
  for (const cap of Object.values(callAgendaCapabilities)) {
    assert.match(cap.id, CAPABILITY_ID);
    for (const forbidden of ["oneOf", "anyOf", "allOf"]) {
      assert.equal(forbidden in cap.input, false, `${cap.id} must not expose top-level ${forbidden}`);
    }
    assert.ok(ajv.compile(cap.input));
    assert.ok(ajv.compile(cap.output));
  }
  for (const ev of callAgendaEvents) {
    assert.match(ev.type, EVENT_TYPE);
    assert.ok(ajv.compile(ev.data));
  }
  const validateView = ajv.compile(meetingAgendaViewSchema);
  assert.equal(validateView({
    agenda: { workspace: "default", meeting: "m1", phase: "planned", items: [], parked: [], autoAdvance: false, revision: 1, updatedAt: 1 },
    timekeeping: { now: 1, warningReached: false, overrun: false, closingSoon: false },
    hands: [],
    missing: [],
  }), true);
});
