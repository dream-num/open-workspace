import assert from "node:assert/strict";
import { test } from "node:test";
import { appointmentTime, bookingSummary } from "./format.ts";

test("an appointment crossing the repeated New York hour shows the offset of each endpoint", () => {
  const shown = appointmentTime({ start: "2026-11-01T05:30:00Z", end: "2026-11-01T06:00:00Z" }, "America/New_York", "en-US");
  assert.match(shown, /1:30.*EDT.*1:00.*EST/);
});

test("a booking dialog shows the visitor weekday and retains both dates or offsets at boundaries", () => {
  const summary = (start: string, end: string) => bookingSummary({ start, end }, "America/New_York", "en-US");
  assert.match(summary("2026-12-15T14:00:00Z", "2026-12-15T15:00:00Z"), /^Tuesday, December 15 · 9:00.*10:00am$/);
  assert.match(summary("2026-12-15T04:30:00Z", "2026-12-15T05:30:00Z"), /Dec 14.*Dec 15/);
  assert.match(summary("2026-11-01T05:30:00Z", "2026-11-01T06:00:00Z"), /1:30.*EDT.*1:00.*EST/);
});
