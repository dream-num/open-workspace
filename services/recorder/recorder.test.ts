import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createSocket } from "node:dgram";
import { setTimeout as wait } from "node:timers/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import { RECORDER_RPC, recorderRpcSigningText, type RecorderRpc, type RecorderRpcMethod } from "@open-workspace/core/recorder-service";
import { fenceWriter } from "./writers.ts";
import { prepareSpeechWindows } from "./speech-windows.ts";
import { recorderObjects } from "./objects.ts";
import { createRecorder } from "./recorder.ts";
import { serveRecorder } from "./server.ts";

/*
 * The recorder with FFmpeg itself (R5; RTC-038 to RTC-040): a second FFmpeg sends Opus over RTP, as a media service's
 * exit would, to the ports the recorder answered; the recorder writes it in segments without transcoding, and
 * finalizing joins and probes them. Skipped where FFmpeg with libopus is not installed. No media service and no
 * browser take part: what is shown is the recorder's side of the protocol on real RTP.
 */

const ffmpeg = process.env.WORKSPACE_FFMPEG ?? "ffmpeg", ffprobe = process.env.WORKSPACE_FFPROBE ?? "ffprobe";
const encoders = spawnSync(ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout ?? "";
const usable = encoders.includes("libopus") && spawnSync(ffprobe, ["-version"]).status === 0;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function signedRecorder(port: number, secret: string) {
  return async function ask<M extends RecorderRpcMethod>(method: M, input: RecorderRpc[M]["request"], key = secret) {
    const body = JSON.stringify(input), timestamp = String(Date.now()), nonce = randomBytes(18).toString("base64url");
    const signature = createHmac("sha256", key).update(recorderRpcSigningText({ direction: "request", method, timestamp, nonce, bodySha256: sha256(body) })).digest("base64url");
    const response = await fetch(`http://127.0.0.1:${port}/rpc/${method}`, { method: "POST", body,
      headers: { [RECORDER_RPC.headers.timestamp]: timestamp, [RECORDER_RPC.headers.nonce]: nonce, [RECORDER_RPC.headers.signature]: signature } });
    return { status: response.status, body: await response.json() as RecorderRpc[M]["response"] & { error?: { code: string } } };
  };
}

for (const [segmentSeconds, shutdown] of [[1, false], [600, false], [600, true]] as const) test(shutdown ? "shutting down joins preparation and removes its private PCM and FLAC files (RTC-045)" : `an Opus track sent over RTP is finalized after its sender goes quiet with ${segmentSeconds}s segments (RTC-038, RTC-040)`, { skip: !usable && "FFmpeg with libopus is not installed" }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-test-"));
  const base = 53000 + 2 * Math.floor(Math.random() * 400);
  let preparing!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { preparing = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const recorder = createRecorder({ ...(shutdown && { prepareSpeechWindows: (encoder, folder, source, inspect, signal) =>
    prepareSpeechWindows(encoder, folder, { ...source, durationMs: 1_800_001 }, async (...args) => {
      const object = await inspect(...args);
      preparing();
      await hold;
      return object;
    }, signal) }), directory, receiveIp: "127.0.0.1", ports: [base, base + 1], segmentSeconds, ffmpeg, ffprobe, capacity: { sessions: 2, tracks: 4 } });
  const secret = randomBytes(32).toString("hex");
  const app = serveRecorder({ recorder, secret });
  const port = await app.listen(0, "127.0.0.1");
  t.after(async () => { try { await app.close(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  const ask = signedRecorder(port, secret);
  assert.equal((await ask("node.describe", {}, randomBytes(32).toString("hex"))).status, 401, "another secret is refused");
  assert.equal((await ask("node.describe", {})).body.engine.name, "ffmpeg");

  await ask("session.open", { operationId: "open-1", recordingId: "rec-1", workspace: "acme", mode: "audio" });
  const { target } = (await ask("track.add", { operationId: "add-1", recordingId: "rec-1", trackId: "mic-1", kind: "audio", prepareSpeech: shutdown })).body;
  assert.deepEqual([target.ip, target.port % 2, target.rtcpPort], ["127.0.0.1", 0, target.port + 1]);
  assert.deepEqual((await ask("track.add", { operationId: "add-1", recordingId: "rec-1", trackId: "mic-1", kind: "audio", prepareSpeech: shutdown })).body.target, target, "the same operation answers the same ports");
  const opus = { codecs: [{ mimeType: "audio/opus", payloadType: 100, clockRate: 48000, channels: 2 }], encodings: [{ ssrc: 1234 }] };
  const start = () => ask("track.start", { recordingId: "rec-1", trackId: "mic-1", rtpParameters: opus });
  assert.deepEqual((await Promise.all([start(), start()])).map(answer => answer.body.ready), [true, true]);
  assert.equal((await ask("session.get", { recordingId: "rec-1" })).body.tracks[0].segments, 1, "both requests started one FFmpeg process");

  // The normal long-segment mode must keep a subsecond microphone take, even if the sender goes quiet before stop.
  const seconds = segmentSeconds === 600 && !shutdown ? 0.8 : 3;
  const sender = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`, "-c:a", "libopus", "-ac", "2",
    "-payload_type", "100", "-ssrc", "1234", "-f", "rtp", `rtp://127.0.0.1:${target.port}?rtcpport=${target.rtcpPort}`], { stdio: "ignore" });
  await new Promise((resolve) => sender.once("exit", resolve));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const session = (await ask("session.get", { recordingId: "rec-1" })).body;
  assert.equal(session.tracks[0].state, "receiving", "the encoder reports packets even before a long segment is flushed");
  assert.ok(session.tracks[0].firstPacketMs !== undefined);
  const stop = () => ask("session.stop", { recordingId: "rec-1" });
  const [first, repeated] = await Promise.all([stop(), stop()]);
  assert.equal(first.body.state, "stopped");
  assert.equal(first.body.elapsedMs, repeated.body.elapsedMs);
  await ask("session.open", { operationId: "open-2", recordingId: "rec-2", workspace: "acme", mode: "audio" });
  const allocate = () => ask("track.add", { operationId: "add-2", recordingId: "rec-2", trackId: "mic-2", kind: "audio" });
  assert.equal((await allocate()).body.error?.code, "capacity", "the track is still draining on its ports");

  if (shutdown) {
    const final = ask("session.finalize", { operationId: "fin-1", recordingId: "rec-1" });
    await started;
    const folder = join(directory, "rec-1");
    const original = sha256(readFileSync(join(folder, "mic-1.ogg")));
    assert.ok(readdirSync(folder).some(name => name.endsWith(".pcm")));
    assert.ok(readdirSync(folder).some(name => name.endsWith(".flac")));
    let closed = false;
    const closing = recorder.close().then(() => { closed = true; });
    try {
      const retry = await ask("session.finalize", { operationId: "fin-2", recordingId: "rec-1" });
      assert.equal(retry.status, 503);
      assert.equal(closed, false, "shutdown is waiting for the running preparation");
    } finally { release(); await closing; }
    await final;
    assert.equal(sha256(readFileSync(join(folder, "mic-1.ogg"))), original);
    assert.equal(readdirSync(folder).some(name => name.includes(".speech.")), false);
    return;
  }
  let final = (await ask("session.finalize", { operationId: "fin-1", recordingId: "rec-1" })).body;
  for (let tries = 0; final.state === "running" && tries < 20; tries++) final = (await ask("session.finalize", { operationId: "fin-1", recordingId: "rec-1" })).body;
  assert.equal(final.state, "done", JSON.stringify(final));
  if (final.state !== "done") return;
  const track = final.manifest.tracks[0];
  assert.deepEqual([track.trackId, track.codec?.mimeType, track.muxError], ["mic-1", "audio/opus", undefined]);
  if (segmentSeconds === 1) assert.ok(track.segments.length >= 2, `segments of one second: ${track.segments.length}`);
  else assert.equal(track.segments.length, 1, "the last segment is the whole recording");
  assert.ok(track.segments.every((segment) => segment.state === "valid"), JSON.stringify(track.segments));
  assert.ok(track.output?.playable, "the joined track plays");
  assert.ok(Math.abs(track.output!.durationMs - seconds * 1000) <= 100, `duration ${track.output!.durationMs}`);
  assert.equal((await allocate()).body.target.port, target.port, "the drained port can be reused");
  assert.equal(track.output!.mediaType, "audio/ogg");
  assert.equal(sha256(readFileSync(join(directory, "rec-1", track.output!.name))), track.output!.sha256);

  // The file is read with a signed request only.
  const object = `http://127.0.0.1:${port}/objects/rec-1/${track.output!.name}`;
  assert.equal((await fetch(object)).status, 401);
  const timestamp = String(Date.now()), nonce = randomBytes(18).toString("base64url");
  const signature = createHmac("sha256", secret).update(recorderRpcSigningText({ direction: "request", method: "object.read", timestamp, nonce, bodySha256: sha256("") })).digest("base64url");
  const read = await fetch(object, { headers: { [RECORDER_RPC.headers.timestamp]: timestamp, [RECORDER_RPC.headers.nonce]: nonce, [RECORDER_RPC.headers.signature]: signature } });
  assert.equal(read.status, 200);
  assert.equal(sha256(Buffer.from(await read.arrayBuffer())), track.output!.sha256);
  assert.equal((await ask("session.discard", { recordingId: "rec-1" })).body.discarded, true);
});


test("a failed native decode clears its private scratch and retains the original object (RTC-045)", { skip: !usable && "FFmpeg is not installed" }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-damaged-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = "original.ogg";
  const broken = readFileSync(new URL("../../tests/support/silent-microphone.ogg", import.meta.url)).subarray(0, 48);
  writeFileSync(join(directory, source), broken);
  const inspect = recorderObjects(ffprobe), original = await inspect(directory, source, "audio/ogg");
  assert.equal(original.playable, false);
  assert.equal(await prepareSpeechWindows(ffmpeg, directory, { ...original, durationMs: 1_800_001 }, inspect), undefined);
  assert.deepEqual(readdirSync(directory), [source]);
  assert.equal(sha256(readFileSync(join(directory, source))), original.sha256);
});

test("a 27 MB microphone retries capped FLACs and covers its entire original timeline (RTC-045)", { skip: !usable && "FFmpeg is not installed" }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-large-microphone-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const name = "microphone.ogg", inspect = recorderObjects(ffprobe);
  const generated = spawnSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "anoisesrc=color=white:amplitude=0.5:sample_rate=48000:seed=17",
    "-t", "420", "-ac", "2", "-c:a", "libopus", "-b:a", "512k", "-vbr", "off", "-threads", "1", join(directory, name)], { encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr);
  const source = await inspect(directory, name, "audio/ogg");
  assert.ok(source.playable && source.size > 25_000_000 && source.durationMs < 1_800_000);
  const attempts: { name: string; size: number }[] = [];
  const prepared = await prepareSpeechWindows(ffmpeg, directory, source, async (...args) => {
    const object = await inspect(...args);
    attempts.push({ name: object.name, size: object.size });
    return object;
  });
  assert.ok(prepared?.entries.length);
  const first = prepared.entries[0].object.name;
  assert.ok(attempts.filter(o => o.name === first && o.size > 25_000_000).length >= 2, JSON.stringify(attempts));
  let endMs = 0;
  for (const { object, startMs } of prepared.entries) {
    assert.equal(startMs, endMs ? endMs - 30_000 : 0);
    assert.ok(object.playable && object.size > 0 && object.size <= 25_000_000 && object.durationMs > 30_000);
    assert.deepEqual(await inspect(directory, object.name, "audio/flac"), object);
    endMs = startMs + object.durationMs;
  }
  assert.deepEqual([endMs, prepared.durationMs], [420_000, 420_000]);
  assert.deepEqual(await inspect(directory, name, "audio/ogg"), source);
  assert.equal(readdirSync(directory).some(file => file.endsWith(".pcm")), false);
});

test("a large encoded window is shortened while retaining its overlap and final samples (RTC-045)", { skip: !usable && "FFmpeg is not installed" }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-byte-limit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const name = "microphone.ogg", inspect = recorderObjects(ffprobe);
  assert.equal(spawnSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "62", "-c:a", "libopus", join(directory, name)]).status, 0);
  const source = await inspect(directory, name, "audio/ogg");
  let encoded = 0;
  const prepared = await prepareSpeechWindows(ffmpeg, directory, { ...source, size: 25_000_001 }, async (...args) => {
    const object = await inspect(...args);
    return ++encoded === 1 ? { ...object, size: 25_000_001 } : object;
  });
  assert.ok(prepared);
  assert.equal(encoded, 3);
  assert.deepEqual(prepared.entries.map(window => [window.startMs, window.object.durationMs]), [[0, 31_000], [1000, 61_000]]);
  assert.equal(prepared.durationMs, 62_000);
  assert.equal(readdirSync(directory).some(file => file.endsWith(".pcm")), false);
});

