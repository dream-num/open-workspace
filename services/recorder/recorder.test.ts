import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RECORDER_RPC, recorderRpcSigningText, type RecorderRpc, type RecorderRpcMethod } from "@open-workspace/core/recorder-service";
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
const usable = spawnSync(ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout?.includes("libopus") && spawnSync(ffprobe, ["-version"]).status === 0;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

for (const [segmentSeconds, shutdown] of [[1, false], [600, false], [600, true]] as const) test(shutdown ? "shutting down joins preparation and removes its private PCM and FLAC files (RTC-045)" : `an Opus track sent over RTP is finalized after its sender goes quiet with ${segmentSeconds}s segments (RTC-038, RTC-040)`, { skip: !usable && "FFmpeg with libopus is not installed" }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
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
  t.after(() => app.close());
  async function ask<M extends RecorderRpcMethod>(method: M, input: RecorderRpc[M]["request"], key = secret) {
    const body = JSON.stringify(input), timestamp = String(Date.now()), nonce = randomBytes(18).toString("base64url");
    const signature = createHmac("sha256", key).update(recorderRpcSigningText({ direction: "request", method, timestamp, nonce, bodySha256: sha256(body) })).digest("base64url");
    const response = await fetch(`http://127.0.0.1:${port}/rpc/${method}`, { method: "POST", body,
      headers: { [RECORDER_RPC.headers.timestamp]: timestamp, [RECORDER_RPC.headers.nonce]: nonce, [RECORDER_RPC.headers.signature]: signature } });
    return { status: response.status, body: await response.json() as RecorderRpc[M]["response"] & { error?: { code: string } } };
  }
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

  // What an exit sends: Opus over RTP to the address and ports the recorder answered, for three seconds.
  const sender = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libopus", "-ac", "2",
    "-payload_type", "100", "-ssrc", "1234", "-f", "rtp", `rtp://127.0.0.1:${target.port}?rtcpport=${target.rtcpPort}`], { stdio: "ignore" });
  await new Promise((resolve) => sender.once("exit", resolve));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const session = (await ask("session.get", { recordingId: "rec-1" })).body;
  if (segmentSeconds === 1) {
    assert.equal(session.tracks[0].state, "receiving");
    assert.ok(session.tracks[0].firstPacketMs !== undefined);
  }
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
  assert.ok(Math.abs(track.output!.durationMs - 3000) <= 100, `duration ${track.output!.durationMs}`);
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
  const original = { name: source, mediaType: "audio/ogg", size: broken.length, sha256: sha256(broken), durationMs: 1_800_001, playable: true };
  assert.equal(await prepareSpeechWindows(ffmpeg, directory, original, recorderObjects(ffprobe)), undefined);
  assert.deepEqual(readdirSync(directory), [source]);
  assert.equal(sha256(readFileSync(join(directory, source))), original.sha256);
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
