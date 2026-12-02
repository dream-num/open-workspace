import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { CallRecordingStatus, RecordingView } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { CALLS, CALL_SCHEDULES, type Calls } from "@open-workspace/server-core/calls";
import { toolName } from "@open-workspace/core/capability";
import { MODELS, type ModelService, type TranscribeInput } from "@open-workspace/server-core/models";
import { RetryLater, TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { device, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";
import { installed } from "./server.ts";
import { configureMinutes } from "./minutes.testing.ts";
import { configureSpeech } from "./transcription.testing.ts";

/*
 * Recording a call through the server as it is put together (R5; docs/requirements-rtc-meet.md: RAT-19 to RAT-22, and
 * RAT-18's label), on both databases: the capabilities over HTTP and MCP, the playback route, the media service's
 * RPC against the stand-in of rtc-media.testing.ts, which now makes exits, and the recorder's protocol against the
 * stand-in of tests/support/recorder.ts, started as a process of its own as a recorder would be. Neither forwards or
 * writes media: what is shown is the order of things, who may do what, the timeline and the states, not that a file
 * plays. Drive and Office are not installed: the recording's files are delivered all the same (RAT-22).
 */

const recorderScript = fileURLToPath(new URL("../../../tests/support/recorder.ts", import.meta.url));
const context = (id: string, workspace = "default"): ExecutionContext => ({
  workspace, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
});
const people = ["ada", "bob", "cho", "dee"] as const;

async function recorderStandIn(t: TestContext, secret: string, sample: boolean) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript, ...(sample ? ["--opus-sample"] : [])], {
    env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => new Promise<void>((resolve) => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill(); }));
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /listens on port (\d+)/.exec(chunk.toString()); if (found) resolve(`http://127.0.0.1:${found[1]}`); });
    child.once("exit", (code) => reject(new Error(`The recorder stand-in stopped with ${code}.`)));
  });
  return {
    url,
    async fault(fault?: string) { await fetch(`${url}/test/fault`, { method: "POST", body: JSON.stringify(fault ? { fault } : {}) }); },
    async sessions() { return await (await fetch(`${url}/test/sessions`, { method: "POST" })).json() as { recordingId: string; missedHeartbeats?: number; tracks: { trackId: string; state: string; rtpParameters?: unknown; srtp: boolean }[] }[]; },
  };
}