test("an empty native microphone has no playable output or confirmed first packet (RAT-21)", { skip: !usable && "FFmpeg is not installed" }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-empty-"));
  const port = 50000 + 2 * Math.floor(Math.random() * 400);
  const recorder = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [port, port + 1], segmentSeconds: 600,
    ffmpeg, ffprobe, capacity: { sessions: 1, tracks: 1 } });
  t.after(async () => { await recorder.close(); rmSync(directory, { recursive: true, force: true }); });
  await recorder.handle("session.open", { recordingId: "empty", operationId: "open", workspace: "acme", mode: "audio" });
  await recorder.handle("track.add", { recordingId: "empty", operationId: "add", trackId: "mic", kind: "audio" });
  await recorder.handle("track.start", { recordingId: "empty", trackId: "mic", rtpParameters: {
    codecs: [{ mimeType: "audio/opus", payloadType: 100, clockRate: 48000, channels: 2 }], encodings: [{ ssrc: 1234 }] } });
  assert.equal((await recorder.handle("session.get", { recordingId: "empty" })).tracks[0].firstPacketMs, undefined);
  await recorder.handle("session.stop", { recordingId: "empty" });
  const finish = () => recorder.handle("session.finalize", { recordingId: "empty", operationId: "finish" });
  let result = await finish();
  while (result.state === "running") result = await finish();
  assert.equal(result.state, "done");
  if (result.state !== "done") return;
  const [track] = result.manifest.tracks;
  assert.equal(track.firstPacketMs, undefined);
  assert.equal(track.output, undefined);
  assert.equal(track.segments.some(part => part.object?.playable), false);
});

