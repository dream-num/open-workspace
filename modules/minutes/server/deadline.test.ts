import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { createTimeService } from "@open-workspace/intl/time";
import { meetingDay, suggestedDeadline } from "./deadline.ts";

test("a deadline quotes a cited passage and uses the original meeting day across a daylight-saving change", () => {
  const day = meetingDay({ startedAt: Date.parse("2026-03-08T07:30:00Z"), timeZone: "America/Los_Angeles" }, createTimeService());
  assert.equal(day, "2026-03-07");
  const segment: TranscriptSegment = { segmentId: "a", sourceTrack: "mic", speaker: { endpointId: "captured" }, language: "en", text: "Bring figures by Friday or tomorrow; the launch is in late spring.",
    startMs: 0, endMs: 400 };
  const resolve = (phrase: string, date = day) => suggestedDeadline({ phrase, segmentId: "a" }, [segment], date, "en-US");
  assert.equal(resolve("by Friday")?.date, "2026-03-13");
  const chinese = { ...segment, language: "zh-CN", text: "Bob\u5468\u4e94\u524d\u4ea4\u5468\u62a5" };
  assert.equal(suggestedDeadline({ phrase: "\u5468\u4e94\u524d", segmentId: "a" }, [chinese], "2026-11-30", "en-US")?.date, "2026-12-04");
  assert.equal(resolve("tomorrow")?.date, "2026-03-08");
  assert.equal(resolve("late spring")?.date, undefined);
  assert.equal(resolve("next Monday"), undefined);
  assert.equal(suggestedDeadline({ phrase: "tomorrow", segmentId: "absent" }, [segment], day, "en-US"), undefined);
  assert.equal(suggestedDeadline({ phrase: "tomorrow", segmentId: "a" }, [segment], undefined, "en-US")?.date, undefined);
  assert.equal(suggestedDeadline({ phrase: "mañana", segmentId: "a" }, [{ ...segment, language: "es", text: "Hay que volver mañana." }], day, "en-US")?.date, "2026-03-08");
});
