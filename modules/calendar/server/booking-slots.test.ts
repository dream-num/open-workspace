import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppointmentSettings, BookingWindow } from "@open-workspace/calendar-contracts/booking";
import { createTimeService, fixedClock } from "@open-workspace/intl/time";
import { appointmentBlocks, appointmentSlots, checkedAppointmentSettings } from "./booking-slots.ts";

const defaults: AppointmentSettings = { title: "Consultation", timeZone: "America/New_York",
  windows: [{ weekday: 7, startMinute: 60, endMinute: 240 }], durationMinutes: 30,
  minimumLeadMinutes: 0, advanceDays: 14, bufferMinutes: 0 };

test("APT-02: clocks skip nonexistent starts and offer both real occurrences in a repeated hour", () => {
  const spring = createTimeService({ clock: fixedClock("2026-03-01T00:00:00Z") });
  const autumn = createTimeService({ clock: fixedClock("2026-10-26T00:00:00Z") });
  const utcStarts = (at: typeof spring, date: string, windows: BookingWindow[]) => {
    const settings = checkedAppointmentSettings({ ...defaults, windows }, at);
    return appointmentSlots(at, settings, date, "America/New_York", [], new Map()).map(s => s.start.slice(11, 16));
  };
  assert.deepEqual(utcStarts(spring, "2026-03-08", defaults.windows), ["06:00", "06:30", "07:00", "07:30"]);
  assert.deepEqual(utcStarts(autumn, "2026-11-01", defaults.windows),
    ["05:00", "05:30", "06:00", "06:30", "07:00", "07:30", "08:00", "08:30"]);
  // On the fall-back boundary 01:45 EDT passes through 01:00 EST. That half-hour is outside this opening.
  const partial = [{ weekday: 7 as const, startMinute: 105, endMinute: 150 }];
  assert.deepEqual(utcStarts(autumn, "2026-11-01", partial), ["06:45"]);
  assert.deepEqual(utcStarts(spring, "2026-03-08", [{ weekday: 7, startMinute: 120, endMinute: 180 }]), []);
});

test("APT-02: a visitor-local day, organizer-local cutoff and cap, busy events, and buffers filter actual start instants", () => {
  const time = createTimeService({ clock: fixedClock("2026-11-01T21:00:00Z") });
  const rules = checkedAppointmentSettings({ ...defaults, timeZone: "UTC", durationMinutes: 30,
    windows: [{ weekday: 1, startMinute: 0, endMinute: 90 }, { weekday: 7, startMinute: 1260, endMinute: 1440 }],
    minimumLeadMinutes: 30, advanceDays: 1, dailyLimit: 2 }, time);
  const date = "2026-11-02", viewerZone = "Asia/Tokyo";
  const starts = (opts = rules) => appointmentSlots(time, opts, date, viewerZone, appointmentBlocks(opts, [
    { start: "2026-11-01T22:00:00Z", end: "2026-11-01T22:30:00Z" },
    { start: "2026-11-01T23:30:00Z", end: "2026-11-01T23:45:00Z", bufferMinutes: 10 },
  ]), new Map([["2026-11-02", 2]])).map(s => s.start.slice(11, 16));
  assert.deepEqual(starts(), ["21:30", "22:30"]);
  assert.deepEqual(starts({ ...rules, bufferMinutes: 1 }), []);
  assert.deepEqual(appointmentSlots(time, { ...rules, advanceDays: 0 }, date, viewerZone, [], new Map()).map(s => s.start.slice(11, 16)),
    ["21:30", "22:00", "22:30", "23:00", "23:30"]);
  assert.deepEqual(appointmentSlots(time, rules, "2026-11-03", viewerZone, [], new Map()), []);
});

test("APT-01: invalid weekly windows, timing numbers, zone or title cannot reach scheduling", () => {
  const time = createTimeService({ clock: fixedClock("2026-11-01T21:00:00Z") });
  for (const input of [{ title: " " }, { timeZone: "Moon/Sea" }, { durationMinutes: 0 }, { bufferMinutes: -1 },
    { dailyLimit: 0 }, { minimumLeadMinutes: 0.5 }, { advanceDays: Number.MAX_VALUE }, { windows: [...defaults.windows, ...defaults.windows] },
    { windows: [{ weekday: 7 as const, startMinute: 1000, endMinute: 900 }] }]) {
    assert.throws(() => checkedAppointmentSettings({ ...defaults, ...input }, time), { code: "invalid_input" });
  }
  assert.deepEqual(checkedAppointmentSettings({ ...defaults, windows: [] }, time).windows, []);
});

test("APT-02: overrides replace weekly hours on the organizer's date, including a closure and a repeated hour", () => {
  const time = createTimeService({ clock: fixedClock("2026-10-26T00:00:00Z") });
  const settings = checkedAppointmentSettings({ ...defaults, adjustments: [
    { date: "2026-11-08", periods: [] },
    { date: "2026-11-01", periods: [{ startMinute: 60, endMinute: 120 }] },
    { date: "2026-11-02", periods: [{ startMinute: 1200, endMinute: 1260 }] },
  ] }, time);
  const slots = (date: string) => appointmentSlots(time, settings, date, "Asia/Tokyo", [], new Map()).map(row => row.start.slice(11, 16));
  assert.deepEqual(slots("2026-11-01"), ["05:00", "05:30", "06:00", "06:30"]);
  assert.deepEqual(slots("2026-11-08"), []);
  assert.deepEqual(slots("2026-11-03"), ["01:00", "01:30"]);
});

test("APT-01: invalid exceptions, ambiguous questions, unsafe links and duplicate reminder times are rejected", () => {
  const time = createTimeService({ clock: fixedClock("2026-10-26T00:00:00Z") });
  const day = { date: "2026-11-01", periods: [] };
  const phone = { id: "tel", type: "phone" as const, label: "Phone", required: true };
  for (const input of [
    { adjustments: [day, day] }, { adjustments: [{ ...day, date: "2026-11-31" }] },
    { adjustments: [{ ...day, periods: [{ startMinute: 30, endMinute: 90 }, { startMinute: 20, endMinute: 31 }] }] },
    { questions: [phone, phone] }, { questions: [phone, { ...phone, id: "second" }] }, { questions: [{ ...phone, label: "  " }] },
    { descriptionLines: [{ runs: [{ text: "Guide", href: "javascript:void(0)" }] }] },
    { reminderMinutes: [0, 0] }, { reminderMinutes: [40321] }, { reminderMinutes: [1, 2, 3, 4, 5, 6] },
  ]) assert.throws(() => checkedAppointmentSettings({ ...defaults, ...input }, time), { code: "invalid_input" });
});
