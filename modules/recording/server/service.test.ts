import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallExits, CallTracks } from "@open-workspace/server-core/call-exits";
import type { ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import type { Calls } from "@open-workspace/server-core/calls";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryRecordings } from "./repository.ts";
import { RecorderError, type RecorderClient } from "./recorder-client.ts";
import type { RecordingResidency } from "./residency.ts";
import { createRecordings, FINALIZE_KIND, gapsOf, RECORDING_QUEUE, type RecordingServiceOptions } from "./service.ts";

/*
 * The recording service alone, with stand-ins for what it reaches through ports: what a test of the whole server
 * cannot arrange, such as a call whose media is end-to-end encrypted, which no provider of the workspace offers
 * (RAT-18), and the arithmetic of gaps (RTC-039, RTC-042).
 */

const ada: ExecutionContext = { workspace: "acme", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" };
function harness(tracks: Partial<CallTracks> | undefined, settings: Record<string, unknown> = {}, options: Pick<RecordingServiceOptions, "residency" | "tasks" | "schedule"> = {}) {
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
    async renew() {}, watch() { return () => {}; },
  } as unknown as CallExits;
  const recorder = { async call(method: string) { asked.push(method); throw new RecorderError("unreachable", "The recorder did not answer."); } } as unknown as RecorderClient;
  const repository = memoryRecordings();
  const recordings = createRecordings({ repository, configuration, permissions, calls, exits, events: { async publish() { return {} as never; } }, log() {}, recorder, ...options });
  return { recordings, repository, recorder, exits, asked };
}

test("an accepted automatic request is no longer advertised when the recorder never opens", async t => {
  for (const stopped of [false, true]) {
    const { recordings, repository, recorder } = harness({}, { "recording.transcription": "ready" }, {
      schedule: async () => ({ organizer: ada.actor.id, invitees: [] }),
    });
    recordings.automatic.onStart(async () => {});
    if (!stopped) t.mock.method(recorder, "call", async () => { throw new RecorderError("not_found", "This session is unavailable."); });
    await recordings.start(ada, { call: "c1" });
    await recordings.idle();
    if (stopped) await recordings.stop(ada, "c1");
    const [row] = await repository.ofCalls(ada.workspace, ["c1"], 1);
    assert.deepEqual([row.state, row.transcription], ["failed", undefined]);
  }
});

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

test("recording still starts when the optional meeting clock is unavailable", async () => {
  const { recordings, repository } = harness({}, {}, { schedule: async () => { throw new Error("Schedule unavailable."); } });
  const state = await recordings.start(ada, { call: "c1" });
  assert.ok(state.recording);
  assert.equal((await repository.get(ada.workspace, state.recording.id))?.originTimeZone, undefined);
});

test("starting twice answers the recording in progress (RAT-19)", async () => {
  const { recordings, repository } = harness({});
  const first = await recordings.start(ada, { call: "c1", operationId: randomUUID() });
  const second = await recordings.start(ada, { call: "c1", operationId: randomUUID() });
  assert.equal(first.recording?.id, second.recording?.id);
  assert.equal((await repository.ofCalls("acme", ["c1"], 10)).length, 1);
});

test("automatic recording never restarts a stopped or deleted capture; a host can still record manually", async () => {
  const { recordings, repository } = harness({});
  const first = await recordings.start(ada, { call: "c1", oncePerCall: true });
  const id = first.recording!.id;
  await recordings.idle();
  await recordings.stop(ada, "c1");
  for (const deleted of [false, true]) {
    if (deleted) {
      const previous = (await repository.get(ada.workspace, id))!;
      await repository.put({ ...previous, deletedAt: Date.now(), revision: previous.revision + 1 }, previous.revision);
    }
    await recordings.start(ada, { call: "c1", oncePerCall: true });
    assert.equal(await repository.current(ada.workspace, "c1"), undefined);
  }
  const manual = await recordings.start(ada, { call: "c1" });
  assert.notEqual(manual.recording?.id, id);
  assert.ok(manual.recording?.id);
});