test("an unavailable encoder never acknowledges a ready receiver or crashes the recorder (RAT-19)", async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-missing-"));
  const recorder = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [53900, 53901], segmentSeconds: 1,
    ffmpeg: join(directory, "missing-encoder"), ffprobe, capacity: { sessions: 1, tracks: 1 } });
  t.after(async () => { await recorder.close(); rmSync(directory, { recursive: true, force: true }); });
  await recorder.handle("session.open", { recordingId: "meeting", operationId: "open", mode: "audio", workspace: "acme" });
  await recorder.handle("track.add", { recordingId: "meeting", trackId: "mic", kind: "audio", operationId: "add" });
  const start = () => recorder.handle("track.start", { recordingId: "meeting", trackId: "mic",
    rtpParameters: { codecs: [{ mimeType: "audio/opus", payloadType: 100, clockRate: 48000, channels: 2 }] } });
  await Promise.all([assert.rejects(start, { code: "unavailable" }), assert.rejects(start, { code: "unavailable" })]);
  await assert.rejects(start, { code: "unavailable" });
  assert.equal((await recorder.handle("session.get", { recordingId: "meeting" })).tracks[0].state, "failed");
});

test("a restarted recorder recovers verified segments and the cut on their original timeline (RTC-040)", { skip: !usable && "FFmpeg is not installed", timeout: 40_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-crash-"));
  const secret = randomBytes(32).toString("hex");
  const base = 54000 + 2 * Math.floor(Math.random() * 400);
  const service = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", WORKSPACE_RECORDING_SECRET: secret, WORKSPACE_RECORDING_DIRECTORY: directory,
      WORKSPACE_RECORDING_PORTS: base + "-" + (base + 1), WORKSPACE_RECORDING_SEGMENT_SECONDS: "1", WORKSPACE_FFMPEG: ffmpeg, WORKSPACE_FFPROBE: ffprobe },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => { if (service.exitCode === null && !service.signalCode) service.kill("SIGKILL"); rmSync(directory, { recursive: true, force: true }); });
  const lines = createInterface({ input: service.stdout });
  const [listening] = await once(lines, "line");
  const ask = signedRecorder(Number(/port (\d+)/.exec(listening)![1]), secret);
  await ask("session.open", { recordingId: "meeting", operationId: "open", workspace: "acme", mode: "audio" });
  const { target } = (await ask("track.add", { recordingId: "meeting", trackId: "mic", operationId: "add", kind: "audio" })).body;
  const started = await ask("track.start", { recordingId: "meeting", trackId: "mic", rtpParameters: {
    codecs: [{ mimeType: "audio/opus", payloadType: 100, clockRate: 48000, channels: 2 }], encodings: [{ ssrc: 1234 }] } });
  assert.equal(started.body.ready, true);
  const sender = spawn(ffmpeg, ["-v", "error", "-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "30",
    "-c:a", "libopus", "-payload_type", "100", "-ssrc", "1234", "-f", "rtp", `rtp://127.0.0.1:${target.port}?rtcpport=${target.rtcpPort}`], { stdio: "ignore" });
  const sending = once(sender, "close");
  t.after(async () => { if (sender.exitCode === null && sender.signalCode === null) sender.kill("SIGKILL"); await sending; });
  const folder = join(directory, "meeting");
  const parts = () => readdirSync(folder).filter(name => name.endsWith(".ogg")).sort().map(name => {
    const file = statSync(join(folder, name)); return [name, file.size, file.mtimeMs];
  });
  for (let tries = 0; parts().length < 3 && tries < 170; tries++) await wait(50);
  assert.ok(parts().length >= 3, "capture is receiving continuous RTP at the time of the interruption");
  const competing = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [base, base + 1], segmentSeconds: 1, ffmpeg, ffprobe, capacity: { sessions: 1, tracks: 1 } });
  await assert.rejects(competing.handle("session.get", { recordingId: "meeting" }), { code: "unavailable" }, "another recorder must not take over a live owner's writer");
  await competing.close();
  const stopped = once(service, "close");
  service.kill("SIGKILL");
  await stopped;
  const recovered = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [base, base + 1], segmentSeconds: 1, ffmpeg, ffprobe, capacity: { sessions: 1, tracks: 1 } });
  try {
    const info = await recovered.handle("session.get", { recordingId: "meeting" });
    assert.equal(info.state, "stopped");
    assert.equal(info.tracks[0].interrupted, 1);
    const atRecovery = parts();
    await wait(1600);
    assert.deepEqual(parts(), atRecovery, "the old encoder cannot append or roll another segment after recovery");
    assert.equal(sender.exitCode, null, "the RTP sender is still sending");
    for (const port of [target.port, target.rtcpPort!]) {
      const socket = createSocket("udp4");
      try {
        await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.bind(port, target.ip, resolve); });
      } finally { socket.close(); }
    }
    sender.kill("SIGKILL");
    await sending;
    const finish = () => recovered.handle("session.finalize", { operationId: "check", recordingId: "meeting" });
    let result = await finish();
    while (result.state === "running") result = await finish();
    assert.equal(result.state, "done");
    if (result.state !== "done") return;
    const [track] = result.manifest.tracks;
    assert.ok(track.segments.some(part => part.state === "valid" && part.object?.playable));
    assert.ok(track.segments.some(part => part.state === "interrupted" || part.state === "invalid"));
    assert.ok(track.output?.playable);
    assert.equal(sha256(readFileSync((await recovered.objectPath("meeting", track.output.name))!)), track.output.sha256);
    assert.deepEqual(await finish(), result);
    await recovered.close();
    const delivery = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [base, base + 1], segmentSeconds: 1, ffmpeg, ffprobe, capacity: { sessions: 1, tracks: 1 } });
    try {
      const file = await delivery.objectPath("meeting", track.output.name);
      assert.equal(sha256(readFileSync(file!)), track.output.sha256, "a worker can resume reading its signed manifest after another restart");
      assert.equal(await delivery.objectPath("meeting", "capture.json"), undefined);
      assert.deepEqual(await delivery.handle("session.finalize", { operationId: "again", recordingId: "meeting" }), result);
      assert.equal((await delivery.handle("session.discard", { recordingId: "meeting" })).discarded, true);
    } finally { await delivery.close(); }
  } finally { await recovered.close(); }
});

