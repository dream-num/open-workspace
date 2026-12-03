import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { ExecutionContext } from "../../../platform/core/src/context.ts";
import { prepareHistoricalMicrophone } from "../../../modules/recording/server/historical-speech.ts";
import type { RecorderClient } from "../../../modules/recording/server/recorder-client.ts";
import type { RecordingRecord, StoredObject } from "../../../modules/recording/server/repository.ts";
import { toolName } from "../../../platform/core/src/capability.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { openBlobStores } from "../../../connectors/storage/index.ts";
import type { BlobStores } from "../../../platform/server-core/src/storage.ts";
import { readConfig } from "../../../platform/server-core/src/config.ts";
import { readManifest } from "../../../platform/server-core/src/operations/backup.ts";
import { openWorkspaceDatabase } from "../../../platform/database/src/open.ts";
import { main, type Terminal } from "../../../apps/cli/src/cli.ts";
import { STAND_IN_KEY, startS3StandIn } from "../../support/s3-server.mjs";
import { accountsServer } from "../../../apps/api/src/testing.ts";
import { configureSpeech, finishedRecording } from "../../../apps/api/src/transcription.testing.ts";
import { createRecorder } from "../../../services/recorder/recorder.ts";
import { serveRecorder } from "../../../services/recorder/server.ts";
import { prepareSpeechWindows } from "../../../services/recorder/speech-windows.ts";

const run = promisify(execFile);
const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg", ffprobe = process.env.WORKSPACE_FFPROBE || "ffprobe";
const engine = process.env.WORKSPACE_DATABASE === "postgres" ? "postgres" : "sqlite";

