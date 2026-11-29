import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { accountsServer } from "../../../apps/api/src/testing.ts";
import { configureSpeech, finishedRecording } from "../../../apps/api/src/transcription.testing.ts";
import { toolName } from "../../../platform/core/src/capability.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { installedWhisper, whisper, type Recognition } from "../../../services/speech/recognizer.ts";
import { serveSpeech } from "../../../services/speech/server.ts";

const run = promisify(execFile);
const directory = process.env.WORKSPACE_SPEECH_MODEL_DIRECTORY ?? "";
if (!directory) throw new Error("Set WORKSPACE_SPEECH_MODEL_DIRECTORY to the installed model with its upstream test WAVs.");
const variant = await installedWhisper(directory);
const chinese = process.env.WORKSPACE_SPEECH_CHINESE_SAMPLE;
if (variant === "tiny" && !chinese) throw new Error("Set WORKSPACE_SPEECH_CHINESE_SAMPLE to the upstream Mandarin reference recording.");
const model = "sherpa-whisper-" + variant;
const bilingual = variant === "tiny";

async function verifyRecording(t: TestContext, engine: "sqlite" | "postgres", secondAt: number) {
  const scratch = await mkdtemp(join(tmpdir(), "meet-native-speech-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";
  const path = join(scratch, "microphone.ogg");
  await run(ffmpeg, ["-v", "error", "-i", join(directory, "test_wavs", "0.wav"), "-i", bilingual ? chinese! : join(directory, "test_wavs", "1.wav"),
    "-filter_complex", `[1:a]adelay=${secondAt}:all=1[late];[0:a][late]amix=inputs=2:normalize=0`, "-c:a", "libopus", path]);
  const duration = await run(process.env.WORKSPACE_FFPROBE || "ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path]);
  const durationMs = Math.round(Number(duration.stdout.trim()) * 1000);
  assert.ok(bilingual ? durationMs > secondAt + 4000 && durationMs < secondAt + 7000 : durationMs > 48_000 && durationMs < 50_000);
  const audio = await readFile(path);
  const recognize = await whisper(directory, ffmpeg, variant);
  const { expected, language } = await fromQueue(t, engine, audio, durationMs, recognize);
  assert.equal(language, bilingual ? "mul" : "en");
  const words = expected.map(s => s.text).join(" ");
  assert.match(words, /early nightfall/i);
  if (bilingual) {
    assert.deepEqual(expected.map(segment => segment.language), ["en", "zh"]);
    assert.match(words, /\u65e9\u4e0a.*[\u9ede\u70b9]/u);
  } else assert.match(words, /lovely child/i);
  const late = expected.find(segment => bilingual ? segment.language === "zh" : /as a direct consequence/i.test(segment.text));
  assert.ok(late && late.startMs >= secondAt && late.endMs <= durationMs + 1000);
  t.diagnostic(JSON.stringify({ durationMs, segments: expected.length, firstMs: expected[0].startMs, lateMs: late.startMs, lastMs: expected.at(-1)?.endMs }));
}

async function fromQueue(t: TestContext, engine: "sqlite" | "postgres", audio: Buffer, durationMs: number, recognize: Awaited<ReturnType<typeof whisper>>) {
  const received: Recognition[] = [];
  const key = randomBytes(32).toString("hex");
  const service = serveSpeech(key, async (file, signal, language) => {
    assert.equal(createHash("sha256").update(Buffer.from(await file.arrayBuffer())).digest("hex"), createHash("sha256").update(audio).digest("hex"));
    const native = await recognize(file, signal, language);
    received.push(native);
    return native;
  }, model);
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => new Promise<void>(resolve => { service.close(() => resolve()); service.closeAllConnections(); }));
  const address = service.address();
  assert.ok(address && typeof address === "object");
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,rtc,recording,models,transcription",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await app.person("ada", "owner"), other = await app.person("bob", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const { id: recording } = await finishedRecording(app.database, app.data, "ada", "default", { audio, durationMs });
  const call = (id: string, args: object) => app.capability(id, args, owner);
  const connection = await configureSpeech(call, { url: "http://127.0.0.1:" + address.port + "/v1", key, model, private: true });
  const descriptors = await call("models.connection.list", {});
  assert.equal(descriptors.status, 200);
  assert.equal(descriptors.body.find((item: { id: string }) => item.id === connection)?.private, true);
  const create = "transcription.transcript.create", get = "transcription.transcript.get";
  assert.notEqual((await app.capability(create, { recording }, other)).status, 200);
  assert.equal(received.length, 0);
  const created = await call(create, { recording });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const { transcript } = created.body;
  const deadline = Date.now() + 60_000;
  let ready;
  do {
    const result = await call(get, { transcript });
    assert.equal(result.status, 200);
    ready = result.body;
    if (ready.state !== "running" && ready.state !== "queued") break;
    await wait(100);
  } while (Date.now() < deadline);
  assert.equal(ready.state, "ready", JSON.stringify((await app.database.work.tasks.get(transcript))?.error));
  assert.equal(ready.recordingRef.id, recording);
  assert.equal(ready.sourceRevision, 3);
  assert.equal(received.length, 1);
  const voices = [...new Set(received[0].segments.map(segment => segment.speaker).filter(Boolean))];
  const expected = received[0].segments.map((segment, index) => ({
    segmentId: "mic-1:" + index, sourceTrack: "mic-1", speaker: { endpointId: "room-mic", ...(segment.speaker && { label: String(voices.indexOf(segment.speaker) + 1) }) }, language: segment.language ?? "en", text: segment.text.trim(),
    startMs: 1000 + Math.round(segment.start * 1000), endMs: 1000 + Math.round(segment.end * 1000),
  }));
  assert.deepEqual(ready.segments, expected);
  const program = await app.app("Meeting transcript reader", owner, "read");
  const mcp = await app.mcp("tools/call", { name: toolName(get), arguments: { transcript } }, program.headers);
  assert.deepEqual(JSON.parse(mcp.body.result.content[0].text).segments, expected);
  assert.notEqual((await app.capability(get, { transcript }, other)).status, 200);
  assert.deepEqual((await call(create, { recording })).body, created.body);
  assert.equal(received.length, 1);
  return { expected, language: ready.language };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const sample = process.env.WORKSPACE_SPEECH_DIARIZATION_SAMPLE;
  if (sample && bilingual) test(engine + ": four voices on one microphone remain anonymous through HTTP and MCP (RAT-24)", { timeout: 120_000 }, async t => {
    const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";
    const { stdout: audio } = await run(ffmpeg, ["-v", "error", "-i", sample, "-c:a", "libopus", "-f", "ogg", "pipe:1"], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
    const { stdout } = await run(process.env.WORKSPACE_FFPROBE || "ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", sample]);
    const durationMs = Math.round(Number(stdout.trim()) * 1000);
    const recognize = await whisper(directory, ffmpeg, variant, new URL("../../../services/speech/main.ts", import.meta.url));
    const { expected } = await fromQueue(t, engine, audio, durationMs, recognize);
    const voices = new Set(expected.map(segment => segment.speaker.label));
    assert.ok(voices.delete(undefined), "ambiguous words retain only the microphone");
    assert.deepEqual([...voices].sort(), ["1", "2", "3", "4"]);
    assert.ok(expected.every(segment => segment.speaker.endpointId === "room-mic"));
    t.diagnostic(JSON.stringify({ durationMs, passages: expected.length, attributed: expected.filter(p => p.speaker.label).length, voices: voices.size }));
  });
  for (const secondAt of bilingual ? [10_000, 25 * 60_000] : [32_000]) {
    test(engine + ": a second passage at " + secondAt / 1000 + " seconds keeps its original language and time with " + model + " (RAT-23)",
      { timeout: 120_000 }, t => verifyRecording(t, engine, secondAt));
  }
}
