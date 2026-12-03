import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { installedWhisper, whisper } from "../../services/speech/recognizer.ts";
import { serveSpeech } from "../../services/speech/server.ts";

const ffmpeg = process.env.WORKSPACE_FFMPEG || "ffmpeg";

// Local synthetic speech. Two continuous tones let every receiver also verify the source without recording personal speech.
export function synthesizeMicrophone(path) {
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "flite=text='Bob will send the weekly report on Friday.':voice=slt",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-f", "lavfi", "-i", "sine=frequency=990:sample_rate=48000",
    "-filter_complex", "[0:a]volume=1.6,bandreject=f=730:width_type=h:width=240,apad=pad_dur=0.8[voice];[voice][1:a][2:a]amix=inputs=3:duration=first:weights='1 0.45 0.45':normalize=0",
    "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", "-y", path]);
}

export async function nativeSpeech(t, directory) {
  const variant = await installedWhisper(directory);
  const name = "sherpa-whisper-" + variant;
  const recognize = await whisper(directory, ffmpeg, variant);
  const runtime = createRequire(new URL("../../services/speech/package.json", import.meta.url))("sherpa-onnx-node");
  const decode = runtime.OfflineRecognizer.prototype.decodeAsync;
  const started = Promise.withResolvers<void>(), decodes = [], uploads = [];
  // Observe the actual native CPU call. File decoding, HTTP queue time and waiting on the browser are outside this interval.
  t.mock.method(runtime.OfflineRecognizer.prototype, "decodeAsync", async function (...input) {
    const interval = { start: performance.now(), end: undefined };
    decodes.push(interval);
    const result = decode.apply(this, input);
    started.resolve();
    try { return await result; } finally { interval.end = performance.now(); }
  });
  const key = randomBytes(32).toString("hex");
  const service = serveSpeech(key, async (file, signal, language) => {
    uploads.push(createHash("sha256").update(Buffer.from(await file.arrayBuffer())).digest("hex"));
    return recognize(file, signal, language);
  }, name);
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => new Promise(resolve => { service.close(resolve); service.closeAllConnections(); }));
  return { connection: { url: `http://127.0.0.1:${service.address().port}/v1`, key, model: name, private: true }, started: started.promise, uploads,
    evidence(overlap, text) {
      assert.match(text, /report/i);
      assert.match(text, /friday/i);
      const interval = decodes.find(row => row.start <= overlap.start && row.end >= overlap.end);
      assert.ok(interval, "both RTP samples must fall entirely within a single native Whisper decode");
      return { model: name, cpuThreads: 2, decodeMs: Math.round(interval.end - interval.start),
        sampleOffsetMs: Math.round(overlap.start - interval.start), phrase: "report / Friday" };
    } };
}
