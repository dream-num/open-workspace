import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryRecordings, type RecordingRecord, type TrackRecord } from "./repository.ts";
import { recordingSpeechSource } from "./speech-source.ts";

const context: ExecutionContext = { workspace: "test", actor: { id: "member", kind: "person", name: "Member" }, scopes: ["read", "write"], channel: "http", requestId: "r" };
async function fixture() {
  const repository = memoryRecordings();
  let permitted = true, opens = 0;
  const stored = Buffer.from("verified audio");
  let served: Buffer = stored;
  const protect = async () => { if (!permitted) throw new WorkspaceError("forbidden", "Source access was withdrawn."); };
  const permissions = { artifact: protect, job: protect };
  const blobs = { async read() { opens++; return Readable.from([served]); } };
  const source = recordingSpeechSource(repository, permissions, blobs);
  const track: TrackRecord = { id: "mic", sourceTrack: "source", source: "microphone", kind: "audio", participant: "p", endpoint: "endpoint1",
    user: { id: "member", name: "Member" }, mediaEpoch: 1, state: "ended", exitOperation: "x", offsetMs: 150, object: "mic.ogg",
    segments: [{ index: 0, startMs: 180, endMs: 1180, state: "valid" }], gaps: [{ startMs: 150, endMs: 180 }] };
  const record: RecordingRecord = { workspace: context.workspace, id: "rec", call: "call", origin: { type: "meet.meeting", id: "mt" }, mode: "tracks", state: "ready",
    startedBy: { id: "member", name: "Member" }, operationId: "op", requestedAt: 1, revision: 5, updatedAt: 7, marks: [], gaps: [],
    tracks: [track, { ...track, id: "screen", source: "screen-audio", endpoint: "other" }], objects: [{ track: track.id, name: "mic.ogg",
      key: "private/audio", mediaType: "audio/ogg", size: stored.length, sha256: createHash("sha256").update(stored).digest("hex"), durationMs: 1000 }] };
  await repository.add(record);
  return { source, repository, track, record, stored, deny: () => { permitted = false; }, serve: (bytes: Buffer) => { served = bytes; }, opens: () => opens };
}

test("the speech source ties bytes and the first valid packet to one authorized microphone", async () => {
  const f = await fixture();
  const signal = AbortSignal.timeout(1000);
  assert.deepEqual(await f.source.describe(context, "rec"), { recording: "rec", call: "call", revision: 5, microphones: [
    { track: "mic", endpoint: "endpoint1", object: "mic.ogg", offsetMs: 180, durationMs: 1000 }] });
  await assert.rejects(f.source.read(context, "rec", 4, "mic", signal), /source recording changed/i);
  await assert.rejects(f.source.read(context, "rec", 5, "screen", signal), /not available/);
  await assert.rejects(f.source.read(context, "rec", undefined as unknown as number, "mic", signal), { code: "invalid_input" });
  await assert.rejects(f.source.authorize(context, "rec", Number.NaN), { code: "invalid_input" });
  assert.equal(f.opens(), 0);
  assert.deepEqual(await f.source.read(context, "rec", 5, "mic", signal), f.stored);
  f.serve(Buffer.alloc(f.stored.length));
  await assert.rejects(f.source.read(context, "rec", 5, "mic", signal), /verified audio/);
  f.serve(Buffer.alloc(f.stored.length + 1));
  await assert.rejects(f.source.read(context, "rec", 5, "mic", signal), /verified audio/);
  f.deny();
  await assert.rejects(f.source.authorize(context, "rec", 5), /withdrawn/);
  await assert.rejects(f.source.read(context, "rec", 5, "mic", signal), /withdrawn/);
  assert.equal(f.opens(), 3);
});

test("a departing publisher's last Opus packet is available without admitting an interior break", async () => {
  const f = await fixture();
  let revision = f.record.revision;
  async function leave(atMs: number, endMs: number) {
    const tracks = [{ ...f.track, endMs }];
    const marks = [{ kind: "left" as const, track: f.track.id, atMs }];
    assert.ok(await f.repository.put({ ...f.record, tracks, marks, revision: revision + 1 }, revision));
    revision++;
    return f.source.describe(context, "rec");
  }
  const result = await leave(1167, 1167);
  assert.equal(result.microphones[0].durationMs, 1000);
  await assert.rejects(leave(900, 900), { code: "unsupported" });
  await assert.rejects(leave(1167, 1180), { code: "unsupported" });
});

