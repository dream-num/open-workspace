import assert from "node:assert/strict";
import { test } from "node:test";
import { appointmentTime } from "./format.ts";

test("an appointment crossing the repeated New York hour shows the offset of each endpoint", () => {
  const shown = appointmentTime({ start: "2026-11-01T05:30:00Z", end: "2026-11-01T06:00:00Z" }, "America/New_York", "en-US");
  assert.match(shown, /1:30.*EDT.*1:00.*EST/);
});
