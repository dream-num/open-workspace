import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallExits, CallTracks } from "@open-workspace/server-core/call-exits";
import type { ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import type { Calls } from "@open-workspace/server-core/calls";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { memoryRecordings } from "./repository.ts";
import { RecorderError, type RecorderClient } from "./recorder-client.ts";
import type { RecordingResidency } from "./residency.ts";
import { createRecordings, gapsOf } from "./service.ts";

/*
 * The recording service alone, with stand-ins for what it reaches through ports: what a test of the whole server
 * cannot arrange, such as a call whose media is end-to-end encrypted, which no provider of the workspace offers
 * (RAT-18), and the arithmetic of gaps (RTC-039, RTC-042).
 */

const ada: ExecutionContext = { workspace: "acme", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" };
function harness(tracks: Partial<CallTracks> | undefined, settings: Record<string, unknown> = {}, residency?: RecordingResidency) {
  const asked: string[] = [];
  const configuration = {
    async value(key: string) { return ({ "recording.recorderUrl": "http://recorder.internal", "recording.allowed": true, "recording.exitAddresses": ["127.0.0.1"], ...settings })[key]; },
    async secret() { return "s".repeat(32); },
  } as unknown as ConfigurationService;
  const permissions = { async record() {}, async artifact() {}, register() {}, registerJobs() {}, async job() {} } as unknown as ArtifactPermissions;
  const calls = {
    async get(_ctx: ExecutionContext, id: string) { return { id, origin: { type: "meet.meeting", id: "m1" }, title: "Weekly" }; },
    async participant() { return { id: "p1", role: "host", admission: "admitted" }; },
  } as unknown as Calls;
  const exits = {
    async tracks() { return tracks && { over: false, mediaEpoch: 1, ready: true, encryption: "transport", tracks: [], ...tracks }; },
    watch() { return () => {}; },
  } as unknown as CallExits;
  const recorder = { async call(method: string) { asked.push(method); throw new RecorderError("unreachable", "The recorder did not answer."); } } as unknown as RecorderClient;
  const repository = memoryRecordings();
  const recordings = createRecordings({ repository, configuration, permissions, calls, exits, events: { async publish() { return {} as never; } }, log() {}, recorder, ...(residency ? { residency } : {}) });
  return { recordings, repository, asked };
}

test("a call whose media is end-to-end encrypted is not recorded by a server, and says so (RAT-18, RTC-035)", async () => {
  const { recordings, repository, asked } = harness({ encryption: "end-to-end" });
  await assert.rejects(recordings.start(ada, { call: "c1" }), (error: unknown) => error instanceof WorkspaceError && error.code === "unsupported" && /end-to-end encrypted/.test(error.message));
  assert.deepEqual(await repository.ofCalls("acme", ["c1"], 10), [], "nothing was asked for");
  assert.equal(asked.includes("session.open"), false, "the recorder was never asked to record");
  const status = await recordings.status(ada, "c1");
  assert.deepEqual(status.start.allowed, false);
  assert.match(status.start.reason!, /end-to-end encrypted/);
});

test("without a media service or a recorder, recording is not configured and says which (RTC-059)", async () => {
  const noMedia = harness(undefined);
  await assert.rejects(noMedia.recordings.start(ada, { call: "c1" }), (error: unknown) => error instanceof WorkspaceError && error.code === "not_configured" && /media service/.test(error.message));
  const noRecorder = createRecordings({ repository: memoryRecordings(), configuration: { async value() { return undefined; }, async secret() { return undefined; } } as unknown as ConfigurationService,
    permissions: { async record() {} } as unknown as ArtifactPermissions, calls: { async get() { return { id: "c1", origin: { type: "x", id: "y" } }; } } as unknown as Calls,
    events: { async publish() { return {} as never; } }, log() {} });
  await assert.rejects(noRecorder.start(ada, { call: "c1" }), (error: unknown) => error instanceof WorkspaceError && error.code === "not_configured" && /recorder service/.test(error.message));
});

test("starting twice answers the recording in progress (RAT-19)", async () => {
  const { recordings, repository } = harness({});
  const first = await recordings.start(ada, { call: "c1", operationId: randomUUID() });
  const second = await recordings.start(ada, { call: "c1", operationId: randomUUID() });
  assert.equal(first.recording?.id, second.recording?.id);
  assert.equal((await repository.ofCalls("acme", ["c1"], 10)).length, 1);
});

test("gaps are the spans no valid segment covers, and nothing outside the span asked for (RTC-039, RTC-042)", () => {
  assert.deepEqual(gapsOf([], 0, 100), [{ startMs: 0, endMs: 100 }]);
  assert.deepEqual(gapsOf([{ startMs: 0, endMs: 100 }], 0, 100), []);
  assert.deepEqual(gapsOf([{ startMs: 60, endMs: 80 }, { startMs: 10, endMs: 40 }], 0, 100), [{ startMs: 0, endMs: 10 }, { startMs: 40, endMs: 60 }, { startMs: 80, endMs: 100 }]);
  assert.deepEqual(gapsOf([{ startMs: 10, endMs: 50 }, { startMs: 30, endMs: 70 }], 20, 60), []);
});

test("a recording already kept is held to the residency policy as it stands now: read, but not played, exported or shared", async () => {
  let narrowed = false;
  const residency = {
    async refusal() { return undefined; },
    async storing() { return narrowed ? new WorkspaceError("forbidden", "Data of acme may not be stored in region eu-central.") : undefined; },
    async placements() { return []; }, async region() { return undefined; },
  } as unknown as RecordingResidency;
  const { recordings, repository } = harness({}, {}, residency);
  await recordings.start(ada, { call: "c1", operationId: randomUUID() });
  const [kept] = await repository.ofCalls("acme", ["c1"], 10);
  assert.ok(kept);
  narrowed = true;
  assert.equal((await recordings.get(ada, kept.id)).id, kept.id);
  for (const attempt of [() => recordings.object(ada, kept.id, "audio", false), () => recordings.export(ada, kept.id), () => recordings.share(ada, kept.id, "bob", "viewer")]) {
    await assert.rejects(attempt(), (error: WorkspaceError) => error.code === "forbidden" && /no longer allows keeping this recording here: .*eu-central/.test(error.message));
  }
});
