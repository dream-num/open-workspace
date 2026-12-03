import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { accountsServer } from "../../../apps/api/src/testing.ts";
import { configureSpeech, finishedRecording, type SpeechFixturePart } from "../../../apps/api/src/transcription.testing.ts";
import { toolName } from "../../../platform/core/src/capability.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { installedWhisper, whisper, type Recognition } from "../../../services/speech/recognizer.ts";
import { serveSpeech } from "../../../services/speech/server.ts";
import { scoreConversation, type ReferencePassage } from "./speech-quality.mts";

const run = promisify(execFile);
const directory = process.env.WORKSPACE_SPEECH_MODEL_DIRECTORY ?? "";
if (!directory) throw new Error("Set WORKSPACE_SPEECH_MODEL_DIRECTORY to the installed model with its upstream test WAVs.");
const variant = await installedWhisper(directory);
const chinese = process.env.WORKSPACE_SPEECH_CHINESE_SAMPLE;
const conversation = process.env.WORKSPACE_SPEECH_CONVERSATION;
const longMeeting = process.env.WORKSPACE_SPEECH_LONG_MEETING;
if (variant !== "tiny.en" && !conversation && !longMeeting && !chinese) throw new Error("Set WORKSPACE_SPEECH_CHINESE_SAMPLE to the upstream Mandarin reference recording.");
const model = "sherpa-whisper-" + variant;
const bilingual = variant !== "tiny.en";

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