test("an unindexed directory survives a restart and cannot be reused for another capture (RTC-040)", async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-legacy-"));
  const folder = join(directory, "old");
  mkdirSync(folder);
  writeFileSync(join(folder, "mic.000000.ogg"), "existing private segment");
  const recorder = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [53900, 53901], segmentSeconds: 1, ffmpeg, ffprobe, capacity: { sessions: 1, tracks: 1 } });
  t.after(async () => { await recorder.close(); rmSync(directory, { recursive: true, force: true }); });
  await assert.rejects(recorder.handle("session.open", { recordingId: "old", operationId: "open", workspace: "acme", mode: "audio" }), { code: "conflict" });
  assert.equal(await recorder.handle("session.discard", { recordingId: "old" }).then(answer => answer.discarded), false);
  assert.equal(readFileSync(join(folder, "mic.000000.ogg"), "utf8"), "existing private segment");
});

test("a native H.264 source exports a playable Matroska video (RTC-042)", { skip: (!usable || !encoders.includes("libx264")) && "The test sender needs an H.264 encoder", timeout: 30_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-camera-"));
  const port = 55000 + 2 * Math.floor(Math.random() * 400);
  const recorder = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [port, port + 1], segmentSeconds: 1, ffmpeg, ffprobe, capacity: { sessions: 1, tracks: 1 } });
  t.after(async () => { try { await recorder.close(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  await recorder.handle("session.open", { recordingId: "meeting", operationId: "open", workspace: "acme", mode: "tracks" });
  const { target } = await recorder.handle("track.add", { recordingId: "meeting", operationId: "add", trackId: "camera", kind: "video" });
  const { ready } = await recorder.handle("track.start", { recordingId: "meeting", trackId: "camera", rtpParameters: {
    codecs: [{ mimeType: "video/H264", payloadType: 96, clockRate: 90000, parameters: { "packetization-mode": 1 } }], encodings: [{ ssrc: 1235 }] } });
  assert.equal(ready, true);
  const sender = spawn(ffmpeg, ["-v", "error", "-re", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=10", "-t", "3", "-threads", "1",
    "-c:v", "libx264", "-tune", "zerolatency", "-g", "10", "-payload_type", "96", "-ssrc", "1235", "-f", "rtp",
    `rtp://127.0.0.1:${target.port}?rtcpport=${target.rtcpPort}`], { stdio: "ignore" });
  assert.equal((await once(sender, "close"))[0], 0);
  const final = () => recorder.handle("session.finalize", { operationId: "finish", recordingId: "meeting" });
  let result = await final();
  while (result.state === "running") result = await final();
  assert.equal(result.state, "done");
  if (result.state !== "done") return;
  const track = result.manifest.tracks[0];
  assert.equal(track.output?.mediaType, "video/x-matroska");
  assert.equal(track.output?.playable, true);
  const file = await recorder.objectPath("meeting", track.output!.name);
  const probe = spawnSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "json", file!], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(probe.stdout).streams[0], { codec_name: "h264", width: 128, height: 72 });
});

test("recovery ignores a reused PID whose command line does not name the private capture", async () => {
  const token = randomBytes(18).toString("hex");
  await fenceWriter({ pid: process.pid, owner: process.ppid, token }, join(tmpdir(), token + ".csv"), join(tmpdir(), token + ".%06d.ogg"));
  assert.ok(process.pid > 0);
});