test("a stop that loses a revision leaves no finalization task for a worker to take (RTC-040, RTC-062)", async (t) => {
  const queue = memoryTasks();
  const tasks = createTasks({ repository: queue });
  const { recordings, repository, recorder } = harness({}, {}, { tasks });
  tasks.defineQueue({ name: RECORDING_QUEUE, concurrency: 1, timeoutMs: 1000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 1 });
  tasks.define({ kind: FINALIZE_KIND, queue: RECORDING_QUEUE, description: "Finalize the recording",
    run: ({ recording }: { recording: string }, { context, signal }) => recordings.finalize(recording, context, signal) });
  const current = await repository.add({ workspace: ada.workspace, id: "r1", call: "c1", origin: { type: "meet.meeting", id: "m1" },
    startedBy: ada.actor, mode: "audio", operationId: "start", state: "recording", requestedAt: 1, startedAt: 1, updatedAt: 1,
    revision: 1, tracks: [], marks: [], objects: [], gaps: [] });
  const waiting: number[] = [];
  t.mock.method(recorder, "call", async () => {
    // A media update wins while the first stop waits for the recorder. Observe the real queue before the retry.
    waiting.push(await queue.waiting(RECORDING_QUEUE, ada.workspace));
    if (waiting.length === 1) await repository.put({ ...current, revision: 2 }, current.revision);
    return { elapsedMs: 20 };
  });

  await recordings.stop(ada, current.call);
  await recordings.stop(ada, current.call);
  assert.deepEqual(waiting, [0, 0], "no worker can take a task from the lost revision");
  const stopped = await repository.get(ada.workspace, current.id);
  assert.equal(stopped?.state, "finalizing");
  const queued = await queue.list({ workspace: ada.workspace, queue: RECORDING_QUEUE, limit: 10 });
  assert.deepEqual(queued.map(({ id, input }) => ({ id, input })), [{ id: stopped.task, input: { recording: current.id } }]);
});

test("a blocked maintenance pass allows another live sweep to renew media exits", async (t) => {
  const tasks = createTasks({ repository: memoryTasks() });
  const source: CallTracks["tracks"][number] = { id: "microphone", participant: "p1", user: ada.actor, endpoint: "device",
    source: "microphone", kind: "audio", paused: false, mediaEpoch: 1 };
  const { recordings, repository, exits, recorder } = harness({ tracks: [source] }, {}, { tasks });
  t.mock.method(recorder, "call", async () => ({ recordingId: "live", state: "open", elapsedMs: 1, tracks: [] }));
  const active = await repository.add({ workspace: ada.workspace, id: "live", call: "c1", origin: { type: "meet.meeting", id: "m1" },
    startedBy: ada.actor, mode: "audio", operationId: "start", state: "recording", requestedAt: 1, startedAt: 1, updatedAt: 1, revision: 1,
    tracks: [{ ...source, sourceTrack: source.id, state: "receiving", exit: "exit", exitOperation: "opened", segments: [], gaps: [] }], marks: [], objects: [], gaps: [] });
  await repository.add({ ...active, id: "unfinished", call: "c2", state: "finalizing", task: "receipt" });
  let reached!: () => void, release!: () => void;
  const lookup = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(tasks, "completed", async () => { reached(); await held; });
  const renew = t.mock.method(exits, "renew");
  const signal = AbortSignal.timeout(5000);
  const maintenance = recordings.recover(signal);
  await lookup;
  try {
    assert.equal(recordings.recover(signal), maintenance, "an overlapping maintenance tick joins the pending pass");
    await recordings.sweep();
    assert.equal(renew.mock.callCount(), 1, "the active capture renews before the held receipt lookup returns");
  } finally {
    release();
    await maintenance;
  }
});

test("a finalizer whose effective grant is read-only refuses before consulting a recorder", async (t) => {
  const { recordings, repository, asked } = harness({});
  const lookup = t.mock.method(repository, "get");
  await assert.rejects(recordings.finalize("r1", { ...ada, scopes: ["read"] }, AbortSignal.timeout(5000)),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden");
  assert.equal(lookup.mock.callCount(), 0, "no recording, recorder, storage or Drive path is entered");
  assert.deepEqual(asked, []);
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
  const { recordings, repository } = harness({}, {}, { residency });
  await recordings.start(ada, { call: "c1", operationId: randomUUID() });
  const [kept] = await repository.ofCalls("acme", ["c1"], 10);
  assert.ok(kept);
  narrowed = true;
  assert.equal((await recordings.get(ada, kept.id)).id, kept.id);
  for (const attempt of [() => recordings.object(ada, kept.id, "audio", false), () => recordings.export(ada, kept.id), () => recordings.share(ada, kept.id, "bob", "viewer")]) {
    await assert.rejects(attempt(), (error: WorkspaceError) => error.code === "forbidden" && /no longer allows keeping this recording here: .*eu-central/.test(error.message));
  }
});