test("a partial recording can transcribe its intact microphone without moving words across a damaged one", async () => {
  const f = await fixture();
  const damaged = { ...f.track, id: "damaged", object: "damaged.ogg", segments: [
    { index: 0, startMs: 0, endMs: 300, state: "valid" as const },
    { index: 1, startMs: 450, endMs: 900, state: "valid" as const },
  ] };
  const partial: RecordingRecord = { ...f.record, state: "partial", revision: 6, tracks: [damaged, f.track],
    objects: [...f.record.objects, { ...f.record.objects[0], name: "damaged.ogg", track: damaged.id }] };
  assert.ok(await f.repository.put(partial, 5));
  const found = await f.source.describe(context, "rec");
  assert.deepEqual(found.microphones.map(mic => [mic.track, mic.offsetMs]), [["mic", 180]]);
  assert.deepEqual(await f.source.read(context, "rec", 6, "mic", AbortSignal.timeout(1000)), f.stored);
  await assert.rejects(f.source.read(context, "rec", 6, damaged.id, AbortSignal.timeout(1000)), { code: "not_found" });
  assert.equal(f.opens(), 1);
  assert.ok(await f.repository.put({ ...partial, revision: 7, tracks: [damaged] }, 6));
  await assert.rejects(f.source.describe(context, "rec"), { code: "unsupported" });
});

test("speech reads each stored manifest segment by its own index across a missing interval", async () => {
  const f = await fixture();
  const base = f.record.objects[0];
  const segments = [
    { index: 0, startMs: 100, endMs: 1100, state: "valid" as const, object: "early.ogg" },
    { index: 1, startMs: 1100, endMs: 2000, state: "interrupted" as const },
    { index: 2, startMs: 2_400_000, endMs: 2_401_000, state: "valid" as const, object: "late.ogg" },
  ];
  assert.ok(await f.repository.put({ ...f.record, state: "partial", revision: 6, tracks: [{ ...f.track, segments }],
    objects: [base, ...["early.ogg", "late.ogg"].map(name => ({ ...base, name, key: name }))] }, 5));
  const { microphones } = await f.source.describe(context, "rec");
  assert.deepEqual(microphones.map(part => [part.track, part.endpoint, part.segment, part.offsetMs, part.object]), [
    ["mic", "endpoint1", 0, 100, "early.ogg"], ["mic", "endpoint1", 2, 2_400_000, "late.ogg"],
  ]);
  const signal = AbortSignal.timeout(1000);
  for (const index of [1, undefined, 3]) await assert.rejects(f.source.read(context, "rec", 6, "mic", signal, index), { code: "not_found" });
  assert.equal(f.opens(), 0);
  assert.deepEqual(await f.source.read(context, "rec", 6, "mic", signal, 2), f.stored);
  f.deny();
  await assert.rejects(f.source.read(context, "rec", 6, "mic", signal, 0), /withdrawn/);
  assert.equal(f.opens(), 1);
});

test("a ready recording accounts for every microphone and interval before speech can run", async () => {
  const f = await fixture(), base = f.record.objects[0];
  const first = { index: 0, startMs: 100, endMs: 1100, state: "valid" as const, object: "early.ogg" };
  const last = { index: 1, startMs: 1100, endMs: 2100, state: "valid" as const };
  const track = { ...f.track, gaps: [], segments: [first, last] };
  const objects = [{ ...base, durationMs: 2000 }, { ...base, name: "early.ogg" }];
  const record = { ...f.record, tracks: [track], objects, revision: 6 };
  assert.ok(await f.repository.put(record, 5));
  // Both original intervals fit the independently recorded whole object exactly.
  assert.deepEqual((await f.source.describe(context, "rec")).microphones.map(part => [part.object, part.offsetMs, part.durationMs]), [["mic.ogg", 100, 2000]]);
  const missing = { ...record, objects: objects.slice(1), revision: 7 };
  assert.ok(await f.repository.put(missing, 6));
  await assert.rejects(f.source.describe(context, "rec"), { code: "unsupported" });
  assert.ok(await f.repository.put({ ...missing, state: "partial", revision: 8 }, 7));
  assert.deepEqual((await f.source.describe(context, "rec")).microphones.map(part => part.object), ["early.ogg"]);
  assert.ok(await f.repository.put({ ...record, tracks: [{ ...track, endpoint: "" }, track], revision: 9 }, 8));
  await assert.rejects(f.source.describe(context, "rec"), { code: "unsupported" });
  assert.equal(f.opens(), 0);
});

