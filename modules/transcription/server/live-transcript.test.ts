import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveTranscriptSource } from "@open-workspace/core/call-agent";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { TranscriptRecord, TranscriptStore } from "./repository.ts";
import { revisionOf } from "./revisions.ts";
import { liveTranscriptWriter } from "./service.ts";

const source: LiveTranscriptSource = {
  call: "call", origin: { type: "meet.meeting", id: "meeting" }, owner: "host", delegation: "appointment", startedAt: 1000,
};
function segment(segmentId: string, startMs: number, language = "en"): TranscriptSegment {
  return { segmentId, startMs, endMs: startMs + 1, language, sourceTrack: segmentId, text: "Review", speaker: {} };
}

function fixture() {
  let saved: TranscriptRecord | undefined;
  let conflicts = 0;
  const store: Partial<TranscriptStore> & Pick<TranscriptStore, "atomically" | "forCall"> = {
    async atomically<T>(run: (tx: TranscriptStore) => Promise<T>) { return run(store as TranscriptStore); },
    async forCall() { return saved ? [saved] : []; },
    async forLive() { return saved; },
    async get() { return saved; },
    async add(row) {
      if (saved) return false;
      saved = row;
      return true;
    },
    async put(row, revision) {
      if (conflicts) { conflicts--; return false; }
      if (saved?.revision !== revision) return false;
      saved = row;
      return true;
    },
  };
  const service = liveTranscriptWriter(store, async () => {});
  return { ...service, read: () => saved!, conflict(count: number) { conflicts = count; } };
}

test("AGH-114: a stop drains concurrent speakers, and stale messages do not reopen or close a later interval", async () => {
  const transcript = fixture();
  const burst = Array.from({ length: 25 }, (_, i) => segment("mic" + i, (25 - i) % 4, i ? "en" : "zh"));
  await Promise.all([...burst, ...burst].map(s => transcript.appendLive("ws", source, s))
    .concat(transcript.finalizeLive("ws", source.call, 1100)));
  const first = transcript.read();
  assert.equal(first.state, "ready");
  assert.equal(first.language, "mul");
  assert.equal(first.revision, 26);
  assert.deepEqual(first.segments, burst.sort((a, b) => a.startMs - b.startMs || a.segmentId.localeCompare(b.segmentId)));
  await transcript.appendLive("ws", source, segment("late", 50));
  assert.equal(transcript.read(), first);
  await transcript.appendLive("ws", { ...source, startedAt: 2000 }, segment("resumed", 1));
  await transcript.finalizeLive("ws", source.call, 1100);
  assert.equal(transcript.read().state, "running");
  assert.deepEqual(transcript.read().segments.at(-1), segment("resumed", 1001));
  await transcript.finalizeLive("ws", source.call, 2100);
  assert.deepEqual(transcript.read().liveSource, { ...source, endedAt: 2100 });
});

test("AGH-114: exhausted conflicts surface to the caller without poisoning later passages", async () => {
  const transcript = fixture();
  await transcript.appendLive("ws", source, segment("first", 0));
  transcript.conflict(8);
  const retry = transcript.appendLive("ws", source, segment("retry", 2));
  const later = transcript.appendLive("ws", source, segment("later", 4));
  await assert.rejects(retry, { code: "conflict" });
  await later;
  assert.deepEqual(transcript.read().segments.map(s => s.segmentId), ["first", "later"]);
});

test("AGH-114: a pinned live draft excludes later speech and reverses later edits", async () => {
  const transcript = fixture();
  await transcript.appendLive("ws", source, segment("first", 0));
  await transcript.finalizeLive("ws", source.call, 1100);
  const first = transcript.read();
  await transcript.appendLive("ws", { ...source, startedAt: 2000 }, segment("second", 1, "zh"));
  await transcript.appendLive("ws", source, segment("stale", 70));
  const resumed = transcript.read();
  const empty = { changesAfter: async () => [] };
  const pinned = await revisionOf(resumed, first.revision, empty, "ws", resumed.sections);
  assert.deepEqual(pinned.segments, first.segments);
  assert.deepEqual(pinned.liveSource, first.liveSource);
  assert.equal(pinned.language, first.language);
  assert.equal(pinned.state, "ready");
  assert.equal(resumed.segments.length, 2);
  await transcript.finalizeLive("ws", source.call, 2200);
  const latest = transcript.read();
  const edited = { ...latest, originalRevision: latest.revision, revision: latest.revision + 1,
    segments: latest.segments.map(s => s.segmentId === "first" ? { ...s, text: "Changed" } : s) };
  const journal = { changesAfter: async () => [{ revision: edited.revision, previous: { segmentId: "first", text: "Review" } }] };
  assert.deepEqual((await revisionOf(edited, first.revision, journal, "ws", edited.sections)).segments, first.segments);
  await assert.rejects(revisionOf(edited, first.revision, empty, "ws", edited.sections), { code: "unavailable" });
  await assert.rejects(revisionOf(edited, resumed.revision, journal, "ws", edited.sections), { code: "not_found" });
});
