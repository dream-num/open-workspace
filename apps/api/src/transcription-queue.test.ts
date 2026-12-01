import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { configureSpeech, finishedRecording, transcriptionWorker } from "./transcription.testing.ts";

const modules = "organization,authorization,admin,region,files,drive,rtc,recording,models,transcription";
type Provider = { key: string; url: string; port: number; close(): Promise<void> };
type Engine = "sqlite" | "postgres";
const timeout = { timeout: 20_000, interval: 50 };
async function provider(t: TestContext, onTranscription?: (digest: string) => Promise<void>): Promise<Provider> {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const endpoint = await startModelStub({ onTranscription });
  t.after(() => endpoint.close());
  return endpoint;
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(open => { resolve = open; });
  return { promise, resolve };
}
async function calls(endpoint: Provider): Promise<{ at: number; digest: string }[]> {
  const requests = await (await fetch(`http://127.0.0.1:${endpoint.port}/stub/requests`)).json() as { path: string; at: number; digest: string }[];
  return requests.filter(request => request.path === "/v1/audio/transcriptions");
}
async function script(endpoint: Provider, responses: unknown[]) {
  assert.ok((await fetch(`http://127.0.0.1:${endpoint.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "whisper-1", responses }) })).ok);
}
async function workspace(t: TestContext, engine: Engine, endpoint: Provider, clock?: () => number) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const settings = { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: modules, WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_DRAIN_SECONDS: "0",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}) };
  const api = await accountsServer(t, { ...settings, WORKSPACE_WORKER: clock ? "embedded" : "off" }, undefined, { taskClock: clock })
    .finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await api.person("ada", "owner", "default", 300_000);
  await api.database.accounts.addAdministrator("ada@example.com", Date.now());
  await api.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object, headers: Headers = ada) => {
    const answer = await api.capability(id, input, headers);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const external = await configureSpeech((id, input) => api.capability(id, input, ada), endpoint);
  const queue = async (recording: string, headers: Headers = ada): Promise<string> => (await ok("transcription.transcript.create", { recording }, headers)).transcript;
  const submit = async () => queue((await finishedRecording(api.database, api.data, "ada", "default")).id);
  const task = (id: string, who?: Headers) => ok("workspace.task.get", { id }, who);
  const events = (org = "default") => api.database.work.outbox.list({ workspace: org, type: "transcription.transcript.ready", limit: 100 });
  const worker = () => transcriptionWorker(t, api.data, settings);
  return { api, ada, ok, external, queue, submit, task, events, worker };
}

// FFmpeg Ogg/Opus silence, 20 minutes. The compressed fixture is 2.4 KB and needs no encoder at test time.
function longRecording() {
  return { audio: gunzipSync(readFileSync(new URL("./fixtures/meeting-silence.ogg.gz", import.meta.url))), durationMs: 1_200_000 };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: recording work survives provider outage and observes Retry-After across a worker restart (RAT-37)`, async t => {
    const outside = await provider(t), local = await provider(t);
    let advance = 0;
    const { api, ada, external, ok, submit, task, worker, events } = await workspace(t, engine, outside, () => Date.now() + advance);
    const entry = await ok("models.connection.create", { preset: "openai-compatible", name: "Private speech", private: true, address: local.url, key: local.key });
    assert.equal((await ok("models.connection.test", { id: entry.id })).ok, true);
    const use = "transcription.speech";
    const choose = async (connection: string) => {
      const saved = await api.database.models.use("default", use);
      assert.ok(saved);
      await ok("models.use.update", { use, expectedVersion: saved.version, model: { connection, model: "whisper-1" } });
    };
    const done = async (id: string) => t.waitFor(async () => assert.equal((await task(id)).state, "done"), timeout);
    await done(await submit());
    await choose(entry.id);
    await done(await submit());
    await choose(external);
    assert.deepEqual([(await calls(outside)).length, (await calls(local)).length], [1, 1]);
    await script(outside, Array.from({ length: 5 }, () => ({ status: 503 })));
    const backlog: string[] = [];
    for (let index = 0; index < 5; index++) backlog.push(await submit());
    const circuit = async () => (await ok("admin.queue.list", {})).find((row: { queue: { name: string } }) => row.queue.name === "transcription");
    await t.waitFor(async () => assert.ok((await circuit()).restingUntil > Date.now()), timeout);
    const paused = await Promise.all(backlog.map(id => task(id)));
    assert.ok(paused.some(item => item.state === "waiting" && item.error.code === "unavailable"));
    assert.equal((await calls(outside)).length, 6);
    const firstDue = (await circuit()).restingUntil;
    advance = firstDue - Date.now() + 100;
    for (const id of backlog) await done(id);
    advance = 0;
    await script(outside, [{ status: 429, retryAfter: 5 }]);
    const blocked = await submit();
    await t.waitFor(async () => assert.equal((await task(blocked)).error?.code, "rate_limited"), timeout);
    const refusedAt = (await calls(outside)).at(-1)!.at;
    const waiting = await task(blocked);
    assert.equal(waiting.state, "waiting");
    assert.ok(waiting.runAfter >= refusedAt + 5_000);
    // A new worker has no provider calls in memory. Even a new request uses the shared model deadline.
    await api.server.close();
    const reader = await accountsServer(t, { WORKSPACE_DATA: api.data, WORKSPACE_WORKER: "off", WORKSPACE_MODULES: modules, WORKSPACE_TESTING: "1",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: api.config.databaseUrl! } : {}) });
    const source = await finishedRecording(reader.database, api.data, "ada", "default");
    const fresh = await reader.capability("transcription.transcript.create", { recording: source.id }, ada);
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    const stop = await worker();
    for (const id of [blocked, fresh.body.transcript]) {
      await t.waitFor(async () => assert.equal((await reader.capability("workspace.task.get", { id }, ada)).body.state, "done"), timeout);
    }
    await stop();
    const sent = (await calls(outside)).filter(call => call.at > refusedAt);
    assert.equal(sent.length, 2);
    assert.ok(sent.every(call => call.at >= refusedAt + 5_000));
    const ready = await events();
    assert.equal(ready.length, 9);
    assert.equal(new Set(ready.map(e => e.subject)).size, ready.length);
  });

  test(`${engine}: a standalone worker restarts with one microphone committed and the remaining recordings queued in order (RAT-39)`, async t => {
    let held = true;
    const release = gate();
    t.after(() => release.resolve());
    let shortDigest = "";
    const endpoint = await provider(t, async digest => { if (held && digest === shortDigest) await release.promise; });
    const { api, ada, ok, submit, task, queue, worker, events } = await workspace(t, engine, endpoint);
    const source = await finishedRecording(api.database, api.data, "ada", "default", longRecording());
    const mic = await finishedRecording(api.database, api.data, "ada", "default");
    shortDigest = mic.digest;
    const first = (await api.database.recordings.get("default", source.id))!, second = (await api.database.recordings.get("default", mic.id))!;
    const track = { ...second.tracks[0], id: "mic-2", sourceTrack: "rtp-2", endpoint: "second-mic", object: "second.ogg" };
    const object = { ...second.objects[0], track: "mic-2", name: "second.ogg" };
    assert.ok(await api.database.recordings.atomically(store => store.put({ ...first, revision: first.revision + 1, tracks: [...first.tracks, track], objects: [...first.objects, object] }, first.revision)));
    const current = await queue(source.id);
    const program = await api.app("Private recording operator", ada);
    const removed = await queue(mic.id, program.headers);
    const cancelled = await api.mcp("tools/call", { name: toolName("workspace.task.cancel"), arguments: { id: removed } }, program.headers);
    assert.equal(cancelled.body.result.isError, undefined, JSON.stringify(cancelled.body));
    assert.equal(JSON.parse(cancelled.body.result.content[0].text).state, "cancelled");
    const one = await submit(), two = await submit();
    const stopFirst = await worker();
    try {
      await t.waitFor(async () => assert.deepEqual((await calls(endpoint)).map(call => call.digest), [source.digest, shortDigest]), timeout);
      assert.deepEqual((await api.database.transcripts.get("default", current))?.completedTracks, ["mic-1"]);
      assert.deepEqual([(await task(current)).state, (await task(one)).state, (await task(two)).state], ["running", "queued", "queued"]);
      await stopFirst();
    } finally { held = false; release.resolve(); }
    const stopSecond = await worker();
    await t.waitFor(async () => assert.equal((await task(two)).state, "done"), timeout);
    await stopSecond();
    const restored = await ok("transcription.transcript.get", { transcript: current });
    assert.deepEqual(restored.segments.map((segment: { sourceTrack: string }) => segment.sourceTrack), ["mic-1", "mic-2"]);
    assert.deepEqual([(await task(current)).attempts, (await task(removed)).attempts], [2, 0]);
    assert.deepEqual((await events()).map(event => event.subject).reverse(), [current, one, two]);
    assert.equal(await queue(source.id), current, "the same recording revision always names the original artifact");
    assert.deepEqual((await calls(endpoint)).map(call => call.digest), [source.digest, shortDigest, shortDigest, shortDigest, shortDigest]);
  });

  test(`${engine}: an administrator retries only the ambiguous recording window under its original owner (RTC-045)`, async t => {
    const endpoint = await provider(t);
    const { api, ok, task, queue, events } = await workspace(t, engine, endpoint, Date.now);
    const owner = await api.person("grace", "member");
    const original = longRecording();
    // This queue test needs only a STREAMINFO clock and distinct digests; the native recorder drill checks decoded samples.
    function window(startMs: number, durationMs: number) {
      const audio = Buffer.alloc(43);
      audio.write("fLaC");
      audio[4] = 0x80;
      audio[7] = 34;
      audio.writeBigUInt64BE((48_000n << 44n) | BigInt(durationMs * 48), 18);
      return { audio, startMs, durationMs };
    }
    const first = window(0, original.durationMs), second = window(original.durationMs - 30_000, original.durationMs + 30_000);
    const source = await finishedRecording(api.database, api.data, "grace", "default", {
      audio: Buffer.concat([original.audio, original.audio]), durationMs: original.durationMs * 2,
    }, undefined, [first, second]);
    const cue = (start: number, end: number, text: string) => ({ type: "transcript.text.segment", id: String(start), speaker: "unknown", start, end, text });
    const reply = (...segments: ReturnType<typeof cue>[]) => ({ transcript: { language: "en", text: segments.map(s => s.text).join(" "), segments } });
    const start = second.startMs / 1000, end = first.durationMs / 1000;
    await script(endpoint, [reply(cue(start, end, "Approved.")), reply(cue(0, 31, "Postponed."))]);
    const id = await queue(source.id, owner);
    const failed = async () => {
      await t.waitFor(async () => assert.ok(["failed", "done", "cancelled"].includes((await task(id)).state)), timeout);
      const result = await task(id);
      assert.equal(result.state, "failed", JSON.stringify(result));
    };
    const retry = () => ok("admin.task.retry", { id });
    const read = () => ok("transcription.transcript.get", { transcript: id }, owner);
    const digests = () => calls(endpoint).then(rows => rows.map(row => row.digest));
    const digest = (audio: Buffer) => createHash("sha256").update(audio).digest("hex");
    const sent = [digest(first.audio), digest(second.audio)];
    await failed();
    assert.equal((await task(id)).error.code, "unsupported");
    const partial = await read();
    assert.equal(partial.state, "partial");
    assert.deepEqual(partial.segments.map((s: { text: string }) => s.text), ["Approved."]);
    assert.deepEqual(await digests(), sent);
    assert.deepEqual(await events(), []);
    assert.equal(await queue(source.id, owner), id);
    assert.equal((await api.capability("admin.task.retry", { id }, owner)).status, 403);

    await ok("organization.member.update", { userId: "grace", state: "suspended" });
    assert.equal((await retry()).id, id);
    await failed();
    assert.equal((await task(id)).error.code, "forbidden");
    assert.deepEqual(await digests(), sent, "the administrator's retry does not replace the original owner's authority");

    await ok("organization.member.update", { userId: "grace", state: "active" });
    await script(endpoint, [reply(cue(0, 30, "Approved."), cue(31, 32, "Proceed."))]);
    const resumed = await retry();
    assert.deepEqual([resumed.id, resumed.actor.id], [id, "grace"]);
    await t.waitFor(async () => assert.equal((await task(id)).state, "done"), timeout);
    const ready = await read();
    assert.equal(ready.state, "ready");
    assert.deepEqual(ready.segments, [partial.segments[0], {
      segmentId: "mic-1:window:1:1", sourceTrack: "mic-1", speaker: { endpointId: "room-mic" },
      startMs: 1000 + second.startMs + 31_000, endMs: 1000 + second.startMs + 32_000, text: "Proceed.", language: "en",
    }]);
    assert.deepEqual(await digests(), [...sent, sent[1]]);
    assert.deepEqual((await events()).map(event => event.subject), [id]);
  });

  test(`${engine}: two organizations share the recording queue up to its pending limit (RAT-38)`, async t => {
    const long = longRecording();
    const release = gate();
    t.after(() => release.resolve());
    let longDigest = "";
    const endpoint = await provider(t, async digest => { if (digest === longDigest) await release.promise; });
    const { api, ada, task, ok, queue, worker, events } = await workspace(t, engine, endpoint);
    await api.organization("quiet", "Quiet organization");
    const quiet = await api.person("bob", "owner", "quiet", 300_000);
    const feature = async (id: string, input: object) => api.capability(id, input, quiet);
    assert.deepEqual(await turnOnWithDefaults(feature, ["transcription.meetings"]), ["transcription.meetings"]);
    const noisy: string[] = [];
    const readyAt = new Map<string, number>();
    const add = async () => {
      const recording = await finishedRecording(api.database, api.data, "ada", "default", long);
      longDigest = recording.digest;
      const ready = Date.now();
      const id = await queue(recording.id);
      readyAt.set(id, ready);
      noisy.push(id);
    };
    for (let index = 0; index < 20; index++) await add();
    const shortRecording = await finishedRecording(api.database, api.data, "bob", "quiet");
    const shortReady = Date.now();
    const short = await queue(shortRecording.id, quiet);
    for (let index = 20; index < 50; index++) await add();
    const overflow = await finishedRecording(api.database, api.data, "ada", "default");
    const refused = await api.capability("transcription.transcript.create", { recording: overflow.id }, ada);
    assert.equal(refused.status, 429);
    assert.match(refused.body.message, /as many transcription tasks waiting/);
    assert.deepEqual(await ok("transcription.transcript.find", { recording: overflow.id, sourceRevision: 3 }), {});
    assert.equal((await task(short, quiet)).position, 1);
    const stop = await worker();
    try {
      await t.waitFor(async () => assert.equal((await task(short, quiet)).state, "done"), timeout);
      assert.equal((await events()).length, 0);
      await t.waitFor(async () => assert.equal((await calls(endpoint)).filter(call => call.digest === longDigest).length, 1), timeout);
    } finally { release.resolve(); }
    // The shared runner can process all 50 more slowly than an idle machine. Each group must keep progressing.
    for (const minimum of [10, 20, 30, 40, 50]) {
      await t.waitFor(async () => {
        const completed = (await events()).length;
        assert.ok(completed >= minimum, `Only ${completed} of ${noisy.length} recordings are ready; waiting for ${minimum}.`);
      }, { ...timeout, interval: 100 });
    }
    assert.deepEqual(new Set((await events()).map(event => event.subject)), new Set(noisy));
    assert.deepEqual((await events("quiet")).map(event => event.subject), [short]);
    const times = [];
    for (const id of noisy) times.push((await task(id)).startedAt - readyAt.get(id)!);
    times.sort((a, b) => a - b);
    const quietMs = (await task(short, quiet)).startedAt - shortReady;
    t.diagnostic(`Recording ready to first worker lease: long recordings P95 ${times[Math.ceil(times.length * 0.95) - 1]} ms (n=50), short recording ${quietMs} ms (n=1).`);
    await stop();
  });
}