test("a bounded joined microphone must account for every part without a discontinuity", async () => {
  const f = await fixture();
  const parts = [{ index: 0, startMs: 180, endMs: 680, state: "valid" as const, object: "first.ogg" },
    { index: 1, startMs: 680, endMs: 1180, state: "valid" as const, object: "second.ogg" }];
  const track = { ...f.track, segments: parts };
  const joined = f.record.objects[0];
  const objects = [joined, ...parts.map(p => ({ ...joined, name: p.object, key: p.object, durationMs: 500 }))];
  let revision = 5;
  const install = async (update: Partial<RecordingRecord> = {}) => {
    assert.ok(await f.repository.put({ ...f.record, tracks: [track], objects, ...update, revision: revision + 1 }, revision));
    revision++;
    return f.source.describe(context, "rec");
  };
  const allowed = await install();
  assert.deepEqual(allowed.joinedMicrophones, [{ track: "mic", endpoint: "endpoint1", object: "mic.ogg", offsetMs: 180, durationMs: 1000 }]);
  assert.equal(allowed.microphones.length, 2);
  assert.deepEqual(await f.source.read(context, "rec", revision, "mic", AbortSignal.timeout(1000)), f.stored);
  for (const update of [
    { marks: [{ atMs: 680, kind: "muted" as const, track: "mic" }] },
    { marks: [{ atMs: 80, kind: "muted" as const, track: "mic" }] },
    { marks: [{ atMs: 680, kind: "epoch" as const }] },
    { tracks: [{ ...track, gaps: [{ startMs: 679, endMs: 681 }] }] },
    { tracks: [{ ...track, segments: [parts[0], { ...parts[1], index: 2 }] }] },
    { objects: [{ ...joined, durationMs: 999 }, ...objects.slice(1)] },
    { objects: [{ ...joined, size: 25_000_001 }, ...objects.slice(1)] },
  ]) {
    assert.equal((await install(update)).joinedMicrophones, undefined);
    await assert.rejects(f.source.read(context, "rec", revision, "mic", AbortSignal.timeout(1000)), { code: "not_found" });
  }
  assert.ok((await install({ marks: [{ atMs: 680, kind: "muted", track: "another-mic" }] })).joinedMicrophones);
  f.deny();
  await assert.rejects(f.source.read(context, "rec", revision, "mic", AbortSignal.timeout(1000)), { code: "forbidden" });
  assert.equal(f.opens(), 1);
});