async function recording(t: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}, sample = false) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const mediaSecret = randomBytes(32).toString("hex"), recorderSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, mediaSecret);
  const recorder = await recorderStandIn(t, recorderSecret, sample);
  let calls!: Calls;
  let tasks!: Tasks;
  let authorization!: Authorization;
  let models: ModelService | undefined;
  const roster = new Map<string, Set<string>>();
  const organizers = new Map<string, string>();
  // A room its people are in; its first is its host, and owns it, so that a recording of it can be shared.
  const fixture: ServerModule = {
    manifest: { id: "recfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS, CALL_SCHEDULES, AUTHORIZATION, TASKS], optional: [MODELS] },
    start(_ctx, services) {
      calls = services.get(CALLS);
      tasks = services.get(TASKS);
      authorization = services.get(AUTHORIZATION);
      models = services.find(MODELS);
      services.get(CALL_SCHEDULES).register({ type: "recfixture.room", async schedule(workspace, origin) {
        const organizer = organizers.get(`${workspace}/${origin.id}`);
        const invitees = [...roster.get(`${workspace}/${origin.id}`) ?? []].filter(id => id !== organizer);
        return organizer ? { organizer, invitees } : undefined;
      } });
      calls.origin({ type: "recfixture.room", async admit(ctx, origin) {
        const members = roster.get(`${ctx.workspace}/${origin.id}`);
        return { outcome: members?.has(ctx.actor.id) ? "admit" : "deny", role: [...members ?? []][0] === ctx.actor.id ? "host" : "participant", source: "room.member", reason: "A member of the room" };
      } });
      authorization.register({ type: "recfixture.room", async resolve(workspace, ids) {
        return new Map(ids.filter((id) => roster.has(`${workspace}/${id}`)).map((id) => [id, { owner: [...roster.get(`${workspace}/${id}`)!][0], parents: [] }]));
      } });
      return {};
    },
  };
  const settings = {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-recording-tests",
    WORKSPACE_MODULES: "organization,authorization,rtc,recording,recfixture",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: mediaSecret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RECORDING_URL: recorder.url, WORKSPACE_RECORDING_SECRET: recorderSecret, WORKSPACE_RECORDING_ALLOWED: "true",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }), ...variables,
  };
  const app = await accountsServer(t, settings, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const reopen = (t: TestContext, worker: "off" | "embedded") => accountsServer(t, { ...settings, WORKSPACE_DATA: app.data, WORKSPACE_WORKER: worker }, [...installed, fixture]);
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const who = {} as Record<(typeof people)[number], Headers>;
  for (const id of people) who[id] = await app.person(id, "member");
  async function start(members: string[], organizer = members[0]) {
    const room = randomUUID();
    roster.set(`default/${room}`, new Set(members));
    organizers.set(`default/${room}`, organizer);
    return calls.start(context(members[0]), { mode: "meeting", origin: { type: "recfixture.room", id: room }, operationId: randomUUID() });
  }
  /** Joins, opens the signaling session and its transports, as a device does. */
  async function enter(headers: Headers, call: string, admitted?: JoinAnswer) {
    const joined = admitted ?? (await app.capability("rtc.call.join", { call }, headers)).body;
    assert.equal(joined.media?.state, "ready", JSON.stringify(joined));
    const client = await signalingClient(t, port, headers, { callId: call, endpointId: joined.endpoint, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant });
    const transports = await client.transports(device(opus, vp8));
    const publish = async (source: "microphone" | "camera") =>
      (await client.ok("producer.create", { transport: transports.send, source, rtpParameters: track(source === "microphone" ? opus : vp8) })).producer;
    return { client, transports, publish, endpoint: joined.endpoint as string };
  }
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }
  const capability = async (id: string, input: object, headers: Headers) => app.capability(id, input, headers);
  const status = async (call: string, headers: Headers) => (await capability("recording.call.get", { call }, headers)).body as CallRecordingStatus;
  const view = async (id: string, headers: Headers) => (await capability("recording.recording.get", { recording: id }, headers)).body as RecordingView;
  /** Waits until the call's recording reaches a state, read as its owner. */
  const reaches = (id: string, headers: Headers, states: string[]) => eventually(() => view(id, headers), (found) => states.includes(found.state), `the recording reaches ${states.join(" or ")}`, 30_000);
  const events = (type: string) => app.database.work.outbox.list({ workspace: "default", type, limit: 100 });
  return { app, media, recorder, tasks, authorization, models: models as ModelService | undefined, who, start, enter, eventually, capability, status, view, reaches, events, reopen, repository: app.database.recordings };
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an organizer requests private notes during an existing recording without changing automatic settings", async t => {
  const { app, who, enter, capability, eventually, repository, tasks } = await recording(t, engine, {
    WORKSPACE_RECORDING_TRANSCRIPTION: "off", WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,meet,recording,recfixture,models,transcription,minutes",
  }, true);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const admin = await app.person("admin", "owner");
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  await configureMinutes((id, args) => capability(id, args, admin), model);
  const ok = async (id: string, input: object, person = who.ada) => {
    const result = await capability(id, input, person);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
    return result.body;
  };
  const { meeting } = await ok("meet.meeting.create", { title: "Product review", cohosts: ["bob"], invitees: ["cho"] });
  const join = async (person: Headers) => (await ok("meet.session.join", { code: meeting.code }, person)).join as JoinAnswer;
  const cohost = await join(who.bob), call = cohost.call.id;
  await join(who.ada);
  await join(who.cho);
  const device = await enter(who.bob, call, cohost);
  await device.publish("microphone");
  const capture = (await ok("recording.recording.start", { call }, who.bob)).recording.id;
  const input = { call, recording: capture };
  const row = await eventually(() => repository.get("default", capture), r => r?.state === "recording" && r.tracks.some(track => track.state === "receiving"), "the active recording receives audio");
  const citation = row!.tracks[0].id + ":0";
  const item = { kind: "topic", text: "Product review", segments: [citation], due: null };
  const configured = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ items: [item] }) }] }) });
  assert.ok(configured.ok);
  for (const member of [who.bob, who.cho]) {
    const denied = await capability("minutes.recording.request", input, member);
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
  }
  // Interrupt the handoff after generation commits, before the next task can be registered.
  const pause = "Simulated interruption before filing the private notes.";
  const enqueue = tasks.enqueue.bind(tasks);
  let interrupted: string | undefined;
  t.mock.method(tasks, "enqueue", (...args: Parameters<Tasks["enqueue"]>) => {
    if (args[0] === "minutes.recording.file" && !interrupted) {
      interrupted = args[2].taskId;
      throw new RetryLater(pause, 60_000);
    }
    return enqueue(...args);
  });
  const requested = await ok("minutes.recording.request", input);
  const tool = await app.mcp("tools/call", { name: "minutes_recording_request", arguments: input }, who.ada);
  assert.ok(!tool.body.result.isError, JSON.stringify(tool.body.result));
  assert.equal(JSON.parse(tool.body.result.content[0].text).task, requested.task);
  const events = await app.database.work.outbox.list({ workspace: "default", type: "minutes.recording.requested", limit: 10 });
  assert.equal(events.filter(event => event.subject === capture && event.actorid === "ada").length, 1);
  await ok("rtc.call.leave", { call });
  assert.equal((await capability("minutes.recording.request", input, who.ada)).status, 404);
  await ok("recording.recording.stop", { call }, who.bob);
  const filed = await eventually(() => repository.get("default", capture), r => !!r?.drive, "recording in the organizer's Drive");
  const speech = await eventually(() => ok("transcription.transcript.find", { recording: capture, sourceRevision: filed!.revision }), r => !!r.transcript, "requested transcript");
  const draft = await eventually(() => ok("minutes.summary.find", { transcript: speech.transcript }), r => !!r.summary, "private notes");
  const completed = await eventually(() => ok("minutes.summary.get", draft), r => r.state === "ready", "the draft from the original transcript");
  assert.ok(interrupted);
  await eventually(() => tasks.get(interrupted!), task => task?.waitingFor === pause, "the interrupted handoff is parked");
  await ok("transcription.transcript.edit", { transcript: speech.transcript, expectedRevision: completed.sourceRevision, segmentId: citation, text: "Corrected after the original draft." });
  assert.ok(await tasks.wake(interrupted, pause));
  const notes = await eventually(() => ok("minutes.summary.get", draft), r => !!r.documentRef, "private cited document", 45_000);
  assert.equal((await ok("minutes.summary.find", { transcript: speech.transcript })).summary, undefined);
  assert.ok(String(await ok("office.doc.read", { id: notes.documentRef.id })).includes(citation));
  assert.notEqual((await capability("office.doc.read", { id: notes.documentRef.id }, who.bob)).status, 200);
  await join(who.ada);
  const later = (await ok("recording.recording.start", { call }, who.bob)).recording.id;
  assert.notEqual(later, capture);
  await eventually(() => repository.get("default", later), row => row?.state === "recording", "the second capture starts");
  assert.equal((await capability("minutes.recording.request", input, who.ada)).status, 412);
  const next = await ok("minutes.recording.request", { call, recording: later });
  assert.notEqual(next.task, requested.task);
  await ok("organization.member.update", { userId: "ada", state: "suspended" }, admin);
  await ok("recording.recording.stop", { call }, who.bob);
  const cancelled = await eventually(() => tasks.get(next.task), task => task?.state === "cancelled", "suspending the organizer cancels their pending request");
  assert.equal(cancelled?.attempts, 0);
  const submissions = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string }[];
  assert.equal(submissions.filter(it => it.path === "/v1/audio/transcriptions").length, 1);
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": automatic Meet capture files the cited Smart Doc only for the organizer", async t => {
  const { app, who, enter, capability, eventually, status, repository, models } = await recording(t, engine, {
    WORKSPACE_RECORDING_TRANSCRIPTION: "ready", WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,meet,recording,recfixture,models,transcription,minutes",
  }, true);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const admin = await app.person("admin", "owner");
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  const ok = async (key: string, data: object, as: Headers = admin) => {
    const result = await capability(key, data, as);
    assert.equal(result.status, 200, key + ": " + JSON.stringify(result.body));
    return result.body;
  };
  await configureMinutes((id, args) => capability(id, args, admin), model);
  const settings = ["recording.autoStart", "minutes.automatic"];
  const { meeting } = await ok("meet.meeting.create", { title: "Review", cohosts: ["bob"], invitees: ["cho"] }, who.ada);
  const join = async (headers: Headers, mode?: "listen") => (await ok("meet.session.join", { code: meeting.code, mode }, headers)).join as JoinAnswer;
  const guest = await join(who.cho);
  const call = guest.call.id;
  assert.equal((await status(call, who.cho)).recording, undefined);
  for (const key of settings) await ok("admin.setting.change", { key, value: true, expectedVersion: 0 });
  await join(who.cho, "listen");
  assert.equal((await status(call, who.cho)).recording, undefined);
  const cohost = await join(who.bob);
  const device = await enter(who.bob, call, cohost);
  await device.publish("microphone");
  const started = (await status(call, who.bob)).recording;
  assert.equal(started?.startedBy.id, "bob");
  const id = started!.id;
  const row = await eventually(() => repository.get("default", id), r => !!r?.tracks.some(track => track.state === "receiving"), "capture receives the microphone");
  const citation = row!.tracks[0].id + ":0";
  const item = { kind: "topic", text: "Review the budget", segments: [citation], due: null };
  const scripted = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ items: [item] }) }] }) });
  assert.ok(scripted.ok);
  await join(who.ada);
  await ok("recording.recording.stop", { call }, who.ada);
  await join(who.bob, "listen");
  assert.equal((await repository.ofCalls("default", [call], 5)).length, 1);
  const filed = await eventually(() => repository.get("default", id), r => !!r?.drive, "recording filed");
  const speech = await eventually(() => ok("transcription.transcript.find", { recording: id, sourceRevision: filed!.revision }, who.ada), r => !!r.transcript, "organizer's transcript found");
  const draft = await eventually(() => ok("minutes.summary.find", { transcript: speech.transcript }, who.ada), r => !!r.summary, "private summary submitted");
  const summary = await eventually(() => ok("minutes.summary.get", draft, who.ada), r => !!r.documentRef, "organizer's Smart Doc saved", 45_000);
  assert.equal(summary.structuredResult[0].evidence[0].segmentId, citation);
  const file = summary.documentRef.id;
  const content = await ok("office.doc.read", { id: file }, who.ada);
  assert.ok(String(content).includes(citation));
  assert.notEqual((await capability("office.doc.read", { id: file }, who.bob)).status, 200);
  assert.notEqual((await capability("minutes.summary.get", draft, who.bob)).status, 200);

  // If policy changes after model selection, no transcript passages leave the workspace for the second call.
  assert.ok(models);
  const generate = models.generate.bind(models);
  let revoked = false;
  t.mock.method(models, "generate", async (input: Parameters<typeof generate>[0], context: ExecutionContext) => {
    await ok("admin.setting.change", { key: "minutes.automatic", value: false, expectedVersion: 1 });
    revoked = true;
    return generate(input, context);
  });
  const before = (await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string }[]).filter(r => r.path === "/v1/chat/completions").length;
  const later = (await ok("meet.meeting.create", { title: "Second review" }, who.ada)).meeting;
  const second = (await ok("meet.session.join", { code: later.code }, who.ada)).join as JoinAnswer;
  const next = (await status(second.call.id, who.ada)).recording!.id;
  await (await enter(who.ada, second.call.id, second)).publish("microphone");
  await eventually(() => repository.get("default", next), r => !!r?.tracks.some(track => track.state === "receiving"), "second capture receives the microphone");
  await ok("rtc.call.end", { call: second.call.id }, who.ada);
  const ended = await eventually(() => repository.get("default", next), r => !!r?.drive, "ending the meeting finalizes its recording");
  const source = await eventually(() => ok("transcription.transcript.find", { recording: next, sourceRevision: ended!.revision }, who.ada), r => !!r.transcript, "second transcript");
  const another = await eventually(() => ok("minutes.summary.find", source, who.ada), r => !!r.summary, "second summary submitted");
  const refused = await eventually(() => ok("minutes.summary.get", another, who.ada), r => r.state === "failed", "automatic minutes respect the policy change");
  assert.ok(revoked);
  assert.equal(refused.documentRef, undefined);
  const after = (await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string }[]).filter(r => r.path === "/v1/chat/completions").length;
  assert.equal(after, before);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: recording started twice is one recording, everyone sees it, a late track reaches the recorder once it is ready, and an arbitrary exit is refused (RAT-19, RAT-18's label)`, async (t) => {
  const { app, media, recorder, who, start, enter, eventually, capability, status, reaches, repository } = await recording(t, engine);
  const call = await start(["ada", "bob", "cho", "dee"]);
  const ada = await enter(who.ada, call.id);
  const mic = await ada.publish("microphone");
  await ada.publish("camera");
  const bob = await enter(who.bob, call.id);

  // A participant who is not a host may not record; the host may, once, however often she asks.
  assert.equal((await capability("recording.recording.start", { call: call.id }, who.bob)).status, 403);
  assert.deepEqual((await status(call.id, who.bob)).start, { allowed: false, reason: "Only the meeting's hosts can record." });
  const asked = await Promise.all([capability("recording.recording.start", { call: call.id }, who.ada), capability("recording.recording.start", { call: call.id }, who.ada)]);
  assert.deepEqual(asked.map((answer) => answer.status), [200, 200], JSON.stringify(asked.map((answer) => answer.body)));
  assert.equal(asked[0].body.recording.id, asked[1].body.recording.id);
  assert.equal((await capability("recording.recording.start", { call: call.id }, who.ada)).body.recording.id, asked[0].body.recording.id);
  assert.equal((await repository.ofCalls("default", [call.id], 10)).length, 1, "one recording");
  const id = asked[0].body.recording.id as string;

  // Everyone in the call sees that it is recorded, with how its media is protected: in transit, not end to end (RAT-18).
  const seen = await eventually(() => status(call.id, who.bob), (found) => found.recording?.state === "recording", "bob sees the recording");
  assert.deepEqual([seen.encryption, seen.recording?.startedBy.id, seen.start.allowed, seen.stop.allowed], ["transport", "ada", false, false]);
  assert.equal(JSON.stringify(seen).toLowerCase().includes("end-to-end"), false);

  // Audio mode: ada's microphone reaches the recorder, her camera does not. The exit is resumed only after the recorder said it is ready.
  await eventually(() => media.objects(call.id, "exit"), (exits) => exits.length === 1 && exits[0].paused === false, "the microphone's exit sends");
  const order = media.calls.map((entry) => entry.method).filter((method) => method.startsWith("exit."));
  assert.deepEqual(order.slice(0, 2), ["exit.create", "exit.resume"]);
  const session = (await recorder.sessions()).find((entry) => entry.recordingId === id)!;
  assert.deepEqual(session.tracks.map((entry) => [entry.trackId, entry.state, entry.srtp]), [[mic, "receiving", false]]);
  assert.ok(session.tracks[0].rtpParameters, "the recorder was told what it receives");
  assert.deepEqual(media.objects(call.id, "exit")[0].target?.ip, "127.0.0.1");

  const renewals = () => media.count("lease.renew", request => (request.rooms as { endpoints: string[] }[]).some(room => room.endpoints.includes("recording:" + id)));
  await eventually(renewals, n => n > 0, "a live recorder renews its exit");
  await recorder.fault("status-unavailable");
  const missed = async () => (await recorder.sessions()).find(entry => entry.recordingId === id)?.missedHeartbeats ?? 0;
  await eventually(missed, n => n > 0, "the recorder cannot confirm its capture");
  const before = renewals();
  await eventually(missed, n => n > 1, "a second missed recorder heartbeat");
  assert.equal(renewals(), before, "the workspace does not extend the recorder's lease while its control plane is down");
  await recorder.fault();
  await eventually(renewals, n => n > before, "a confirmed open capture can renew its lease again");

  // Someone joins later: they see the recording, and their microphone is recorded too.
  const cho = await enter(who.cho, call.id);
  assert.equal((await status(call.id, who.cho)).recording?.id, id);
  const choMic = await cho.publish("microphone");
  await eventually(() => media.objects(call.id, "exit"), (exits) => exits.length === 2, "the late microphone gets its exit");

  // The recorder asks for a track at an address no deployment allows: nothing is sent there, and the track says why.
  await recorder.fault("foreign-address");
  const bobMic = await bob.publish("microphone");
  const refused = await eventually(() => repository.get("default", id), (found) => found?.tracks.find((entry) => entry.sourceTrack === bobMic)?.state === "failed", "bob's track is refused");
  assert.match(refused!.tracks.find((entry) => entry.sourceTrack === bobMic)!.reason!, /does not allow/);
  assert.equal(media.count("exit.create", (request) => request.producerHandle === media.objects(call.id, "producer").find((entry) => entry.endpointId === bob.endpoint)?.handle), 0);
  await recorder.fault();
  // And the media service itself refuses a target its deployment does not allow, whoever asks.
  const producerHandle = media.objects(call.id, "producer")[0].handle;
  for (const ip of ["203.0.113.7", "10.0.0.1", "169.254.169.254"]) {
    const direct = await media.direct("exit.create", { callId: call.id, epoch: 1, endpointId: "recording:forged", operationId: randomUUID(), producerHandle, target: { ip, port: 9 } });
    assert.deepEqual([direct.status, direct.body.error?.code], [403, "forbidden"], ip);
  }
  // No capability or tool takes a target: the input schema has no such field.
  assert.equal((await capability("recording.recording.start", { call: call.id, target: { ip: "203.0.113.7", port: 9 } }, who.ada)).status, 400);
  assert.equal(choMic.length > 0, true);

  // Stopping is the host's too; the recording is finished in the queue and is ready.
  assert.equal((await capability("recording.recording.stop", { call: call.id }, who.bob)).status, 403);
  const stopped = await capability("recording.recording.stop", { call: call.id }, who.ada);
  assert.equal(stopped.status, 200);
  assert.ok([undefined, "finalizing"].includes(stopped.body.recording?.state), "stopped, it is being finished, or finished already");
  await eventually(() => media.objects(call.id, "exit"), (exits) => exits.length === 0, "stopping closes the exits");
  const done = await reaches(id, who.ada, ["ready", "partial", "failed"]);
  assert.equal(done.state, "partial", "bob's refused track makes the recording partial, never ready");
  assert.equal(app.server.app.server.listening, true);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: an expired exit stops the capture, preserves the microphone and reports the interruption (RAT-19, RAT-21)`, async t => {
  const { media, recorder, who, start, enter, eventually, capability, reaches } = await recording(t, engine);
  const call = await start(["ada"]);
  await (await enter(who.ada, call.id)).publish("microphone");
  const id = (await capability("recording.recording.start", { call: call.id }, who.ada)).body.recording.id as string;
  const endpoint = "recording:" + id;
  await eventually(() => media.leases(call.id)[endpoint], until => until > Date.now(), "the recording has a live media lease");
  await recorder.fault("status-unavailable");
  await eventually(() => { media.expire(); return media.objects(call.id, "exit"); }, objects => !objects.length, "the unattended media exit expires");
  await recorder.fault();
  const done = await reaches(id, who.ada, ["ready", "partial", "failed"]);
  assert.equal(done.state, "partial");
  assert.ok(done.tracks[0].object, "the verified audio from before the interruption remains available");
  assert.match(done.tracks[0].reason!, /media exit expired/);
  assert.ok(done.marks.some(mark => mark.kind === "interrupted" && mark.track === done.tracks[0].id));
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: muting, leaving, media placed again and an interrupted segment keep separate tracks on one timeline (RAT-20)`, async (t) => {
  const { media, recorder, who, start, enter, eventually, capability, view, reaches, repository } = await recording(t, engine);
  const call = await start(["ada", "bob"]);
  const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id);
  const adaMic = await ada.publish("microphone"), bobMic = await bob.publish("microphone");
  const id = (await capability("recording.recording.start", { call: call.id }, who.ada)).body.recording.id as string;
  await eventually(() => media.objects(call.id, "exit"), (exits) => exits.filter((exit) => !exit.paused).length === 2, "both microphones are recorded");

  // Bob mutes and unmutes; then he leaves.
  await bob.client.ok("producer.pause", { producer: bobMic });
  await eventually(() => repository.get("default", id), (found) => !!found?.marks.some((mark) => mark.kind === "muted" && mark.track === bobMic), "the mute is marked");
  await bob.client.ok("producer.resume", { producer: bobMic });
  await eventually(() => repository.get("default", id), (found) => !!found?.marks.some((mark) => mark.kind === "unmuted" && mark.track === bobMic), "unmuting is marked");
  await capability("rtc.call.leave", { call: call.id }, who.bob);
  await eventually(() => repository.get("default", id), (found) => found?.tracks.find((entry) => entry.id === bobMic)?.state === "ended", "bob's track ends when he leaves");

  // The recorder's input of a track stops for a moment: the segment is closed, and that is marked.
  await recorder.fault("interrupt");
  await eventually(() => repository.get("default", id), (found) => !!found?.marks.some((mark) => mark.kind === "interrupted"), "the interruption is marked");
  await recorder.fault();

  // The room is lost: the call's media is placed again, and ada's microphone, published again, is a new track at the new epoch.
  media.lose(call.id);
  await ada.client.change("media.epoch");
  ada.client.at.mediaEpoch = 2;
  await ada.client.ok("session.sync", {});
  const again = await ada.client.transports(device(opus, vp8));
  const adaMicAgain = (await ada.client.ok("producer.create", { transport: again.send, source: "microphone", rtpParameters: track(opus) })).producer;
  const moved = await eventually(() => repository.get("default", id), (found) => found?.tracks.some((entry) => entry.sourceTrack === adaMicAgain && entry.state === "receiving") === true, "the new track is recorded");
  assert.ok(moved!.marks.some((mark) => mark.kind === "epoch" && mark.epoch === 2), "the new epoch is marked");

  await capability("recording.recording.stop", { call: call.id }, who.ada);
  const done = await reaches(id, who.ada, ["ready", "partial", "failed"]);
  const byId = new Map(done.tracks.map((entry) => [entry.sourceTrack, entry]));
  assert.deepEqual([byId.get(adaMic)?.mediaEpoch, byId.get(adaMicAgain)?.mediaEpoch, byId.get(bobMic)?.mediaEpoch], [1, 2, 1]);
  assert.deepEqual([byId.get(adaMic)?.state, byId.get(bobMic)?.state, byId.get(adaMicAgain)?.state], ["ended", "ended", "ended"]);
  assert.deepEqual([byId.get(adaMic)?.user.id, byId.get(bobMic)?.user.id, byId.get(bobMic)?.source], ["ada", "bob", "microphone"], "each track keeps its device's account and source");
  for (const entry of done.tracks) {
    assert.ok(entry.offsetMs !== undefined && entry.endMs !== undefined && entry.offsetMs <= entry.endMs, JSON.stringify(entry));
    assert.ok(entry.segments.length >= 1);
  }
  // Bob's track ends where he left: the rest of the meeting is a gap of his track, not time of his.
  assert.ok(byId.get(bobMic)!.endMs! < done.timeline.durationMs!);
  assert.deepEqual(done.marks.map((mark) => mark.kind).filter((kind, index, all) => all.indexOf(kind) === index).sort(),
    ["epoch", "interrupted", "joined", "left", "muted", "started", "stopped", "unmuted"]);
  assert.deepEqual(done.marks.map((mark) => mark.atMs), [...done.marks.map((mark) => mark.atMs)].sort((a, b) => a - b), "the marks are in the order of the timeline");
  assert.equal(done.encryption, "transport");
  assert.equal((await view(id, who.bob)).state === undefined, true, "bob reads nothing of it without a share");
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a finished upload whose muxing failed, or with only some segments, is never ready; partial and failed are distinct; whether a transcript follows is configuration (RAT-21)`, async (t) => {
  const { app, recorder, who, start, enter, eventually, capability, view, reaches, events } = await recording(t, engine, { WORKSPACE_RECORDING_TRANSCRIPTION: "ready" });
  const call = await start(["ada", "bob"]);
  const ada = await enter(who.ada, call.id);
  await ada.publish("microphone");
  const round = async (fault: string | undefined) => {
    await recorder.fault(fault);
    const id = (await capability("recording.recording.start", { call: call.id }, who.ada)).body.recording.id as string;
    await eventually(() => capability("recording.call.get", { call: call.id }, who.ada), (answer) => answer.body.recording?.state === "recording", "recording");
    await wait(300);
    await capability("recording.recording.stop", { call: call.id }, who.ada);
    const done = await reaches(id, who.ada, ["ready", "partial", "failed"]).catch(async (error) => {
      const task = await app.database.work.tasks.get((await view(id, who.ada)).task!);
      throw new Error(`${fault}: ${JSON.stringify(task)} ${error}`);
    });
    await recorder.fault();
    return done;
  };
  const recovered = await round("bad-joined-digest");
  assert.equal(recovered.state, "partial", "a damaged joined object cannot hide the independently verified source");
  assert.equal(recovered.objects.length, 1);
  assert.equal(recovered.tracks[0].segments[0].object, recovered.objects[0].name);

  const muxFailed = await round("mux-fail");
  assert.equal(muxFailed.state, "partial", "the segments were uploaded and are valid, but no track was joined: not ready");
  assert.equal(muxFailed.transcription, "not_for_partial");
  assert.ok(muxFailed.objects.length >= 1, "the valid segments are kept and delivered");
  assert.equal(muxFailed.tracks[0].segments[0].object, muxFailed.objects[0].name);
  assert.match(muxFailed.tracks[0].reason!, /could not be joined/);

  const lostSegment = await round("lose-segment");
  assert.equal(lostSegment.state, "partial");
  assert.deepEqual(lostSegment.tracks[0].segments.map((segment) => segment.state), ["valid", "interrupted"]);
  assert.equal(lostSegment.tracks[0].gaps.length, 1, "the lost segment is a gap of its track");

  const nothing = await round("no-media");
  assert.deepEqual([nothing.state, nothing.objects.length, nothing.transcription], ["failed", 0, undefined]);
  const forged = await round("bad-digest");
  assert.equal(forged.state, "failed", "bytes that are not the ones the signed manifest names are not kept");
  assert.deepEqual(forged.objects, []);
  const rejectedObject = `${forged.tracks[0].id}.ogg`;
  assert.equal((await app.call("GET", `/workspace-api/recording/recordings/${forged.id}/objects/${encodeURIComponent(rejectedObject)}`, undefined, who.ada)).status, 404);
  assert.equal((await capability("recording.recording.export", { recording: forged.id }, who.ada)).status, 404);

  const prepared = await round("retained-windows");
  assert.equal(prepared.state, "ready");
  const stored = await app.database.recordings.get("default", prepared.id);
  const windows = stored!.objects.filter(object => object.speech);
  assert.equal(windows.length, 4, "the signed manifest's verified microphone windows reach private storage");
  assert.ok(windows.every(window => window.speech?.original === prepared.objects[0].sha256));
  assert.deepEqual(prepared.objects.map(object => object.name), [prepared.tracks[0].object]);
  const privateName = windows[0].name;
  assert.equal((await app.call("GET", `/workspace-api/recording/recordings/${prepared.id}/objects/${privateName}`, undefined, who.ada)).status, 404);
  const exports = await capability("recording.recording.export", { recording: prepared.id }, who.ada);
  assert.deepEqual(exports.body.objects.map((object: { name: string }) => object.name), [prepared.tracks[0].object]);

  const slow = await round("slow-finalize");
  assert.equal(slow.state, "ready", "finishing waited in the queue while the recorder worked, and then was whole");
  assert.equal(slow.transcription, "not_configured", "this installation has no transcription consumer");
  const ended = [...await events("recording.recording.partial"), ...await events("recording.recording.failed"), ...await events("recording.recording.ready")];
  assert.deepEqual(ended.map((event) => (event.data as { state: string }).state).sort(), ["failed", "failed", "partial", "partial", "partial", "ready", "ready"]);
  assert.equal(ended.find((event) => (event.data as { state: string }).state === "ready")?.data && (ended.find((event) => (event.data as { state: string }).state === "ready")!.data as { transcription: string }).transcription, "not_configured");
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": signed speech windows cannot bridge a muted microphone or an earlier media placement (RTC-045)", async t => {
  const { app, media, recorder, who, start, enter, eventually, capability, reaches, repository } = await recording(t, engine);
  const call = await start(["ada", "bob"]);
  const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id);
  const microphone = await ada.publish("microphone"), other = await bob.publish("microphone");
  await recorder.fault("retained-windows");
  const id = (await capability("recording.recording.start", { call: call.id }, who.ada)).body.recording.id;
  await eventually(() => media.objects(call.id, "exit"), rows => rows.filter(row => !row.paused).length === 2, "both original microphones are recording");
  await ada.client.ok("producer.pause", { producer: microphone });
  await eventually(() => repository.get("default", id), row => !!row?.marks.some(mark => mark.kind === "muted" && mark.track === microphone), "capture records the actual mute");
  await ada.client.ok("producer.resume", { producer: microphone });
  await eventually(() => repository.get("default", id), row => !!row?.marks.some(mark => mark.kind === "unmuted" && mark.track === microphone), "capture records the resume");
  media.lose(call.id);
  await ada.client.change("media.epoch");
  ada.client.at.mediaEpoch = 2;
  await ada.client.ok("session.sync", {});
  const placement = await ada.client.transports(device(opus, vp8));
  const fresh = (await ada.client.ok("producer.create", { transport: placement.send, source: "microphone", rtpParameters: track(opus) })).producer;
  await eventually(() => repository.get("default", id), row => !!row?.tracks.some(entry => entry.sourceTrack === fresh && entry.state === "receiving"), "the new microphone placement is live");
  await capability("recording.recording.stop", { call: call.id }, who.ada);
  await reaches(id, who.ada, ["ready", "partial"]);
  const stored = await app.database.recordings.get("default", id);
  assert.ok(stored);
  assert.ok(stored.marks.some(mark => mark.kind === "epoch" && mark.epoch === 2));
  for (const source of [microphone, other]) {
    const capture: RecordingView["tracks"][number] | undefined = stored.tracks.find(entry => entry.sourceTrack === source);
    assert.ok(capture?.object, "the original microphone remains available");
    assert.equal(stored.objects.filter(object => object.track === capture.id && object.speech).length, 0);
  }
  assert.ok(stored.objects.some(object => object.speech && object.track === stored.tracks.find(entry => entry.sourceTrack === fresh)?.id),
    "the reset does not invalidate a subsequent independent uninterrupted source");
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an opted-in recording starts one private transcript for the person who recorded it (RTC-048)", async t => {
  const { app, who, start, enter, capability, eventually, reaches, repository, events } = await recording(t, engine, {
    WORKSPACE_RECORDING_TRANSCRIPTION: "ready", WORKSPACE_MODULES: "organization,authorization,admin,rtc,recording,recfixture,models,transcription",
  }, true);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const admin = await app.person("admin", "owner");
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  await configureSpeech((id, args) => capability(id, args, admin), model);
  const response = { task: "transcribe", language: "en", text: "Meeting.", duration: 0.1,
    segments: [{ id: 0, seek: 0, start: 0.01, end: 0.05, text: "Meeting.", tokens: [1], temperature: 0, avg_logprob: -0.3, compression_ratio: 1, no_speech_prob: 0 }] };
  assert.ok((await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "whisper-1", responses: [{ transcript: response }] }) })).ok);
  const call = await start(["ada", "bob"]);
  const ada = await enter(who.ada, call.id);
  await ada.publish("microphone");
  const made = await capability("recording.recording.start", { call: call.id }, who.ada);
  assert.equal(made.status, 200);
  const id = made.body.recording.id;
  await eventually(() => repository.get("default", id), row => row?.tracks.some(track => track.state === "receiving") === true, "the microphone reaches the recorder");
  await wait(150);
  assert.equal((await capability("recording.recording.stop", { call: call.id }, who.ada)).status, 200);
  const finished = await reaches(id, who.ada, ["ready"]);
  assert.equal(finished.transcription, "follows");
  const args = { recording: id, sourceRevision: finished.revision };
  const found = await eventually(() => capability("transcription.transcript.find", args, who.ada), r => Boolean(r.body.transcript), "the completed recording starts a transcript");
  const transcript = found.body.transcript;
  const answered = await eventually(() => capability("transcription.transcript.get", { transcript }, who.ada), r => ["ready", "failed"].includes(r.body.state), "the transcript finishes");
  assert.equal(answered.body.state, "ready", JSON.stringify((await app.database.work.tasks.get(transcript))?.error));
  assert.deepEqual(answered.body.segments.map((segment: { text: string }) => segment.text), ["Meeting."]);
  assert.notEqual((await capability("transcription.transcript.get", { transcript }, who.bob)).status, 200);
  assert.equal((await capability("transcription.transcript.create", { recording: id }, who.ada)).body.transcript, transcript);
  const reader = await app.app("Transcript reader", who.ada, "read");
  const read = await app.mcp("tools/call", { name: toolName("transcription.transcript.get"), arguments: { transcript } }, reader.headers);
  assert.equal(JSON.parse(read.body.result.content[0].text).segments[0].text, "Meeting.");

  const terminal = (await events("recording.recording.ready")).find(event => event.subject === id)!;
  const replay = { ...terminal, id: randomUUID() };
  await app.database.work.outbox.atomically(store => store.add(replay, Date.now()));
  const delivery = () => app.database.work.tasks.byKey("default", "workspace.event.deliver", replay.id + ":transcription.finishedRecording");
  await eventually(delivery, task => task?.state === "done", "the terminal notice is redelivered");
  const sent = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string; digest?: string }[];
  assert.deepEqual(sent.filter(request => request.path === "/v1/audio/transcriptions").map(request => request.digest), [finished.objects[0].sha256]);
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": segmented microphone speech resumes after the saved part and keeps the real gap (RAT-24)", async t => {
  const { app, recorder, who, start, enter, capability, eventually, reaches, repository } = await recording(t, engine, {
    WORKSPACE_RECORDING_TRANSCRIPTION: "ready-or-partial", WORKSPACE_MODULES: "organization,authorization,admin,rtc,recording,recfixture,models,transcription",
  }, true);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const admin = await app.person("admin", "owner");
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  await configureSpeech((id, args) => capability(id, args, admin), model);
  const answer = (text: string) => ({ transcript: { task: "transcribe", language: "en", text, duration: 0.12,
    segments: [{ id: 0, seek: 0, start: 0.01, end: 0.05, text, tokens: [1], temperature: 0, avg_logprob: -0.3, compression_ratio: 1, no_speech_prob: 0 }] } });
  const responses = [answer("Earlier."), { status: 429, retryAfter: 1 }, answer("Later.")];
  assert.ok((await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "whisper-1", responses }) })).ok);
  await recorder.fault("segmented-gap");
  const call = await start(["ada", "bob"]);
  const ada = await enter(who.ada, call.id);
  await ada.publish("microphone");
  const made = await capability("recording.recording.start", { call: call.id }, who.ada);
  assert.equal(made.status, 200);
  const id = made.body.recording.id;
  await eventually(() => repository.get("default", id), row => row?.tracks.some(track => track.state === "receiving") === true, "the microphone reaches the recorder");
  assert.equal((await capability("recording.recording.stop", { call: call.id }, who.ada)).status, 200);
  const finished = await reaches(id, who.ada, ["ready", "partial", "failed"]);
  assert.equal(finished.state, "partial");
  const [track] = finished.tracks;
  assert.deepEqual(track.segments.map(s => s.object), [track.id + ".0.ogg", undefined, track.id + ".2.ogg"]);
  assert.ok(track.object && track.object !== track.segments[0].object);
  for (const part of [track.segments[0], track.segments[2]]) {
    const url = `/workspace-api/recording/recordings/${id}/objects/${part.object}`;
    assert.equal((await app.call("GET", url, undefined, who.ada)).status, 200);
    assert.notEqual((await app.call("GET", url, undefined, who.bob)).status, 200);
  }
  const args = { recording: id, sourceRevision: finished.revision };
  const found = await eventually(() => capability("transcription.transcript.find", args, who.ada), r => Boolean(r.body.transcript), "the partial recording starts speech");
  const transcript = found.body.transcript;
  const result = await eventually(() => capability("transcription.transcript.get", { transcript }, who.ada), r => ["ready", "failed"].includes(r.body.state), "the retried transcript finishes");
  const expected = [
    [track.id, 0, ada.endpoint, track.segments[0].startMs + 10, "Earlier."],
    [track.id, 2, ada.endpoint, 2_400_010, "Later."],
  ];
  assert.deepEqual(result.body.segments.map((s: { sourceTrack: string; sourceSegment: number; speaker: { endpointId: string }; startMs: number; text: string }) =>
    [s.sourceTrack, s.sourceSegment, s.speaker.endpointId, s.startMs, s.text]), expected);
  assert.equal(new Set(result.body.segments.map((s: { segmentId: string }) => s.segmentId)).size, 2);
  const reader = await app.app("Segment reader", who.ada, "read");
  const response = await app.mcp("tools/call", { name: toolName("transcription.transcript.get"), arguments: { transcript } }, reader.headers);
  assert.deepEqual(JSON.parse(response.body.result.content[0].text).segments, result.body.segments);
  assert.notEqual((await capability("transcription.transcript.get", { transcript }, who.bob)).status, 200);
  assert.equal((await capability("transcription.transcript.create", { recording: id }, who.ada)).body.transcript, transcript);
  const requests = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string; digest?: string }[];
  assert.equal(requests.filter(r => r.path === "/v1/audio/transcriptions").length, 3);
  assert.equal((await app.database.transcripts.get("default", transcript))?.completedTracks.length, 2);
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": automatic speech respects the original grant, meeting organizer and model choice after Drive filing (RTC-048)", async t => {
  const { app, who, start, enter, capability, eventually, reaches, repository, events, models, tasks } = await recording(t, engine, {
    WORKSPACE_RECORDING_TRANSCRIPTION: "ready", WORKSPACE_MODULES: "organization,authorization,admin,files,drive,rtc,recording,recfixture,models,transcription",
  }, true);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const admin = await app.person("admin", "owner");
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  const invoke = (id: string, args: object) => capability(id, args, admin);
  const capture = async (organizer: string, headers: Headers, beforeStop?: (recording: string) => Promise<void>) => {
    const call = await start(["ada", "bob"], organizer);
    const device = await enter(who.ada, call.id);
    await device.publish("microphone");
    const ask = () => capability("recording.recording.start", { call: call.id }, headers);
    let made = await ask();
    if (await app.confirm(made.body, who.ada)) made = await ask();
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.recording.id as string;
    await eventually(() => repository.get("default", id), row => row?.tracks.some(track => track.state === "receiving") === true, "the recorder receives a microphone");
    await beforeStop?.(id);
    assert.equal((await capability("recording.recording.stop", { call: call.id }, who.ada)).status, 200);
    await reaches(id, who.ada, ["ready"]);
    const filed = await eventually(() => repository.get("default", id), row => !!row?.drive, "the original recording is filed");
    const notice = (await events("recording.recording.filed")).find(event => event.subject === id)!;
    if (await follow(id)) {
      await eventually(() => app.database.work.tasks.byKey("default", "workspace.event.deliver", notice.id + ":transcription.finishedRecording"),
        task => task?.state === "done", "the committed Drive revision is delivered");
    }
    return filed!;
  };
  const follow = (id: string) => app.database.work.tasks.get("recording-follow:default:" + id);
  const find = (id: string, revision: number) => capability("transcription.transcript.find", { recording: id, sourceRevision: revision }, who.ada);
  const noModel = await capture("ada", who.ada);
  await eventually(() => follow(noModel.id), row => row?.state === "failed", "the unconfigured model is refused");
  assert.deepEqual((await find(noModel.id, noModel.revision)).body, {});

  const other = await capture("bob", who.ada);
  assert.equal(other.drive?.owner, "bob");
  const readSource = async (id: string) => (await capability("recording.recording.get", { recording: id }, who.ada)).body;
  assert.equal((await readSource(other.id)).transcription, "follows");
  const noProvider = await eventually(() => follow(other.id), row => row?.state === "failed", "the organizer's unavailable provider is refused");
  assert.equal(noProvider?.actor.id, "bob");
  assert.equal(noProvider?.grantId, undefined);
  const unknown = await capture("unlinked", who.ada);
  assert.equal((await readSource(unknown.id)).transcription, "not_requested");
  assert.equal(await follow(unknown.id), undefined);
  await app.organization("elsewhere", "Elsewhere");
  await app.person("outside", "member", "elsewhere");
  const outside = await capture("outside", who.ada);
  assert.equal((await readSource(outside.id)).transcription, "not_requested");
  assert.equal(await follow(outside.id), undefined);
  await configureSpeech(invoke, model);
  // Hold the organization's actual fifty queue places and submit the next capture through its ordinary route.
  const parked: string[] = [];
  try {
    for (let n = 0; n < 50; n++) {
      const pending = await tasks.enqueue("transcription.recording.follow", { recording: randomUUID() }, context("ada"), { waitingFor: "Test source to finish." });
      parked.push(pending.id);
    }
    const full = await capture("ada", who.ada);
    const result = await capability("recording.recording.get", { recording: full.id }, who.ada);
    assert.deepEqual([result.body.state, result.body.transcription], ["ready", "queue_full"]);
    assert.ok(result.body.objects[0].sha256);
    assert.equal(await follow(full.id), undefined);
    const event = (await events("recording.recording.ready")).find(event => event.subject === full.id);
    assert.equal((event?.data as { transcription: string }).transcription, "queue_full");
    assert.deepEqual((await find(full.id, full.revision)).body, {});
  } finally { for (const id of parked) await tasks.cancel(id); }
  const program = await app.app("Recording operator", who.ada, "read write");
  const grant = await app.database.apps.grantOf("default", "ada", program.client);
  assert.ok(grant);
  const revoked = await capture("ada", program.headers, async id => {
    const task = await follow(id);
    assert.equal(task?.grantId, grant.id);
    assert.deepEqual(task.scopes, ["read", "write"]);
    assert.equal((await invoke("identity.grant.revoke", { grant: grant.id, expectedWorkspace: "default" })).status, 200);
  });
  const denied = await eventually(() => follow(revoked.id), task => task?.state === "failed", "the parked principal lost its grant");
  assert.equal(denied?.error?.code, "forbidden");
  assert.deepEqual((await find(revoked.id, revoked.revision)).body, {});
  // Hold the actual model's source check after it has a provider slot, before the HTTP request.
  assert.ok(models);
  let held: string | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const transcribe = models.transcribe.bind(models);
  const intercept = t.mock.method(models, "transcribe", (input: TranscribeInput, context: ExecutionContext) => {
    const audio = input.audio;
    if (!("authorize" in audio)) return transcribe(input, context);
    return transcribe({ ...input, audio: { ...audio, async authorize() {
      held = context.taskId;
      await gate;
      await audio.authorize();
    } } }, context);
  });
  const change = (value: "off" | "ready", expectedVersion: number) => invoke("admin.setting.change", { key: "recording.transcription", value, expectedVersion });
  try {
    const stopped = await capture("ada", who.ada);
    await eventually(() => held, Boolean, "the speech worker entered the filed transcript");
    const row = await app.database.transcripts.get("default", held!);
    assert.equal(row?.sourceRevision, stopped.revision);
    assert.equal((await change("off", 0)).status, 200);
  } finally { release(); intercept.mock.restore(); }
  await eventually(() => app.database.work.tasks.get(held!), task => task?.state === "failed", "the worker honors the changed organization setting");
  const requests = async () => {
    const all = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string; digest?: string }[];
    return all.filter(request => request.path === "/v1/audio/transcriptions");
  };
  assert.equal((await requests()).length, 0);
  assert.equal((await change("ready", 1)).status, 200);
  let discharge!: () => void;
  const resume = new Promise<void>(resolve => { discharge = resolve; });
  let organizerTask: string | undefined;
  const suspended = t.mock.method(models, "transcribe", (input: TranscribeInput, context: ExecutionContext) => {
    const audio = input.audio;
    if (!("authorize" in audio)) return transcribe(input, context);
    return transcribe({ ...input, audio: { ...audio, async authorize() {
      organizerTask = context.taskId;
      await resume;
      await audio.authorize();
    } } }, context);
  });
  try {
    await capture("bob", who.ada);
    await eventually(() => organizerTask, Boolean, "the organizer enters the provider admission slot");
    const worker = await app.database.work.tasks.get(organizerTask!);
    assert.equal(worker?.actor.id, "bob");
    assert.equal(worker?.grantId, undefined);
    assert.equal((await invoke("organization.member.update", { userId: "bob", state: "suspended" })).status, 200);
  } finally { discharge(); suspended.mock.restore(); }
  await eventually(() => app.database.work.tasks.get(organizerTask!), row => row?.state === "failed" || row?.state === "cancelled", "the suspended organizer has no live speech task");
  assert.equal((await requests()).length, 0);
  const kept = await capture("ada", who.ada);
  const found = await eventually(() => find(kept.id, kept.revision), reply => !!reply.body.transcript, "the filed revision names its one transcript");
  await eventually(() => app.database.work.tasks.get(found.body.transcript), task => task?.state === "done", "the authorized filed source was transcribed");
  assert.deepEqual((await requests()).map(entry => entry.digest), [kept.objects[0].sha256]);
  assert.deepEqual((await find(kept.id, kept.revision - 1)).body, {}, "the pre-filing revision was never submitted");
});

for (const engine of ["sqlite", "postgres"] as const) for (const backing of ["Drive", "private recording", "shared recording"] as const) {
  test(`${engine}: three different people organize, start and stop an opted-in meeting using a ${backing} (RTC-048)`, async t => {
    const drive = backing === "Drive";
    const { app, who, enter, capability, eventually, repository, events, authorization } = await recording(t, engine, {
      WORKSPACE_RECORDING_TRANSCRIPTION: "ready", WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet,recording,recfixture,models,transcription" + (drive ? ",files,drive" : ""),
    }, true);
    const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
    const model = await startModelStub();
    t.after(() => model.close());
    const admin = await app.person("admin", "owner");
    await app.database.accounts.addAdministrator("admin@example.com", Date.now());
    await app.database.accounts.claimAdministrator("admin@example.com", "admin");
    await configureSpeech((id, input) => capability(id, input, admin), model);
    const ok = async (id: string, input: object, headers = who.ada) => {
      const answer = await capability(id, input, headers);
      assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
      return answer.body;
    };
    const { meeting } = await ok("meet.meeting.create", { cohosts: ["bob", "cho"] });
    const { join } = await ok("meet.session.join", { code: meeting.code }, who.bob);
    const call = join.call;
    await ok("meet.session.join", { code: meeting.code }, who.cho);
    const mic = await enter(who.bob, call.id, join);
    await mic.publish("microphone");
    const limited = await app.app("Audience-restricted recorder", who.bob, { items: [{ ...kindGrant("rtc.call", "record"),
      resource: { kind: "rtc.call", id: call.id }, audience: "organization" }] });
    const refused = await capability("recording.recording.start", { call: call.id }, limited.headers);
    assert.equal(refused.status, 403, "an unverified live-call audience stays restricted");
    const program = await app.app("Co-host recorder", who.bob, "read write");
    const record = () => capability("recording.recording.start", { call: call.id }, program.headers);
    let admitted = await record();
    if (await app.confirm(admitted.body, who.bob)) admitted = await record();
    assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
    const id = admitted.body.recording.id as string;
    await eventually(() => repository.get("default", id), row => row?.tracks.some(track => track.state === "receiving") === true, "the microphone is recording");
    const follow = () => app.database.work.tasks.get("recording-follow:default:" + id);
    const parked = await follow();
    assert.equal(parked?.actor.id, "ada");
    assert.equal(parked?.grantId, undefined, "the organizer never inherits the co-host's program grant");
    const grant = await app.database.apps.grantOf("default", "bob", program.client);
    assert.ok(grant);
    await ok("identity.grant.revoke", { grant: grant.id, expectedWorkspace: "default" }, admin);
    const placeSourceGrant = () => authorization.grant(context("bob"), { workspace: "default", type: "recording.recording", id },
      { kind: "user", id: "ada" }, "editor");
    // Exercise an existing explicit source ACL. A live Meet co-host does not gain sharing rights to its origin.
    if (backing === "shared recording") await placeSourceGrant();
    await ok("recording.recording.stop", { call: call.id }, who.cho);
    const finalized = await eventually(() => repository.get("default", id), row => row?.state === "ready" && (!drive || !!row.drive), "the original recording is retained");
    assert.ok(finalized);
    const args = { recording: id, sourceRevision: finalized.revision };
    const requests = async () => {
      const all = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string; digest?: string }[];
      return all.filter(request => request.path === "/v1/audio/transcriptions");
    };
    if (backing !== "private recording") {
      if (drive) assert.equal(finalized.drive?.owner, "ada");
      await eventually(follow, row => row?.state === "done", "the organizer's authorized recording is submitted");
    } else {
      await eventually(follow, row => row?.state === "failed", "the organizer lacks access to the co-host's private source");
      assert.equal((await capability("recording.recording.get", { recording: id }, who.ada)).status, 404);
      assert.equal((await requests()).length, 0);
      assert.equal((await capability("recording.recording.share", { recording: id, user: "ada", role: "editor" }, who.bob)).status, 403);
      await placeSourceGrant();
      await ok("transcription.transcript.create", { recording: id });
    }
    const { transcript } = await ok("transcription.transcript.find", args);
    assert.ok(transcript);
    await eventually(() => ok("transcription.transcript.get", { transcript }), row => row.state === "ready", "the private transcript finishes");
    const read = await app.app("Organizer reader", who.ada, "read");
    const result = await app.mcp("tools/call", { name: toolName("transcription.transcript.get"), arguments: { transcript } }, read.headers);
    assert.equal(JSON.parse(result.body.result.content[0].text).id, transcript);
    for (const other of [who.bob, who.cho, who.dee]) assert.notEqual((await capability("transcription.transcript.get", { transcript }, other)).status, 200);
    const terminal = (await events(drive ? "recording.recording.filed" : "recording.recording.ready")).find(event => event.subject === id)!;
    const replay = { ...terminal, id: randomUUID() };
    await app.database.work.outbox.atomically(store => store.add(replay, Date.now()));
    await eventually(() => app.database.work.tasks.byKey("default", "workspace.event.deliver", replay.id + ":transcription.finishedRecording"), task => task?.state === "done", "the terminal notice is delivered again");
    assert.deepEqual((await requests()).map(request => request.digest), [finalized.objects[0].sha256]);
  });
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: an upgrade continues a prematurely completed recording job once, under its original principal (RTC-040, RTC-062)`, async (t) => {
  const { app, repository, who, start, enter, eventually, capability, events, reopen } = await recording(t, engine, { WORKSPACE_WORKER: "off" });
  const call = await start(["ada", "bob"]);
  const ada = await enter(who.ada, call.id);
  await ada.publish("microphone");
  const id = (await capability("recording.recording.start", { call: call.id }, who.ada)).body.recording.id;
  await eventually(() => repository.get("default", id), row => row?.tracks.some(track => track.state === "receiving") === true, "the recorder receives audio");
  await capability("recording.recording.stop", { call: call.id }, who.ada);
  const client = await app.app("Recording helper", who.bob, "read write");
  const grant = await app.database.apps.grantOf("default", "bob", client.client);
  assert.ok(grant);
  const admin = await app.person("admin", "owner");
  const revocation = await capability("identity.grant.revoke", { grant: grant.id, expectedWorkspace: "default" }, admin);
  assert.equal(revocation.status, 200, revocation.body.message);
  await app.app("Recording helper", who.bob, "read", "default", client.client);
  const readOnly = await app.database.apps.grantOf("default", "bob", client.client);
  assert.deepEqual([readOnly?.id, readOnly?.scopes], [grant.id, ["read"]], "the same live OAuth grant now has read scope only");
  await app.server.close();

  const stopped = await repository.get("default", id);
  assert.ok(stopped?.task);
  const jobs = app.database.work.tasks, original = await jobs.get(stopped.task);
  assert.ok(original);
  const at = Date.now();
  await jobs.take(original.id, "old-worker", at, at + 30_000);
  assert.ok(await jobs.finish(original.id, "old-worker", { state: "done", output: { state: "recording" }, at }));
  // These additional rows were left at exactly the same update time. Queued work, expired receipts and other results must remain untouched.
  const fixture = async (name: string, state: "queued" | "done" | "expired", output?: { state: string }, options: { grantId?: string; target?: string; write?: boolean } = {}) => {
    const id = randomUUID(), task = randomUUID();
    await repository.add({ ...stopped, id, call: name, task });
    if (state !== "expired") await jobs.add({ ...original, id: task, input: { recording: options.target ?? id }, state, output,
      ...(options.grantId ? { actor: context("bob").actor, scopes: options.write ? ["read", "write"] : ["read"], grantId: options.grantId } : {}) });
    return { id, task };
  };
  const missing = await fixture("lost-source", "done", { state: "starting" });
  const revokedGrant = randomUUID();
  const revoked = await fixture("revoked-grant", "done", { state: "recording" }, { grantId: revokedGrant });
  const wrongTarget = await fixture("another-recording", "done", { state: "recording" }, { grantId: grant.id, target: id });
  const narrowed = await fixture("narrowed-grant", "done", { state: "recording" }, { grantId: grant.id, write: true });
  const pending = await fixture("still-queued", "queued");
  const expired = await fixture("receipt-expired", "expired");
  const other = await fixture("different-result", "done", { state: "ready" });
  const first = await repository.inStates(["finalizing"], 2);
  const rest = await repository.inStates(["finalizing"], 6, first.at(-1));
  assert.deepEqual([...first, ...rest].map(row => row.id).sort(), [id, missing.id, revoked.id, wrongTarget.id, narrowed.id, pending.id, expired.id, other.id].sort());

  // The restarted processes release their database connections before the original fixture stops PostgreSQL.
  await t.test("restart with the stored workspace and resume the worker", async (restarted) => {
    const upgraded = await reopen(restarted, "off");
    const replacement = await eventually(() => repository.get("default", id), row => !!row?.task && row.task !== original.id, "the completed task is replaced");
    const missingReplacement = await eventually(() => repository.get("default", missing.id), row => !!row?.task && row.task !== missing.task, "the other prematurely completed task is replaced");
    const queued = await jobs.get(replacement!.task!);
    assert.ok(queued);
    const revokedRecording = await eventually(() => repository.get("default", revoked.id), row => !!row?.task && row.task !== revoked.task, "the old grant follows its job");
    const restricted = await jobs.get(revokedRecording!.task!);
    assert.ok(restricted);
    assert.deepEqual([restricted.actor.id, restricted.scopes, restricted.grantId], ["bob", ["read"], revokedGrant]);
    assert.deepEqual([queued.actor, queued.scopes, queued.grantId, queued.input], [original.actor, original.scopes, original.grantId, original.input]);
    for (const untouched of [pending, expired, other, wrongTarget]) assert.equal((await repository.get("default", untouched.id))?.task, untouched.task);
    const narrowedRow = await eventually(() => repository.get("default", narrowed.id), row => !!row?.task && row.task !== narrowed.task, "the old writable receipt is continued");
    await upgraded.server.close();

    const serving = await reopen(restarted, "embedded");
    const read = async (id: string) => (await serving.capability("recording.recording.get", { recording: id }, who.ada)).body as RecordingView;
    const ready = await eventually(() => read(id), row => row.state === "ready", "the original bytes are kept");
    assert.equal(ready.task, queued.id);
    const file = ready.objects[0];
    const route = `/workspace-api/recording/recordings/${id}/objects/${encodeURIComponent(file.name)}`;
    const playback = await serving.server.app.inject({ method: "GET", url: route, headers: { host: new URL(serving.config.url!).host, ...who.ada } });
    assert.equal(playback.statusCode, 200);
    assert.equal(createHash("sha256").update(playback.rawPayload).digest("hex"), file.sha256);
    assert.equal((await serving.call("GET", route, undefined, who.bob)).status, 404);
    const lost = await eventually(() => read(missing.id), row => row.state === "failed", "a missing source is reported");
    assert.match(lost.reason!, /no longer has this recording/);
    assert.deepEqual(lost.objects, []);
    assert.equal(lost.task, missingReplacement!.task);
    await eventually(() => jobs.get(restricted.id), job => job?.state === "failed", "the worker refuses the revoked grant");
    const denied = await eventually(() => jobs.get(narrowedRow!.task!), job => job?.state === "failed", "the actual worker applies the narrower current grant");
    assert.deepEqual([denied?.error?.code, denied?.error?.message], ["forbidden", "Finishing a recording requires write access."]);
    await eventually(() => repository.get("default", narrowed.id), row => row?.state === "failed", "a finalizer refused current write access cannot leave the recording saving");
    assert.deepEqual((await repository.get("default", narrowed.id))?.objects, []);
    assert.equal((await repository.get("default", wrongTarget.id))?.task, wrongTarget.task);
    const all = await jobs.list({ workspace: "default", queue: original.queue, limit: 100 });
    assert.deepEqual(all.filter(job => (job.input as { recording: string }).recording === id).map(job => job.id).sort(),
      [original.id, wrongTarget.task, queued.id].sort(), "only the correctly linked receipt produced a successor after two restarts");
    assert.ok(!all.some(job => (job.input as { recording: string }).recording === wrongTarget.id));
    assert.equal((await events("recording.recording.ready")).filter(event => event.subject === id).length, 1);
    assert.equal((await events("recording.recording.failed")).filter(event => event.subject === missing.id).length, 1);
  });
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: playing, ranges, downloading, sharing and an old address are each limited by the recording's current access, without Drive or Office (RAT-22)`, async (t) => {
  const { app, who, start, enter, eventually, capability, reaches } = await recording(t, engine);
  const call = await start(["ada", "bob"]);
  const ada = await enter(who.ada, call.id);
  await ada.publish("microphone");
  const id = (await capability("recording.recording.start", { call: call.id }, who.ada)).body.recording.id as string;
  await eventually(() => capability("recording.call.get", { call: call.id }, who.ada), (answer) => answer.body.recording?.state === "recording", "recording");
  await wait(300);
  await capability("recording.recording.stop", { call: call.id }, who.ada);
  const ready = await reaches(id, who.ada, ["ready"]);
  assert.deepEqual(ready.you, { role: "owner", read: true, export: true, share: true, delete: true });
  const object = ready.objects[0];
  const address = `/workspace-api/recording/recordings/${id}/objects/${encodeURIComponent(object.name)}`;
  const get = (headers: Headers, url = address, more: Record<string, string> = {}) => app.call("GET", url, undefined, { ...headers, ...more });

  // The owner plays it, whole and in ranges, as a player seeks.
  const whole = await app.server.app.inject({ method: "GET", url: address, headers: { host: new URL(app.config.url!).host, ...who.ada } });
  assert.deepEqual([whole.statusCode, whole.headers["content-type"], whole.headers["cache-control"]], [200, object.mediaType, "private, no-store"]);
  assert.equal(createHash("sha256").update(whole.rawPayload).digest("hex"), object.sha256, "the delivered audio matches its recorded digest");
  const part = await get(who.ada, address, { range: "bytes=4-9" });
  assert.deepEqual([part.status, part.headers["content-range"], String(part.body).length], [206, `bytes 4-9/${object.size}`, 6]);
  assert.equal((await get(who.ada, address, { range: `bytes=${object.size + 5}-` })).status, 416);

  // Having been in the call gives nothing: bob neither reads, plays, nor exports it, by address or by capability.
  assert.equal((await capability("recording.recording.get", { recording: id }, who.bob)).status, 404);
  assert.equal((await get(who.bob)).status, 404);
  assert.equal((await get(who.bob, address + "?download=1")).status, 404);
  assert.equal((await capability("recording.recording.export", { recording: id }, who.bob)).status, 404);
  assert.deepEqual((await capability("recording.recording.list", { call: call.id }, who.bob)).body, { recordings: [] });

  // Shared to read: he plays it, but downloading is exporting, which a viewer may not.
  const shared = await capability("recording.recording.share", { recording: id, user: "bob", role: "viewer" }, who.ada);
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.deepEqual((await capability("recording.recording.get", { recording: id }, who.bob)).body.you, { role: "viewer", read: true, export: false, share: false, delete: false });
  assert.equal((await get(who.bob)).status, 200);
  assert.equal((await get(who.bob, address + "?download=1")).status, 403);
  assert.equal((await capability("recording.recording.export", { recording: id }, who.bob)).status, 403);
  assert.equal((await capability("recording.recording.share", { recording: id, user: "cho", role: "viewer" }, who.bob)).status, 403);
  assert.equal((await capability("recording.recording.delete", { recording: id }, who.bob)).status, 403);
  // The owner exports: each file with its digest, and an address that asks for the right again.
  const exported = await capability("recording.recording.export", { recording: id }, who.ada);
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.body.objects.map((entry: { name: string; sha256: string; url: string }) => [entry.name, entry.sha256, entry.url]), ready.objects.map((entry) => [entry.name, entry.sha256, address + "?download=1"]));
  const downloaded = await get(who.ada, address + "?download=1");
  assert.deepEqual([downloaded.status, String(downloaded.headers["content-disposition"]).startsWith("attachment;")], [200, true]);
  // The same through MCP, the same rules.
  const tool = async (name: string, input: object, headers: Headers) => (await app.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers)).body.result;
  assert.equal(JSON.parse((await tool("recording.recording.get", { recording: id }, who.ada)).content[0].text).id, id);
  assert.equal((await tool("recording.recording.export", { recording: id }, who.bob)).isError, true);
  // Programs see no handle, address or key of the store or of the services.
  assert.equal(/recording:|"key"|exitOperation|127\.0\.0\.1/.test(JSON.stringify(ready)), false);

  // Deleted, every address of it is gone at once, the owner's and the one bob was given.
  assert.equal((await capability("recording.recording.delete", { recording: id }, who.ada)).status, 200);
  assert.equal((await get(who.ada)).status, 404);
  assert.equal((await get(who.bob)).status, 404);
  assert.equal((await capability("recording.recording.get", { recording: id }, who.ada)).status, 404);
});
