import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { deriveContext } from "@open-workspace/intl/context";
import { createTimeService } from "@open-workspace/intl/time";
import { memoryCalendar } from "./memory.ts";
import { personalScheduling } from "./personal-scheduling.ts";

test("a private reservation rechecks the clock inside the calendar write fence and uses the employee's working hours and zone", async () => {
  let now = "2036-03-20T00:00:00.000Z";
  const time = createTimeService({ clock: { now: () => now } });
  const ctx: ExecutionContext = { workspace: "acme", requestId: "slot", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http",
    localization: deriveContext({ uiLocale: "zh-CN", formatLocale: "zh-CN", timeZone: "Asia/Tokyo" }).context };
  const store = memoryCalendar();
  let saved = false;
  const [suggest, reserve] = personalScheduling(time, async () => ({
    busy: [[Date.parse("2036-03-20T01:30:00Z"), Date.parse("2036-03-20T02:30:00Z")]],
    rules: { timeZone: "Asia/Tokyo", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "10:30:00", end: "14:00:00" }], holidays: [], exceptions: [] },
  }), async (_ctx, _slot, guard) => store.atomically(async transaction => {
    // The person approved the suggested time. While the worker was stopped, the slot began.
    now = "2036-03-20T02:31:00.000Z";
    saved = await guard(transaction);
    return saved ? "event" : undefined;
  }));
  const input = { date: "2036-03-20", durationMinutes: 30 };
  const offered = await suggest.run(input, ctx) as { localStart: string; timeZone: string; start: string; end: string };
  assert.deepEqual([offered.localStart.slice(0, 16), offered.timeZone, offered.start], ["2036-03-20T11:30", "Asia/Tokyo", "2036-03-20T02:30:00.000Z"]);
  assert.deepEqual(await reserve.run({ start: offered.start, end: offered.end, title: "Follow up" }, ctx), { state: "unavailable" });
  assert.equal(saved, false);
});
