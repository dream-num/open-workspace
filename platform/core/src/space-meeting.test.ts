import assert from "node:assert/strict";
import { test } from "node:test";
import { asksToArrangeMeeting, draftAgendaFromMessages, findCommonSlots, parseMeetingRequest, type PersonAvailability } from "./space-meeting.ts";

const iso = (value: string) => Date.parse(value);

test("findCommonSlots finds three free slots inside everyone's working hours across two time zones (HAT-92)", () => {
  // Monday 2026-12-07 00:00Z to Friday 2026-12-11 23:59Z.
  // Ada & Bob are in America/New_York (UTC-5, working 09:00-17:00 = 14:00-22:00 UTC).
  // Carol & Dana are in Europe/London (UTC+0, working 09:00-17:00 = 09:00-17:00 UTC).
  // Overlap of working hours is 14:00-17:00 UTC (09:00-12:00 NY, 14:00-17:00 London).
  const people: PersonAvailability[] = [
    { person: "ada", timeZone: "America/New_York", busy: [{ start: iso("2026-12-07T14:00:00Z"), end: iso("2026-12-07T15:00:00Z") }] },
    { person: "bob", timeZone: "America/New_York", busy: [{ start: iso("2026-12-08T14:00:00Z"), end: iso("2026-12-08T14:30:00Z") }] },
    { person: "carol", timeZone: "Europe/London", busy: [{ start: iso("2026-12-07T15:00:00Z"), end: iso("2026-12-07T15:30:00Z") }] },
    { person: "dana", timeZone: "Europe/London", busy: [] },
  ];
  const slots = findCommonSlots({
    from: iso("2026-12-07T00:00:00Z"), to: iso("2026-12-11T23:59:00Z"), durationMinutes: 30, people, referenceZone: "America/New_York",
  });
  assert.equal(slots.length, 3);
  // Day 1 (Mon): 14:00-15:00 Ada busy, 15:00-15:30 Carol busy -> first common opening is 15:30-16:00 UTC.
  assert.deepEqual(slots[0], { start: "2026-12-07T15:30:00.000Z", end: "2026-12-07T16:00:00.000Z" });
  // Day 2 (Tue): 14:00-14:30 Bob busy -> 14:30-15:00 UTC.
  assert.deepEqual(slots[1], { start: "2026-12-08T14:30:00.000Z", end: "2026-12-08T15:00:00.000Z" });
  // Day 3 (Wed): 14:00-14:30 UTC.
  assert.deepEqual(slots[2], { start: "2026-12-09T14:00:00.000Z", end: "2026-12-09T14:30:00.000Z" });
});

test("findCommonSlots fills remaining slots on the same day when only one working day fits", () => {
  const people: PersonAvailability[] = [
    { person: "ada", timeZone: "UTC", workingDays: [1], hours: [{ start: "10:00", end: "12:00" }], busy: [] },
    { person: "bob", timeZone: "UTC", workingDays: [1], hours: [{ start: "10:00", end: "12:00" }], busy: [{ start: iso("2026-12-07T10:30:00Z"), end: iso("2026-12-07T11:00:00Z") }] },
  ];
  const slots = findCommonSlots({ from: iso("2026-12-07T00:00:00Z"), to: iso("2026-12-10T00:00:00Z"), durationMinutes: 30, people });
  assert.deepEqual(slots, [
    { start: "2026-12-07T10:00:00.000Z", end: "2026-12-07T10:30:00.000Z" },
    { start: "2026-12-07T11:00:00.000Z", end: "2026-12-07T11:30:00.000Z" },
    { start: "2026-12-07T11:30:00.000Z", end: "2026-12-07T12:00:00.000Z" },
  ]);
});

test("findCommonSlots returns empty when working hours never overlap", () => {
  const people: PersonAvailability[] = [
    { person: "ada", timeZone: "UTC", hours: [{ start: "09:00", end: "12:00" }], busy: [] },
    { person: "bob", timeZone: "UTC", hours: [{ start: "13:00", end: "17:00" }], busy: [] },
  ];
  const slots = findCommonSlots({ from: iso("2026-12-07T00:00:00Z"), to: iso("2026-12-11T00:00:00Z"), durationMinutes: 30, people });
  assert.deepEqual(slots, []);
});

test("asksToArrangeMeeting and parseMeetingRequest detect English and Chinese requests", () => {
  assert.equal(asksToArrangeMeeting("Find us 30 minutes this week"), true);
  assert.equal(asksToArrangeMeeting("Can you schedule a 45 min meeting about Q4 launch?"), true);
  assert.equal(asksToArrangeMeeting("帮我们找个这周30分钟的开会时间"), true);
  assert.equal(asksToArrangeMeeting("What is the refund policy?"), false);

  const now = iso("2026-12-07T09:00:00Z");
  const parsed = parseMeetingRequest("Find us 45 minutes this week about Q4 launch", now);
  assert.equal(parsed.durationMinutes, 45);
  assert.equal(parsed.title, "Q4 launch");
  assert.equal(parsed.from, now);
  assert.equal(parsed.to, now + 7 * 86_400_000);
});

test("draftAgendaFromMessages drafts bullet points without scheduling chatter", () => {
  const agenda = draftAgendaFromMessages([
    { author: "Ada", text: "We need to review the Q4 launch checklist." },
    { author: "Bob", text: "Find us 30 minutes this week" },
    { author: "Carol", text: "Let's also confirm regional rollout dates." },
  ]);
  assert.equal(agenda, "• We need to review the Q4 launch checklist.\n• Let's also confirm regional rollout dates.");
});