async function fromQueue(t: TestContext, engine: "sqlite" | "postgres", audio: Buffer, durationMs: number, recognize: Awaited<ReturnType<typeof whisper>>, parts?: SpeechFixturePart[], joined = false) {
  const received: Recognition[] = [];
  const individual = joined ? undefined : parts;
  const submissions = individual ?? [{ audio, durationMs, startMs: parts?.[0].startMs ?? 1000 }];
  const key = randomBytes(32).toString("hex");
  const service = serveSpeech(key, async (file, signal, language) => {
    assert.equal(createHash("sha256").update(Buffer.from(await file.arrayBuffer())).digest("hex"), createHash("sha256").update(submissions[received.length].audio).digest("hex"));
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
  const sessionMs = longMeeting ? 25 * 60_000 : undefined;
  const owner = await app.person("ada", "owner", "default", sessionMs), other = await app.person("bob", "member", "default", sessionMs);
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const { id: recording } = await finishedRecording(app.database, app.data, "ada", "default", { audio, durationMs }, parts);
  const call = (id: string, args: object) => app.capability(id, args, owner);
  const connection = await configureSpeech(call, { url: "http://127.0.0.1:" + address.port + "/v1", key, model, private: true });
  const descriptors = await call("models.connection.list", {});
  assert.equal(descriptors.status, 200);
  const selected = descriptors.body.find((item: { id: string }) => item.id === connection);
  assert.equal(selected?.private, true);
  if (longMeeting) {
    const saved = await call("models.connection.update", { id: connection, expectedVersion: selected.version, limits: { concurrency: 1, timeoutMs: 600_000 } });
    assert.equal(saved.status, 200);
  }
  const create = "transcription.transcript.create", get = "transcription.transcript.get";
  assert.notEqual((await app.capability(create, { recording }, other)).status, 200);
  assert.equal(received.length, 0);
  const created = await call(create, { recording });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const { transcript } = created.body;
  const deadline = Date.now() + (longMeeting ? 20 * 60_000 : 60_000);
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
  assert.equal(received.length, submissions.length);
  const expected = received.flatMap((result, i) => {
    const voices = [...new Set(result.segments.map(segment => segment.speaker).filter(Boolean))];
    return result.segments.map((segment, index) => {
      const label = String(voices.indexOf(segment.speaker) + 1);
      return { segmentId: individual ? `mic-1:${i}:${index}` : "mic-1:" + index, sourceTrack: "mic-1", ...(individual && { sourceSegment: i }),
        speaker: { endpointId: "room-mic", ...(segment.speaker && { label: individual ? `${i + 1}.${label}` : label }) },
        ...(segment.marks?.length && { evidence: { model, marks: segment.marks } }),
        language: segment.language ?? "en", text: segment.text.trim(),
        startMs: submissions[i].startMs + Math.round(segment.start * 1000), endMs: submissions[i].startMs + Math.round(segment.end * 1000) };
    });
  });
  assert.deepEqual(ready.segments, expected);
  const program = await app.app("Meeting transcript reader", owner, "read");
  const mcp = await app.mcp("tools/call", { name: toolName(get), arguments: { transcript } }, program.headers);
  assert.deepEqual(JSON.parse(mcp.body.result.content[0].text).segments, expected);
  assert.notEqual((await app.capability(get, { transcript }, other)).status, 200);
  assert.deepEqual((await call(create, { recording })).body, created.body);
  assert.equal(received.length, submissions.length);
  return { expected, language: ready.language };
}

if (conversation) test("ASCEND: two reference speakers in one bilingual conversation (RAT-23, RAT-24)", { timeout: 120_000 }, async t => {
  assert.ok(bilingual, "The conversation drill requires a multilingual model and both speaker models.");
  const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";
  const wav = join(conversation, "sample.wav");
  assert.equal(createHash("sha256").update(await readFile(wav)).digest("hex"), "c5aa9a6b6b79c8763f69f6748dfa2f39f1a6390396d7ce30f96786006d5b1cb0");
  const source = await readFile(join(conversation, "reference.json"));
  assert.equal(createHash("sha256").update(source).digest("hex"), "bf8acbc17e3783f733fc9ee2bd267213cb360103b5e593472d9cd3d5a87c0ef7");
  const reference: ReferencePassage[] = JSON.parse(source.toString());
  const { stdout: audio } = await run(ffmpeg, ["-v", "error", "-i", wav, "-c:a", "libopus", "-f", "ogg", "pipe:1"], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
  const recognize = await whisper(directory, ffmpeg, variant, new URL("../../../services/speech/main.ts", import.meta.url));
  const database = process.env.WORKSPACE_DATABASE === "postgres" ? "postgres" : "sqlite";
  let recognitionMs = 0;
  const { expected } = await fromQueue(t, database, audio, 39_340, async (...args) => {
    const start = performance.now();
    const result = await recognize(...args);
    recognitionMs += performance.now() - start;
    return result;
  });
  assert.ok(expected.length && expected.every(p => p.speaker.endpointId === "room-mic"));
  assert.ok(expected.every(p => !p.evidence?.marks.includes("uncertainSpeaker") || !p.speaker.label));
  // The recording factory places this microphone one second into the meeting.
  const passages = expected.map(p => ({ ...p, startMs: p.startMs - 1000, endMs: p.endMs - 1000, label: p.speaker.label, marks: p.evidence?.marks }));
  t.diagnostic(JSON.stringify({ model, recognitionMs: Math.round(recognitionMs), ...scoreConversation(reference, passages) }));
});

if (!conversation && !longMeeting) for (const engine of ["sqlite", "postgres"] as const) {
  if (!bilingual) test(engine + ": a continuous recorder cut keeps a word on one source interval (RTC-045)", { timeout: 90_000 }, async t => {
    const scratch = await mkdtemp(join(tmpdir(), "meet-speech-boundary-"));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg", ffprobe = process.env.WORKSPACE_FFPROBE || "ffprobe";
    const full = join(scratch, "full.ogg"), joined = join(scratch, "joined.ogg"), parts: SpeechFixturePart[] = [];
    await run(ffmpeg, ["-v", "error", "-i", join(directory, "test_wavs", "0.wav"), "-map", "0:a", "-c:a", "libopus", full]);
    await run(ffmpeg, ["-v", "error", "-i", full, "-map", "0:a", "-c", "copy", "-f", "segment", "-segment_times", "1.27", "-reset_timestamps", "1", join(scratch, "part-%d.ogg")]);
    const duration = async (path: string) => Math.round(1000 * Number((await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path])).stdout.trim()));
    let startMs = 1000;
    for (const name of ["part-0.ogg", "part-1.ogg"]) {
      const path = join(scratch, name), durationMs = await duration(path);
      parts.push({ audio: await readFile(path), durationMs, startMs });
      startMs += durationMs;
    }
    const list = join(scratch, "parts.txt");
    await writeFile(list, "file 'part-0.ogg'\nfile 'part-1.ogg'\n");
    await run(ffmpeg, ["-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-f", "ogg", joined]);
    const recognize = await whisper(directory, ffmpeg, variant);
    const { expected } = await fromQueue(t, engine, await readFile(joined), await duration(joined), recognize, parts, true);
    assert.equal(expected.map(p => p.text).join(" ").match(/\bnightfall\b/gi)?.length, 1);
    assert.ok(expected.some(p => p.startMs < parts[1].startMs && p.endMs > parts[1].startMs && /nightfall/i.test(p.text)));
    t.diagnostic(JSON.stringify({ cutMs: parts[1].startMs, passages: expected.length, endMs: expected.at(-1)?.endMs }));
  });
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
    const uncertain = expected.filter(p => p.evidence?.marks.includes("uncertainSpeaker"));
    assert.ok(uncertain.length && uncertain.every(p => p.speaker.label === undefined));
    t.diagnostic(JSON.stringify({ durationMs, passages: expected.length, attributed: expected.filter(p => p.speaker.label).length, voices: voices.size, uncertain: uncertain.length, overlap: expected.filter(p => p.evidence?.marks.includes("overlap")).length }));
  });
  for (const secondAt of bilingual ? [10_000, 25 * 60_000] : [32_000]) {
    test(engine + ": a second passage at " + secondAt / 1000 + " seconds keeps its original language and time with " + model + " (RAT-23)",
      { timeout: 120_000 }, t => verifyRecording(t, engine, secondAt));
  }
}