test("a missing independent binding never bypasses the joined microphone admission", async () => {
  const f = await fixture(), base = f.record.objects[0];
  const first = { index: 0, startMs: 180, endMs: 680, state: "valid" as const, object: "first.ogg" };
  const missing = { index: 1, startMs: 680, endMs: 1180, state: "valid" as const };
  const track = { ...f.track, segments: [first, missing] };
  const original = { ...base, name: first.object, durationMs: 500 };
  const record = { ...f.record, tracks: [track], objects: [base, original] };
  let revision = record.revision;
  const signal = AbortSignal.timeout(1000);
  for (const change of [
    { tracks: [{ ...track, gaps: [{ startMs: 670, endMs: 690 }] }] },
    { gaps: [{ startMs: 670, endMs: 690 }] },
    { marks: [{ kind: "muted" as const, atMs: 170, track: "mic" }] },
    { marks: [{ kind: "epoch" as const, atMs: 680 }] },
    { tracks: [{ ...track, segments: [first, { ...missing, index: 3 }] }] },
    { tracks: [{ ...track, segments: [first, { ...missing, object: "lost.ogg" }] }] },
    { objects: [{ ...base, size: 25_000_001 }, original] },
    { tracks: [{ ...track, segments: [first, { ...missing, endMs: 1_800_181 }] }], objects: [{ ...base, durationMs: 1_800_001 }, original] },
  ]) {
    assert.ok(await f.repository.put({ ...record, ...change, revision: ++revision }, revision - 1));
    await assert.rejects(f.source.describe(context, "rec"), { code: "unsupported" });
    await assert.rejects(f.source.read(context, "rec", revision, "mic", signal), { code: "unsupported" });
    assert.ok(await f.repository.put({ ...record, ...change, state: "partial", revision: ++revision }, revision - 1));
    assert.deepEqual((await f.source.describe(context, "rec")).microphones.map(part => part.object), [first.object]);
    await assert.rejects(f.source.read(context, "rec", revision, "mic", signal), { code: "not_found" });
    assert.deepEqual(await f.source.read(context, "rec", revision, "mic", signal, 0), f.stored);
  }
  assert.equal(f.opens(), 8);
  assert.ok(await f.repository.put({ ...f.record, objects: [{ ...base, durationMs: 1007 }], revision: ++revision }, revision - 1));
  assert.equal((await f.source.describe(context, "rec")).microphones[0].durationMs, 1007);
});

test("only a complete overlap plan bound to the uninterrupted original microphone can disclose a window", async () => {
  const f = await fixture(), original = { ...f.record.objects[0], durationMs: 1_805_000 };
  const starts = [0, 600_000, 1_200_000, 1_800_000];
  const parts = starts.map((at, index) => ({ index, startMs: 180 + at, endMs: 180 + (starts[index + 1] ?? original.durationMs), state: "valid" as const,
    object: "piece" + index }));
  const track = { ...f.track, segments: parts };
  const entries = [0, 570_000, 1_140_000, 1_710_000].map((startMs, index) => ({ ...original, name: "window-" + index, mediaType: "audio/flac",
    durationMs: Math.min(600_000, original.durationMs - startMs), speech: { index, count: 4, original: original.sha256, startMs, sourceDurationMs: original.durationMs } }));
  const originals = [original, ...parts.map(p => ({ ...original, name: p.object, durationMs: p.endMs - p.startMs }))];
  const record = { ...f.record, tracks: [track], objects: [...originals, ...entries] };
  let revision = record.revision;
  const install = async (change: Partial<RecordingRecord>) => {
    revision++;
    assert.ok(await f.repository.put({ ...record, ...change, revision }, revision - 1));
    return f.source.describe(context, "rec");
  };
  const read = (window: number) => f.source.read(context, "rec", revision, "mic", AbortSignal.timeout(1000), { window });
  assert.equal((await install({})).speechWindows?.length, 4);
  assert.deepEqual(await read(2), f.stored);
  for (const change of [
    { marks: [{ kind: "muted" as const, track: "mic", atMs: 590_100 }] },
    { marks: [{ kind: "epoch" as const, atMs: 590_100 }] },
    { gaps: [{ startMs: 590_100, endMs: 590_110 }] },
    { objects: [...originals, ...entries.slice(1)] },
    { objects: [...originals, ...entries.slice(0, -1)] },
    { objects: [...originals, ...entries.map((e, i) => i === 1 ? { ...e, speech: { ...e.speech, original: "foreign" } } : e)] },
    { objects: [...originals, ...entries.map((e, i) => i === 1 ? { ...e, size: 25_000_001 } : e)] },
  ]) {
    assert.equal((await install(change)).speechWindows, undefined);
    await assert.rejects(read(2), { code: "not_found" });
  }
  const single = await install({ tracks: [{ ...track, segments: [{ index: 0, state: "valid", startMs: 180, endMs: 180 + original.durationMs }] }] });
  assert.deepEqual(single.microphones, single.speechWindows);
  await assert.rejects(f.source.read(context, "rec", revision, "mic", AbortSignal.timeout(1000)), { code: "not_found" });
  f.deny();
  await assert.rejects(read(1), { code: "forbidden" });
  assert.equal(f.opens(), 1);
});
