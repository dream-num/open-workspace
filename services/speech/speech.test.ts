import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { labelPassages, speakerChanges } from "./diarization.ts";
import { model, whisper, type Recognize, type SpeechSegment } from "./recognizer.ts";
import { serveSpeech } from "./server.ts";
import { localVoice, pronounce, voiceModel, type Synthesize } from "./synthesis.ts";

async function setup(t: TestContext, recognize: Recognize, installedModel = model, synthesize?: Synthesize) {
  const key = randomBytes(32).toString("hex");
  const server = serveSpeech(key, recognize, installedModel, synthesize);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  assert.ok(bound && typeof bound === "object");
  const url = "http://127.0.0.1:" + bound.port + "/v1";
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const headers = { Authorization: "Bearer " + key };
  const transcribe = (file: Blob, language = "en") => {
    const form = new FormData();
    form.set("model", installedModel); form.set("language", language); form.set("file", file, "recording");
    return fetch(url + "/audio/transcriptions", { method: "POST", headers, body: form });
  };
  return { headers, url, transcribe };
}

test("only the authorized client can list models and occupy the speech slot", async t => {
  const admitted = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const service = await setup(t, async () => {
    admitted.resolve(); await finish.promise;
    return { text: "Hello", language: "en", duration: 1, segments: [{ start: 0.2, end: 0.8, text: "Hello" }] };
  });
  assert.equal((await fetch(service.url + "/models")).status, 401);
  const listing = await fetch(service.url + "/models", { headers: service.headers });
  assert.equal((await listing.json()).data[0].id, model);
  const file = new Blob(["sound"]);
  assert.equal((await service.transcribe(file, "zh")).status, 400);
  const pending = service.transcribe(file);
  try {
    await admitted.promise;
    assert.equal((await service.transcribe(file)).status, 429);
  } finally { finish.resolve(); }
  assert.equal((await (await pending).json()).segments[0].speaker, "unknown");
  assert.equal((await service.transcribe(new Blob([]))).status, 400);
  const oversized = await service.transcribe(new Blob([new Uint8Array(25 * 1024 * 1024 + 1)]));
  assert.equal(oversized.status, 413);
});

test("the local voice preserves numbers and spoken operators without evaluating the answer", () => {
  assert.equal(pronounce("Room 014, 7+6=13.", "en-US"), "Room zero one four, seven plus six equals one three.");
  assert.equal(pronounce("3.5 × 2", "en"), "three point five times two");
  assert.equal(pronounce("7+6", "zh-CN"), "7 加 6");
  assert.equal(pronounce("C++"), "C++");
});

test("the optional voice streams privately without occupying the listening slot", { timeout: 5000 }, async t => {
  const recognize: Recognize = async () => ({ text: "Hi", language: "en", duration: 1, segments: [] });
  const disabled = await setup(t, recognize);
  const finish = Promise.withResolvers<void>();
  const service = await setup(t, recognize, model, async function* (text) {
    assert.equal(text, "Hello.");
    yield Buffer.from([1, 2]);
    await finish.promise;
    yield Buffer.from([3, 4]);
  });
  const speak = (data: object, target = service, authorized = true) => fetch(target.url + "/audio/speech", {
    method: "POST", signal: t.signal,
    headers: { "content-type": "application/json", ...(authorized && target.headers) },
    body: JSON.stringify({ model: voiceModel, input: "Hello.", response_format: "pcm", ...data }),
  });
  const listing = await fetch(service.url + "/models", { headers: service.headers });
  assert.deepEqual((await listing.json()).data.map((m: { id: string }) => m.id), [model, voiceModel]);
  assert.equal((await speak({}, disabled)).status, 404);
  assert.equal((await speak({}, service, false)).status, 401);
  assert.equal((await speak({ response_format: "opus" })).status, 400);
  assert.equal((await speak({ language: "fr" })).status, 400);
  assert.equal((await speak({ input: "x".repeat(4097) })).status, 400);
  assert.equal((await speak({ input: "x".repeat(65536) })).status, 413);
  const first = await speak({});
  assert.equal(first.headers.get("content-type"), "audio/pcm;rate=44100;channels=1");
  const reader = first.body!.getReader();
  try {
    assert.deepEqual(Array.from((await reader.read()).value!), [1, 2]);
    assert.equal((await speak({})).status, 429);
    assert.equal((await service.transcribe(new Blob(["audio"]))).status, 200);
  } finally { finish.resolve(); }
  assert.deepEqual(Array.from((await reader.read()).value!), [3, 4]);
  assert.equal((await reader.read()).done, true);
});