const longEngines = longMeeting ? [process.env.WORKSPACE_DATABASE === "postgres" ? "postgres" : "sqlite"] as const : ["sqlite", "postgres"] as const;
if (!conversation) for (const engine of longEngines) test(engine + ": a recording beyond 30 minutes transcribes its original ten-minute Ogg parts (RAT-23)", { timeout: longMeeting ? 22 * 60_000 : 180_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), "meet-long-segments-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";
  const whole = join(scratch, "microphone.ogg");
  if (longMeeting) {
    assert.equal(createHash("sha256").update(await readFile(longMeeting)).digest("hex"), "470440114ee2ed076cfc77c53136ad5d3af500d8a5a6ca36755e83534f5ca4ea");
    await run(ffmpeg, ["-v", "error", "-i", longMeeting, "-map", "0:a:0", "-c:a", "libopus", whole]);
  } else {
    await run(ffmpeg, ["-v", "error", "-i", join(directory, "test_wavs", "0.wav"), "-i", bilingual ? chinese! : join(directory, "test_wavs", "1.wav"),
      "-filter_complex", "[1:a]adelay=1810000:all=1[late];[0:a][late]amix=inputs=2:normalize=0", "-c:a", "libopus", whole]);
  }
  await run(ffmpeg, ["-v", "error", "-i", whole, "-map", "0:a", "-c", "copy", "-f", "segment", "-segment_time", "600", "-reset_timestamps", "1", join(scratch, "slice-%03d.ogg")]);
  const parts: SpeechFixturePart[] = [];
  let at = 1000;
  for (const name of (await readdir(scratch)).filter(name => name.startsWith("slice-")).sort()) {
    const path = join(scratch, name);
    const probe = await run(process.env.WORKSPACE_FFPROBE || "ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path]);
    const durationMs = Math.round(Number(probe.stdout.trim()) * 1000);
    assert.ok(durationMs > 0 && durationMs <= 600_100, "each independent Opus file fits one ten-minute recorder segment");
    parts.push({ audio: await readFile(path), startMs: at, durationMs });
    at += durationMs;
  }
  assert.equal(parts.length, 4);
  assert.ok(at > 1_811_000);
  const recognize = await whisper(directory, ffmpeg, variant);
  const started = performance.now();
  const { expected } = await fromQueue(t, engine, await readFile(whole), at - 1000, recognize, parts);
  if (longMeeting) {
    const counts = parts.map((_, index) => expected.filter(p => p.sourceSegment === index && p.text.trim()).length);
    assert.ok(counts.every(n => n > 0), "speech in every recorded part");
    const last = expected.at(-1)!;
    assert.ok(last.startMs > 30 * 60_000 && last.endMs <= at);
    t.diagnostic(JSON.stringify({ model, durationMs: at - 1000, elapsedMs: Math.round(performance.now() - started), passagesPerPart: counts, lastMs: last.endMs }));
    return;
  }
  assert.match(expected[0].text, /early nightfall/i);
  const last = expected.find(passage => passage.sourceSegment === 3 && (bilingual ? passage.language === "zh" : /as a direct consequence/i.test(passage.text)));
  assert.ok(last && last.startMs >= 1_811_000 && last.endMs <= at);
  assert.ok(expected.every(passage => passage.sourceSegment === 0 || passage.sourceSegment === 3));
  t.diagnostic(JSON.stringify({ verifiedParts: parts.length, durationMs: at - 1000, lateMs: last.startMs, passages: expected.length }));
});
