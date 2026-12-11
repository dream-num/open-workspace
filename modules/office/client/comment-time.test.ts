import assert from "node:assert/strict";
import { test } from "node:test";
import { commentTime } from "./comment-time.ts";

const formats = { dateTime: (at: Date, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", options).format(at).replaceAll("\u202f", " ") };
const now = new Date(2026, 11, 11, 20, 0);
const said = (written: string) => commentTime(written, "{time} Today", formats, now);

test("a comment says its time for today, the day before that, and the year once it is another", () => {
  assert.equal(said("2026/12/11 19:55"), "7:55 PM Today");
  assert.equal(said("2026/12/10 19:55"), "Dec 10, 7:55 PM");
  assert.equal(said("2025/12/11 09:05"), "Dec 11, 2025, 9:05 AM");
});

test("a time that cannot be read is shown as it was written", () => {
  assert.equal(said("yesterday-ish"), "yesterday-ish");
});