const voiceDirectory = process.env.WORKSPACE_SPEECH_TTS_DIRECTORY;
test("the installed bilingual voice sends one sentence at a time and stops between sentences", { skip: !voiceDirectory }, async t => {
  const voice = await localVoice(new URL("./main.ts", import.meta.url), voiceDirectory!, t.signal);
  const stream = voice("Good morning. 你好。", t.signal)[Symbol.asyncIterator]();
  const first = await stream.next();
  assert.ok(!first.done && first.value.some(byte => byte !== 0));
  const second = await stream.next();
  assert.ok(!second.done && second.value.some(byte => byte !== 0));
  assert.equal((await stream.next()).done, true);
  const interrupted = voice("This long sentence should be interrupted before it reaches the call.", AbortSignal.timeout(10));
  await assert.rejects(interrupted[Symbol.asyncIterator]().next(), /voice stopped/);
  const restarted = voice("Hello.", t.signal)[Symbol.asyncIterator]();
  assert.ok(!(await restarted.next()).done);
  assert.equal((await restarted.next()).done, true);
});

const directory = process.env.WORKSPACE_SPEECH_MODEL_DIRECTORY;
const chinese = process.env.WORKSPACE_SPEECH_CHINESE_SAMPLE;
const multilingual = process.env.WORKSPACE_SPEECH_MULTILINGUAL_DIRECTORY;
test("the multilingual model honors an explicit Mandarin hint and refuses unknown codes", { skip: !multilingual || !chinese }, async t => {
  const recognize = await whisper(multilingual!, process.env.WORKSPACE_FFMPEG || "ffmpeg", "tiny");
  const service = await setup(t, recognize, "sherpa-whisper-tiny");
  const file = new Blob([await readFile(chinese!)], { type: "audio/wav" });
  assert.equal((await service.transcribe(file, "zz")).status, 400);
  const response = await service.transcribe(file, "zh");
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.language, "zh");
  assert.match(result.text, /\u65e9\u4e0a/u);
  assert.ok(result.segments.length && result.segments.every((part: { language: string }) => part.language === "zh"));
});

