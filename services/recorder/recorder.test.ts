import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RECORDER_RPC, recorderRpcSigningText, type RecorderRpc, type RecorderRpcMethod } from "@open-workspace/core/recorder-service";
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

test("an Opus track sent over RTP is written in segments, joined, probed and served only to a signed request (RTC-038, RTC-040)", { skip: !usable && "FFmpeg with libopus is not installed" }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "recorder-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const base = 53000 + 2 * Math.floor(Math.random() * 400);
  const recorder = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [base, base + 99], segmentSeconds: 1, ffmpeg, ffprobe, capacity: { sessions: 2, tracks: 4 } });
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
  const { target } = (await ask("track.add", { operationId: "add-1", recordingId: "rec-1", trackId: "mic-1", kind: "audio" })).body;
  assert.deepEqual([target.ip, target.port % 2, target.rtcpPort], ["127.0.0.1", 0, target.port + 1]);
  assert.deepEqual((await ask("track.add", { operationId: "add-1", recordingId: "rec-1", trackId: "mic-1", kind: "audio" })).body.target, target, "the same operation answers the same ports");
  const opus = { codecs: [{ mimeType: "audio/opus", payloadType: 100, clockRate: 48000, channels: 2 }], encodings: [{ ssrc: 1234 }] };
  assert.equal((await ask("track.start", { recordingId: "rec-1", trackId: "mic-1", rtpParameters: opus })).body.ready, true);

  // What an exit sends: Opus over RTP to the address and ports the recorder answered, for three seconds.
  const sender = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libopus", "-ac", "2",
    "-payload_type", "100", "-ssrc", "1234", "-f", "rtp", `rtp://127.0.0.1:${target.port}?rtcpport=${target.rtcpPort}`], { stdio: "ignore" });
  await new Promise((resolve) => sender.once("exit", resolve));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const session = (await ask("session.get", { recordingId: "rec-1" })).body;
  assert.equal(session.tracks[0].state, "receiving");
  assert.ok(session.tracks[0].firstPacketMs !== undefined);
  await ask("session.stop", { recordingId: "rec-1" });

  let final = (await ask("session.finalize", { operationId: "fin-1", recordingId: "rec-1" })).body;
  for (let tries = 0; final.state === "running" && tries < 20; tries++) final = (await ask("session.finalize", { operationId: "fin-1", recordingId: "rec-1" })).body;
  assert.equal(final.state, "done", JSON.stringify(final));
  if (final.state !== "done") return;
  const track = final.manifest.tracks[0];
  assert.deepEqual([track.trackId, track.codec?.mimeType, track.muxError], ["mic-1", "audio/opus", undefined]);
  assert.ok(track.segments.length >= 2, `segments of one second: ${track.segments.length}`);
  assert.ok(track.segments.every((segment) => segment.state === "valid"), JSON.stringify(track.segments));
  assert.ok(track.output?.playable, "the joined track plays");
  assert.ok(track.output!.durationMs > 2000 && track.output!.durationMs < 4500, `duration ${track.output!.durationMs}`);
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
