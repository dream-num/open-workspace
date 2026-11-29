import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecordedMeeting } from "@open-workspace/server-core/call-permissions";
import { pendingMicrophones } from "./service.ts";

test("a continuous microphone is submitted once unless an older worker already committed one of its parts", () => {
  const joined = { track: "mic", endpoint: "shared", object: "joined.ogg", offsetMs: 100, durationMs: 200 };
  const first = { ...joined, object: "a.ogg", durationMs: 100, segment: 0 };
  const second = { ...first, object: "b.ogg", offsetMs: 200, segment: 1 };
  const other = { ...joined, track: "other", object: "other.ogg" };
  const meeting: RecordedMeeting = { recording: "recording", call: "call", revision: 4, microphones: [other, first, second], joinedMicrophones: [joined] };
  assert.deepEqual(pendingMicrophones(meeting, []), [other, joined]);
  assert.deepEqual(pendingMicrophones(meeting, ["other"]), [joined]);
  assert.deepEqual(pendingMicrophones(meeting, ["other", JSON.stringify(["mic", 0])]), [second]);
  assert.deepEqual(pendingMicrophones(meeting, ["mic"]), [other]);
  assert.deepEqual(pendingMicrophones({ ...meeting, joinedMicrophones: undefined }, ["other", JSON.stringify(["mic", 1])]), [first]);
});

test("a resumed window does not repeat its predecessor or reinterpret an older original-part checkpoint", () => {
  const first = { track: "mic", endpoint: "mic-user", object: "part", segment: 0, offsetMs: 100, durationMs: 600_000 };
  const last = { ...first, segment: 1, object: "part2", offsetMs: 600_100 };
  const windows = [0, 1, 2].map(window => ({ track: "mic", endpoint: "mic-user", window, object: "window-" + window,
    offsetMs: 100 + window * 570_000, durationMs: 600_000 }));
  const meeting: RecordedMeeting = { recording: "rec", revision: 3, call: "call", microphones: [first, last], speechWindows: windows };
  assert.deepEqual(pendingMicrophones(meeting, []), windows);
  assert.deepEqual(pendingMicrophones(meeting, ['["mic","window",0]']), windows.slice(1));
  assert.deepEqual(pendingMicrophones(meeting, ['["mic",0]']), [last]);
  assert.deepEqual(pendingMicrophones(meeting, ["mic"]), []);
  assert.deepEqual(pendingMicrophones({ ...meeting, microphones: windows }, ['["mic","window",0]']), windows.slice(1));
});
