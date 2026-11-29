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
