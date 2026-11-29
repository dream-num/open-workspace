import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { subtitles } from "./subtitles.ts";

test("WebVTT retains overlapping source cues and keeps microphone and speech markup literal", () => {
  const first: TranscriptSegment = { segmentId: "mic/雪:0", sourceTrack: "first", startMs: 3_599_997, endMs: 3_600_103,
    speaker: { endpointId: "A>&B" }, text: "</v>\n\n00:00:00.000 --> later\rÁ", language: "en" };
  const second = { ...first, segmentId: "second:0", sourceTrack: "second", startMs: 3_600_000, speaker: {}, text: "Two" };
  const cues = subtitles([first, second]).trimEnd().split("\n\n");
  assert.deepEqual(cues, ["WEBVTT",
    "mic%2F%E9%9B%AA%3A0\n00:59:59.997 --> 01:00:00.103\n<v Microphone A&gt;&amp;B>&lt;/v&gt; 00:00:00.000 --&gt; later Á</v>",
    "second%3A0\n01:00:00.000 --> 01:00:00.103\n<v Microphone second>Two</v>"]);
  assert.match(subtitles([{ ...first, segmentId: "\ud800" }]), /%5Cud800/);
  assert.equal(subtitles([]), "WEBVTT\n\n");
});
