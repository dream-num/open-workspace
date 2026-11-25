import assert from "node:assert/strict";
import { test } from "node:test";
import { sentText, whenText } from "./when.ts";

/* G7 (GLB-049): mail's times on the reader's clock, sent and received apart, the sender's clock named where it differs. */

const at = Date.parse("2026-12-03T01:00:00Z");
const space = (text: string | undefined) => text?.replace(/[  ]/g, " ");

test("a list dates mail by the reader's own day, not the browser's", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  assert.equal(space(whenText(at, "en-US", "Asia/Shanghai", now)), "9:00 AM", "the same day in Shanghai: its time");
  assert.equal(whenText(at, "en-US", "America/New_York", now), "Dec 2", "the day before in New York: its date");
  assert.equal(whenText(Date.parse("2025-06-01T00:00:00Z"), "en-US", "UTC", now), "6/1/2025");
});

test("a message's own date is shown on the reader's clock, with its sender's where that reads otherwise", () => {
  const sent = { at, offset: "+08:00" };
  const inNewYork = sentText(sent, "en-US", "America/New_York")!;
  assert.match(space(inNewYork.time) ?? "", /Dec 2, 2026, 8:00 PM/);
  assert.equal(space(inNewYork.sender), "9:00 AM UTC+08:00");
  assert.equal(sentText(sent, "en-US", "Asia/Shanghai")?.sender, undefined, "the same clock as the sender's");
  assert.equal(sentText({ at }, "en-US", "America/New_York")?.sender, undefined, "no offset kept, as from Microsoft 365: nothing named");
  assert.equal(space(sentText({ at, offset: "+05:45" }, "en-US", "UTC")?.sender), "6:45 AM UTC+05:45");
  assert.equal(sentText(undefined, "en-US", "UTC"), undefined);
});