test("the installed English model recognizes the upstream recording and supplies its measured speech times", { skip: !directory }, async t => {
  const recognize = await whisper(directory!, process.env.WORKSPACE_FFMPEG || "ffmpeg");
  const service = await setup(t, recognize);
  const file = await readFile(join(directory!, "test_wavs", "0.wav"));
  const response = await service.transcribe(new Blob([file], { type: "audio/wav" }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.match(result.text, /early nightfall.*yellow lamps/i);
  assert.ok(result.duration > 6 && result.duration < 7);
  const segment = result.segments.find((part: { text: string }) => /yellow lamps/i.test(part.text));
  assert.ok(segment && segment.start >= 0 && segment.end > segment.start && segment.end <= result.duration);
  assert.equal((await service.transcribe(new Blob(["unsupported format"]))).status, 422);
});


test("a recorded Opus microphone keeps later words and their speech times across a long pause", { skip: !directory }, async t => {
  const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";
  const recognize = await whisper(directory!, ffmpeg);
  const service = await setup(t, recognize);
  const reference = (name: string) => join(directory!, "test_wavs", name + ".wav");
  const { stdout } = await promisify(execFile)(ffmpeg, ["-v", "error", "-i", reference("0"), "-i", reference("1"),
    "-filter_complex", "[1:a]adelay=32000:all=1[late];[0:a][late]amix=inputs=2:normalize=0",
    "-c:a", "libopus", "-f", "ogg", "pipe:1"], { encoding: "buffer" });
  const response = await service.transcribe(new Blob([stdout], { type: "audio/ogg" }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.match(result.text, /early nightfall/i);
  assert.match(result.text, /lovely child/i);
  const later = result.segments.find((part: { text: string }) => /as a direct consequence/i.test(part.text));
  assert.ok(later && later.start >= 31 && later.start < 34 && later.end <= result.duration);
});


test("a conventional AAC MP4 can seek back after its final sample table without reading an external file", { skip: !directory }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), "ows-speech-mp4-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";
  const recording = join(temporary, "voice.m4a");
  await promisify(execFile)(ffmpeg, ["-v", "error", "-stream_loop", "3", "-i", join(directory!, "test_wavs", "1.wav"), "-c:a", "aac", recording]);
  const file = await readFile(recording);
  assert.ok(file.length > 65536 && file.indexOf("mdat") < file.indexOf("moov"));
  const service = await setup(t, await whisper(directory!, ffmpeg));
  const response = await service.transcribe(new Blob([file], { type: "audio/mp4" }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.match(result.text, /lovely child/i);
  assert.ok(result.duration > 60 && result.segments.some((part: { start: number }) => part.start > 45));
});


test("an estimated voice needs a majority interval and no competing speaker", () => {
  assert.deepEqual(speakerChanges([{ start: 0, end: 3, speaker: 0 }, { start: 2, end: 2.5, speaker: 1 }, { start: 2.8, end: 4, speaker: 2 }, { start: 5, end: 7, speaker: 0 }]), [4.5]);
  const passages: SpeechSegment[] = [[0, 2], [2, 3], [3, 4], [5, 6], [6, 7]].map(([start, end]) => ({ start, end, text: "Words." }));
  labelPassages(passages, [
    { start: 0.1, end: 2, speaker: 4 }, { start: 2, end: 3, speaker: 4 }, { start: 2.7, end: 2.9, speaker: 2 },
    { start: 3, end: 3.5, speaker: 1 }, { start: 6, end: 6.5, speaker: 4 }, { start: 6.5, end: 7, speaker: 2 },
  ]);
  assert.deepEqual(passages.map(passage => passage.speaker), ["speaker_4", undefined, undefined, undefined, undefined]);
  assert.deepEqual(passages.map(passage => passage.marks), [undefined, ["overlap", "uncertainSpeaker"], ["uncertainSpeaker"], undefined, ["uncertainSpeaker"]]);
});

const fourSpeakers = process.env.WORKSPACE_SPEECH_DIARIZATION_SAMPLE;
test("the public four-speaker Mandarin recording returns anonymous estimates and uncertain passages", { skip: !fourSpeakers || !multilingual }, async t => {
  const recognize = await whisper(multilingual!, process.env.WORKSPACE_FFMPEG || "ffmpeg", "tiny", new URL("./main.ts", import.meta.url));
  const service = await setup(t, recognize, "sherpa-whisper-tiny");
  const response = await service.transcribe(new Blob([await readFile(fourSpeakers!)], { type: "audio/wav" }), "zh");
  assert.equal(response.status, 200);
  const { segments } = await response.json() as { segments: { start: number; end: number; speaker: string; marks?: SpeechSegment["marks"] }[] };
  const labels = new Set(segments.map(part => part.speaker));
  assert.ok(labels.delete("unknown"), "the model must leave the ambiguous passages unattributed");
  const uncertain = segments.filter(part => part.marks?.includes("uncertainSpeaker"));
  assert.ok(uncertain.length > 0);
  assert.ok(uncertain.every(part => part.speaker === "unknown"));
  t.diagnostic(JSON.stringify({ passages: segments.length, uncertain: uncertain.length, overlap: segments.filter(part => part.marks?.includes("overlap")).length }));
  assert.equal(labels.size, 4);
  assert.ok([...labels].every(label => /^speaker_\d+$/.test(label)));
  assert.ok(segments.every(part => part.end > part.start && part.start >= 0 && part.end <= 57));
});

test("disconnecting or force-stopping the service stops an occupied native speaker worker", { timeout: 20_000 }, async t => {
  for (const abrupt of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), "ows-speaker-lifetime-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const service = fork(new URL("./fixtures/held-speaker.ts", import.meta.url), [directory], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const ended = once(service, "exit");
    t.after(() => { if (service.exitCode === null && service.signalCode === null) service.kill("SIGKILL"); });
    const deadline = Date.now() + 7000;
    let pid = 0;
    while (!pid && Date.now() < deadline) {
      pid = Number(await readFile(join(directory, "pid"), "utf8").catch(() => ""));
      if (!pid) await wait(20);
    }
    assert.ok(pid > 0, "the isolated native speaker call actually began");
    const alive = () => { try { process.kill(pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; } };
    if (abrupt) service.kill("SIGKILL"); else service.disconnect();
    await ended;
    const stopping = Date.now() + 3000;
    while (alive() && Date.now() < stopping) await wait(20);
    assert.equal(alive(), false, "the synchronous inference must end even when its owner was killed");
  }
});