test(engine + ": an intact historical microphone uses the private recorder and the original speech job (RTC-045)", { timeout: 180_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "ows-historical-mic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, "historical.ogg");
  await run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "1801", "-c:a", "libopus", original]);
  const { stdout } = await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", original]);
  const durationMs = Math.round(Number(stdout) * 1000), audio = await readFile(original);
  assert.ok(durationMs > 1_800_000 && audio.subarray(0, 4).toString() === "OggS");

  const prepared = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const secret = randomBytes(32).toString("hex"), directory = join(root, "recorder");
  let conversions = 0;
  const recorder = serveRecorder({ secret, recorder: createRecorder({ directory, receiveIp: "127.0.0.1", ports: [42000,42001], segmentSeconds: 600,
    capacity: { sessions: 2, tracks: 2 }, ffmpeg, ffprobe, async prepareSpeechWindows(...args) {
      conversions++;
      const windows = await prepareSpeechWindows(...args);
      assert.ok(windows?.entries.length);
      t.diagnostic(`Input ${durationMs} ms, decoded ${windows.durationMs} ms, windows ${windows.entries.map(w => w.startMs + "+" + w.object.durationMs).join(", ")}.`);
      if (conversions === 1) { prepared.resolve(); await release.promise; }
      return windows;
    } }) });
  const port = await recorder.listen(0, "127.0.0.1");
  t.after(async () => { release.resolve(); await recorder.close(); });
  const { startModelStub } = await import("../../../tests/support/model-stub.mjs");
  const provider = await startModelStub();
  t.after(() => provider.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const s3 = await startS3StandIn();
  t.after(() => s3.close());
  const deployment = {
    WORKSPACE_DATABASE: engine, ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }),
    WORKSPACE_STORAGE: "s3", WORKSPACE_S3_ENDPOINT: s3.url, WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_BUCKET: "workspace",
    WORKSPACE_S3_ACCESS_KEY_ID: STAND_IN_KEY.accessKeyId, WORKSPACE_S3_SECRET_ACCESS_KEY: STAND_IN_KEY.secretAccessKey,
    WORKSPACE_S3_PREFIX: "production", WORKSPACE_SECRET_KEY: randomBytes(32).toString("base64"),
  };
  const api = await accountsServer(t, { ...deployment,
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,rtc,recording,models,transcription",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_RECORDING_URL: `http://127.0.0.1:${port}`, WORKSPACE_RECORDING_SECRET: secret,
    WORKSPACE_REGION_ID: "eu-central", WORKSPACE_RECORDING_REGION: "eu-west",
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const sessionMs = 5 * 60_000;
  const admin = await api.person("ada", "owner", "default", sessionMs), member = await api.person("grace", "member", "default", sessionMs);
  await api.database.accounts.addAdministrator("ada@example.com", Date.now());
  await api.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, body: object, who = member) => {
    const result = await api.capability(id, body, who);
    assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body;
  };
  const connection = await configureSpeech((id, input) => api.capability(id, input, admin), provider);
  const configured = (await api.database.models.connection(connection))!;
  await ok("models.connection.update", { id: connection, expectedVersion: configured.version, region: "eu-central", private: true }, admin);
  const stores = openBlobStores(api.config.storage, api.data).stores;
  t.after(() => stores.close());
  const { id: recording, digest } = await finishedRecording(api.database, stores, "ada", "default", { audio, durationMs });
  const grant = { id: recording, subject: { kind: "user", id: "grace" } };
  await ok("drive.access.grant", { ...grant, role: "editor" }, admin);
  const record = async () => (await api.database.recordings.get("default", recording))!;
  const saved = await record(), originalObject = saved.objects[0], initial = await ok("recording.recording.get", { recording });
  const privateKeys = async () => Array.fromAsync(stores.area("recording-speech").list());
  const requests = async () => {
    const data = await (await fetch(`http://127.0.0.1:${provider.port}/stub/requests`)).json() as { path: string; digest: string }[];
    return data.filter(r => r.path === "/v1/audio/transcriptions").map(r => r.digest);
  };
  const { transcript } = await ok("transcription.transcript.create", { recording });
  const same = await api.mcp("tools/call", { name: toolName("transcription.transcript.create"), arguments: { recording } }, member);
  assert.deepEqual(JSON.parse(same.body.result.content[0].text), { transcript });
  await prepared.promise;
  await ok("drive.access.revoke", grant, admin);
  release.resolve();
  const task = () => ok("workspace.task.get", { id: transcript }, admin);
  const wait = { timeout: 40_000, interval: 100 };
  await t.waitFor(async () => assert.equal((await task()).state, "failed"), wait);
  const revoked = await task();
  assert.ok(["not_found", "forbidden"].includes(revoked.error.code), JSON.stringify(revoked.error));
  assert.deepEqual([(await record()).objects, await privateKeys(), await requests()], [saved.objects, [], []]);
  await t.waitFor(async () => assert.deepEqual(await readdir(directory), []), wait);
  await ok("drive.access.grant", { ...grant, role: "editor" }, admin);

  const replay = (i: number) => ({ transcript: { language: "en", text: "Section " + i, segments: [
    { type: "transcript.text.segment", id: "s", start: 45, end: 46, text: "Section " + i, speaker: "unknown" },
  ] } });
  assert.ok((await fetch(`http://127.0.0.1:${provider.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "whisper-1", responses: [0,1,2,3].map(replay) }) })).ok);
  await ok("admin.task.retry", { id: transcript }, admin);
  await t.waitFor(async () => { const job = await task(); assert.equal(job.state, "done", JSON.stringify(job.error)); }, wait);
  const after = await record(), windows = after.objects.filter(o => o.speech);
  assert.equal(windows.length, 4);
  assert.deepEqual([after.revision, after.objects[0], await ok("recording.recording.get", { recording })], [saved.revision, originalObject, initial]);
  assert.equal((await privateKeys()).length, 4);
  assert.ok(windows.every(o => o.speech?.original === digest && o.speech.historical && o.size <= 25_000_000 && o.mediaType === "audio/flac"));
  assert.deepEqual(await requests(), windows.map(o => o.sha256));
  const ready = await ok("transcription.transcript.get", { transcript });
  assert.deepEqual(ready.segments.map((s: {startMs: number}) => s.startMs), windows.map(o => 1000 + o.speech!.startMs + 45_000));
  assert.deepEqual(ready.recordingRef.id, recording);
  assert.equal((await ok("transcription.transcript.create", { recording })).transcript, transcript);
  assert.equal(conversions, 2);
  assert.equal((await api.capability("recording.recording.export", { recording, object: windows[0].name }, member)).status, 404);
  await t.waitFor(async () => assert.deepEqual(await readdir(directory), []), wait);
  const drill = { ...deployment, WORKSPACE_DATA: join(root, "drill"), WORKSPACE_S3_PREFIX: "restored", ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }) };
  await checkRestore(root, { ...deployment, WORKSPACE_DATA: api.data }, drill, after, transcript);
  t.diagnostic("CLI backup, verify and restore apart recovered the original Ogg and all four private FLAC streams in a separate S3 prefix; their lengths, SHA-256s and transcript recording link matched the restored database.");
  await ok("recording.recording.delete", { recording }, admin);
  assert.deepEqual(await privateKeys(), []);
  // A missing original, a real capture gap and a refused private placement each stop before conversion.
  const damaged = await finishedRecording(api.database, stores, "ada", "default", { audio, durationMs });
  const old = (await api.database.recordings.get("default", damaged.id))!;
  const originalStore = stores.area("recording"), key = old.objects[0].key;
  await originalStore.remove(key);
  const { transcript: lost } = await ok("transcription.transcript.create", { recording: damaged.id }, admin);
  const failure = async (id: string) => {
    await t.waitFor(async () => assert.equal((await ok("workspace.task.get", { id }, admin)).state, "failed"), wait);
    return (await ok("workspace.task.get", { id }, admin)).error;
  };
  assert.equal((await failure(lost)).detail.reason, "historical_microphone_incomplete");
  const wrong = await originalStore.begin(key);
  const changed = Buffer.from(audio); changed[changed.length - 1] ^= 1;
  await wrong.write([changed], { final: true }); await wrong.commit();
  await ok("admin.task.retry", { id: lost }, admin);
  assert.equal((await failure(lost)).detail.reason, "historical_microphone_incomplete");
  assert.ok(await api.database.recordings.atomically(store => store.put({ ...old, revision: old.revision + 1, gaps: [{ startMs: 1200, endMs: 1300 }] }, old.revision)));
  const gap = await api.capability("transcription.transcript.create", { recording: damaged.id }, admin);
  assert.equal(gap.body.code, "unsupported");
  assert.match(gap.body.message, /continuous timestamps/);
  const permitted = await finishedRecording(api.database, stores, "ada", "default", { audio, durationMs });
  const region = ((await ok("admin.setting.list", { scope: "organization" }, admin)) as { key: string; own?: { version: number } }[]).find(v => v.key === "region.processRegions");
  await ok("admin.setting.change", { key: "region.processRegions", value: [], expectedVersion: region?.own?.version ?? 0 }, admin);
  const { transcript: prohibited } = await ok("transcription.transcript.create", { recording: permitted.id }, admin);
  assert.match((await failure(prohibited)).message, /eu-west/);
  assert.equal(conversions, 2);
  assert.equal((await requests()).length, 4);
  assert.deepEqual(await privateKeys(), []);
  await concurrentWindows(api, stores, durationMs);
  t.diagnostic(`FFmpeg verified one ${durationMs} ms, ${audio.length}-byte Ogg and ${windows.length} private FLACs. The failed access check sent zero model requests.`);
});

async function checkRestore(root: string, source: Record<string, string>, target: Record<string, string>, saved: RecordingRecord, transcript: string) {
  const keyFile = join(root, "backup.key"), directory = join(root, "backup");
  await writeFile(keyFile, randomBytes(32).toString("base64"));
  const errors: string[] = [], output: string[] = [];
  const shell: Terminal = {
    configDirectory: root, cwd: root, fetch, sleep: async () => {}, now: Date.now,
    err: line => errors.push(line), out: line => output.push(line),
  };
  for (const [args, environment] of [
    [["backup", "--to", directory], source],
    [["backup", "verify", directory], source],
    [["restore", directory, "--apart", "--address", "https://drill.example.test"], target],
  ] as const) {
    assert.equal(await main([...args, "--key-file", keyFile], shell, environment), 0, errors.join("\n"));
  }
  assert.equal(JSON.parse(output.at(-1)!).state, "held");
  const manifest = await readManifest(directory);
  assert.equal(manifest.storage, "s3");
  const config = readConfig(target);
  const restored = await openWorkspaceDatabase(engine, { directory: config.data, url: config.databaseUrl });
  const objects = openBlobStores(config.storage, config.data).stores;
  try {
    const row = (await restored.recordings.get(saved.workspace, saved.id))!;
    assert.deepEqual([row.revision, row.objects], [saved.revision, saved.objects]);
    assert.equal((await restored.transcripts.get(saved.workspace, transcript))?.recordingRef.id, saved.id);
    for (const object of row.objects) {
      const area = object.speech?.historical ? "recording-speech" : "recording";
      assert.ok(manifest.parts.some(part => part.path === `objects/${area}/${object.key}`));
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of await objects.area(area).read(object.key)) { hash.update(chunk); size += chunk.length; }
      assert.deepEqual([size, hash.digest("hex")], [object.size, object.sha256]);
    }
  } finally { await objects.close(); await restored.close(); }
}

/** Exercise duplicate workers, a second track, and an ordinary editor that read before either publication. */
async function concurrentWindows(api: Awaited<ReturnType<typeof accountsServer>>, stores: BlobStores, durationMs: number) {
  const data = Buffer.from("fixture bytes"), fixture = await finishedRecording(api.database, stores, "ada", "default", { audio: data, durationMs });
  const db = api.database.recordings, read = async () => (await db.get("default", fixture.id))!;
  const original = await read(), mic = original.tracks[0], second = { ...original.objects[0], track: "mic-2", name: "second.ogg" };
  await db.atomically(store => store.put({ ...original, revision: original.revision + 1, objects: [...original.objects, second], tracks: [...original.tracks, { ...mic, id: "mic-2", object: second.name }] }, original.revision));
  const snapshot = await read();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const payload = Buffer.from("private window");
  const object = { name: "first.flac", sha256: createHash("sha256").update(payload).digest("hex"), mediaType: "audio/flac", durationMs: 1_000_000, size: payload.length, playable: true };
  let arrived = 0;
  const client: RecorderClient = {
    async call() { throw new Error("Unexpected JSON RPC"); }, async object() { throw new Error("Unexpected public object request"); },
    async prepareSpeech(_source, bytes, _signal, receive) {
      for await (const _part of bytes) { /* the private upload is consumed */ }
      if (++arrived === 3) started.resolve();
      await release.promise;
      const end = { ...object, name: "second.flac", durationMs: durationMs - 970_000 };
      await receive({ durationMs, entries: [{ startMs: 0, object }, { startMs: 970_000, object: end }] }, (async function*() { yield payload; yield payload; })());
    },
  };
  const windows = stores.area("recording-speech");
  const prepare = (object: StoredObject) => prepareHistoricalMicrophone({ workspace: "default" } as ExecutionContext, snapshot, { object, endpoint: "room", span: durationMs, offset: 0 },
    { originals: stores.area("recording"), windows, recorder: async () => client, residency: { refusal: async () => undefined } }, db, read, AbortSignal.timeout(12_000));
  const processing = Promise.all([prepare(snapshot.objects[0]), prepare(snapshot.objects[0]), prepare(second)]);
  await started.promise;
  const stale = await read();
  release.resolve();
  await processing;
  const attached = (await read()).objects.filter(o => o.speech?.historical);
  assert.equal(new Set(attached.map(o => o.key)).size, 4);
  assert.deepEqual(attached.map(o => o.track).sort(), ["mic-1", "mic-1", "mic-2", "mic-2"]);
  assert.deepEqual((await Array.fromAsync(windows.list())).map(o => o.key).sort(), attached.map(o => o.key).sort());
  assert.ok(await db.atomically(store => store.put({ ...stale, title: "Renamed after preparation", revision: stale.revision + 1 }, stale.revision)));
  const after = await read();
  assert.equal(after.title, "Renamed after preparation");
  assert.deepEqual(after.objects.filter(o => o.speech?.historical), attached);
  assert.equal(await db.publishSpeechWindows(after.workspace, after.id, stale.revision, attached, []), false);
  assert.equal(await db.publishSpeechWindows(after.workspace, after.id, after.revision, [], []), false);
}
