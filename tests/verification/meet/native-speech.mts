import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { accountsServer } from "../../../apps/api/src/testing.ts";
import { configureSpeech, finishedRecording, transcriptionWorker, type SpeechFixturePart } from "../../../apps/api/src/transcription.testing.ts";
import { toolName } from "../../../platform/core/src/capability.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { installedWhisper, whisper, type Recognition } from "../../../services/speech/recognizer.ts";
import { prepareSpeechWindows } from "../../../services/recorder/speech-windows.ts";
import { recorderObjects } from "../../../services/recorder/objects.ts";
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

async function fromQueue(t: TestContext, engine: "sqlite" | "postgres", audio: Buffer, durationMs: number, recognize: Awaited<ReturnType<typeof whisper>>, parts?: SpeechFixturePart[], joined = false, windows?: SpeechFixturePart[]) {
  const received: Recognition[] = [];
  const individual = joined || windows ? undefined : parts;
  const submissions = windows ?? individual ?? [{ audio, durationMs, startMs: parts?.[0].startMs ?? 1000 }];
  const attempts: number[] = [];
  let stoppedAtBoundary = false, markPending!: () => void, release!: () => void;
  const pending = new Promise<void>(resolve => { markPending = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const key = randomBytes(32).toString("hex");
  const service = serveSpeech(key, async (file, signal, language) => {
    assert.equal(createHash("sha256").update(Buffer.from(await file.arrayBuffer())).digest("hex"), createHash("sha256").update(submissions[received.length].audio).digest("hex"));
    if (windows) {
      assert.equal(file.type, "audio/flac");
      attempts.push(received.length);
      if (received.length === 1 && !stoppedAtBoundary) {
        stoppedAtBoundary = true;
        markPending();
        await held;
        throw new Error("The first worker's held submission was stopped.");
      }
    }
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
  const settings = { WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_DRAIN_SECONDS: "0",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,rtc,recording,models,transcription",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) };
  const app = await accountsServer(t, { ...settings, WORKSPACE_WORKER: windows ? "off" : "embedded" }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await app.person("ada", "owner"), other = await app.person("bob", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const { id: recording } = await finishedRecording(app.database, app.data, "ada", "default", { audio, durationMs }, parts, windows);
  const call = (id: string, args: object) => app.capability(id, args, owner);
  const connection = await configureSpeech(call, { url: "http://127.0.0.1:" + address.port + "/v1", key, model, private: true });
  const descriptors = await call("models.connection.list", {});
  assert.equal(descriptors.status, 200);
  assert.equal(descriptors.body.find((item: { id: string }) => item.id === connection)?.private, true);
  if (windows) {
    const result = await call("recording.recording.get", { recording });
    assert.equal(result.status, 200);
    assert.ok(result.body.objects.every((o: { name: string }) => !o.name.endsWith(".flac")));
    const address = "/workspace-api/recording/recordings/" + recording + "/objects/window.0.flac";
    assert.equal((await app.call("GET", address, undefined, owner)).status, 404);
    const exported = await call("recording.recording.export", { recording });
    assert.equal(exported.status, 200);
    assert.ok(exported.body.objects.every((o: { name: string }) => !o.name.endsWith(".flac")));
  }
  const create = "transcription.transcript.create", get = "transcription.transcript.get";
  assert.notEqual((await app.capability(create, { recording }, other)).status, 200);
  assert.equal(received.length, 0);
  const created = await call(create, { recording });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const { transcript } = created.body;
  if (windows) {
    const stop = await transcriptionWorker(t, app.data, settings);
    try {
      await Promise.race([pending, wait(20_000, undefined, { ref: false }).then(() => { throw new Error("No second window reached the held provider."); })]);
      assert.deepEqual((await app.database.transcripts.get("default", transcript))?.completedTracks, ['["mic-1","window",0]']);
      await stop();
    } finally { release(); }
    await transcriptionWorker(t, app.data, settings);
  }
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
  assert.equal(received.length, submissions.length);
  if (windows) assert.deepEqual(attempts, [0, 1, ...windows.slice(1).map((_, index) => index + 1)]);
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
  if (!windows) assert.deepEqual(ready.segments, expected);
  const program = await app.app("Meeting transcript reader", owner, "read");
  const mcp = await app.mcp("tools/call", { name: toolName(get), arguments: { transcript } }, program.headers);
  assert.deepEqual(JSON.parse(mcp.body.result.content[0].text).segments, ready.segments);
  assert.notEqual((await app.capability(get, { transcript }, other)).status, 200);
  assert.deepEqual((await call(create, { recording })).body, created.body);
  assert.equal(received.length, submissions.length);
  return { expected: (windows ? ready.segments : expected) as typeof expected, received, language: ready.language };
}

for (const engine of ["sqlite", "postgres"] as const) {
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

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a recording beyond 30 minutes transcribes its original ten-minute Ogg parts (RAT-23)", { timeout: 180_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), "meet-long-segments-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";
  const whole = join(scratch, "microphone.ogg");
  await run(ffmpeg, ["-v", "error", "-i", join(directory, "test_wavs", "0.wav"), "-i", bilingual ? chinese! : join(directory, "test_wavs", "1.wav"),
    "-filter_complex", "[1:a]adelay=1810000:all=1[late];[0:a][late]amix=inputs=2:normalize=0", "-c:a", "libopus", whole]);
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
  const { expected } = await fromQueue(t, engine, await readFile(whole), at - 1000, recognize, parts);
  assert.match(expected[0].text, /early nightfall/i);
  const last = expected.find(passage => passage.sourceSegment === 3 && (bilingual ? passage.language === "zh" : /as a direct consequence/i.test(passage.text)));
  assert.ok(last && last.startMs >= 1_811_000 && last.endMs <= at);
  assert.ok(expected.every(passage => passage.sourceSegment === 0 || passage.sourceSegment === 3));
  t.diagnostic(JSON.stringify({ verifiedParts: parts.length, durationMs: at - 1000, lateMs: last.startMs, passages: expected.length }));
});

for (const engine of ["sqlite", "postgres"] as const) if (!bilingual) test(engine + ": overlapping recorder windows preserve a repeated phrase around a storage and provider cut (RTC-045)", { timeout: 180_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), "meeting-speech-windows-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg", inspect = recorderObjects(process.env.WORKSPACE_FFPROBE || "ffprobe");
  const whole = join(scratch, "whole.ogg");
  await run(ffmpeg, ["-v", "error", "-i", join(directory, "test_wavs", "0.wav"), "-filter_complex",
    "[0:a]asplit[one][two];[one]adelay=579000:all=1[a];[two]adelay=598730:all=1[b];[a][b]amix=inputs=2:normalize=0,apad=whole_dur=1805", "-c:a", "libopus", whole]);
  await run(ffmpeg, ["-v", "error", "-i", whole, "-map", "0:a", "-c", "copy", "-f", "segment", "-segment_time", "600", "-reset_timestamps", "1", join(scratch, "part-%03d.ogg")]);
  const names = (await readdir(scratch)).filter(name => name.startsWith("part-")).sort(), parts: SpeechFixturePart[] = [];
  let offset = 1000;
  for (const name of names) {
    const object = await inspect(scratch, name, "audio/ogg");
    parts.push({ audio: await readFile(join(scratch, name)), startMs: offset, durationMs: object.durationMs });
    offset += object.durationMs;
  }
  const list = join(scratch, "list");
  await writeFile(list, names.map(name => "file '" + name + "'").join("\n"));
  await run(ffmpeg, ["-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-f", "ogg", join(scratch, "joined.ogg")]);
  const original = await inspect(scratch, "joined.ogg", "audio/ogg");
  const prepared = await prepareSpeechWindows(ffmpeg, scratch, original, inspect);
  assert.ok(prepared && prepared.entries.length > 2 && original.durationMs > 1_800_000);
  const windows: SpeechFixturePart[] = [];
  for (const { startMs, object } of prepared.entries) {
    assert.ok(object.size <= 25_000_000 && object.durationMs <= 1_800_000);
    windows.push({ audio: await readFile(join(scratch, object.name)), durationMs: object.durationMs, startMs });
  }
  const pcm = async (name: string, fromMs: number) => (await run(ffmpeg, ["-v", "error", "-i", join(scratch, name), "-af",
    `atrim=start_sample=${fromMs * 48}:end_sample=${(fromMs + 6000) * 48}`, "-f", "s24le", "pipe:1"], { encoding: "buffer", maxBuffer: 4_000_000 })).stdout;
  for (const at of [579_000, 598_730]) {
    const originalSamples = await pcm(original.name, at);
    for (const entry of prepared.entries.filter(entry => at >= entry.startMs && at + 6000 <= entry.startMs + entry.object.durationMs)) {
      assert.deepEqual(await pcm(entry.object.name, at - entry.startMs), originalSamples);
    }
  }
  const decoder = spawn(ffmpeg, ["-v", "error", "-i", join(scratch, original.name), "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s24le", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
  const closed = once(decoder, "close");
  let sampleBytes = 0;
  for await (const bytes of decoder.stdout) sampleBytes += bytes.length;
  assert.equal((await closed)[0], 0);
  assert.equal(Math.round(sampleBytes / (48 * 3)), prepared.durationMs, "the final window ends at the original decoded sample count");
  const source = await readFile(join(scratch, original.name));
  const { expected, received } = await fromQueue(t, engine, source, original.durationMs, await whisper(directory, ffmpeg, variant), parts, false, windows);
  const final = expected.filter(passage => /nightfall/i.test(passage.text));
  assert.equal(expected.map(passage => passage.text).join(" ").match(/\bnightfall\b/ig)?.length, 2);
  assert.ok(final.length >= 2 && final.some(p => p.startMs < parts[1].startMs && p.endMs > parts[1].startMs));
  assert.ok(final.every(p => p.sourceTrack === "mic-1" && p.sourceSegment === undefined));
  assert.ok(received[0].segments.some(segment => /nightfall/i.test(segment.text)));
  assert.ok(received[1].segments.map(segment => segment.text).join(" ").match(/\bnightfall\b/ig)!.length === 2);
  for (const passage of expected) {
    const match = windows.some((window, i) => received[i].segments.some(segment =>
      passage.startMs === 1000 + window.startMs + Math.round(segment.start * 1000) &&
      passage.endMs === 1000 + window.startMs + Math.round(segment.end * 1000) && passage.text === segment.text));
    assert.ok(match, "each published cue has the original text and exact window-relative timestamps on the joined microphone");
  }
  t.diagnostic(JSON.stringify({ durationMs: prepared.durationMs, windows: windows.length, overlapMs: windows[0].durationMs - windows[1].startMs,
    cutMs: parts[1].startMs, cues: expected.map(p => [p.startMs, p.endMs]) }));
});
